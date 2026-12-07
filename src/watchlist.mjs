// What's working on the accounts the owner picked to learn from (Agents/Herald/Watchlist.md), with real
// numbers. Instagram shows no counts to a logged-out browser, which left Scout guessing, and driving a
// logged-in browser risks the owner's own account getting flagged for automation. So this reads public
// posts through Apify's Instagram scraper, inside the same free-credit budget as the lead tools.
// Plain JS so the content MCP server (run with bare `node`) can import it.
import fs from "node:fs/promises";
import path from "node:path";
import { apifyBudget } from "./leads.mjs";

const APIFY = "https://api.apify.com/v2";
const ACTOR = "apify~instagram-scraper";
// Scout sweeps twice a day; accounts don't change that fast, and every fetch spends credit.
const CACHE_MS = 24 * 3600_000;
const MAX_HANDLES = 8;
const PER_HANDLE = 12;
const MAX_CHARGE_USD = "0.25";

/** Handles from the watchlist note: one per line, "- handle" or "- @handle". */
export function parseWatchlist(markdown) {
  return [...String(markdown).matchAll(/^\s*[-*]\s+@?([A-Za-z0-9._]{2,30})\s*$/gm)].map((m) => m[1].toLowerCase());
}

/** The first line of a caption, which is the hook a viewer saw. */
const hookOf = (caption) => String(caption ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? "";

/** "Comment DESK and I'll send you..." style offers, the format the Playbook found driving comments. */
export function keywordOffer(caption) {
  const text = String(caption ?? "");
  // A quoted word counts whatever its case ("Founder"); a bare one only in capitals, or "comment below" would match.
  const quoted = text.match(/\b(?:[Cc]omment|[Dd][Mm] me|[Tt]ype|[Rr]eply with)\s+["“']([A-Za-z][A-Za-z0-9]{2,15})["”']/);
  const bare = text.match(/\b(?:[Cc]omment|[Dd][Mm] me|[Tt]ype|[Rr]eply with)\s+([A-Z][A-Z0-9]{2,15})\b/);
  return (quoted ?? bare)?.[1]?.toUpperCase();
}

/** One scraped post, reduced to what decides whether it worked and why. */
export function shapePost(p) {
  const children = Array.isArray(p.childPosts) ? p.childPosts : [];
  const isReel = p.productType === "clips" || (p.type === "Video" && !children.length);
  const format = children.length || p.type === "Sidecar" ? "carousel" : isReel ? "reel" : p.type === "Video" ? "video" : "image";
  const views = Number(p.videoPlayCount ?? p.videoViewCount) || undefined;
  const likes = Math.max(0, Number(p.likesCount) || 0); // hidden like counts come back as -1
  const comments = Math.max(0, Number(p.commentsCount) || 0);
  return {
    handle: String(p.ownerUsername ?? "").toLowerCase(),
    at: p.timestamp ? Date.parse(p.timestamp) : 0,
    format,
    slides: children.length || undefined,
    videoSlides: children.filter((c) => c.type === "Video").length || undefined,
    likes,
    comments,
    views,
    // Comments weigh more: they're what a keyword offer turns into leads.
    engagement: likes + 3 * comments,
    hook: hookOf(p.caption),
    keyword: keywordOffer(p.caption),
    url: p.url || (p.shortCode ? `https://www.instagram.com/p/${p.shortCode}/` : ""),
  };
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};

/**
 * Each post scored against its own account's median, so a small account's breakout counts as much as a
 * big account's. An outlier (2x the median or more) is what to study: the same audience, a different result.
 */
export function rank(posts) {
  const byHandle = new Map();
  for (const p of posts) byHandle.set(p.handle, [...(byHandle.get(p.handle) ?? []), p]);
  const medians = Object.fromEntries([...byHandle].map(([h, ps]) => [h, median(ps.map((p) => p.engagement))]));
  const ranked = posts
    .map((p) => ({ ...p, lift: medians[p.handle] ? +(p.engagement / medians[p.handle]).toFixed(1) : 0 }))
    .sort((a, b) => b.lift - a.lift || b.engagement - a.engagement);
  return { medians, ranked };
}

async function apify(pathname, token, init = {}) {
  const r = await fetch(`${APIFY}${pathname}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, signal: AbortSignal.timeout(300_000) });
  if (r.status === 401) throw new Error("Apify rejected the token. The owner needs to check APIFY_TOKEN in the server's .env.");
  if (!r.ok) throw new Error(`Apify answered ${r.status}. Try again later.`);
  return r.json();
}

/** Recent posts for the handles, from cache when it's fresh. Throws a message fit to pass on when it can't. */
export async function watchlistPosts(dataDir, handles, { days = 30, token = process.env.APIFY_TOKEN, now = Date.now(), fetchPosts } = {}) {
  const list = [...new Set(handles.map((h) => h.toLowerCase()))].slice(0, MAX_HANDLES).sort();
  if (!list.length) throw new Error("The watchlist is empty. The owner adds handles to Agents/Herald/Watchlist.md.");
  const cacheFile = path.join(dataDir, "content", "watchlist-cache.json");
  const key = `${list.join(",")}|${days}`;
  const cache = JSON.parse(await fs.readFile(cacheFile, "utf8").catch(() => "{}"));
  if (cache[key] && now - cache[key].at < CACHE_MS) return { ...cache[key], cached: true };

  let raw;
  if (fetchPosts) raw = await fetchPosts(list, days);
  else {
    if (!token) throw new Error("Account research isn't set up (no APIFY_TOKEN on the server).");
    const budget = await apifyBudget(token);
    if (budget && budget.used + 0.3 > budget.cap) {
      throw new Error(`The free Apify credit is nearly used up this month ($${budget.used.toFixed(2)} of $${budget.cap.toFixed(2)}), resetting ${budget.resets ? budget.resets.slice(0, 10) : "next month"}. Use the cached Playbook for now.`);
    }
    const query = new URLSearchParams({ timeout: "240", maxItems: String(list.length * PER_HANDLE), maxTotalChargeUsd: MAX_CHARGE_USD });
    raw = await apify(`/acts/${ACTOR}/run-sync-get-dataset-items?${query}`, token, {
      method: "POST",
      body: JSON.stringify({
        directUrls: list.map((h) => `https://www.instagram.com/${h}/`),
        resultsType: "posts",
        resultsLimit: PER_HANDLE,
        onlyPostsNewerThan: `${days} days`,
      }),
    });
  }
  // A collab post comes back under its other author, whose numbers say nothing about the account the owner picked.
  const posts = (Array.isArray(raw) ? raw : []).filter((p) => !p.error && p.ownerUsername).map(shapePost).filter((p) => list.includes(p.handle));
  const missing = list.filter((h) => !posts.some((p) => p.handle === h));
  const result = { at: now, days, handles: list, missing, ...rank(posts) };
  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  // Only the latest result per set of handles: nothing else reads old ones.
  await fs.writeFile(cacheFile, JSON.stringify({ [key]: result }));
  return result;
}

