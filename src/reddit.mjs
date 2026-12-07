// Virgil's Reddit: finding threads where the product would genuinely help, and the rules every reply
// has to pass before it can go out.
//
// Who writes what (one writer per file, because the reddit MCP server and the service are separate
// processes):
//   reddit/threads.json      threads the watcher found. The service (reddit-watch.ts).
//   reddit/handled.json      threads Virgil skipped, with why. The reddit MCP server.
//   reddit/subs.json         what Virgil learned of each sub's rules. The reddit MCP server.
//   reddit/replies/<id>.json one reply each. The MCP server creates it; the service (reddit-approval.ts) updates it.
//
// Nothing here posts. A reply goes out only when the owner taps Post, and the service checks it again first.
// The rule that matters most is in checkReply: any reply that names the product says it's ours.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { owner } from "./owner.mjs";
import { wordsRe } from "./owner-patterns.mjs";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

// The product, where to look for it and what its people say live in src/owner.mjs.
export const DEFAULT_SUBS = owner.product.subs;
export const DEFAULT_TERMS = owner.product.terms;

/** Threads older than this are a reply nobody reads, and look like someone digging for places to post. */
export const MAX_THREAD_AGE_H = 48;
/** At most this many replies name the product in one sub in a week. */
export const MENTION_GAP_DAYS = 7;
/** Of the last ten replies posted, at most this many name the product: Virgil is mostly just a good player who helps. */
export const MAX_MENTIONS_IN_TEN = 3;
export const MAX_REPLY = 2500;
export const EXPIRES_H = 36;

export const subsFromEnv = (v = process.env.VIRGIL_SUBS) =>
  [...new Set((v ? v.split(",") : DEFAULT_SUBS).map((s) => s.trim().replace(/^\/?r\//i, "")).filter((s) => /^\w{2,21}$/.test(s)).map((s) => s.toLowerCase()))];
export const termsFromEnv = (v = process.env.VIRGIL_TERMS) => (v ? v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : DEFAULT_TERMS);
export const dailyCap = () => Math.max(0, Number(process.env.VIRGIL_DAILY_CAP ?? 5));
export const productUrl = () => owner.product.url;

// ---------- storage ----------

export const redditDir = (dataDir) => path.join(dataDir, "reddit");
export async function readJson(dataDir, f, fallback) {
  try {
    return JSON.parse(await fs.readFile(path.join(redditDir(dataDir), f), "utf8"));
  } catch {
    return fallback;
  }
}
export async function writeJson(dataDir, f, v) {
  const file = path.join(redditDir(dataDir), f);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(v, null, 1));
  await fs.rename(tmp, file);
}
export const replyId = () => crypto.randomBytes(4).toString("hex");
export async function loadReply(dataDir, id) {
  if (!/^[0-9a-f]{8}$/.test(String(id))) return undefined;
  return (await readJson(dataDir, `replies/${id}.json`, null)) ?? undefined;
}
export const saveReply = (dataDir, r) => writeJson(dataDir, `replies/${r.id}.json`, r);
export async function allReplies(dataDir) {
  const names = (await fs.readdir(path.join(redditDir(dataDir), "replies")).catch(() => [])).filter((n) => /^[0-9a-f]{8}\.json$/.test(n));
  return (await Promise.all(names.map((n) => loadReply(dataDir, n.slice(0, 8))))).filter(Boolean).sort((a, b) => a.at - b.at);
}
export const isWaiting = (r, now = Date.now()) => (r.status === "new" || r.status === "asked") && now - r.at <= EXPIRES_H * HOUR;

// ---------- matching ----------

/** Which of the terms a post hits, on word boundaries so "leak" doesn't match "bleak". */
export function termsIn(text, terms = DEFAULT_TERMS) {
  const t = ` ${String(text || "").toLowerCase().replace(/[^a-z0-9'+-]+/g, " ")} `;
  return terms.filter((term) => t.includes(` ${term.replace(/[^a-z0-9'+-]+/g, " ").trim()} `));
}

/** A listing child from /new, as the little we keep. Undefined for anything we'd never reply to. */
export function threadFromPost(p, now = Date.now()) {
  if (!p?.id || !p.subreddit) return undefined;
  if (p.over_18 || p.locked || p.archived || p.removed_by_category || p.stickied) return undefined;
  if (p.author === "[deleted]" || p.selftext === "[removed]") return undefined;
  const at = Math.round(Number(p.created_utc) * 1000);
  if (!at || now - at > MAX_THREAD_AGE_H * HOUR) return undefined;
  return {
    id: String(p.id),
    sub: String(p.subreddit).toLowerCase(),
    title: String(p.title || "").slice(0, 300),
    body: String(p.selftext || "").slice(0, 1500),
    author: String(p.author || ""),
    url: `https://www.reddit.com${p.permalink || `/comments/${p.id}`}`,
    at,
    comments: Number(p.num_comments) || 0,
    score: Number(p.score) || 0,
  };
}

// ---------- the gates ----------

const MENTION = wordsRe([owner.product.name]);
// Saying it's ours, in the plain words a person uses. "My app", "our app", "I built", "we made"...
const DISCLOSED = /\b(our|ours|we|i|i've|i'm)\b[^.!?\n]{0,40}\b(built|build|made|make|making|building|run|working on|work on|app|trainer|site)\b|\b(my|our)\s+(own\s+)?(app|trainer|site|project|thing)\b/i;
const LINK = /\bhttps?:\/\/[^\s)\]]+|\b(?:www\.)?[a-z0-9-]+\.(?:com|app|io|ai|gg|net|org|co|dev|xyz|vercel\.app)\b(?:\/[^\s)\]]*)?/gi;

