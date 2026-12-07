import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { graphCall } from "./instagram.ts";
import { liveCdpEndpoint } from "./live.ts";
import { log } from "./log.ts";

/**
 * A daily read of the owner's two public accounts, X @yourchannel and IG @yourhandle: the numbers that say
 * whether the build log is landing (Agents/Analyst/Analyst.md) and a picture of how each profile looks,
 * so Herald can say when something on it is off. Plain code, no model run.
 *
 * Instagram comes from the Graph API with the publishing token. X has no free API, so its profile is
 * read the way a visitor sees it, in Rook's own live browser (headless Chromium gets a blank page from
 * X). Nothing here logs in, follows, likes or posts anything.
 */
export const X_HANDLE = process.env.X_HANDLE || "yourchannel";
const dir = () => path.join(config.dataDir, "content", "socials");
const latestFile = () => path.join(dir(), "latest.json");
const historyFile = () => path.join(dir(), "history.jsonl");

export interface XPost { text: string; at?: string; /** X's own words for its time: "5h", "Nov 21". */ when?: string; url?: string; pinned: boolean; replies?: number; reposts?: number; likes?: number; bookmarks?: number; views?: number }
export interface XRead { at: number; handle: string; followers?: number; following?: number; bio?: string; posts: XPost[]; medianViews?: number; top?: XPost; shot?: string; error?: string }
export interface IgPost { id: string; type?: string; at?: number; caption?: string; permalink?: string; thumb?: string; likes?: number; comments?: number; reach?: number }
export interface IgRead { at: number; username?: string; name?: string; bio?: string; website?: string; followers?: number; following?: number; posts?: number; recent: IgPost[]; reachBaseline?: number; lastReach?: number; grid?: string; error?: string }
export interface Socials { x?: XRead; ig?: IgRead }

const median = (xs: number[]) => {
  const s = xs.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!s.length) return undefined;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1]! + s[m]!) / 2);
};

/** "1,234", "4.4K", "1.2M" as X prints them. */
export function countOf(s: string | undefined): number | undefined {
  const m = String(s ?? "").replace(/,/g, "").match(/([\d.]+)\s*([KkMm])?/);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] ? (/k/i.test(m[2]) ? 1e3 : 1e6) : 1);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/** A tweet's action bar label: "15 replies, 5 reposts, 197 likes, 15 bookmarks, 4416 views". */
export function engagementOf(label: string | undefined): Pick<XPost, "replies" | "reposts" | "likes" | "bookmarks" | "views"> {
  const out: Record<string, number> = {};
  for (const m of String(label ?? "").matchAll(/([\d,.]+[KkMm]?)\s+(replies|reply|reposts?|likes?|bookmarks?|views?)/g)) {
    const key = m[2]!.startsWith("repl") ? "replies" : m[2]!.replace(/s?$/, "s");
    out[key] = countOf(m[1]) ?? 0;
  }
  return { replies: out.replies, reposts: out.reposts, likes: out.likes, bookmarks: out.bookmarks, views: out.views };
}

// Logged out, X strips its test ids and the posts carry no links or <time>, so a post is read from
// its own text: "Pinned / Name / @handle / Nov 21 / the post", with the counts on the action bar.
const PROFILE_SCRIPT = `(() => {
  const me = "@" + location.pathname.split("/")[1].toLowerCase();
  const link = (suffix) => { const a = document.querySelector('a[href$="' + suffix + '"]'); return a ? a.textContent.trim() : ""; };
  return {
    followers: link("/verified_followers") || link("/followers"),
    following: link("/following"),
    bio: "",
    posts: [...document.querySelectorAll("article")].slice(0, 20).map((a) => {
      const lines = a.innerText.split("\\n").map((l) => l.trim()).filter(Boolean);
      const pinned = lines[0] === "Pinned";
      const body = pinned ? lines.slice(1) : lines;
      const at = body.findIndex((l) => l.startsWith("@"));
      const group = a.querySelector('[role="group"]');
      const textEl = a.querySelector("[lang]");
      return {
        text: (textEl ? textEl.textContent : "").trim().slice(0, 280),
        when: at >= 0 ? body[at + 1] || "" : "",
        label: (group && group.getAttribute("aria-label")) || "",
        pinned,
        own: at >= 0 && body[at].toLowerCase() === me && !/reposted/i.test(lines.slice(0, 2).join(" ")),
      };
    }),
  };
})()`;