/** The research as text for an agent: medians, then the outliers worth studying, then the rest. */
export function describeWatchlist(r, top = 15) {
  const fmt = (p) => {
    const shape = p.format === "carousel" ? `carousel ${p.slides ?? "?"} slides${p.videoSlides ? `, ${p.videoSlides} video` : ""}` : p.format;
    const nums = [`${p.likes} likes`, `${p.comments} comments`, p.views ? `${p.views} views` : ""].filter(Boolean).join(", ");
    return `- ${p.lift}x @${p.handle} ${new Date(p.at).toISOString().slice(0, 10)} ${shape}: ${nums}${p.keyword ? `, keyword ${p.keyword}` : ""}\n  Hook: "${p.hook}"\n  ${p.url}`;
  };
  return [
    `Last ${r.days} days, ${r.ranked.length} posts${r.cached ? ` (cached from ${new Date(r.at).toISOString().slice(0, 16)}Z)` : ""}.`,
    `Usual engagement per post (likes + 3x comments): ${Object.entries(r.medians).map(([h, m]) => `@${h} ${Math.round(m)}`).join(", ")}.`,
    r.missing.length ? `No posts came back for ${r.missing.map((h) => `@${h}`).join(", ")} (private, renamed, or nothing recent).` : "",
    "",
    "Best against their own account's usual, so study these: what's the hook, the format, the offer?",
    ...r.ranked.slice(0, top).map(fmt),
  ].filter((l, i) => l || i === 3).join("\n");
}
