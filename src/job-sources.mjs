// Job sources and triage for Hunter's scan (src/jobs-mcp.mjs), kept apart so they can be tested.
//
// Sources beyond the new-grad list and the Greenhouse/Lever/Ashby boards:
//   - Workday: most large employers (banks, pharma, insurance) post there. Every Workday
//     careers site has a public JSON search behind it (/wday/cxs/<tenant>/<site>/jobs).
//   - SmartRecruiters: a public postings API per company.
//   - Hacker News "Who is hiring?": a monthly thread of mostly small startups that never reach the
//     big lists, through the free Algolia HN API.
// Triage drops what the owner can't take (a PhD, a security clearance, 3+ years) in code, before Hunter
// spends a run reading it.

import { CLASS_OF, NEAR } from "./owner-patterns.mjs";

const UA = "Rook job scout (personal use)";
const DAY = 86_400_000;

export function htmlText(html, n = 8000) {
  return (html || "")
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<(br|\/p|p|\/li|\/h\d|\/div)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x27;|&#39;|&rsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;|&#x22;/g, '"').replace(/&#x2F;/g, "/")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim().slice(0, n);
}

async function getJson(url, { method = "GET", body, timeout = 30_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { "user-agent": UA, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---------- triage ----------

/** The fewest years of experience a description asks for, or null when it doesn't say. */
export function experienceYears(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  let min = null;
  // "3+ years", "3 or more years", "at least 3 years", "3-5 years", "minimum of 3 years", "three years"
  const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, ten: 10 };
  const re = /\b(?:at least |minimum (?:of )?|min\.? )?(\d{1,2}|one|two|three|four|five|six|seven|eight|ten)\s*(?:\+|plus|or more)?\s*(?:-|–|to)?\s*(?:\d{1,2}\s*)?\+?\s*years?(?:'|’)?\s+(?:of\s+)?(?:[a-z/-]+\s+){0,4}?(?:experience|exp\b|industry|professional|work)/gi;
  for (const m of t.matchAll(re)) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : words[m[1].toLowerCase()];
    if (n !== undefined && n < 20) min = min === null ? n : Math.min(min, n);
  }
  return min;
}

const PHD = /\b(ph\.?\s?d|doctoral|doctorate|postdoc(toral)?)\b/i;
const CLEARANCE = /\b(ts\/sci|top secret|secret clearance|(active|current|existing) (security |dod |government )?clearance|clearance (is )?required|polygraph|must (hold|have|possess) (an? )?(active )?(security )?clearance)\b/i;

/**
 * Why the owner can't take this one, or null if he might. He has a BS, no clearance, and his
 * professional years aren't software years, so "3+ years" rules a role out.
 */
export function triage({ title = "", notes = "", description = "" }) {
  if (PHD.test(title)) return "wants a PhD";
  // Simplify's degree list: when it has no Bachelor's, the role needs more than he'll have.
  const degrees = /\b(Bachelor's|Master's|PhD)\b/g;
  const listed = [...String(notes).matchAll(degrees)].map((m) => m[1]);
  if (listed.length && !listed.includes("Bachelor's")) return `wants a ${listed.includes("Master's") ? "Master's" : "PhD"}`;
  if (CLEARANCE.test(title) || CLEARANCE.test(description)) return "needs a security clearance";
  const years = experienceYears(description);
  if (years !== null && years >= 3) return `asks for ${years}+ years`;
  return null;
}

// ---------- Workday ----------

/** "workday https://initech.wd5.myworkdayjobs.com/initech_careers" (a locale like /en-US/ is fine). */
export function parseWorkday(url) {
  try {
    const u = new URL(url);
    const host = /^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/i.exec(u.hostname);
    const site = u.pathname.split("/").filter(Boolean).filter((s) => !/^[a-z]{2}-[A-Z]{2}$/.test(s))[0];
    return host && site ? { host: u.hostname.toLowerCase(), tenant: host[1].toLowerCase(), site } : null;
  } catch {
    return null;
  }
}

/** Workday shows dates as "Posted Today", "Posted 3 Days Ago", "Posted 30+ Days Ago". */
export function workdayPosted(text, now = Date.now()) {
  const t = String(text || "").toLowerCase();
  if (t.includes("today")) return now;
  if (t.includes("yesterday")) return now - DAY;
  const n = Number(/(\d+)\+?\s*days?/.exec(t)?.[1]);
  return Number.isFinite(n) ? now - n * DAY : undefined;
}

// A board can have thousands of jobs, ranked by relevance, 20 at a time. These searches reach the
// early-career and AI/automation ones without paging through everything.
const WORKDAY_SEARCHES = ["new grad", "graduate", "early career", "entry level", "associate software engineer", "software engineer", "machine learning", "AI engineer", "automation engineer", "developer"];

export async function workdayPostings(board, company) {
  const { host, tenant, site } = board;
  const api = `https://${host}/wday/cxs/${tenant}/${site}`;
  const seen = new Map();
  for (const searchText of WORKDAY_SEARCHES) {
    const r = await getJson(`${api}/jobs`, { method: "POST", body: { appliedFacets: {}, limit: 20, offset: 0, searchText } });
    for (const j of r.jobPostings || []) {
      if (!j.externalPath || seen.has(j.externalPath)) continue;
      seen.set(j.externalPath, {
        company,
        title: j.title,
        locations: j.locationsText ? [j.locationsText] : [],
        url: `https://${host}/en-US/${site}${j.externalPath}`,
        posted: workdayPosted(j.postedOn),
        source: `workday:${tenant}`,
      });
    }
  }
  return [...seen.values()];
}

/** The text of one Workday posting, from its public JSON. */
export async function workdayText(url) {
  const b = parseWorkday(url);
  const path = new URL(url).pathname.replace(/^\/[a-z]{2}-[A-Z]{2}/, "").replace(`/${b.site}`, "");
  const r = await getJson(`https://${b.host}/wday/cxs/${b.tenant}/${b.site}${path}`);
  const info = r.jobPostingInfo || {};
  return [info.title, info.location, htmlText(info.jobDescription, 12_000)].filter(Boolean).join("\n\n");
}

// ---------- SmartRecruiters ----------

const SR_LEVELS = new Set(["entry_level", "associate", "not_applicable"]);

export async function smartPostings(companyId) {
  const out = [];
  for (let offset = 0; offset < 400; offset += 100) {
    const r = await getJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(companyId)}/postings?limit=100&offset=${offset}`);
    for (const j of r.content || []) {
      const level = j.experienceLevel?.id;
      if (level && !SR_LEVELS.has(level)) continue; // mid_senior_level, director, executive, internship
      const loc = j.location || {};
      out.push({
        company: j.company?.name || companyId,
        title: j.name,
        locations: [[loc.city, loc.region, loc.country?.toUpperCase()].filter(Boolean).join(", ")].filter(Boolean),
        url: `https://jobs.smartrecruiters.com/${companyId}/${j.id}`,
        posted: Date.parse(j.releasedDate),
        source: `smartrecruiters:${companyId}`,
        notes: [loc.remote ? "remote" : "", level === "entry_level" ? "entry level" : ""].filter(Boolean).join(", "),
      });
    }
    if ((r.content || []).length < 100) break;
  }
  return out;
}