/** X's post dates: "5h" or "12m" for today, "Nov 21" this year, "Nov 21, 2025" before. As an ISO date. */
export function whenOf(s: string, now = Date.now()): string | undefined {
  const t = String(s ?? "").trim();
  if (/^\d+[smh]$/.test(t)) return new Date(now).toISOString().slice(0, 10);
  const m = t.match(/^([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))?$/);
  if (!m) return undefined;
  const year = m[3] ? Number(m[3]) : new Date(now).getUTCFullYear();
  let d = new Date(`${m[1]} ${m[2]}, ${year} 12:00 UTC`);
  if (!m[3] && d.getTime() > now + 86400_000) d = new Date(`${m[1]} ${m[2]}, ${year - 1} 12:00 UTC`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
}

export async function readX(handle = X_HANDLE): Promise<XRead> {
  const at = Date.now();
  const { chromium } = await import("playwright");
  // The live browser only: it's a real Chromium that X serves. Leaving it only disconnects, never closes it.
  const live = config.browser && config.browserLive ? await chromium.connectOverCDP(liveCdpEndpoint(), { timeout: 5000 }).catch(() => null) : null;
  const ctx = live?.contexts()[0];
  if (!ctx) {
    await live?.close().catch(() => {});
    return { at, handle, posts: [], error: "Rook's live browser isn't running, and X shows a blank page to a headless one." };
  }
  const page = await ctx.newPage();
  try {
    await page.setViewportSize({ width: 1280, height: 1500 });
    await page.goto(`https://x.com/${encodeURIComponent(handle)}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector('[data-testid="tweet"]', { timeout: 25_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    // A string, not a function: tsx rewrites named functions with a helper the page doesn't have.
    const raw = (await page.evaluate(PROFILE_SCRIPT)) as { followers: string; following: string; bio: string; posts: { text: string; when: string; label: string; pinned: boolean; own: boolean }[] };
    if (!raw.posts.length && !raw.followers) {
      return { at, handle, posts: [], error: "X didn't show the profile (a login wall or a changed page)." };
    }
    await fs.mkdir(dir(), { recursive: true });
    const shot = path.join(dir(), "x-profile.png");
    await page.screenshot({ path: shot });
    // Reposts of other people's posts aren't his build log, so only his own count.
    const posts: XPost[] = raw.posts.filter((p) => p.own).map((p) => ({
      text: p.text, at: whenOf(p.when, at), when: p.when, url: `https://x.com/${handle}`, pinned: p.pinned, ...engagementOf(p.label),
    }));
    const normal = posts.filter((p) => !p.pinned && p.views !== undefined);
    // The pinned post counts for the month's top (it's usually the hit), not for the median.
    const month = posts.filter((p) => p.views !== undefined && p.at && at - Date.parse(p.at) < 30 * 86400_000);
    const top = [...month].sort((a, b) => (b.views ?? 0) - (a.views ?? 0))[0];
    return {
      at, handle, followers: countOf(raw.followers), following: countOf(raw.following), bio: raw.bio,
      posts, medianViews: median(normal.slice(0, 10).map((p) => p.views!)), top, shot,
    };
  } catch (err) {
    return { at, handle, posts: [], error: (err as Error).message.split("\n")[0]!.slice(0, 200) };
  } finally {
    await page.close().catch(() => {});
    await live?.close().catch(() => {});
  }
}

