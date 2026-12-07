import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Songs for Shorts without the owner uploading files: Openverse's audio search, which indexes Jamendo's
 * Creative Commons music, needs no key, and says each track's licence. YouTube's own Audio Library has no
 * API, and trending Shorts sounds can only be added in YouTube's app, so this is what can be picked here.
 *
 * Only CC BY and CC0. BY-SA would put the whole Short under that licence, and NC rules out a channel that
 * makes money. CC BY needs a credit, which goes in the description (see creditLine).
 */
const API = "https://api.openverse.org/v1/audio/";
const UA = "KeepOS/1.0 (personal dashboard)";
/** Shorter than this can't carry a Short; longer is usually a DJ mix. */
const MIN_S = 20, MAX_S = 8 * 60;

export interface FoundSong {
  /** Openverse's id. */
  id: string;
  name: string;
  creator: string;
  seconds: number;
  license: "by" | "cc0";
  /** Plays in the browser for a preview. */
  preview: string;
  landing: string;
  tags: string[];
}

/** Moods the dashboard offers as one-tap searches, and what each searches for. */
export const MOODS: Record<string, string> = {
  upbeat: "upbeat",
  chill: "chill",
  cinematic: "cinematic",
  electronic: "electronic",
  ambient: "ambient",
  piano: "piano",
  epic: "epic",
  funky: "funk",
};

function toSong(r: any): FoundSong | undefined {
  const seconds = Math.round((Number(r?.duration) || 0) / 1000);
  const license = String(r?.license || "").toLowerCase();
  if (r?.mature || (license !== "by" && license !== "cc0") || seconds < MIN_S || seconds > MAX_S) return undefined;
  if (!/^https:\/\//.test(String(r.url || "")) || !/^[0-9a-f-]{36}$/.test(String(r.id || ""))) return undefined;
  return {
    id: r.id,
    name: String(r.title || "Untitled").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 120),
    creator: String(r.creator || "Unknown").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 80),
    seconds,
    license,
    preview: r.url,
    landing: /^https:\/\//.test(String(r.foreign_landing_url || "")) ? r.foreign_landing_url : "",
    tags: (r.tags || []).map((t: any) => String(t.name)).filter((t: string) => !/^speed_|^\d/.test(t)).slice(0, 5),
  };
}

const cache = new Map<string, { at: number; songs: FoundSong[] }>();
/** Up to 12 songs for a search, cached for half an hour so flipping between moods costs nothing. */
export async function findSongs(query: string): Promise<FoundSong[]> {
  const q = query.replace(/[^\p{L}\p{N} '-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!q) return [];
  const hit = cache.get(q);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.songs;
  const url = `${API}?${new URLSearchParams({ q, category: "music", license: "by,cc0", page_size: "20" })}`;
  const r = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(r.status === 429 ? "The music search is busy. Try again in a minute." : `The music search didn't answer (${r.status}).`);
  const j = (await r.json()) as { results?: unknown[] };
  const seen = new Set<string>();
  // Instrumentals of song length first: vocals fight a voiceover, and long DJ mixes rarely have a usable start.
  const fit = (s: FoundSong) => (s.tags.includes("instrumental") ? 1 : 0) + (s.seconds >= 60 && s.seconds <= 300 ? 1 : 0);
  const songs = (j.results || []).map(toSong).filter((s): s is FoundSong => !!s && !seen.has(s.preview) && !!seen.add(s.preview))
    .map((s, i) => ({ s, i })).sort((a, b) => fit(b.s) - fit(a.s) || a.i - b.i).map((x) => x.s).slice(0, 12);
  if (cache.size > 100) cache.clear();
  cache.set(q, { at: Date.now(), songs });
  return songs;
}

/** One song by id, read fresh from Openverse so a client can't hand us its own URL or licence. */
export async function songById(id: string): Promise<FoundSong> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("No such song.");
  const r = await fetch(`${API}${id}/`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(r.status === 404 ? "That song isn't in the catalog any more." : `The music search didn't answer (${r.status}).`);
  const s = toSong(await r.json());
  if (!s) throw new Error("That song can't go on a Short: its licence or length doesn't fit.");
  return s;
}

/**
 * The song's audio for a preview, fetched by the server: the dashboard's content policy only plays media
 * from itself, and opening the catalog's hosts to it would widen that for everything on the page.
 * The URL comes from a search this server ran, or from Openverse by id, never from the browser.
 */
export async function previewStream(id: string, range?: string): Promise<Response> {
  const known = [...cache.values()].flatMap((c) => c.songs).find((s) => s.id === id);
  const song = known ?? (await songById(id));
  return fetch(song.preview, { headers: { "user-agent": UA, ...(range && /^bytes=\d*-\d*$/.test(range) ? { range } : {}) }, redirect: "follow", signal: AbortSignal.timeout(60_000) });
}

/** The song's file, downloaded to a temp path the caller takes over. */
export async function downloadSong(s: FoundSong, maxBytes: number): Promise<string> {
  const r = await fetch(s.preview, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (!r.ok || !r.body) throw new Error(`Couldn't download the song (${r.status}).`);
  const tmp = path.join(os.tmpdir(), `rook-song-${crypto.randomBytes(4).toString("hex")}`);
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.length;
    if (n > maxBytes) throw new Error("That song's file is too big.");
    chunks.push(Buffer.from(c));
  }
  await fs.writeFile(tmp, Buffer.concat(chunks));
  return tmp;
}

/** What CC BY asks for: title, artist, licence, and where it's from. */
export function creditLine(s: Pick<FoundSong, "name" | "creator" | "license" | "landing">): string {
  return `♪ Music: "${s.name}" by ${s.creator}${s.license === "by" ? " (CC BY)" : ""}${s.landing ? ` ${s.landing}` : ""}`;
}

/**
 * Words to search for a Reel's song when Herald hasn't said: its caption and tags against the moods.
 * Code art and builds lean electronic; anything calm leans ambient.
 */
export function moodFor(text: string): string {
  const t = text.toLowerCase();
  if (/\b(calm|relax|slow|peace|zen|meditat|rain|night)\b/.test(t)) return "ambient";
  if (/\b(epic|launch|insane|crazy|huge|massive)\b/.test(t)) return "epic";
  if (/\b(rose|flower|lotus|butterfly|bloom|art|beautiful)\b/.test(t)) return "cinematic";
  return "electronic";
}
