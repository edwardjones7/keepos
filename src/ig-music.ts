// Songs from Instagram's library, through the Instagram API with Facebook Login (the Audio API). Herald's
// main connection is Instagram Login, which can't reach music at all, so this is a second connection
// used only for finding songs and posting a Reel with one attached.
// Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api
import fs from "node:fs/promises";
import path from "node:path";
import { FB_GRAPH, Instagram, graphCall } from "./instagram.ts";

export interface FacebookLink {
  /** The Page's token: made from a long-lived user token it doesn't expire. */
  token: string;
  igUserId: string;
  username: string;
  pageName: string;
  savedAt: number;
  /** 0 when Facebook says it never expires. */
  expiresAt?: number;
}

export interface Song {
  id: string;
  title: string;
  artist?: string;
  durationMs?: number;
  cover?: string;
  /** A short preview to play. Expires after about a day and a half, so it's fetched fresh each search. */
  preview?: string;
}

const file = (dataDir: string) => path.join(dataDir, "content", "facebook.json");

export async function facebookLink(dataDir: string): Promise<FacebookLink | undefined> {
  try {
    return JSON.parse(await fs.readFile(file(dataDir), "utf8")) as FacebookLink;
  } catch {
    return undefined;
  }
}

/** For the dashboard: whether music works, and never the token. */
export async function facebookStatus(dataDir: string) {
  const l = await facebookLink(dataDir);
  if (!l) return { connected: false as const };
  const expired = !!l.expiresAt && l.expiresAt < Date.now();
  return { connected: !expired, expired, username: l.username, pageName: l.pageName, expiresAt: l.expiresAt || undefined };
}

/**
 * Turn a user token the owner made (Graph API Explorer, with Facebook Login permissions) into the Page token
 * for the Page his Instagram is linked to. Only the account Herald already posts as is accepted.
 */
export async function connectFacebook(dataDir: string, userToken: string, igUserId: string): Promise<FacebookLink> {
  const token = userToken.trim();
  if (!/^[A-Za-z0-9]{40,}$/.test(token)) throw new Error("That doesn't look like a Facebook access token.");
  type Page = { name: string; access_token: string; instagram_business_account?: { id: string; username?: string } };
  const { data } = await graphCall<{ data: Page[] }>("GET", "/me/accounts", { fields: "name,access_token,instagram_business_account{id,username}", access_token: token }, FB_GRAPH);
  const linked = data.filter((p) => p.instagram_business_account);
  const page = linked.find((p) => p.instagram_business_account!.id === igUserId) ?? (linked.length === 1 && !igUserId ? linked[0] : undefined);
  if (!page) {
    throw new Error(linked.length
      ? `None of your Pages is linked to the Instagram account Herald posts as. Linked: ${linked.map((p) => `${p.name} → @${p.instagram_business_account!.username ?? "?"}`).join(", ")}.`
      : "Facebook didn't return a Page linked to an Instagram account. Give the token the pages_show_list, instagram_basic and instagram_content_publish permissions, and check your Instagram is linked to a Page.");
  }
  // A token can be asked about itself. Page tokens made from a long-lived user token report 0: no expiry.
  const debug = await graphCall<{ data: { expires_at?: number; is_valid?: boolean } }>("GET", "/debug_token", { input_token: page.access_token, access_token: page.access_token }, FB_GRAPH).catch(() => undefined);
  const link: FacebookLink = {
    token: page.access_token,
    igUserId: page.instagram_business_account!.id,
    username: page.instagram_business_account!.username ?? "",
    pageName: page.name,
    savedAt: Date.now(),
    expiresAt: debug?.data?.expires_at ? debug.data.expires_at * 1000 : 0,
  };
  await fs.mkdir(path.dirname(file(dataDir)), { recursive: true });
  const tmp = `${file(dataDir)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(link, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file(dataDir));
  return link;
}

export async function disconnectFacebook(dataDir: string): Promise<void> {
  await fs.rm(file(dataDir), { force: true });
}

type RawAudio = { audio_id: string; title?: string; display_artist?: string; duration_in_ms?: number; cover_artwork_thumbnail_uri?: string; cover_artwork_thumbnail_url?: string; download_url?: string };

/** Songs matching `query`, or what's trending when there's none. Only songs Instagram allows apps to use come back. */
export async function searchSongs(link: FacebookLink, query = ""): Promise<Song[]> {
  const params: Record<string, string> = { audio_type: "music", user_id: link.igUserId, access_token: link.token };
  if (query.trim()) params.search_query = query.trim().slice(0, 100);
  const res = await graphCall<{ data?: RawAudio[] }>("GET", "/ig_audio", params, FB_GRAPH);
  return (res.data ?? []).filter((a) => a.audio_id).map((a) => ({
    id: String(a.audio_id),
    title: a.title ?? "Untitled",
    artist: a.display_artist,
    durationMs: a.duration_in_ms,
    // The docs spell it both ways.
    cover: a.cover_artwork_thumbnail_uri ?? a.cover_artwork_thumbnail_url,
    preview: a.download_url,
  }));
}

export const musicInstagram = (link: FacebookLink) => new Instagram(link.token, link.igUserId, undefined, FB_GRAPH);
