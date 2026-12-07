// Hunter's outreach: instead of being applicant #400 on a form, the owner emails two or three real
// people at a company that's hiring (founders at a startup, the hiring manager or an engineer at a
// bigger one), in a few short lines, early.
//
// Who writes what (one writer per file, because the jobs MCP server and the service are separate
// processes):
//   outreach.json          targets, people, and the emails filed for them. The jobs MCP server.
//   outreach-mail.json     replies and bounces found in the job inbox. The service (outreach-watch.ts).
//   outreach-owner.json    the owner passing on a target from the dashboard. The service (web.ts).
//   ../email-requests/*    each email's Send / Don't send state. rook-mcp/jobs-mcp create, email-approval.ts updates.
// Nothing here sends mail. An email goes out only when the owner taps Send (src/email-approval.ts).
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { emailsIn, isGeneric, mxOk, safeFetch } from "./leads.mjs";
import { readJson, writeJson } from "./job-signals.mjs";

const DAY = 86_400_000;
export const BUMP_AFTER_DAYS = 4;
export const PEOPLE_PER_COMPANY = 3;
export const MAX_BODY = 1200;
export const STATUSES = ["researching", "ready", "contacted", "replied", "interviewing", "passed", "dead"];

export const targetId = (key) => crypto.createHash("sha1").update(`target:${String(key).toLowerCase().trim()}`).digest("hex").slice(0, 6);

export function domainOf(s) {
  const raw = String(s || "").trim().toLowerCase();
  if (!raw) return "";
  try {
    return new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** founder / engineer / recruiter / other, for the reply-rate stats and the right pitch. */
export function personKind(role = "") {
  if (/\b(founder|co-?founder|ceo|cto|chief|president|owner|partner)\b/i.test(role)) return "founder";
  if (/\b(recruit\w*|talent|people ops|people partner|hr|human resources)\b/i.test(role)) return "recruiter";
  if (/\b(engineer\w*|developer|swe|ml|machine learning|head of eng\w*|vp eng\w*|tech lead|architect|scientist|staff)\b/i.test(role)) return "engineer";
  return "other";
}

// ---------- email addresses ----------

const ascii = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z\s'-]/g, " ").replace(/['-]/g, "");

export function nameParts(name) {
  const words = ascii(name).split(/\s+/).filter((w) => w && !/^(dr|mr|ms|mrs|jr|sr|ii|iii|phd|md)$/.test(w));
  return { first: words[0] || "", last: words.length > 1 ? words[words.length - 1] : "" };
}

// The usual company formats, most common first for a startup (founders are very often first@).
export const PATTERNS = {
  first: ({ first }) => first,
  "first.last": ({ first, last }) => last && `${first}.${last}`,
  firstlast: ({ first, last }) => last && `${first}${last}`,
  flast: ({ first, last }) => last && `${first[0]}${last}`,
  "f.last": ({ first, last }) => last && `${first[0]}.${last}`,
  first_last: ({ first, last }) => last && `${first}_${last}`,
  firstl: ({ first, last }) => last && `${first}${last[0]}`,
  last: ({ last }) => last,
};

/** Which format an address follows for that person's name, if any. Pure, for tests. */
export function patternOf(email, name) {
  const local = String(email).split("@")[0].toLowerCase();
  const p = nameParts(name);
  if (!p.first) return undefined;
  return Object.keys(PATTERNS).find((k) => PATTERNS[k](p) && PATTERNS[k](p) === local);
}

/** An address whose local part looks like a person (two name-ish parts) suggests the company's format. */
function shapeOf(local) {
  if (/^[a-z]+\.[a-z]+$/.test(local)) return "first.last";
  if (/^[a-z]+_[a-z]+$/.test(local)) return "first_last";
  return undefined;
}

/**
 * Ranked guesses for one person. `known` are real addresses at the domain with the person they
 * belong to ("jane.doe@acme.com Jane Doe"), from a page, a commit, a press release: one of those
 * settles the company's format. Pure, for tests.
 */
