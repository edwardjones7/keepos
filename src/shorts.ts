import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { InlineKeyboard, type Bot } from "grammy";
import { config } from "./config.ts";
import { creditLine, downloadSong, findSongs, moodFor, songById } from "./free-music.ts";
import { kitStore } from "./kits.mjs";
import { log } from "./log.ts";
import { pushMessage } from "./push.ts";
import { postStore, type Post } from "./posts.mjs";
import { probeVideo, runTool } from "./slides.mjs";

/**
 * Instagram Reels, posted again as YouTube Shorts through the YouTube Data API. Each new Reel becomes a
 * Short that waits for the owner's Post (or goes up by itself when he's turned that on), from Telegram or the
 * dashboard. The video is the Reel's own clean file, which Instagram hands over only when its sound is
 * the Reel's own. One with a licensed song goes up silent, and never by itself: the song isn't ours to move.
 *
 * Until Google audits the app, YouTube keeps every API upload private; the owner flips it public in Studio.
 * The OAuth client is the one Gmail and Calendar already use (GOOGLE_DIR), with its own token, since the
 * channel can sit on a different Google account.
 */
const store = postStore(config.dataDir);
const kits = kitStore(config.dataDir);
const googleDir = process.env.GOOGLE_DIR || path.join(os.homedir(), ".gmail-mcp");
const dir = path.join(config.dataDir, "content");
const stateFile = path.join(dir, "shorts.json");
const tokenFile = path.join(dir, "youtube.json");
const REDIRECT = "http://localhost";
const SCOPES = "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly";
/** Longer than this, YouTube makes it a normal video, not a Short. */
const MAX_SECONDS = 180;
export const TITLE_MAX = 100, DESCRIPTION_MAX = 4900;

export interface Short {
  key: string;
  at: number;
  status: "waiting" | "uploading" | "posted" | "private" | "failed" | "dropped";
  title: string;
  description: string;
  /** Its song was licensed on Instagram, so it goes up without sound. */
  silent?: boolean;
  seconds?: number;
  videoId?: string;
  error?: string;
  messageId?: number;
  /** A song from his Shorts library, laid over the video when it uploads. */
  music?: ShortMusic;
  /** KeepOS already picked it a song once, so a pick he cleared isn't made again. */
  picked?: boolean;
}
export interface ShortMusic {
  track: string;
  /** Where in the song to start, in seconds. */
  start: number;
  /** Keep the Reel's own sound under the song. Without it, the song replaces it. */
  keep: boolean;
}
export interface Track {
  id: string; name: string; seconds: number; at: number;
  /** The credit its licence asks for, added to the description of every Short it's on. */
  credit?: string;
  /** Openverse's id, for a song found in the catalog rather than uploaded. */
  from?: string;
}
interface State { auto: boolean; items: Record<string, Short>; tracks?: Track[] }
interface Token { refresh: string; channelId: string; channelTitle: string; savedAt: number; expired?: boolean }

const readState = (): Promise<State> => fs.readFile(stateFile, "utf8").then((s) => JSON.parse(s) as State, () => ({ auto: false, items: {} }));
const readToken = (): Promise<Token | undefined> => fs.readFile(tokenFile, "utf8").then((s) => JSON.parse(s) as Token, () => undefined);
async function writeAtomic(file: string, data: unknown): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(`${file}.${process.pid}.tmp`, JSON.stringify(data), { mode: 0o600 });
  await fs.rename(`${file}.${process.pid}.tmp`, file);
}
let chain: Promise<unknown> = Promise.resolve();
function change<T>(fn: (s: State) => T): Promise<T> {
  const next = chain.then(async () => {
    const s = await readState();
    const out = fn(s);
    await writeAtomic(stateFile, s);
    return out;
  });
  chain = next.catch(() => {});
  return next;
}
const patch = (key: string, p: Partial<Short>) => change((s) => { if (s.items[key]) Object.assign(s.items[key]!, p); });

// ---------- Google ----------

