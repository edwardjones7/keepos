import { apifyBudget } from "./leads.mjs";

/**
 * The owner's TikTok and YouTube as anyone sees them, with no key and no login: TikTok's own embed page
 * (the last dozen or so videos with views) and YouTube's public feed (the last 15 with views). Views
 * and followers are all they give; likes and watch time need each platform's own API.
 */
export interface FeedVideo { id: string; at: number; caption: string; permalink: string; views: number; thumb?: string; /** The video file itself, for an hour or so. */ video?: string }
export interface Feed { followers?: number; bio?: string; videos: FeedVideo[] }

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
/** TikTok's file server refuses a request that doesn't look like its own page's. */
export const VIDEO_HEADERS = { "user-agent": UA, referer: "https://www.tiktok.com/" };

export const TIKTOK_HANDLE = process.env.TIKTOK_HANDLE || "yourchannel";
export const YOUTUBE_HANDLE = process.env.YOUTUBE_HANDLE || "yourchannel";

async function page(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "user-agent": UA, "accept-language": "en-US,en" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}`);
  return res.text();
}

/** A TikTok id carries the second it was made in its top 32 bits; the page has no dates. */
export const tiktokTime = (id: string): number => Number(BigInt(id) >> 32n) * 1000;

export function parseTikTok(html: string, handle: string): Feed {
  const raw = /<script id="__FRONTITY_CONNECT_STATE__"[^>]*>(.*?)<\/script>/s.exec(html)?.[1];
  const state = raw ? JSON.parse(raw).source?.data : undefined;
  const me = state && Object.values<any>(state).find((v) => Array.isArray(v?.videoList));
  if (!me) throw new Error("TikTok's embed page changed, or showed a check instead of the videos.");
  return {
    // TikTok sometimes leaves the profile half out and says 0.
    followers: me.userInfo?.followerCount || undefined,
    bio: me.userInfo?.signature || undefined,
    videos: me.videoList
      .filter((v: any) => /^\d{15,25}$/.test(v.id) && !v.privateItem && Number.isFinite(v.playCount))
      .map((v: any) => ({
        id: v.id, at: tiktokTime(v.id), caption: String(v.desc ?? ""), permalink: `https://www.tiktok.com/@${handle}/video/${v.id}`, views: v.playCount, thumb: v.coverUrl, video: v.playAddr,
      })),
  };
}

const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");

export function parseYouTube(xml: string): FeedVideo[] {
  return [...xml.matchAll(/<entry>(.*?)<\/entry>/gs)].flatMap(([, e]) => {
    const get = (re: RegExp) => re.exec(e!)?.[1];
    const id = get(/<yt:videoId>([\w-]+)</), at = Date.parse(get(/<published>([^<]+)</) ?? ""), views = Number(get(/<media:statistics views="(\d+)"/) ?? NaN);
    if (!id || Number.isNaN(at) || Number.isNaN(views)) return [];
    return [{ id, at, views, caption: unescapeXml(get(/<title>([^<]*)</) ?? ""), permalink: get(/<link rel="alternate" href="([^"]+)"/) ?? `https://youtu.be/${id}`, thumb: get(/<media:thumbnail url="([^"]+)"/) }];
  });
}

export async function readTikTok(handle = TIKTOK_HANDLE): Promise<Feed> {
  return parseTikTok(await page(`https://www.tiktok.com/embed/@${handle}`), handle);
}

let channel: string | undefined;
export async function readYouTube(handle = YOUTUBE_HANDLE): Promise<Feed> {
  // The channel page is a megabyte, so it's read for the id and the subscriber count, and the feed for the rest.
  const html = await page(`https://www.youtube.com/@${handle}`);
  channel = /"externalId":"(UC[\w-]+)"/.exec(html)?.[1] ?? channel;
  if (!channel) throw new Error("YouTube's channel page didn't say which channel it is.");
  const subs = /"([\d.,]+)([KM]?) subscribers?"/.exec(html);
  // Rounded by YouTube past a thousand (1.62K), so a change smaller than ten doesn't show.
  const followers = subs ? Math.round(Number(subs[1]!.replace(/,/g, "")) * ({ K: 1e3, M: 1e6 }[subs[2]!] ?? 1)) : undefined;
  return { followers, videos: parseYouTube(await page(`https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`)) };
}

/**
 * One public Instagram post's video, through the same Apify reader and monthly budget as the watchlist.
 * Only for the owner's own posts, when Instagram keeps the file back over its music. A fraction of a cent each.
 */
export async function instagramVideo(permalink: string): Promise<string | undefined> {
  const token = process.env.APIFY_TOKEN;
  if (!token) return undefined;
  const budget = await apifyBudget(token);
  if (budget && budget.used + 0.05 > budget.cap) return undefined;
  const query = new URLSearchParams({ timeout: "120", maxItems: "1", maxTotalChargeUsd: "0.05" });
  const res = await fetch(`https://api.apify.com/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items?${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ directUrls: [permalink], resultsType: "posts", resultsLimit: 1 }),
    signal: AbortSignal.timeout(150_000),
  });
  if (!res.ok) throw new Error(`Apify answered HTTP ${res.status}`);
  const [item] = (await res.json()) as { videoUrl?: string }[];
  return item?.videoUrl;
}
