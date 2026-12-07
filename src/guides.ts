import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { runTask } from "./rook.ts";
import { bookFile, dayOf, type Book } from "./habits.mjs";

/**
 * A refresher guide for every book on the shelf: its main ideas, key terms and how to use them, so
 * The owner can get a book back without rereading it. Rook writes it once per book, in a run of its own,
 * into the book's note in the vault (Knowledge/Books/<Title>.md), the same note that collects his own
 * one-liners under Takeaways. One run per book, one at a time, never repeated unless he asks: these
 * share his Claude subscription.
 */

const FILE = () => path.join(config.dataDir, "book-guides.json");
/** A failed guide is tried again after this long, in case it was a usage limit or a blip. */
const RETRY_MS = 2 * 86400_000;
/** The heading every guide has; a note with it already has its guide, however it got there. */
const MARK = /^##\s+The big ideas\s*$/m;

export type GuideState = "writing" | "ready" | "failed";
interface Entry { state: GuideState; at: number; title: string }

let guides: Record<string, Entry> | null = null;
async function load() {
  if (!guides) {
    guides = await fs.readFile(FILE(), "utf8").then((t) => JSON.parse(t) as Record<string, Entry>, () => ({}));
    // The queue lives in memory: "writing" in the file at startup is a run a restart cut off. Write it again.
    for (const e of Object.values(guides)) if (e.state === "writing") Object.assign(e, { state: "failed", at: 0 });
  }
  return guides;
}
async function save() {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(FILE(), JSON.stringify(guides, null, 2));
}

export const guidePath = (title: string) => `Knowledge/Books/${bookFile(title)}.md`;
const noteText = (title: string) => fs.readFile(path.join(config.vaultDir, ...guidePath(title).split("/")), "utf8").catch(() => "");

/** Book id → where its guide stands, for the dashboard. */
export async function guideStates(): Promise<Record<string, { state: GuideState; at: number }>> {
  return Object.fromEntries(Object.entries(await load()).map(([id, e]) => [id, { state: e.state, at: e.at }]));
}

const queue: Book[] = [];
let running = false;

/** Queue a guide for every book that doesn't have one yet. force: write this one again even if it has one. */
export async function syncGuides(books: Book[], force?: string): Promise<void> {
  if (!config.bookGuides) return;
  const g = await load();
  let changed = false;
  for (const b of books) {
    const e = g[b.id];
    if (b.id !== force) {
      if (e?.state === "ready" || e?.state === "writing" || queue.some((q) => q.id === b.id)) continue;
      if (e?.state === "failed" && Date.now() - e.at < RETRY_MS) continue;
      // Written some other way (Rook in chat, the owner by hand): count it, don't write over it.
      if (MARK.test(await noteText(b.title))) { g[b.id] = { state: "ready", at: Date.now(), title: b.title }; changed = true; continue; }
    } else if (e?.state === "writing" || queue.some((q) => q.id === b.id)) continue;
    g[b.id] = { state: "writing", at: Date.now(), title: b.title };
    queue.push(b);
    changed = true;
  }
  if (changed) await save();
  void pump();
}

async function pump() {
  if (running) return;
  running = true;
  try {
    for (let b = queue.shift(); b; b = queue.shift()) {
      const g = await load();
      try {
        const r = await runTask("book-guide", guidePrompt(b), config.jobModel);
        const ok = MARK.test(await noteText(b.title));
        g[b.id] = { state: ok ? "ready" : "failed", at: Date.now(), title: b.title };
        log.info(`guides: ${b.title}: ${ok ? "written" : `not written (${r.text.trim().slice(0, 120)})`}`);
      } catch (err) {
        g[b.id] = { state: "failed", at: Date.now(), title: b.title };
        log.warn(`guides: ${b.title} failed`, (err as Error).message);
      }
      await save();
    }
  } finally {
    running = false;
  }
}

/** The guide as written, without what the dashboard shows on its own (frontmatter, title, his takeaways). */
export async function readGuide(b: Book): Promise<{ state: GuideState | null; markdown: string; path: string }> {
  const e = (await load())[b.id];
  const md = await noteText(b.title);
  const body = MARK.test(md)
    ? md.replace(/^---\n[\s\S]*?\n---\n?/, "").replace(/^#\s+.*\n+/m, "").replace(/\n##\s+Takeaways\s*\n[\s\S]*?(?=\n##\s|$)/, "\n").trim()
    : "";
  return { state: body ? "ready" : e?.state ?? null, markdown: body, path: guidePath(b.title) };
}

function guidePrompt(b: Book): string {
  const where = b.status === "finished" ? "finished" : b.status === "reading" ? `is reading (page ${b.page}${b.total ? ` of ${b.total}` : ""})` : b.status === "paused" ? "put down for now" : "stopped reading";
  const lines = b.takeaways.map((t) => `- ${t.text}`).join("\n");
  return `Write a refresher guide for a book the owner ${where}, so he can get its ideas back without rereading it.

Book: "${b.title}"${b.author ? ` by ${b.author}` : ""}${b.total ? `, ${b.total} pages` : ""}.
${lines ? `His own one-liners from it so far:\n${lines}\n` : ""}
Write it into ${guidePath(b.title)}. If the note exists, keep its frontmatter (add \`guide: ${dayOf()}\` to it) and keep its "## Takeaways" section exactly as it is, as the last section: those are the owner's own lines, and the service adds to them. If it doesn't exist, start it with this frontmatter:
---
type: book
title: "${b.title.replace(/"/g, "'")}"${b.author ? `\nauthor: "${b.author.replace(/"/g, "'")}"` : ""}
guide: ${dayOf()}
---

The guide, in this shape and order, above Takeaways:
# ${b.title}
*${b.author || "Author"}*

## In one line
One sentence: what the book argues, or what it's about.

## The big ideas
If the book is built on a numbered list (its 48 laws, 12 rules, 7 habits, and so on), cover every item on it, in the book's order, named as the book names it: "### 1. Never Outshine the Master", then one to three plain sentences: what it means and the story or example the book uses for it. Don't group or skip any; the whole list is the point.
Otherwise five to nine ideas. Each as "### 1. A short name for the idea", then two to four plain sentences: what it says, and the example, story or reasoning the book uses to make it stick.

## Key terms
Only if the book coins terms or frameworks: "- **Term**: what it means". Leave the section out otherwise.

## How to use it
Three to six concrete ways to put it to work, as bullets.

## If you remember one thing
One or two sentences.

Rules:
- What this book actually says, not general advice on its topic. If you don't know it well enough to be accurate, look it up (WebSearch, WebFetch) before writing. If you still can't be sure, write only what you can stand behind and say so in the one-line summary.
- No invented quotes. Quote only lines you're certain of, marked as quotes; otherwise paraphrase.
${b.status === "reading" ? "- He's partway through. Cover the book's ideas, but if it's fiction, don't give away the plot past where he is.\n" : ""}- Plain, direct sentences. No filler ("In this book, the author...").
- Touch no other file.

Reply with one line: "Guide written." or "Couldn't: <why>".`;
}
