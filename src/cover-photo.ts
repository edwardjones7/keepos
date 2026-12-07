import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { log } from "./log.ts";
import { runClaude } from "./claude.ts";
import { coverDir, lookupBook } from "./covers.ts";

/**
 * A book added from a photo of its front cover, for when its barcode won't scan (or it has none).
 * The photo is kept as photo-<hex>.jpg and becomes the book's cover when he shelves it, the way a
 * scanned edition's cover does. Reading the title off it takes a model run, so it's Haiku, and
 * only when he takes the photo. Open Library then fills in the author and page count from the title.
 */

const MAX_PHOTO_BYTES = 4_000_000;
export const photoName = (token: string) => (/^photo-[0-9a-f]{12}$/.test(token) ? `${token}.jpg` : null);

export interface CoverRead { photo: string; cover: string; title: string; author: string; pages: number | null }

export async function readCoverPhoto(dataUrl: string): Promise<CoverRead> {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw new Error("That isn't a photo.");
  const bytes = Buffer.from(m[2]!, "base64");
  if (bytes.length > MAX_PHOTO_BYTES) throw new Error("That photo is too big.");
  void sweepCoverPhotos();
  const photo = `photo-${randomBytes(6).toString("hex")}`;
  const file = path.join(coverDir(), `${photo}.jpg`);
  await fs.mkdir(coverDir(), { recursive: true });
  await fs.writeFile(file, bytes);

  let title = "", author = "";
  try {
    const r = await runClaude({
      prompt: `Read the image at ${file}. It's a photo of the front cover of a book. Reply with only a JSON object, nothing else: {"title": "...", "author": "..."}. Use the title and author as printed on the cover, with normal capitalisation, and leave out any subtitle, series name or tagline. Use an empty string for what you can't read; don't guess.`,
      systemPrompt: "You read book covers. You answer with one JSON object and nothing else.",
      channel: "job",
      model: "haiku",
      label: "cover-photo",
      cwd: coverDir(),
      timeoutMs: 90_000,
    });
    const j = JSON.parse(/\{[\s\S]*\}/.exec(r.text)?.[0] ?? "{}") as { title?: unknown; author?: unknown };
    title = typeof j.title === "string" ? j.title.trim().slice(0, 160) : "";
    author = typeof j.author === "string" ? j.author.trim().slice(0, 120) : "";
  } catch (err) {
    // A usage limit or a garbled answer only means he types the title himself.
    log.warn("cover photo: couldn't read the title", (err as Error).message);
  }
  let pages: number | null = null;
  if (title) {
    const found = await lookupBook(title, author).catch(() => ({}) as { author?: string; pages?: number });
    if (!author && found.author) author = found.author;
    pages = found.pages ?? null;
  }
  log.info(`cover photo: ${title ? `read "${title}"${author ? ` by ${author}` : ""}` : "no title read"}`);
  return { photo, cover: `/book-cover/${photo}.jpg`, title, author, pages };
}

/** Photos taken and never shelved, cleared after a day. */
async function sweepCoverPhotos(): Promise<void> {
  const names = await fs.readdir(coverDir()).catch(() => [] as string[]);
  for (const n of names) {
    if (!/^photo-[0-9a-f]{12}\.jpg$/.test(n)) continue;
    const abs = path.join(coverDir(), n);
    const st = await fs.stat(abs).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 86400_000) await fs.rm(abs, { force: true });
  }
}
