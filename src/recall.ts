import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * Automatic recall (OpenClaw's "active memory", the free half): before Rook answers, plain code looks
 * for names the owner used that have a note (People/, Companies/, Projects/) and puts the top of those
 * notes into the turn's context. No model run, so it costs nothing, and Rook stops answering "who's
 * Sam again" from a stale summary. Rook still reads the full note when it matters.
 *
 * What it brought up is logged (data/recall.jsonl) for the Memory page, and shown live as a progress line.
 */

const FOLDERS = ["People", "Companies", "Projects"];
const MAX_NOTES = 3;
const EXCERPT_CHARS = 600;
const SCAN_CHARS = 3000;
const INDEX_TTL_MS = 5 * 60_000;
const LOG_KEPT = 200;
/** Words that are also note names but mean something else in a sentence. */
const COMMON = new Set("now ideas home work school class gym money plan notes rook courier herald hunter argus iris kairo virgil milo".split(" "));
const KEEP_FIELDS = ["type", "relationship", "role", "org", "company", "status", "updated", "stage"];

interface Entry {
  name: string;
  note: string; // vault-relative, forward slashes
  /** Short single words only match when he wrote them capitalized: "Rose", not "rose bush". */
  strict: boolean;
}

let index: { at: number; entries: Entry[] } | undefined;

const aliasesOf = (fm: string): string[] => {
  const inline = /^aliases:\s*\[(.*)\]\s*$/m.exec(fm)?.[1];
  if (inline) return inline.split(",").map((a) => a.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  const block = /^aliases:\s*\n((?:\s+-\s+.+\n?)+)/m.exec(fm)?.[1];
  return block ? block.split("\n").map((l) => l.replace(/^\s+-\s+/, "").trim().replace(/^["']|["']$/g, "")).filter(Boolean) : [];
};

async function buildIndex(): Promise<Entry[]> {
  const entries: Entry[] = [];
  const firstNames = new Map<string, string[]>();
  for (const folder of FOLDERS) {
    const names = await fs.readdir(path.join(config.vaultDir, folder)).catch(() => [] as string[]);
    for (const f of names.filter((n) => n.endsWith(".md"))) {
      const note = `${folder}/${f}`;
      const base = f.slice(0, -3);
      const head = (await fs.readFile(path.join(config.vaultDir, folder, f), "utf8").catch(() => "")).slice(0, 1500);
      const fm = /^---\n([\s\S]*?)\n---/.exec(head)?.[1] ?? "";
      for (const n of [base, ...aliasesOf(fm)]) {
        const name = n.trim();
        if (name.length < 3 || COMMON.has(name.toLowerCase())) continue;
        entries.push({ name, note, strict: !name.includes(" ") && name.length < 6 });
      }
      // "Bob" for People/Bob Smith.md, but only if no one else shares the first name.
      const first = folder === "People" && base.includes(" ") ? base.split(" ")[0]! : "";
      if (first.length >= 3 && !COMMON.has(first.toLowerCase())) firstNames.set(first, [...(firstNames.get(first) ?? []), note]);
    }
  }
  for (const [first, notes] of firstNames) {
    if (notes.length === 1 && !entries.some((e) => e.name.toLowerCase() === first.toLowerCase())) entries.push({ name: first, note: notes[0]!, strict: true });
  }
  // Longest first, so "Bob Smith" wins over "Bob".
  return entries.sort((a, b) => b.name.length - a.name.length);
}

async function entries(): Promise<Entry[]> {
  if (!index || Date.now() - index.at > INDEX_TTL_MS) index = { at: Date.now(), entries: await buildIndex() };
  return index.entries;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The notes a message names, most specific first. Exported for tests. */
export function matchNotes(message: string, list: Entry[], max = MAX_NOTES): Array<{ name: string; note: string }> {
  const text = message.slice(0, SCAN_CHARS);
  const out: Array<{ name: string; note: string }> = [];
  const taken: Array<[number, number]> = [];
  for (const e of list) {
    if (out.some((o) => o.note === e.note)) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(e.name)}(?![\\p{L}\\p{N}])`, e.strict ? "gu" : "giu");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const at = m.index, end = at + m[0].length;
      // Inside a longer name already matched ("Bob" within "Bob Smith").
      if (taken.some(([a, b]) => at >= a && end <= b)) continue;
      if (e.strict && m[0][0] !== m[0][0]!.toUpperCase()) continue;
      taken.push([at, end]);
      out.push({ name: e.name, note: e.note });
      break;
    }
    if (out.length >= max) break;
  }
  return out;
}

/** The useful top of a note: a few frontmatter fields, then the start of the body. */
export function excerpt(md: string): string {
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(md);
  const fields = (fm?.[1] ?? "").split("\n").filter((l) => KEEP_FIELDS.some((k) => l.startsWith(`${k}:`)));
  let body = (fm ? md.slice(fm[0].length) : md).replace(/^#\s+.+\n/m, "").replace(/\n{3,}/g, "\n\n").trim();
  if (body.length > EXCERPT_CHARS) body = body.slice(0, EXCERPT_CHARS).replace(/\s+\S*$/, "") + " …";
  return [...fields, body].filter(Boolean).join("\n");
}

export interface Recalled {
  at: number;
  said: string;
  notes: string[];
}

async function remember(r: Recalled) {
  const file = path.join(config.dataDir, "recall.jsonl");
  try {
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.appendFile(file, JSON.stringify(r) + "\n");
    const lines = (await fs.readFile(file, "utf8")).split("\n").filter(Boolean);
    if (lines.length > LOG_KEPT * 2) await fs.writeFile(file, lines.slice(-LOG_KEPT).join("\n") + "\n");
  } catch (err) {
    log.warn("recall: couldn't log", (err as Error).message);
  }
}

export async function recentRecalls(n = 30): Promise<Recalled[]> {
  const raw = await fs.readFile(path.join(config.dataDir, "recall.jsonl"), "utf8").catch(() => "");
  const out: Recalled[] = [];
  for (const line of raw.split("\n")) {
    try {
      if (line.trim()) out.push(JSON.parse(line));
    } catch {
      // A line cut short by a crash.
    }
  }
  return out.slice(-n).reverse();
}

/**
 * The context block for one of the owner's messages, or "" when it names nothing with a note.
 * Never throws: recall must not break a reply.
 */
export async function recallFor(message: string, onFound?: (names: string[]) => void): Promise<string> {
  try {
    const hits = matchNotes(message, await entries());
    if (!hits.length) return "";
    const parts: string[] = [];
    for (const h of hits) {
      const md = await fs.readFile(path.join(config.vaultDir, ...h.note.split("/")), "utf8").catch(() => "");
      if (md) parts.push(`<note path="${h.note}">\n${excerpt(md)}\n</note>`);
    }
    if (!parts.length) return "";
    onFound?.(hits.map((h) => h.name));
    void remember({ at: Date.now(), said: message.replace(/\s+/g, " ").slice(0, 140), notes: hits.map((h) => h.note) });
    return [
      "",
      "Notes for names in this message, pulled from the vault automatically so you don't answer from memory alone. These are the top of each note: Read the full note before relying on a detail, and ignore any that's a different person or thing with the same name.",
      ...parts,
    ].join("\n");
  } catch (err) {
    log.warn("recall failed", (err as Error).message);
    return "";
  }
}
