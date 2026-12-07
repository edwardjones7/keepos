import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * Real covers for the reading shelf, from Open Library (free, no key). The service looks a book up
 * once by title and author (nothing else is sent), keeps the image in data/covers and serves it from
 * the dashboard's own origin: its CSP allows only 'self' images, and the owner's phone never talks to
 * Open Library itself. A wrong edition can be swapped for the next match, or the cover turned off.
 */

const DIR = () => path.join(config.dataDir, "covers");
export const coverDir = DIR;
const INDEX = () => path.join(DIR(), "index.json");
const UA = "KeepOS/1.0 (personal reading shelf)";
/** A book with no cover found is looked up again after this long: Open Library keeps growing. */
const RETRY_MS = 7 * 86400_000;

interface Entry {
  /** The image in data/covers, or null when there's none (yet, or on purpose). */
  file: string | null;
  tried: number;
  /** Open Library cover ids for this book, best match first, and the one in use. */
  candidates: number[];
  pick: number;
  /** The owner turned the cover off: the shelf shows its own design. */
  none?: boolean;
  /** Bumped on every change, so the browser doesn't keep showing the old image. */
  v: number;
}
type Index = Record<string, Entry>;

let index: Index | null = null;
async function load(): Promise<Index> {
  if (index) return index;
  try {
    index = JSON.parse(await fs.readFile(INDEX(), "utf8")) as Index;
  } catch {
    index = {};
  }
  return index;
}
async function save() {
  await fs.mkdir(DIR(), { recursive: true });
  await fs.writeFile(INDEX(), JSON.stringify(index, null, 2));
}

const safeId = (id: string) => /^[a-z0-9][a-z0-9-]{0,80}$/.test(id);

export interface CoverBook { id: string; title: string; author: string; total: number | null; isbn?: string }
export interface Found { author?: string; pages?: number }