export async function smartText(url) {
  const m = /^\/([^/]+)\/(\d+)/.exec(new URL(url).pathname);
  const r = await getJson(`https://api.smartrecruiters.com/v1/companies/${m[1]}/postings/${m[2]}`);
  const s = r.jobAd?.sections || {};
  return [s.jobDescription, s.qualifications, s.additionalInformation].map((x) => htmlText(x?.text, 6000)).filter(Boolean).join("\n\n");
}

// ---------- Hacker News "Who is hiring?" ----------

const HN_EARLY = new RegExp(String.raw`\b(new[ -]?grads?|recent grad(uate)?s?|junior|entry[- ]level|early[- ]career|0\s*[-–+]\s*2\s*years|no experience (is )?required|graduating|${CLASS_OF})\b`, "i");
const HN_PLACE = NEAR;
const HN_ROLE = /\b(engineer|developer|swe|software|machine learning|ml|ai|automation|full[- ]?stack|backend|front[- ]?end)\b/i;
const HN_NOT_US = /\bremote\s*\(?\s*(eu|europe|uk|emea|apac|canada|latam|india)(?!\s*(\/|,|or|and)\s*(us|usa))\b|\b(eu|europe|uk)[- ]only\b/i;

/** Posts from one month's thread that could fit: early career, engineering, and the owner's region or remote. */
export function hnFromThread(item) {
  const out = [];
  for (const c of item.children || []) {
    if (!c.text || c.author === "whoishiring") continue;
    const text = htmlText(c.text, 6000);
    const first = text.split("\n")[0] || "";
    if (!HN_EARLY.test(text) || !HN_PLACE.test(text) || !HN_ROLE.test(text) || HN_NOT_US.test(text)) continue;
    // The header line is "Company | Role | Place | ...". Some posts run straight on into prose, so long parts aren't fields.
    const parts = first.split("|").map((s) => s.trim()).filter((s) => s && s.length <= 80);
    const company = (parts[0] || "HN startup").replace(/\(.*?\)/g, "").trim().slice(0, 80) || "HN startup";
    const role = parts.slice(1).find((p) => HN_ROLE.test(p) && !HN_PLACE.test(p));
    const places = parts.filter((p) => HN_PLACE.test(p)).slice(0, 3);
    out.push({
      company,
      title: (role?.replace(/\(.*?\)/g, "").trim() || "Software Engineer (see post)").slice(0, 120),
      locations: places.length ? places : ["see post"],
      url: `https://news.ycombinator.com/item?id=${c.id}`,
      posted: (c.created_at_i || 0) * 1000 || Date.parse(c.created_at),
      source: "hn",
      notes: /remote/i.test(first) ? "remote" : "",
    });
  }
  return out;
}

export async function hnLatestThread() {
  const s = await getJson("https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=10");
  const story = (s.hits || []).find((h) => /who is hiring/i.test(h.title || ""));
  if (!story) throw new Error("no Who is hiring thread found");
  return getJson(`https://hn.algolia.com/api/v1/items/${story.objectID}`, { timeout: 60_000 });
}

export async function hnText(url) {
  const id = new URL(url).searchParams.get("id");
  const r = await getJson(`https://hn.algolia.com/api/v1/items/${encodeURIComponent(id)}`);
  return htmlText(r.text, 8000);
}
