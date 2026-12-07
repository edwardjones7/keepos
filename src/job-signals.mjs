// Hiring signals for Hunter's outreach: things that say a company is hiring right now, caught
// before a posting fills up with hundreds of applicants. Kept apart from job boards (job-sources.mjs)
// because these lead to an email to a person, not an application form.
//
//   - hn-job: the "X (YC S24) is hiring" ads on Hacker News's front page. Every one is a YC company
//     hiring now, usually founders reading the replies themselves. Free (Algolia HN API).
//   - funding: Google News headlines about seed and Series A raises. A company that just raised is
//     about to hire, and at that stage the founders still do it. Free (Google News RSS).
//   - form-d: SEC Form D filings. Every US startup that sells shares files one, often before any
//     press, and it names the executives. Free, but the SEC wants each automated tool to identify
//     itself with a contact email, so it only runs once SEC_CONTACT is set.
//   - linkedin: "we're hiring" posts from the last day, through an Apify actor that searches without
//     a LinkedIn login, so the owner's account is never at risk. Paid per post from the Apify credit, so
//     it runs twice a day at most and stops well before the monthly cap.
//
// Only the service (src/outreach-watch.ts) calls refreshSignals and writes signals.json. The jobs
// MCP server reads it, and records what Hunter did with each signal in a file of its own, so the two
// processes never overwrite each other.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { htmlText } from "./job-sources.mjs";
import { owner } from "./owner.mjs";
import { CLASS_OF, NEAR, PLACE_PREFIX } from "./owner-patterns.mjs";

const UA = "Rook job scout (personal use)";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const SIGNAL_LABELS = { "hn-job": "YC hiring ads", funding: "Funding news", "form-d": "SEC Form D", linkedin: "LinkedIn posts" };

export const signalId = (kind, key) => crypto.createHash("sha1").update(`${kind}:${String(key).toLowerCase()}`).digest("hex").slice(0, 6);