async function search(b: CoverBook): Promise<{ covers: number[] } & Found> {
  const q = new URLSearchParams({ title: b.title, fields: "cover_i,author_name,number_of_pages_median", limit: "12" });
  if (b.author) q.set("author", b.author);
  const res = await fetch(`https://openlibrary.org/search.json?${q}`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Open Library search answered ${res.status}`);
  const docs = ((await res.json()) as { docs?: Array<{ cover_i?: number; author_name?: string[]; number_of_pages_median?: number }> }).docs ?? [];
  const top = docs[0];
  return {
    covers: [...new Set(docs.map((d) => d.cover_i).filter((c): c is number => typeof c === "number" && c > 0))],
    author: top?.author_name?.[0],
    pages: top?.number_of_pages_median,
  };
}

const download = (id: string, cover: number) => fetchImage(`${id}.jpg`, `https://covers.openlibrary.org/b/id/${cover}-M.jpg?default=false`);

async function fetchImage(file: string, url: string): Promise<string | null> {
  const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res?.ok || !String(res.headers.get("content-type")).startsWith("image/")) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  // Open Library's "no image" placeholder is a tiny GIF; a real cover is several KB.
  if (buf.length < 2000) return null;
  await fs.mkdir(DIR(), { recursive: true });
  await fs.writeFile(path.join(DIR(), file), buf);
  return file;
}

/** The cover of the very edition he scanned, saved as <id>.jpg: from the scan's preview if it's still here. */
async function isbnCover(id: string, isbn: string): Promise<string | null> {
  const file = `${id}.jpg`;
  const seen = path.join(DIR(), `isbn-${isbn}.jpg`);
  if (await fs.copyFile(seen, path.join(DIR(), file)).then(() => true, () => false)) return file;
  return fetchImage(file, `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg?default=false`);
}

/** Book id → the URL its cover is served at, for every book that has one. */
export async function coverUrls(): Promise<Record<string, string>> {
  const idx = await load();
  return Object.fromEntries(Object.entries(idx).filter(([, e]) => e.file && !e.none).map(([id, e]) => [id, `/book-cover/${id}.jpg?v=${e.v}`]));
}

/** The cached image for a book, or null. */
export async function coverFile(id: string): Promise<string | null> {
  if (!safeId(id)) return null;
  // A scanned book's cover, shown before he's put it on a shelf.
  if (/^isbn-\d{13}$/.test(id) || /^photo-[0-9a-f]{12}$/.test(id)) {
    const abs = path.join(DIR(), `${id}.jpg`);
    return (await fs.stat(abs).then(() => true, () => false)) ? abs : null;
  }
  const e = (await load())[id];
  return e?.file && !e.none ? path.join(DIR(), e.file) : null;
}

let busy = false;
/**
 * Look up every book that hasn't been tried (or came up empty a week ago), one at a time. fill() gets
 * the author and page count Open Library has, for books that are missing them.
 */
export async function ensureCovers(books: CoverBook[], fill: (b: CoverBook, found: Found) => void): Promise<boolean> {
  if (!config.bookCovers || busy) return false;
  busy = true;
  let changed = false;
  try {
    const idx = await load();
    for (const b of books) {
      if (!safeId(b.id)) continue;
      const e = idx[b.id];
      if (e && (e.file || e.none || Date.now() - e.tried < RETRY_MS)) continue;
      try {
        const found = await search(b);
        const file = (b.isbn ? await isbnCover(b.id, b.isbn) : null) ?? (found.covers.length ? await download(b.id, found.covers[0]!) : null);
        idx[b.id] = { file, tried: Date.now(), candidates: found.covers, pick: 0, v: (e?.v ?? 0) + 1 };
        await save();
        changed = true;
        if ((!b.author && found.author) || (!b.total && found.pages)) fill(b, { author: b.author ? undefined : found.author, pages: b.total ? undefined : found.pages });
        log.info(`covers: ${b.title}: ${file ? "found a cover" : "no cover on Open Library"}`);
      } catch (err) {
        log.warn(`covers: couldn't look up ${b.title}`, (err as Error).message);
        idx[b.id] = { file: null, tried: Date.now(), candidates: [], pick: 0, v: (e?.v ?? 0) + 1 };
        await save();
      }
      // Gentle on a free service.
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    busy = false;
  }
  return changed;
}

/** His own photo of the cover (src/cover-photo.ts) becomes the book's cover, as a scanned edition's does. */
export async function useCoverPhoto(id: string, photo: string): Promise<void> {
  if (!safeId(id) || !/^photo-[0-9a-f]{12}$/.test(photo)) throw new Error("Bad cover photo.");
  const idx = await load();
  const file = `${id}.jpg`;
  await fs.copyFile(path.join(DIR(), `${photo}.jpg`), path.join(DIR(), file));
  const e = idx[id];
  idx[id] = { file, tried: Date.now(), candidates: e?.candidates ?? [], pick: -1, v: (e?.v ?? 0) + 1 };
  await save();
}

/** The owner's say on a cover: the next match (a different edition), none at all, or back to the best match. */
export async function changeCover(b: CoverBook, action: "next" | "none" | "auto"): Promise<void> {
  if (!safeId(b.id)) throw new Error("That book isn't on the shelf.");
  const idx = await load();
  const e = idx[b.id] ?? { file: null, tried: 0, candidates: [], pick: 0, v: 0 };
  if (action === "none") {
    idx[b.id] = { ...e, none: true, v: e.v + 1 };
    return save();
  }
  if (!e.candidates.length || action === "auto") e.candidates = (await search(b)).covers;
  if (!e.candidates.length) throw new Error(`Open Library has no cover for ${b.title}. Check the title and author are right.`);
  // Some ids have no image behind them: walk on until one downloads, at most once round.
  let pick = action === "next" ? e.pick : -1;
  for (let i = 0; i < e.candidates.length; i++) {
    pick = (pick + 1) % e.candidates.length;
    const file = await download(b.id, e.candidates[pick]!);
    if (file) {
      idx[b.id] = { file, tried: Date.now(), candidates: e.candidates, pick, v: e.v + 1 };
      return save();
    }
  }
  throw new Error(`None of Open Library's covers for ${b.title} would load.`);
}

const looked = new Map<string, { at: number; found: Found }>();
/**
 * Page count and author for a title, while the owner is still typing it into the add form, so he doesn't
 * have to go find the number. Cached for the day: the form asks again on every pause in his typing.
 */
export async function lookupBook(title: string, author = ""): Promise<Found> {
  title = title.trim().slice(0, 160);
  author = author.trim().slice(0, 120);
  if (title.length < 3 || !config.bookCovers) return {};
  const key = `${title}\n${author}`.toLowerCase();
  const hit = looked.get(key);
  if (hit && Date.now() - hit.at < 86400_000) return hit.found;
  const { author: a, pages } = await search({ id: "", title, author, total: null });
  const found: Found = { ...(a ? { author: a } : {}), ...(pages ? { pages } : {}) };
  if (looked.size > 200) looked.clear();
  looked.set(key, { at: Date.now(), found });
  return found;
}

/** 13 digits from a scanned or typed ISBN (13 or 10, dashes and all), or null if the check digit is wrong. */
export function normIsbn(code: string): string | null {
  const c = String(code).toUpperCase().replace(/[^0-9X]/g, "");
  if (/^\d{9}[\dX]$/.test(c)) {
    const ten = [...c].reduce((s, d, i) => s + (d === "X" ? 10 : Number(d)) * (10 - i), 0);
    if (ten % 11) return null;
    const core = `978${c.slice(0, 9)}`;
    return core + ((10 - ([...core].reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10);
  }
  if (!/^97[89]\d{10}$/.test(c)) return null;
  const sum = [...c].reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0);
  return sum % 10 ? null : c;
}

export interface Scanned { isbn: string; title: string; author: string; pages: number | null; cover: string | null }
const scanned = new Map<string, Scanned>();

/**
 * A book from its barcode: Open Library first, Google Books when Open Library doesn't know the
 * edition. Only the ISBN is sent. The cover is saved here as isbn-<n>.jpg so the page can show it
 * (its CSP allows only its own images), and reused when the book goes on the shelf.
 */
export async function lookupIsbn(code: string): Promise<Scanned> {
  const isbn = normIsbn(code);
  if (!isbn) throw new Error("That isn't a book's barcode. Look for the one starting 978 or 979, usually on the back.");
  const hit = scanned.get(isbn);
  if (hit) return hit;
  const get = (url: string) => fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  let title = "", author = "", pages: number | null = null, coverId: number | undefined, thumb = "";
  const ol = (await get(`https://openlibrary.org/search.json?isbn=${isbn}&fields=title,subtitle,author_name,number_of_pages_median,cover_i&limit=1`)) as { docs?: Array<{ title?: string; author_name?: string[]; number_of_pages_median?: number; cover_i?: number }> } | null;
  const d = ol?.docs?.[0];
  if (d?.title) { title = d.title; author = d.author_name?.[0] ?? ""; pages = d.number_of_pages_median ?? null; coverId = d.cover_i; }
  if (!title || !pages) {
    const gb = (await get(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`)) as { items?: Array<{ volumeInfo?: { title?: string; authors?: string[]; pageCount?: number; imageLinks?: { thumbnail?: string } } }> } | null;
    const v = gb?.items?.[0]?.volumeInfo;
    if (v?.title) {
      title ||= v.title;
      author ||= v.authors?.[0] ?? "";
      pages ||= v.pageCount || null;
      thumb = v.imageLinks?.thumbnail?.replace(/^http:/, "https:") ?? "";
    }
  }
  if (!title) throw new Error(`Couldn't find ISBN ${isbn} on Open Library or Google Books. Scan its cover or type the title instead.`);
  const file = `isbn-${isbn}.jpg`;
  const got = config.bookCovers
    ? (await fetchImage(file, `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg?default=false`))
      ?? (coverId ? await fetchImage(file, `https://covers.openlibrary.org/b/id/${coverId}-M.jpg?default=false`) : null)
      ?? (thumb ? await fetchImage(file, thumb) : null)
    : null;
  const out: Scanned = { isbn, title, author, pages, cover: got ? `/book-cover/isbn-${isbn}.jpg` : null };
  if (scanned.size > 100) scanned.clear();
  scanned.set(isbn, out);
  return out;
}

export interface Suggestion { title: string; author: string; year: number | null; pages: number | null }
/** Study guides and knock-offs that crowd the real book out of a search. */
const KNOCKOFF = /\b(summary|summaries|workbook|journal|analysis|study guide|companion|resumo|resumen|key takeaways|cliffs ?notes|sparknotes|trivia|quiz|in \d+ minutes)\b/i;
const suggested = new Map<string, { at: number; list: Suggestion[] }>();
const words = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/**
 * Books whose title or author fit what he's typed so far, best first: "fast & slow daniel" finds
 * Thinking, Fast and Slow. The last word counts as a prefix while he's still typing it. Only what
 * he typed is sent, to Open Library.
 */
export async function suggestBooks(typed: string): Promise<Suggestion[]> {
  const ws = words(typed).slice(0, 8);
  const q = ws.join(" ");
  if (q.length < 3) return [];
  const typing = !/\s$/.test(typed);
  const key = `${q}${typing ? "*" : ""}`;
  const hit = suggested.get(key);
  if (hit && Date.now() - hit.at < 86400_000) return hit.list;
  type Doc = { title?: string; author_name?: string[]; number_of_pages_median?: number; first_publish_year?: number; edition_count?: number };
  const search = (query: string) => fetch(`https://openlibrary.org/search.json?${new URLSearchParams({ q: query, fields: "title,author_name,number_of_pages_median,first_publish_year,edition_count", limit: "20" })}`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(8_000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ docs?: Doc[] }>) : { docs: [] })).then((j) => j.docs ?? [], () => [] as Doc[]);
  const docs = (await Promise.all([search(q), typing && ws.at(-1)!.length >= 2 ? search(`${q}*`) : Promise.resolve([] as Doc[])])).flat();
  const wantsGuides = KNOCKOFF.test(q);
  // "Thinking Fast and Slow by Daniel Kahneman" by someone else: a knock-off naming the real author.
  const realAuthors = [...new Set(docs.filter((d) => (d.edition_count ?? 0) >= 5).map((d) => d.author_name?.[0]?.toLowerCase()).filter((a): a is string => !!a && a.length > 4))];
  const seen = new Set<string>();
  const scored = docs.flatMap((d) => {
    if (!d.title || (!wantsGuides && KNOCKOFF.test(d.title))) return [];
    const author = d.author_name?.[0] ?? "";
    if (realAuthors.some((a) => a !== author.toLowerCase() && d.title!.toLowerCase().includes(a))) return [];
    const id = `${d.title.toLowerCase()}|${author.toLowerCase()}`;
    if (seen.has(id)) return [];
    seen.add(id);
    const have = words(`${d.title} ${author}`);
    const hits = ws.filter((w, i) => (i === ws.length - 1 && typing ? have.some((h) => h.startsWith(w)) : have.includes(w))).length;
    return [{ s: { title: d.title, author, year: d.first_publish_year ?? null, pages: d.number_of_pages_median ?? null }, hits, score: hits * 10 + Math.log10((d.edition_count ?? 0) + 1) * 4 }];
  });
  // Every word should land, one slip allowed in a long query; if nothing fits that well, Open Library's own order.
  const need = ws.length - (ws.length >= 4 ? 1 : 0);
  const good = scored.filter((x) => x.hits >= need);
  const list = (good.length ? good : scored.filter((x) => x.hits > 0)).sort((a, b) => b.score - a.score).slice(0, 6).map((x) => x.s);
  if (suggested.size > 300) suggested.clear();
  suggested.set(key, { at: Date.now(), list });
  return list;
}