export function candidates({ name, domain, known = [], seen = [] }) {
  const p = nameParts(name);
  if (!p.first || !domain) return [];
  const out = new Map();
  const add = (email, confidence, why) => {
    if (!email || out.has(email)) return;
    out.set(email, { email, confidence, why });
  };
  // Already on a page, under his own name: as good as it gets without a reply.
  for (const e of seen) if (e.endsWith(`@${domain}`) && patternOf(e, name)) add(e, "found", "published on the company's site");
  let format;
  for (const k of known) {
    const m = /^\s*([^\s@<>]+@[^\s@<>]+)\s*(.*)$/.exec(String(k));
    if (!m || !m[1].toLowerCase().endsWith(`@${domain}`)) continue;
    const f = m[2] ? patternOf(m[1], m[2]) : undefined;
    if (f) {
      format = f;
      break;
    }
  }
  if (!format) format = seen.map((e) => e.split("@")[0]).map(shapeOf).find(Boolean);
  if (format && PATTERNS[format](p)) add(`${PATTERNS[format](p)}@${domain}`, "pattern", `the company's format (${format}), from a real address there`);
  for (const k of Object.keys(PATTERNS)) {
    const local = PATTERNS[k](p);
    if (local) add(`${local}@${domain}`, "guess", `a common format (${k}); unconfirmed`);
  }
  return [...out.values()].slice(0, 5);
}

const PAGES = ["", "about", "team", "about-us", "company", "contact", "careers", "jobs", "press"];

/**
 * Only these get cold email: the address was read off a real page under the person's own name,
 * or Hunter.io verified it. A format guess, even from a real colleague's address, bounces too
 * often and hurts how the job Gmail lands.
 */
export const SENDABLE = ["found", "verified"];

// Addresses find_email confirmed itself. The model can't vouch for an address: only this file can.
const PROOF = "email-proof.json";
export const readProof = (dataDir) => readJson(dataDir, PROOF, {});
export async function saveProof(dataDir, list) {
  const db = await readProof(dataDir);
  for (const c of list) if (SENDABLE.includes(c.confidence)) db[c.email] = { confidence: c.confidence, why: c.why, at: Date.now() };
  await writeJson(dataDir, PROOF, db);
}

/**
 * Crawl a company's own site, plus any other pages that show the person's address (a GitHub
 * commit, a press release, a talk page), for real addresses, then rank formats for this person.
 * Hunter.io too, when a key is set.
 */
export async function findEmails({ name, domain, known = [], urls = [] }, { hunterKey = "" } = {}) {
  const d = domainOf(domain);
  if (!d) throw new Error("Give the company's domain, like acme.ai.");
  const mx = await mxOk(d);
  const seen = new Set();
  const where = new Map();
  const pages = [];
  const read = async (url, label) => {
    try {
      const res = await safeFetch(url);
      if (!res.ok) return;
      pages.push(label);
      for (const e of emailsIn(res.text)) if (e.endsWith(`@${d}`)) {
        seen.add(e);
        if (!where.has(e)) where.set(e, label);
      }
    } catch {
      // A missing page or a site that blocks bots: the others still count.
    }
  };
  for (const p of PAGES) await read(`https://${d}/${p}`, `/${p}`);
  for (const u of urls.slice(0, 5)) {
    try {
      const url = new URL(String(u));
      if (/^https?:$/.test(url.protocol)) await read(url.href, url.href);
    } catch {
      // Not a URL: skip it.
    }
  }
  const list = candidates({ name, domain: d, known, seen: [...seen] });
  for (const c of list) if (c.confidence === "found" && where.get(c.email)?.startsWith("http")) c.why = `on ${where.get(c.email)}`;
  let hunter;
  if (hunterKey) {
    const p = nameParts(name);
    try {
      const r = await fetch(`https://api.hunter.io/v2/email-finder?domain=${encodeURIComponent(d)}&first_name=${encodeURIComponent(p.first)}&last_name=${encodeURIComponent(p.last)}&api_key=${encodeURIComponent(hunterKey)}`, { signal: AbortSignal.timeout(20_000) });
      const j = await r.json();
      if (j.data?.email) {
        hunter = { email: j.data.email.toLowerCase(), score: j.data.score, valid: j.data.verification?.status === "valid" };
        const i = list.findIndex((c) => c.email === hunter.email);
        const had = i >= 0 ? list.splice(i, 1)[0] : undefined;
        const onPage = had?.confidence === "found" ? had : undefined;
        // A high score is still Hunter.io's guess; only its mail-server check counts as verified.
        list.unshift(onPage || { email: hunter.email, confidence: hunter.valid ? "verified" : "pattern", why: `Hunter.io, ${hunter.score}% sure${hunter.valid ? ", mail server confirmed it" : ", not confirmed"}` });
      }
    } catch {
      // A paid lookup failing shouldn't lose the free guesses.
    }
  }
  return { domain: d, mx, pagesRead: pages, onSite: [...seen].slice(0, 12), generic: [...seen].filter(isGeneric), candidates: list };
}

// ---------- the sign-off ----------