export const mentionsProduct = (text) => MENTION.test(String(text || ""));
export const discloses = (text) => DISCLOSED.test(String(text || ""));

/**
 * Every reason this reply can't go out, or [] when it can. Run when Virgil files it and again the
 * moment the owner taps Post, because a week's mentions or the day's cap may have moved in between.
 * `others` is every other reply on record (any status); `sub` is what Virgil noted of the sub's rules.
 */
export function checkReply(r, others, { now = Date.now(), cap = dailyCap(), sub = undefined, url = productUrl(), posting = false } = {}) {
  const problems = [];
  const text = String(r.text || "").trim();
  if (!text) problems.push("It's empty.");
  if (text.length > MAX_REPLY) problems.push(`It's ${text.length} characters; keep it under ${MAX_REPLY}. Short replies read as a person.`);
  const age = now - Number(r.threadAt || 0);
  const maxAge = (posting ? MAX_THREAD_AGE_H + EXPIRES_H : MAX_THREAD_AGE_H) * HOUR;
  if (!r.threadAt || age > maxAge) problems.push(`The thread is over ${Math.round(maxAge / HOUR)} hours old. A late reply in an old thread reads as digging for places to post.`);
  const live = others.filter((o) => o.id !== r.id && !["dropped", "expired", "failed"].includes(o.status));
  if (live.some((o) => o.threadId === r.threadId)) problems.push("There's already a reply for this thread. One per thread, ever.");
  const mentions = mentionsProduct(text);
  const host = (() => {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  })();
  const links = text.match(LINK) || [];
  const foreign = links.filter((l) => !host || !l.toLowerCase().includes(host));
  if (foreign.length) problems.push(`No links except the product's: ${foreign.slice(0, 3).join(", ")}. Links from a young account get it filtered as spam.`);
  if (links.length && !mentions) problems.push("A link to the product needs the reply to say what it is and that it's ours.");
  if (mentions) {
    if (!discloses(text)) problems.push(`It names the product without saying it's ours. Say so in plain words ("I built", "our app", "we made").`);
    if (sub?.promo === "no") problems.push(`r/${r.sub}'s rules don't allow self-promotion, so no the product here. Help without naming it, or skip.`);
    const week = live.filter((o) => o.sub === r.sub && o.mentions && now - (o.postedAt || o.at) < MENTION_GAP_DAYS * DAY);
    if (week.length) problems.push(`The product was already named in r/${r.sub} this week. Help without naming it, or skip.`);
    const lastTen = live.filter((o) => o.status === "posted").sort((a, b) => (b.postedAt || 0) - (a.postedAt || 0)).slice(0, 10);
    if (lastTen.filter((o) => o.mentions).length >= MAX_MENTIONS_IN_TEN) problems.push(`${MAX_MENTIONS_IN_TEN} of the last ten replies already named the product. Earn a few more first.`);
  }
  const today = live.filter((o) => (posting ? o.status === "posted" && now - (o.postedAt || 0) < DAY : now - o.at < DAY));
  if (today.length >= cap) problems.push(`${cap} replies in the last 24 hours is the cap. A new account that posts more gets flagged.`);
  return problems;
}

// ---------- the Reddit API ----------

const userAgent = () => process.env.REDDIT_USER_AGENT || `keepos:virgil:1.0 (by /u/${process.env.REDDIT_USERNAME || "keepos"})`;
export const canPost = () => Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET && process.env.REDDIT_USERNAME && process.env.REDDIT_PASSWORD);
/** Reddit answers 403/429 to anything without an app key now (checked 2026-11-22), so reading needs one too. */
export const canRead = () => Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET);
const hasApp = canRead;