async function get(url, { json = true, headers = {}, timeout = 30_000, method = "GET", body } = {}) {
  const res = await fetch(url, { method, body, headers: { "user-agent": UA, ...headers }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  return json ? res.json() : res.text();
}

// ---------- what counts ----------

const ROLE = /\b(engineer(ing)?s?|developers?|swe|software|full[- ]?stack|back[- ]?end|front[- ]?end|machine learning|ml|ai|llm|automation|founding|technical staff)\b/i;
const NOT_ROLE = /\b(account executive|sales|gtm|marketing|designer|recruiter|operations|ops lead|bizops|controller|counsel|nurse|physician)\b/i;
const EARLY = new RegExp(String.raw`\b(new[ -]?grads?|recent grad(uate)?s?|junior|entry[- ]level|early[- ]career|graduat(e|ing)|${CLASS_OF}|0\s*[-–]\s*2 years|founding engineer|first engineer)\b`, "i");
const SENIOR_ONLY = /\b(senior|staff|principal|director|vp|head of|lead)\b/i;
const ABROAD = /\b(india|bangalore|bengaluru|hyderabad|pune|london|uk|berlin|germany|paris|europe|emea|apac|canada|toronto|singapore|australia|dubai|israel|tel aviv|nigeria|pakistan|brazil|latam)\b/i;
const HIRING = /\b(hiring|we'?re looking for|join (our|my) team|open roles?|looking to hire|growing (our|the) team|now hiring)\b/i;
const AI = /\b(ai|artificial intelligence|machine learning|llm|agents?|automation|genai|software|developer|saas|data|robotics)\b/i;

/** How much a signal is worth waking Hunter for right now: the hot ones are fresh and fit. Pure, for tests. */
export function isHot(s, now = Date.now()) {
  if (!s.at || now - s.at > (s.kind === "form-d" ? 4 * DAY : DAY)) return false;
  const text = `${s.title} ${s.text || ""}`;
  if (s.kind === "linkedin") return (s.likes ?? 0) < 100 && ROLE.test(text) && !ABROAD.test(text);
  if (s.kind === "hn-job") return ROLE.test(s.title) && !NOT_ROLE.test(s.title);
  if (s.kind === "funding") return NEAR.test(text) || /\b(ai|agents?|automation|llm)\b/i.test(s.title);
  if (s.kind === "form-d") return (s.amount ?? 0) >= 1_000_000;
  return false;
}

// ---------- Hacker News job ads ----------

/** "Evidence (YC S21) Is Hiring" / "Foo (YC W24) is hiring a founding engineer in NYC". Pure, for tests. */
export function hnJobFromHit(h) {
  const title = String(h.title || "").trim();
  if (!title) return null;
  const company = (/^(.+?)\s*\((?:YC\s*)?[SWFX]\d{2}\)/i.exec(title)?.[1] || /^(.+?)\s+(?:is|are)\s+hiring/i.exec(title)?.[1] || title.split(/\s+[-–|]\s+/)[0]).trim().slice(0, 80);
  const batch = /\((YC\s*[SWFX]\d{2})\)/i.exec(title)?.[1]?.replace(/\s+/g, " ");
  const url = /^https:\/\//i.test(h.url || "") ? h.url : `https://news.ycombinator.com/item?id=${h.objectID}`;
  return {
    id: signalId("hn-job", h.objectID),
    kind: "hn-job",
    company,
    title,
    url,
    at: (h.created_at_i || 0) * 1000 || Date.parse(h.created_at),
    text: htmlText(h.story_text || "", 600),
    ...(batch ? { tags: [batch] } : {}),
  };
}

export async function hnJobAds(days = 4) {
  const since = Math.floor((Date.now() - days * DAY) / 1000);
  const r = await get(`https://hn.algolia.com/api/v1/search_by_date?tags=job&numericFilters=created_at_i>${since}&hitsPerPage=60`);
  // A YC ad for a sales lead or a designer is still a company hiring, but not for him.
  // The job tag also carries YC's own posts ("YC wrote software to run our internship expo"), so it has to say hiring.
  return (r.hits || []).map(hnJobFromHit).filter((s) => s && /\bhiring\b/i.test(s.title) && !(NOT_ROLE.test(s.title) && !ROLE.test(s.title.replace(/is hiring/i, ""))));
}

// ---------- funding news ----------

const FUNDING_QUERIES = [
  '(raises OR raised OR secures) ("seed round" OR "pre-seed" OR "seed funding" OR "Series A") (AI OR software OR automation) when:2d',
  `(raises OR raised OR secures) ("seed" OR "Series A") ${owner.regionQuery} startup when:3d`,
];
const LATER = /\bseries\s+[b-h]\b|\bipo\b|\bacquir/i;

/** Amount in dollars from "$4.5M", "$12 million", "$1.2B". */
export function amountIn(text) {
  const m = /(?:\$|\bUSD)\s?(\d+(?:\.\d+)?)\s?(k|m|mn|million|b|bn|billion)\b/i.exec(String(text || ""));
  if (!m) return undefined;
  const unit = m[2].toLowerCase();
  return Math.round(Number(m[1]) * (unit.startsWith("b") ? 1e9 : unit === "k" ? 1e3 : 1e6));
}

/** One RSS <item> from Google News into a signal, or null when it isn't an early raise. Pure, for tests. */
export function fundingFromItem(item) {
  const tag = (t) => (new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, "i").exec(item)?.[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
  const full = htmlText(tag("title"), 300);
  const source = htmlText(tag("source"), 80);
  // Google appends " - Publisher" to every headline.
  const title = source && full.endsWith(` - ${source}`) ? full.slice(0, -(source.length + 3)) : full.replace(/\s+-\s+[^-]{2,60}$/, "");
  if (!/\b(raises?|raised|secures?|lands?|closes?|bags?|nabs?)\b/i.test(title) || LATER.test(title) || ABROAD_NEWS.test(title)) return null;
  const amount = amountIn(title);
  if (amount && amount > 60e6) return null; // past the stage where founders still hire themselves
  const company = companyIn(title);
  if (!company || company.split(/\s+/).length > 6) return null;
  const link = tag("link");
  const at = Date.parse(tag("pubDate"));
  return {
    id: signalId("funding", company),
    kind: "funding",
    company: company.slice(0, 80),
    title,
    url: /^https:\/\//i.test(link) ? link : "",
    at: Number.isFinite(at) ? at : Date.now(),
    text: source ? `Reported by ${source}` : "",
    ...(amount ? { amount } : {}),
  };
}

// Headlines name where a startup is from; the owner is hunting in the US.
const ABROAD_NEWS = /\b(india|indian|egypt\w*|nigeria\w*|kenya\w*|pakistan\w*|bangladesh\w*|uae|dubai|saudi|israel\w*|uk|british|london|german\w*|berlin|french|paris|europe\w*|spanish|italian|dutch|nordic|swedish|finnish|danish|norwegian|polish|singapore\w*|indonesia\w*|vietnam\w*|malaysia\w*|philippine\w*|australia\w*|japan\w*|korea\w*|chinese|china|brazil\w*|mexic\w*|latam|africa\w*|canad\w*|toronto)\b|\b(Rs\.?|₹|crore|lakh|€|£)/i;
const DESCRIPTOR = /^(?:.*\b(?:startup|start-up|regtech|fintech|healthtech|insurtech|proptech|edtech|legaltech|biotech|medtech|company|firm|platform|unicorn|maker|developer|provider)\s+)/i;

/** "Medical Imaging AI Startup Soombit AI raises ..." -> "Soombit AI". Pure, for tests. */
export function companyIn(title) {
  let c = (/^(.+?)\s+(?:raises?|raised|secures?|lands?|closes?|bags?|nabs?)\b/i.exec(title)?.[1] || "").trim();
  c = c.replace(/^[A-Z][a-z]+['’]s\s+/, ""); // "Egypt's Chipverse"
  if (DESCRIPTOR.test(c)) c = c.replace(DESCRIPTOR, "");
  c = c.replace(PLACE_PREFIX, "").replace(/['’]s$/, "").trim();
  return c;
}

export async function fundingNews() {
  const out = new Map();
  for (const q of FUNDING_QUERIES) {
    const xml = await get(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`, { json: false });
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const s = fundingFromItem(m[1]);
      // The same raise is reported by several outlets: keep the first (they're newest first).
      if (s && !out.has(s.id)) out.set(s.id, s);
    }
  }
  return [...out.values()];
}

// ---------- SEC Form D ----------

const FORM_D_STATES = owner.regionStates;
const TECH_INDUSTRY = /technology|computers|telecommunications|internet/i;

/** The parts of a Form D primary_doc.xml Hunter needs. Pure, for tests. */
export function parseFormD(xml) {
  const one = (t, s = xml) => (new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, "i").exec(s)?.[1] || "").trim();
  const people = [...xml.matchAll(/<relatedPersonInfo>([\s\S]*?)<\/relatedPersonInfo>/gi)].map((m) => {
    const name = [one("firstName", m[1]), one("lastName", m[1])].filter(Boolean).join(" ");
    const roles = [...m[1].matchAll(/<relationship>([^<]+)<\/relationship>/gi)].map((r) => r[1].trim());
    const clarification = one("relationshipClarification", m[1]);
    return { name: titleCase(name), role: [clarification, ...roles].filter(Boolean).join(", ") };
  }).filter((p) => p.name);
  const sold = Number(one("totalAmountSold")) || 0;
  const offered = Number(one("totalOfferingAmount")) || 0;
  return {
    company: titleCase(one("entityName")),
    city: titleCase(one("city")),
    state: one("stateOrCountry"),
    industry: one("industryGroupType"),
    amendment: /<isAmendment>\s*true/i.test(xml) || /<submissionType>\s*D\/A/i.test(xml),
    young: /<withinFiveYears>\s*true/i.test(xml) || Number(one("value", one("yearOfInc"))) >= new Date().getFullYear() - 5,
    pooledFund: /pooled investment fund/i.test(one("industryGroupType")),
    amount: sold || offered,
    people,
  };
}

function titleCase(s) {
  const t = String(s || "").trim();
  // EDGAR shouts names: ACME ROBOTICS INC. Leave mixed-case names alone.
  return t === t.toUpperCase() ? t.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\bLlc\b/g, "LLC") : t;
}

export async function formD(contact, days = 3) {
  if (!contact) throw new Error("off until SEC_CONTACT is set (the SEC wants a contact email from automated tools)");
  const headers = { "user-agent": `Rook personal job research ${contact}` };
  const end = new Date();
  const start = new Date(Date.now() - days * DAY);
  const ymd = (d) => d.toISOString().slice(0, 10);
  const r = await get(`https://efts.sec.gov/LATEST/search-index?forms=D&dateRange=custom&startdt=${ymd(start)}&enddt=${ymd(end)}&locationCodes=${FORM_D_STATES.join(",")}`, { headers });
  const hits = (r.hits?.hits || []).slice(0, 60);
  const out = [];
  for (const h of hits) {
    const src = h._source || {};
    const adsh = src.adsh || String(h._id || "").split(":")[0];
    const cik = Number(String(src.ciks?.[0] || "").replace(/^0+/, ""));
    if (!adsh || !cik) continue;
    // The SEC asks for no more than 10 requests a second.
    await new Promise((res) => setTimeout(res, 150));
    const xml = await get(`https://www.sec.gov/Archives/edgar/data/${cik}/${adsh.replace(/-/g, "")}/primary_doc.xml`, { json: false, headers }).catch(() => "");
    if (!xml) continue;
    const d = parseFormD(xml);
    if (d.amendment || d.pooledFund || !TECH_INDUSTRY.test(d.industry) || !d.young || d.amount < 250_000) continue;
    const filed = Date.parse(src.file_date || "") || Date.now();
    out.push({
      id: signalId("form-d", adsh),
      kind: "form-d",
      company: d.company,
      title: `${d.company} filed a Form D: $${(d.amount / 1e6).toFixed(d.amount < 1e7 ? 1 : 0)}M raised (${d.industry})`,
      url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&type=D`,
      at: filed,
      text: `${[d.city, d.state].filter(Boolean).join(", ")}. People on the filing: ${d.people.map((p) => `${p.name} (${p.role})`).join("; ") || "none listed"}`.slice(0, 600),
      amount: d.amount,
      people: d.people.slice(0, 6),
      location: [d.city, d.state].filter(Boolean).join(", "),
    });
  }
  return out;
}

// ---------- LinkedIn hiring posts (Apify) ----------

const LINKEDIN_ACTOR = "harvestapi~linkedin-post-search";
const LINKEDIN_QUERIES = ['"hiring" "new grad" software engineer', '"we\'re hiring" "founding engineer"', '"hiring" "junior" AI engineer', `"hiring" software engineer startup ${owner.regionCity}`];
const LINKEDIN_PER_QUERY = 8;

/** One actor result into a signal. Field names vary a little between actor versions, hence the fallbacks. Pure, for tests. */
export function linkedinFromItem(x, now = Date.now()) {
  const text = String(x.content || x.text || x.commentary || "").trim();
  const author = x.author || {};
  const url = x.linkedinUrl || x.url || x.postUrl || "";
  if (!text || !/^https:\/\/(www\.)?linkedin\.com\//i.test(url)) return null;
  if (!HIRING.test(text) || !ROLE.test(text) || (SENIOR_ONLY.test(text) && !EARLY.test(text))) return null;
  // The search is worldwide; a role abroad, with no US place or remote in the post, isn't for him.
  const head = text.slice(0, 300);
  if ((ABROAD.test(head) || /île-de-france|united kingdom|hyderabad/i.test(head)) && !NEAR.test(head) && !/\b(us|usa|united states|san francisco|boston|new york|nyc)\b/i.test(head)) return null;
  const at = Number(x.postedAt?.timestamp) || Date.parse(x.postedAt?.date || x.postedAt || x.createdAt || "") || undefined;
  const likes = Number(x.engagement?.likes ?? x.engagement?.reactions ?? x.numLikes ?? x.reactionsCount);
  const company = author.type === "company" ? author.name : x.company?.name || "";
  return {
    id: signalId("linkedin", url.replace(/[?#].*$/, "")),
    kind: "linkedin",
    company: String(company || "").slice(0, 80),
    title: `${author.name || "Someone"}${author.info || author.position || author.headline ? ` (${String(author.info || author.position || author.headline).slice(0, 90)})` : ""}: ${text.split("\n")[0].slice(0, 120)}`,
    url,
    at: at && at <= now + HOUR ? at : now,
    text: text.slice(0, 700),
    ...(Number.isFinite(likes) ? { likes } : {}),
    author: { name: String(author.name || "").slice(0, 80), headline: String(author.info || author.position || author.headline || "").slice(0, 120), url: /^https:\/\//.test(author.linkedinUrl || author.url || "") ? author.linkedinUrl || author.url : "" },
  };
}

export async function linkedinPosts(token, budget) {
  if (!token) throw new Error("off: no APIFY_TOKEN");
  // Leave room in the free credit for Courier's lead research, which shares it.
  if (budget && budget.used >= budget.cap - 1) throw new Error(`paused: Apify credit at $${budget.used.toFixed(2)} of $${budget.cap.toFixed(2)} this month`);
  const res = await fetch(`https://api.apify.com/v2/acts/${LINKEDIN_ACTOR}/run-sync-get-dataset-items?timeout=240`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ searchQueries: LINKEDIN_QUERIES, maxPosts: LINKEDIN_PER_QUERY, postedLimit: "24h", sortBy: "date" }),
    signal: AbortSignal.timeout(300_000),
  });
  if (res.status === 401) throw new Error("Apify rejected the token (APIFY_TOKEN)");
  if (!res.ok) throw new Error(`Apify answered ${res.status}`);
  const items = await res.json();
  return (Array.isArray(items) ? items : []).map((x) => linkedinFromItem(x)).filter(Boolean);
}

// ---------- the store ----------

const file = (dataDir, f) => path.join(dataDir, "jobs", f);
export async function readJson(dataDir, f, fallback) {
  try {
    return JSON.parse(await fs.readFile(file(dataDir, f), "utf8"));
  } catch {
    return fallback;
  }
}
export async function writeJson(dataDir, f, v) {
  await fs.mkdir(path.join(dataDir, "jobs"), { recursive: true });
  const tmp = `${file(dataDir, f)}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(v, null, 1));
  await fs.rename(tmp, file(dataDir, f));
}

// How often each source is worth fetching. LinkedIn costs money; Form D is a day's filings.
const EVERY = { "hn-job": 2 * HOUR, funding: 3 * HOUR, "form-d": 12 * HOUR, linkedin: 10 * HOUR };
const KEEP = 14 * DAY;

/**
 * Fetch whichever sources are due and merge them into signals.json. Returns what was new.
 * Called only by the service, so signals.json has one writer.
 */
export async function refreshSignals(dataDir, { secContact = "", apifyToken = "", apifyBudget, now = Date.now(), force = false } = {}) {
  const db = await readJson(dataDir, "signals.json", { items: {}, sources: {} });
  db.items ||= {};
  db.sources ||= {};
  const fetchers = {
    "hn-job": () => hnJobAds(),
    funding: () => fundingNews(),
    "form-d": () => formD(secContact),
    linkedin: async () => linkedinPosts(apifyToken, apifyBudget ? await apifyBudget().catch(() => undefined) : undefined),
  };
  const added = [];
  for (const [kind, fetcher] of Object.entries(fetchers)) {
    const st = (db.sources[kind] ||= {});
    if (!force && st.at && now - st.at < EVERY[kind]) continue;
    st.at = now;
    try {
      const list = await fetcher();
      st.found = list.length;
      st.error = "";
      let n = 0;
      for (const s of list) {
        if (db.items[s.id] || !(s.at > now - KEEP)) continue;
        db.items[s.id] = { ...s, seenAt: now };
        added.push(db.items[s.id]);
        n++;
      }
      st.added = n;
      st.total = (st.total || 0) + n;
    } catch (err) {
      st.error = String(err.message || err).slice(0, 200);
    }
  }
  for (const [id, s] of Object.entries(db.items)) if (now - (s.seenAt || s.at || 0) > KEEP) delete db.items[id];
  await writeJson(dataDir, "signals.json", db);
  return added;
}