const OWNER_NAME = (process.env.OWNER_NAME || "Your Name").trim();
export const SIGNATURE = `Best,\n${OWNER_NAME}`;

/**
 * Every outreach email ends the same way, whatever the model wrote: any sign-off it added
 * ("The owner", "Thanks, Sam", "- Your Name") comes off and the owner's own goes on. Pure, for tests.
 */
export function signOff(body) {
  let b = String(body ?? "").replace(/\r\n/g, "\n").trimEnd();
  const NAME = `(?:${[OWNER_NAME, OWNER_NAME.split(/\s+/)[0]].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
  const CLOSE = String.raw`(?:best|best regards|regards|kind regards|thanks|thank you|thanks again|cheers|talk soon|all the best)`;
  b = b.replace(new RegExp(String.raw`\n+(?:${CLOSE}[,!.]?\s*(?:\n+|\s+))?[-—–\s]*${NAME}[.!]?$`, "i"), "");
  b = b.replace(new RegExp(String.raw`\n+${CLOSE}[,!.]?$`, "i"), "");
  return `${b.trimEnd()}\n\n${SIGNATURE}`;
}

// ---------- the outreach view ----------

const reqFile = (dataDir, id) => path.join(dataDir, "email-requests", `${id}.json`);
async function requestOf(dataDir, id) {
  if (!/^[\w-]+$/.test(String(id || ""))) return undefined;
  return JSON.parse(await fs.readFile(reqFile(dataDir, id), "utf8").catch(() => "null")) ?? undefined;
}

export const readTargets = (dataDir) => readJson(dataDir, "outreach.json", {});
export const writeTargets = (dataDir, db) => writeJson(dataDir, "outreach.json", db);

/**
 * Every target with each email's real state merged in: waiting on the owner, sent, turned down,
 * replied, bounced. Shared by the jobs tools, the service's checks and the dashboard.
 */
export async function outreachView(dataDir, now = Date.now()) {
  const db = await readTargets(dataDir);
  const mail = await readJson(dataDir, "outreach-mail.json", { replies: {}, bounces: {} });
  const owner = await readJson(dataDir, "outreach-owner.json", { passed: {} });
  const targets = [];
  for (const [id, t] of Object.entries(db)) {
    const emails = [];
    for (const e of t.emails || []) {
      const r = await requestOf(dataDir, e.request);
      const to = String(e.to).toLowerCase();
      const sentAt = r?.status === "sent" ? r.sentAt || r.at : undefined;
      const reply = mail.replies?.[to];
      const bounce = mail.bounces?.[to];
      const status = !r ? "gone" : r.status === "new" || r.status === "asked" ? "waiting" : r.status === "sent" ? (reply && reply.at >= (sentAt || 0) ? "replied" : bounce && bounce.at >= (sentAt || 0) ? "bounced" : "sent") : r.status;
      emails.push({
        ...e, to, status, sentAt, reply: status === "replied" ? reply : undefined, messageId: r?.sentMessageId,
        // What would go out now (the owner may have edited it), for the dashboard to show and edit.
        subject: r?.subject ?? e.subject, body: r?.body, brief: r?.brief, edited: Boolean(r?.draft),
      });
    }
    const passed = owner.passed?.[id];
    const replied = emails.some((e) => e.status === "replied");
    let status = passed ? "passed" : t.status || "researching";
    if (!passed && replied && ["researching", "ready", "contacted"].includes(status)) status = "replied";
    else if (!passed && emails.some((e) => e.status === "sent") && ["researching", "ready"].includes(status)) status = "contacted";
    targets.push({ id, ...t, status, emails, passedByOwner: Boolean(passed) });
  }
  targets.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { targets, now };
}

/** Emails filed today (any outcome but turned down), toward the daily cap. */
export function filedToday(targets, now = Date.now(), tz = process.env.TZ) {
  const day = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: tz || undefined });
  const today = day(now);
  return targets.flatMap((t) => t.emails).filter((e) => !e.followupOf && !e.inReplyTo && e.status !== "dropped" && day(e.at) === today).length;
}

/** Cold emails that went out a while ago with no answer and no bump yet. */
export function bumpsDue(targets, now = Date.now()) {
  const out = [];
  for (const t of targets) {
    if (["passed", "dead", "replied", "interviewing"].includes(t.status)) continue;
    for (const e of t.emails) {
      if (e.followupOf || e.inReplyTo || e.status !== "sent" || !e.sentAt) continue;
      if (now - e.sentAt < BUMP_AFTER_DAYS * DAY) continue;
      if (t.emails.some((f) => f.followupOf === e.request && f.status !== "dropped")) continue;
      out.push({ target: t, email: e, days: Math.floor((now - e.sentAt) / DAY) });
    }
  }
  return out;
}

/**
 * Whether this email may be filed. Pure, for tests. The rules keep it personal: a handful of
 * people per company, one cold email each, one bump after a few quiet days, a daily cap, short.
 */
export function checkSend({ targets, target, to, followupOf, inReplyTo, body, subject, cap, proof, now = Date.now(), tz }) {
  const addr = String(to || "").toLowerCase().trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/.test(addr)) return `"${to}" isn't an email address.`;
  if (!String(subject || "").trim()) return "It needs a subject.";
  if (String(subject).length > 90) return "Keep the subject under 90 characters.";
  if (!String(body || "").trim()) return "It needs a body.";
  if (String(body).length > MAX_BODY) return `That's ${String(body).length} characters. Keep it to five or six short lines (under ${MAX_BODY}): short is the whole point.`;
  if (target.status === "passed" || target.status === "dead") return `${target.company} is ${target.status}. Don't email them.`;
  const everyone = targets.flatMap((t) => t.emails);
  if (inReplyTo) {
    const theyWrote = target.emails.some((e) => e.to === addr && e.status === "replied");
    return theyWrote ? null : `${addr} hasn't replied, so this isn't a reply. File a cold email (no in_reply_to) instead.`;
  }
  if (followupOf) {
    const orig = target.emails.find((e) => e.request === followupOf);
    if (!orig) return `No email ${followupOf} on ${target.company}.`;
    if (orig.to !== addr) return `The bump goes to the same person: ${orig.to}.`;
    if (orig.status !== "sent") return `The first email is ${orig.status}, so there's nothing to bump.`;
    if (now - (orig.sentAt || now) < BUMP_AFTER_DAYS * DAY) return `Wait until ${BUMP_AFTER_DAYS} days after the first one before a bump.`;
    if (target.emails.some((e) => e.followupOf === followupOf && e.status !== "dropped")) return "He already has one bump for that email. One is enough.";
    return null;
  }
  if (!SENDABLE.includes(proof)) return `${addr} isn't confirmed, so it can't get a cold email. Only addresses find_email read off a real page under this person's name (or Hunter.io verified) go out. Find a page that shows it (their GitHub commits, a press release, a talk or podcast page, their own site) and pass it to find_email as urls, or email someone at ${target.company} whose address is confirmed.`;
  const before = everyone.find((e) => e.to === addr && e.status !== "dropped" && e.status !== "expired");
  if (before) return `${addr} already has an email (${before.status}). One cold email per person; bump it later with followup_of.`;
  const people = new Set(target.emails.filter((e) => !e.followupOf && !e.inReplyTo && !["dropped", "expired", "bounced", "failed"].includes(e.status)).map((e) => e.to));
  if (people.size >= PEOPLE_PER_COMPANY) return `${target.company} already has ${PEOPLE_PER_COMPANY} people emailed. That's the limit.`;
  const sentToday = filedToday(targets, now, tz);
  if (sentToday >= cap) return `${sentToday} cold emails filed today, the daily cap (${cap}). Keep the rest for tomorrow.`;
  return null;
}