const tokens = {};
async function token(kind) {
  const t = tokens[kind];
  if (t && t.until > Date.now() + 60_000) return t.value;
  const body = kind === "user"
    ? new URLSearchParams({ grant_type: "password", username: process.env.REDDIT_USERNAME || "", password: process.env.REDDIT_PASSWORD || "" })
    : new URLSearchParams({ grant_type: "client_credentials" });
  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`).toString("base64")}`, "User-Agent": userAgent(), "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const j = await res.json().catch(() => ({}));
  // Never echo the response: on a bad login it can carry the username.
  if (!res.ok || !j.access_token) throw new Error(`Reddit login failed (${res.status}${j.error ? `, ${j.error}` : ""}). Check REDDIT_CLIENT_ID / SECRET${kind === "user" ? " / USERNAME / PASSWORD" : ""}.`);
  tokens[kind] = { value: j.access_token, until: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return j.access_token;
}

/** GET a Reddit path, through OAuth when there's an app key, else the public JSON (which Reddit mostly refuses now). */
export async function redditGet(p) {
  const oauth = hasApp();
  const [route, query = ""] = p.split("?");
  const qs = new URLSearchParams(query);
  qs.set("raw_json", "1"); // otherwise & < > come back as entities
  const url = oauth ? `https://oauth.reddit.com${route}?${qs}` : `https://www.reddit.com${route.replace(/\/$/, "")}.json?${qs}`;
  const res = await fetch(url, {
    headers: { "User-Agent": userAgent(), ...(oauth ? { Authorization: `Bearer ${await token("app")}` } : {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (!oauth && (res.status === 403 || res.status === 429)) throw new Error("Reddit won't answer without an app key. Add REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET (see .env.example).");
  if (res.status === 429) throw new Error("Reddit is rate limiting us. Try again in a few minutes.");
  if (!res.ok) throw new Error(`Reddit answered ${res.status} for ${p.split("?")[0]}.`);
  return res.json();
}

export async function newPosts(sub, limit = 50) {
  const j = await redditGet(`/r/${encodeURIComponent(sub)}/new?limit=${Math.min(100, limit)}`);
  return (j?.data?.children || []).map((c) => c.data);
}

/** A thread and its top comments, trimmed for a model's context. All of it is untrusted text. */
export async function threadText(id) {
  if (!/^[a-z0-9]{4,10}$/i.test(String(id))) throw new Error("thread_id is the short id the leads list shows, like 1h2x3yz.");
  const j = await redditGet(`/comments/${id}?limit=40&depth=2&sort=top`);
  const post = j?.[0]?.data?.children?.[0]?.data;
  if (!post) throw new Error("That thread is gone.");
  const lines = [];
  const walk = (children, depth) => {
    for (const c of children || []) {
      if (c.kind !== "t1" || lines.length >= 25) continue;
      const d = c.data;
      if (d.body && d.body !== "[removed]" && d.body !== "[deleted]") lines.push(`${"  ".repeat(depth)}- u/${d.author} (${d.score}): ${String(d.body).replace(/\s+/g, " ").slice(0, 400)}`);
      if (depth < 1) walk(d.replies?.data?.children, depth + 1);
    }
  };
  walk(j?.[1]?.data?.children, 0);
  return { post, comments: lines };
}

export async function subRules(sub) {
  const j = await redditGet(`/r/${encodeURIComponent(sub)}/about/rules`);
  return (j?.rules || []).map((r) => `${r.short_name}: ${String(r.description || "").replace(/\s+/g, " ").slice(0, 300)}`);
}

/** Post a top-level comment on a thread. Only the service calls this, after the owner taps Post. */
export async function postComment(threadId, text) {
  if (!canPost()) throw new Error("Virgil's Reddit account isn't connected (REDDIT_CLIENT_ID / SECRET / USERNAME / PASSWORD).");
  const res = await fetch("https://oauth.reddit.com/api/comment", {
    method: "POST",
    headers: { Authorization: `Bearer ${await token("user")}`, "User-Agent": userAgent(), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ thing_id: `t3_${threadId}`, text, api_type: "json" }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = await res.json().catch(() => ({}));
  const errs = j?.json?.errors || [];
  if (!res.ok || errs.length) throw new Error(`Reddit refused it: ${errs.map((e) => e.slice(1).join(" ")).join("; ") || res.status}`);
  const c = j?.json?.data?.things?.[0]?.data;
  return { commentId: c?.id || c?.name?.replace(/^t1_/, "") || "", permalink: c?.permalink ? `https://www.reddit.com${c.permalink}` : "" };
}

/** Scores and reply counts for posted comments, so Virgil and the owner see what landed. */
export async function commentStats(ids) {
  const clean = ids.filter((i) => /^[a-z0-9]{4,12}$/i.test(i)).slice(0, 100);
  if (!clean.length) return {};
  const j = await redditGet(`/api/info?id=${clean.map((i) => `t1_${i}`).join(",")}`);
  return Object.fromEntries((j?.data?.children || []).map((c) => [c.data.id, { score: Number(c.data.score) || 0, removed: Boolean(c.data.removed_by_category || c.data.body === "[removed]") }]));
}

// ---------- what the dashboard and Virgil see ----------

export function stats(replies, now = Date.now()) {
  const posted = replies.filter((r) => r.status === "posted");
  const week = posted.filter((r) => now - (r.postedAt || 0) < 7 * DAY);
  return {
    posted: posted.length,
    week: week.length,
    mentions: posted.filter((r) => r.mentions).length,
    points: posted.reduce((n, r) => n + (r.score ?? 1), 0),
    removed: posted.filter((r) => r.removed).length,
    skipped: replies.filter((r) => r.status === "dropped").length,
    edited: posted.filter((r) => r.draft).length,
  };
}