async function client(): Promise<{ id: string; secret: string }> {
  const k = JSON.parse(await fs.readFile(path.join(googleDir, "gcp-oauth.keys.json"), "utf8"));
  const c = k.installed ?? k.web;
  return { id: c.client_id, secret: c.client_secret };
}
async function tokenCall(params: Record<string, string>): Promise<{ access_token: string; expires_in: number; refresh_token?: string }> {
  const c = await client();
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }), signal: AbortSignal.timeout(30_000),
  });
  const j = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const e = new Error(j.error === "invalid_grant" ? "YouTube's connection expired. Connect it again on Herald's Posts page." : `Google said: ${j.error_description ?? j.error ?? res.status}`);
    if (j.error === "invalid_grant") (e as any).expired = true;
    throw e;
  }
  return j;
}
let access: { token: string; until: number } | undefined;
async function accessToken(): Promise<string> {
  if (access && access.until > Date.now() + 60_000) return access.token;
  const t = await readToken();
  if (!t || t.expired) throw new Error("YouTube isn't connected. Connect it on Herald's Posts page.");
  try {
    const j = await tokenCall({ refresh_token: t.refresh, grant_type: "refresh_token" });
    access = { token: j.access_token, until: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  } catch (err) {
    if ((err as any).expired) await writeAtomic(tokenFile, { ...t, expired: true });
    throw err;
  }
}
async function yt<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method, headers: { authorization: `Bearer ${await accessToken()}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000),
  });
  const j = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(youtubeError(res.status, j));
  return j as T;
}
function youtubeError(status: number, j: any): string {
  const reason = j?.error?.errors?.[0]?.reason ?? "";
  if (reason === "quotaExceeded" || reason === "uploadLimitExceeded") return "YouTube's upload limit for today is used up. Try again tomorrow.";
  if (/accessNotConfigured|SERVICE_DISABLED/.test(JSON.stringify(j))) return "The YouTube Data API isn't turned on in the Google Cloud project yet.";
  if (reason === "youtubeSignupRequired") return "That Google account has no YouTube channel.";
  return `YouTube answered ${status}${j?.error?.message ? `: ${j.error.message}` : ""}`;
}

// One sign-in in progress at a time, held only in memory: a restart just means starting it again.
let pending: { state: string; verifier: string; at: number } | undefined;
/** Where the owner signs in. Google sends him back to localhost, which won't load: he pastes that address back. */
export async function youtubeSignInUrl(): Promise<string> {
  const c = await client().catch(() => { throw new Error("There's no Google sign-in on the server yet (gcp-oauth.keys.json in GOOGLE_DIR)."); });
  const verifier = crypto.randomBytes(32).toString("base64url");
  pending = { state: crypto.randomBytes(12).toString("hex"), verifier, at: Date.now() };
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: c.id, redirect_uri: REDIRECT, response_type: "code", scope: SCOPES, access_type: "offline", prompt: "consent select_account",
    state: pending.state, code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  })}`;
}
export async function connectYouTube(pasted: unknown): Promise<void> {
  let u: URL;
  try { u = new URL(String(pasted ?? "").trim()); } catch { throw new Error("Paste the whole address the browser ended on, starting http://localhost."); }
  const code = u.searchParams.get("code"), state = u.searchParams.get("state");
  if (u.searchParams.get("error")) throw new Error(`Google said: ${u.searchParams.get("error")}`);
  if (!code) throw new Error("That address has no code in it. Paste the one the browser ended on after you allowed it.");
  if (!pending || state !== pending.state || Date.now() - pending.at > 15 * 60_000) throw new Error("That sign-in is stale. Tap Connect again.");
  const j = await tokenCall({ code, redirect_uri: REDIRECT, grant_type: "authorization_code", code_verifier: pending.verifier });
  pending = undefined;
  if (!j.refresh_token) throw new Error("Google didn't hand over a lasting token. Remove Rook's access at myaccount.google.com/permissions and connect again.");
  access = { token: j.access_token, until: Date.now() + j.expires_in * 1000 };
  const ch = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { authorization: `Bearer ${j.access_token}` } }).then((r) => r.json() as Promise<any>);
  if (ch.error) throw new Error(youtubeError(ch.error.code, ch));
  const first = ch.items?.[0];
  if (!first) throw new Error("That Google account has no YouTube channel. Pick the account the channel is on.");
  await writeAtomic(tokenFile, { refresh: j.refresh_token, channelId: first.id, channelTitle: first.snippet?.title ?? "", savedAt: Date.now() } satisfies Token);
  log.info(`shorts: connected to YouTube channel ${first.snippet?.title}`);
}
export async function disconnectYouTube(): Promise<void> {
  access = undefined;
  await fs.rm(tokenFile, { force: true });
}