/** The profile and its last 12 posts from the Graph API, reach from the nightly sync, and a picture of the grid. */
export async function readIg(token: string | undefined, userId: string | undefined): Promise<IgRead> {
  const at = Date.now();
  if (!token || !userId) return { at, recent: [], error: "Instagram isn't connected (INSTAGRAM_TOKEN / INSTAGRAM_USER_ID)." };
  try {
    const me = await graphCall<Record<string, any>>("GET", `/${userId}`, {
      fields: "username,name,biography,website,followers_count,follows_count,media_count", access_token: token,
    });
    const { data } = await graphCall<{ data: Record<string, any>[] }>("GET", `/${userId}/media`, {
      fields: "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count", limit: "12", access_token: token,
    });
    // Reach is per post and slow to ask for, so it comes from the nightly history sync (src/publish.ts syncHistory).
    const history: { id: string; metrics?: Record<string, number> }[] = await fs.readFile(path.join(config.dataDir, "content", "history.json"), "utf8").then(JSON.parse, () => []);
    const reachOf = new Map(history.map((h) => [h.id, h.metrics?.reach]));
    const recent: IgPost[] = data.map((m) => ({
      id: m.id, type: m.media_type, at: m.timestamp ? Date.parse(m.timestamp) : undefined, caption: String(m.caption ?? "").slice(0, 200),
      permalink: m.permalink, thumb: m.thumbnail_url ?? m.media_url, likes: m.like_count, comments: m.comments_count, reach: reachOf.get(m.id),
    }));
    const reaches = history.slice(0, 11).map((h) => h.metrics?.reach).filter((n): n is number => Number.isFinite(n));
    const grid = await gridShot(recent).catch((err) => (log.warn(`socials: grid picture failed: ${(err as Error).message}`), undefined));
    return {
      at, username: me.username, name: me.name, bio: me.biography, website: me.website,
      followers: me.followers_count, following: me.follows_count, posts: me.media_count, recent,
      lastReach: reaches[0], reachBaseline: median(reaches.slice(1)), grid,
    };
  } catch (err) {
    return { at, recent: [], error: (err as Error).message.slice(0, 200) };
  }
}

/** The top of the grid as a visitor sees it: three across, newest first, in Instagram's 3:4 tiles. */
async function gridShot(posts: IgPost[]): Promise<string | undefined> {
  const tiles = posts.filter((p) => p.thumb).slice(0, 12);
  if (!tiles.length) return undefined;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 400 * Math.ceil(tiles.length / 3) } });
    const esc = (s: string) => s.replace(/"/g, "&quot;");
    await page.setContent(`<!doctype html><style>body{margin:0;background:#fff;display:grid;grid-template-columns:repeat(3,1fr);gap:3px}
      div{aspect-ratio:3/4;background:#eee center/cover no-repeat}</style>${tiles.map((t) => `<div style="background-image:url(&quot;${esc(t.thumb!)}&quot;)"></div>`).join("")}`);
    await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
    await fs.mkdir(dir(), { recursive: true });
    const out = path.join(dir(), "ig-grid.png");
    await page.screenshot({ path: out, fullPage: true });
    return out;
  } finally {
    await browser.close();
  }
}

export async function latestSocials(): Promise<Socials> {
  return fs.readFile(latestFile(), "utf8").then(JSON.parse, () => ({}));
}

/** Read both, keep the newest good read of each (a failed read keeps the last numbers, with the error), log a row. */
export async function refreshSocials(ig: () => Promise<{ token?: string; userId?: string }>): Promise<Socials> {
  const before = await latestSocials();
  const creds = await ig().catch(() => ({ token: undefined, userId: undefined }));
  const [x, i] = await Promise.all([readX().catch((err) => ({ at: Date.now(), handle: X_HANDLE, posts: [], error: String(err.message) }) as XRead), readIg(creds.token, creds.userId)]);
  const keep = <T extends { error?: string; at: number }>(fresh: T, old: T | undefined): T => (fresh.error && old && !old.error ? { ...old, error: fresh.error, tried: fresh.at } as T : fresh);
  const next: Socials = { x: keep(x, before.x), ig: keep(i, before.ig) };
  await fs.mkdir(dir(), { recursive: true });
  await fs.writeFile(latestFile(), JSON.stringify(next, null, 1));
  const row = {
    at: Date.now(),
    x: x.error ? { error: x.error } : { followers: x.followers, medianViews: x.medianViews, topViews: x.top?.views, topUrl: x.top?.url },
    ig: i.error ? { error: i.error } : { followers: i.followers, posts: i.posts, lastReach: i.lastReach, reachBaseline: i.reachBaseline },
  };
  await fs.appendFile(historyFile(), JSON.stringify(row) + "\n");
  return next;
}

/** Followers over time, for the dashboard's trend line and Analyst's week-over-week. */
export async function socialsHistory(days = 90): Promise<Record<string, any>[]> {
  const since = Date.now() - days * 86400_000;
  const raw = await fs.readFile(historyFile(), "utf8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.at >= since);
}

/** A file under the socials folder by bare name, for the dashboard's pictures. */
export function socialsFile(name: string): string | undefined {
  return /^(x-profile|ig-grid)\.png$/.test(name) ? path.join(dir(), name) : undefined;
}