/** Reply rates: by where the lead came from and by who got the email. What Hunter leans on. */
export function outreachStats(targets) {
  const by = (key) => {
    const rows = {};
    for (const t of targets) {
      for (const e of t.emails) {
        if (e.followupOf || e.inReplyTo || !["sent", "replied", "bounced"].includes(e.status)) continue;
        const k = key(t, e);
        const r = (rows[k] ||= { key: k, sent: 0, replied: 0 });
        r.sent++;
        if (e.status === "replied" || t.emails.some((f) => f.to === e.to && f.status === "replied")) r.replied++;
      }
    }
    return Object.values(rows).map((r) => ({ ...r, rate: r.sent ? Math.round((100 * r.replied) / r.sent) : 0 })).sort((a, b) => b.sent - a.sent);
  };
  const cold = targets.flatMap((t) => t.emails).filter((e) => !e.followupOf && !e.inReplyTo && ["sent", "replied", "bounced"].includes(e.status));
  return {
    sent: cold.length,
    replied: cold.filter((e) => e.status === "replied").length,
    bounced: cold.filter((e) => e.status === "bounced").length,
    bySource: by((t) => t.source?.kind || "other"),
    byPerson: by((t, e) => personKind((t.people || []).find((p) => p.email === e.to)?.role || e.role || "")),
  };
}