// ---------- making a Short ----------

/** The Reel's own words, as YouTube wants them: a title of the first line, the whole caption below. */
export function wordsFor(caption: string, kitTitle?: string, kitDescription?: string): { title: string; description: string } {
  const lines = caption.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = (lines.find((l) => l.replace(/[#@]\S+/g, "").trim().length >= 3) ?? "").replace(/\s*#\S+/g, "").trim();
  const title = (kitTitle || first).slice(0, TITLE_MAX).trim();
  const tags = /#shorts\b/i.test(caption) ? "" : "\n\n#Shorts";
  return { title, description: ((kitDescription || caption).trim() + tags).trim().slice(0, DESCRIPTION_MAX) };
}

const sourceOf = (key: string) => path.join(store.mediaDir(key), "source.mp4");

// ---------- songs for Shorts ----------
// Instagram's songs can't come along (no file, and the licence is Instagram's), and YouTube's Audio Library
// has no API. So songs come from a free catalog (src/free-music.ts), picked on the dashboard or for him,
// and land in a small library here; he can still add his own files.

const musicDir = path.join(dir, "shorts-music");
export const MAX_TRACK_BYTES = 40 * 1024 ** 2;
const MAX_TRACKS = 60;
/** The song's file, re-encoded on the way in so every one plays in the browser and mixes the same way. */
export const trackFile = (id: string): string | undefined => (/^[0-9a-f]{12}$/.test(id) ? path.join(musicDir, `${id}.m4a`) : undefined);
async function audioSeconds(file: string): Promise<number> {
  const raw = await runTool("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type:format=duration", "-of", "json", file]).catch(() => "{}");
  const j = JSON.parse(String(raw));
  return j.streams?.length ? Number(j.format?.duration) || 0 : 0;
}
/** A file he uploaded, at `tmp`. Taken over: moved into the library or deleted. */
export async function addTrack(tmp: string, name: string, extra: Pick<Track, "credit" | "from"> = {}): Promise<Track> {
  try {
    if (((await readState()).tracks?.length ?? 0) >= MAX_TRACKS) await makeRoom();
    if (((await readState()).tracks?.length ?? 0) >= MAX_TRACKS) throw new Error(`The library holds ${MAX_TRACKS} songs. Remove one first.`);
    const seconds = await audioSeconds(tmp);
    if (!seconds) throw new Error("That file has no sound in it that ffmpeg can read.");
    const id = crypto.randomBytes(6).toString("hex");
    await fs.mkdir(musicDir, { recursive: true });
    await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", tmp, "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", trackFile(id)!]);
    const clean = path.basename(name).replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_]+/g, " ").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 120) || "Untitled";
    const t: Track = { id, name: clean, seconds: Math.round(seconds), at: Date.now(), ...extra };
    await change((s) => { s.tracks = [t, ...(s.tracks ?? [])]; });
    log.info(`shorts: added a song (${t.seconds}s)`);
    return t;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
export async function removeTrack(id: string): Promise<void> {
  const f = trackFile(id);
  if (!f) throw new Error("No such song.");
  await change((s) => {
    s.tracks = (s.tracks ?? []).filter((t) => t.id !== id);
    // A Short still waiting loses the song rather than failing at upload.
    for (const x of Object.values(s.items)) if (x.music?.track === id && (x.status === "waiting" || x.status === "failed")) x.music = undefined;
  });
  await fs.rm(f, { force: true });
}
/** What the dashboard sent, checked against the library. Null clears it. */
async function musicFrom(v: unknown): Promise<ShortMusic | undefined> {
  if (v === null || v === undefined || v === "") return undefined;
  const m = v as Record<string, unknown>;
  const t = (await readState()).tracks?.find((x) => x.id === m.track);
  if (!t) throw new Error("That song isn't in the library any more.");
  const start = Math.round(Number(m.start) || 0);
  if (start < 0 || start >= t.seconds - 1) throw new Error(`Start somewhere between 0 and ${Math.max(0, t.seconds - 2)} seconds.`);
  return { track: t.id, start, keep: m.keep === true };
}
const hasAudio = (file: string) => audioSeconds(file).then((s) => s > 0);

/** A full library drops its oldest catalog song that no waiting Short uses; his own files are never dropped. */
async function makeRoom(): Promise<void> {
  const st = await readState();
  const used = new Set(Object.values(st.items).filter((x) => x.status === "waiting" || x.status === "failed" || x.status === "uploading").map((x) => x.music?.track));
  const old = (st.tracks ?? []).filter((t) => t.from && !used.has(t.id)).sort((a, b) => a.at - b.at)[0];
  if (old) await removeTrack(old.id);
}
/** A catalog song in the library, downloaded the first time it's used. */
export async function addFoundSong(id: string): Promise<Track> {
  const had = (await readState()).tracks?.find((t) => t.from === id);
  if (had) return had;
  const song = await songById(id);
  const tmp = await downloadSong(song, MAX_TRACK_BYTES);
  return addTrack(tmp, `${song.name} · ${song.creator}`, { credit: creditLine(song), from: song.id });
}
/** Where to start a song: past a long intro when the song has room to spare. */
const startFor = (t: Track, seconds: number) => (t.seconds > seconds + 45 ? 15 : 0);
/**
 * A song for a waiting Short. With a catalog id it's the one he tapped; without, KeepOS picks: the mood
 * Herald wrote on its kit, or one read off the caption, and the first song long enough to cover the clip.
 * A Reel with its own sound keeps it, with the song under it.
 */
export async function pickSong(key: string, songId?: string): Promise<Short> {
  const s = (await readState()).items[key];
  if (!s || (s.status !== "waiting" && s.status !== "failed")) throw new Error("That Short isn't waiting any more.");
  let id = songId;
  if (!id) {
    const p = (await store.all()).find((q) => q.key === key);
    const kit = (await kits.get(key)) ?? (p?.cardId ? await kits.get(p.cardId) : undefined);
    // Asking again gives a different song, not the one already on it.
    const now = s.music && (await readState()).tracks?.find((t) => t.id === s.music!.track)?.from;
    const songs = (await findSongs(kit?.shorts?.music || moodFor(`${s.title} ${p?.caption ?? ""}`))).filter((x) => x.id !== now);
    const fits = songs.find((x) => x.seconds >= (s.seconds ?? 60)) ?? songs[0];
    if (!fits) throw new Error("No song came back for this one. Pick a mood instead.");
    id = fits.id;
  }
  const t = await addFoundSong(id);
  const music: ShortMusic = { track: t.id, start: startFor(t, s.seconds ?? 60), keep: !s.silent };
  const ok = await change((x) => {
    const it = x.items[key];
    if (!it || (it.status !== "waiting" && it.status !== "failed")) return false;
    it.music = music;
    it.picked = true;
    return true;
  });
  if (!ok) throw new Error("That Short isn't waiting any more.");
  const now = (await readState()).items[key]!;
  await tell(now);
  return now;
}
/** The credit a catalog song needs, at the end of the description, once. */
async function withCredit(description: string, music?: ShortMusic): Promise<string> {
  const credit = music && (await readState()).tracks?.find((t) => t.id === music.track)?.credit;
  if (!credit || description.includes(credit)) return description;
  return `${description}${description ? "\n\n" : ""}${credit}`;
}

let telegram: Bot["api"] | undefined;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const idOf = (key: string) => key.slice(3);
const studio = (id: string) => `https://studio.youtube.com/video/${id}/edit`;
function describe(s: Short): string {
  const song = s.music ? songName(s.music) : "";
  const what = s.status === "waiting" ? `Post this Reel as a YouTube Short?${song ? `\n\n♪ ${song}${s.music!.keep && !s.silent ? ", over your own sound" : ""}` : s.silent ? "\n\nIts song came from Instagram's library, so it goes up silent. Pick a song for it under YouTube Shorts on Herald's page." : ""}`
    : s.status === "posted" ? "Posted as a YouTube Short."
    : s.status === "private" ? "Uploaded as a YouTube Short, but private: until Google audits the app, YouTube keeps uploads private. Set it to Public in Studio."
    : s.status === "uploading" ? "Uploading to YouTube…"
    : s.status === "dropped" ? "Not posted to YouTube."
    : `Couldn't post it to YouTube: ${s.error}`;
  return `${what}\n\n${s.title || "(no title)"}\n${clip(s.description, 600)}${s.videoId ? `\n\n${s.status === "private" ? studio(s.videoId) : `https://youtube.com/shorts/${s.videoId}`}` : ""}`;
}
let names: Record<string, string> = {};
const songName = (m: ShortMusic) => names[m.track] ?? "a song from your library";
const buttons = (s: Short) => new InlineKeyboard().text(s.silent && !s.music ? "Post silent" : "Post to YouTube", `yts:post:${idOf(s.key)}`).text("Don't post", `yts:drop:${idOf(s.key)}`);
async function tell(s: Short): Promise<void> {
  if (!telegram || !config.ownerId) return;
  names = Object.fromEntries(((await readState()).tracks ?? []).map((t) => [t.id, t.name]));
  const opts = { link_preview_options: { is_disabled: true } };
  const waiting = s.status === "waiting" || s.status === "failed";
  if (s.messageId) {
    await telegram.editMessageText(config.ownerId, s.messageId, describe(s), { ...opts, ...(waiting ? { reply_markup: buttons(s) } : {}) }).catch(() => {});
    return;
  }
  const sent = await telegram.sendMessage(config.ownerId, describe(s), { ...opts, ...(waiting ? { reply_markup: buttons(s) } : {}) }).catch((err) => void log.warn(`shorts: ${(err as Error).message}`));
  if (sent) await patch(s.key, { messageId: sent.message_id });
}

/**
 * A Reel Herald just watched. Called for every new one; does nothing for anything that can't be a Short
 * or that's already been offered.
 */
export async function offerShort(key: string, asked = false): Promise<Short | undefined> {
  const p: Post | undefined = (await store.all()).find((q) => q.key === key);
  if (!p || p.platform !== "ig" || p.kind !== "reel" || p.goneAt) {
    if (asked) throw new Error("Only an Instagram Reel can become a Short.");
    return undefined;
  }
  const token = await readToken();
  // Nothing to offer until there's a channel to post to; older Reels can be sent from the dashboard after.
  if (!asked && (!token || token.expired)) return undefined;
  const had = (await readState()).items[key];
  if (had && !(asked && had.status === "dropped")) {
    if (asked) throw new Error(had.status === "waiting" ? "It's already waiting for you." : "It's already been sent to YouTube.");
    return undefined;
  }
  const seconds = await probeVideo(sourceOf(key)).then((v) => v.duration, () => 0);
  if (!seconds) {
    if (asked) throw new Error("Herald hasn't got this Reel's video yet. Tap Ask Herald on it first.");
    return undefined;
  }
  if (seconds > MAX_SECONDS + 0.5) {
    if (asked) throw new Error(`It's ${Math.round(seconds)} seconds long, and a Short can be at most 3 minutes.`);
    return undefined;
  }
  const kit = (await kits.get(key)) ?? (p.cardId ? await kits.get(p.cardId) : undefined);
  const s: Short = { key, at: Date.now(), status: "waiting", ...wordsFor(p.caption, kit?.shorts?.title, kit?.shorts?.description), seconds: Math.round(seconds), ...(p.watched?.via ? { silent: true } : {}) };
  const { auto } = await change((st) => { st.items[key] = s; return st; });
  log.info(`shorts: ${key} ready for YouTube (${s.silent ? "silent" : "own sound"})`);
  // A silent one gets a song straight away, so nothing goes up silent by default.
  if (s.silent) await pickSong(key).then((x) => Object.assign(s, { music: x.music, picked: true }), (err) => log.warn(`shorts: no song for ${key}: ${(err as Error).message}`));
  if (auto && !asked && (!s.silent || s.music) && s.title) {
    void decideShort(key, "post");
    return s;
  }
  await tell(s);
  void pushMessage(`A Reel is ready for YouTube: ${s.title || "(no title)"}${s.silent ? ". It goes up silent unless you pick a song." : ""}`, `short-${key}`, "/#agents/herald");
  return s;
}

const busy = new Set<string>();
/** The owner's Post or Don't post, from either place. `edit` is the title and description the dashboard showed, with his changes. */
export async function decideShort(key: string, action: "post" | "drop", edit?: { title?: unknown; description?: unknown; music?: unknown }): Promise<{ ok: boolean; message: string }> {
  if (busy.has(key)) return { ok: false, message: "Already on it." };
  busy.add(key);
  try {
    const s = (await readState()).items[key];
    if (!s) return { ok: false, message: "That's gone." };
    if (s.status !== "waiting" && s.status !== "failed") return { ok: false, message: s.status === "uploading" ? "Already uploading." : "Already settled." };
    if (action === "drop") {
      await patch(key, { status: "dropped" });
      await tell({ ...s, status: "dropped" });
      return { ok: true, message: "Not posted." };
    }
    const title = (typeof edit?.title === "string" ? edit.title : s.title).replace(/[<>]/g, "").trim();
    let description = (typeof edit?.description === "string" ? edit.description : s.description).replace(/[<>]/g, "").trim();
    if (!title) return { ok: false, message: "It needs a title." };
    if (title.length > TITLE_MAX) return { ok: false, message: `Keep the title under ${TITLE_MAX} characters.` };
    if (description.length > DESCRIPTION_MAX) return { ok: false, message: "The description is too long." };
    let music: ShortMusic | undefined;
    try { music = edit && "music" in edit ? await musicFrom(edit.music) : s.music && (await musicFrom(s.music)); }
    catch (err) { return { ok: false, message: (err as Error).message }; }
    description = await withCredit(description, music);
    if (description.length > DESCRIPTION_MAX) return { ok: false, message: "With the song's credit, the description is too long. Shorten it." };
    await patch(key, { status: "uploading", title, description, music, error: undefined });
    try {
      const out = await upload({ ...s, title, description, music });
      const done: Short = { ...s, title, description, music, status: out.public ? "posted" : "private", videoId: out.id, error: undefined };
      await patch(key, done);
      await tell(done);
      log.info(`shorts: ${key} is on YouTube as ${out.id}${out.public ? "" : " (private)"}`);
      void pushMessage(`${out.public ? "On YouTube" : "Uploaded to YouTube, private until the app's audited"}: ${title}`, `short-${key}`, "/#agents/herald");
      return { ok: true, message: out.public ? "Posted to YouTube." : "Uploaded, but YouTube kept it private until the app's audited. Set it public in Studio." };
    } catch (err) {
      const error = (err as Error).message.slice(0, 300);
      const failed: Short = { ...s, title, description, music, status: "failed", error };
      await patch(key, failed);
      await tell(failed);
      log.warn(`shorts: ${key}: ${error}`);
      void pushMessage(`Couldn't post the Short "${title}": ${error}`, `short-${key}`, "/#agents/herald");
      return { ok: false, message: `Couldn't post it: ${error}` };
    }
  } finally {
    busy.delete(key);
  }
}

/** A resumable upload: the metadata first, then the file in one go (a Reel is well under the size that needs chunks). */
async function upload(s: Short): Promise<{ id: string; public: boolean }> {
  let file = sourceOf(s.key);
  const tmp = path.join(os.tmpdir(), `rook-short-${crypto.randomBytes(4).toString("hex")}.mp4`);
  try {
    if (s.music) {
      await runTool("ffmpeg", await mixArgs(file, s, tmp));
      file = tmp;
    } else if (s.silent) {
      await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-map", "0:v:0", "-c:v", "copy", "-an", "-movflags", "+faststart", tmp]);
      file = tmp;
    }
    const bytes = await fs.readFile(file);
    const start = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
      method: "POST",
      headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json; charset=UTF-8", "x-upload-content-type": "video/mp4", "x-upload-content-length": String(bytes.length) },
      body: JSON.stringify({
        snippet: { title: s.title, description: s.description, categoryId: "28" },
        status: { privacyStatus: "public", selfDeclaredMadeForKids: false, embeddable: true },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!start.ok) throw new Error(youtubeError(start.status, await start.json().catch(() => ({}))));
    const where = start.headers.get("location");
    if (!where) throw new Error("YouTube didn't say where to send the video.");
    const put = await fetch(where, { method: "PUT", headers: { "content-type": "video/mp4" }, body: bytes, signal: AbortSignal.timeout(15 * 60_000) });
    const j = (await put.json().catch(() => ({}))) as any;
    if (!put.ok || !j.id) throw new Error(youtubeError(put.status, j));
    // An unaudited app's upload comes back locked to private, whatever was asked for.
    const now = await yt<any>("GET", `https://www.googleapis.com/youtube/v3/videos?part=status&id=${j.id}`).catch(() => undefined);
    return { id: j.id, public: (now?.items?.[0]?.status?.privacyStatus ?? j.status?.privacyStatus) === "public" };
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/**
 * The video untouched, and a new sound: the song from his start point, cut to the video's length, faded in
 * and out. With keep, his own sound stays on top and the song sits under it. A Reel whose sound was
 * Instagram's (silent) never keeps it.
 */
export async function mixArgs(video: string, s: Short, out: string): Promise<string[]> {
  const m = s.music!;
  const song = trackFile(m.track);
  if (!song) throw new Error("That song isn't in the library any more.");
  const seconds = (await probeVideo(video).then((v) => v.duration, () => 0)) || s.seconds || 60;
  const fade = `afade=t=in:st=0:d=0.3,afade=t=out:st=${Math.max(0, seconds - 1.5).toFixed(2)}:d=1.5`;
  const keep = m.keep && !s.silent && (await hasAudio(video));
  const filter = keep
    ? `[1:a]volume=0.3[m];[0:a:0][m]amix=inputs=2:duration=first:normalize=0,${fade}[a]`
    : `[1:a]atrim=0:${seconds.toFixed(2)},${fade}[a]`;
  return [
    "-hide_banner", "-loglevel", "error", "-y", "-i", video,
    // A song shorter than the video loops rather than leaving silence at the end.
    "-stream_loop", "-1", "-ss", String(m.start), "-i", song,
    "-filter_complex", filter, "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
    "-t", seconds.toFixed(2), "-movflags", "+faststart", out,
  ];
}

// ---------- the dashboard ----------

export async function shortsBoard() {
  const [st, token] = await Promise.all([readState(), readToken()]);
  const keys = await fs.access(path.join(googleDir, "gcp-oauth.keys.json")).then(() => true, () => false);
  return {
    ready: keys,
    connected: !!token && !token.expired,
    expired: !!token?.expired,
    channel: token?.channelTitle,
    auto: st.auto,
    tracks: st.tracks ?? [],
    items: Object.values(st.items).filter((s) => s.status !== "dropped" || Date.now() - s.at < 7 * 24 * 3600_000).sort((a, b) => b.at - a.at).slice(0, 40)
      .map(({ messageId: _m, ...s }) => s),
  };
}
export const shortsWaiting = async (): Promise<number> => Object.values((await readState()).items).filter((s) => s.status === "waiting").length;
/** The song picked on the dashboard, saved as soon as he picks it so Post from Telegram uses it too. */
export async function setShortMusic(key: string, v: unknown): Promise<void> {
  const music = await musicFrom(v);
  const ok = await change((s) => {
    const x = s.items[key];
    if (!x || (x.status !== "waiting" && x.status !== "failed")) return false;
    x.music = music;
    return true;
  });
  if (!ok) throw new Error("That Short isn't waiting any more.");
  const s = (await readState()).items[key];
  if (s) await tell(s);
}
export async function setShortsAuto(on: unknown): Promise<void> {
  if (typeof on !== "boolean") throw new Error("auto is true or false");
  await change((s) => { s.auto = on; });
}

/** Call once, after createBot. */
export function startShorts(bot: Bot): void {
  telegram = bot.api;
  bot.callbackQuery(/^yts:(post|drop):(\d{1,30})$/, async (ctx) => {
    const [, action, id] = ctx.match;
    await ctx.answerCallbackQuery({ text: action === "post" ? "Uploading…" : "Not posting." });
    const r = await decideShort(`ig:${id}`, action as "post" | "drop");
    if (!r.ok) await ctx.reply(r.message).catch(() => {});
  });
  void (async () => {
    for (const x of Object.values((await readState()).items)) {
      if (x.status === "waiting" && x.silent && !x.music && !x.picked) await pickSong(x.key).catch((err) => log.warn(`shorts: no song for ${x.key}: ${(err as Error).message}`));
    }
  })();
  // A restart cuts off an upload; it may or may not have landed, so it's offered again, not retried.
  void change((s) => {
    for (const x of Object.values(s.items)) if (x.status === "uploading") Object.assign(x, { status: "failed", error: "Rook restarted mid-upload. Check YouTube Studio before posting it again." });
  }).catch((err) => log.error("shorts", err));
}
