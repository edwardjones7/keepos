import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { dateKey } from "./time.ts";
import * as vault from "./vault.ts";
import type { Dictionary, DictionaryEntry } from "./web-types.ts";

/**
 * The owner's dictionary: words he wants to keep, in the vault note Rook started (Knowledge/Dictionary.md).
 * The dashboard's Dictionary tab reads and edits the same note, in the same format Rook writes, so
 * Obsidian, Telegram ("add X to my dictionary") and the dashboard all stay one list:
 *
 *   **Word** (pro-nun-CI-a-tion): Definition. *Added 2026-11-08.*
 *
 * Entries stay alphabetical. Everything above the first entry (frontmatter, title, intro) is kept.
 */
export const DICTIONARY_PATH = "Knowledge/Dictionary.md";
const abs = () => path.join(config.vaultDir, ...DICTIONARY_PATH.split("/"));

const ENTRY = /^\*\*(.+?)\*\*(?:\s*\(([^)]*)\))?\s*:\s*(.*)$/;
const ADDED = /\s*\*Added (\d{4}-\d{2}-\d{2})\.?\*\s*$/;

// A function, not a constant: the service runs for days, so the date is taken when the note is made.
const newNote = () => `---
type: knowledge
domain: language
created: ${dateKey()}
updated: ${dateKey()}
tags: [dictionary, vocabulary, words]
---

# Dictionary

Words the owner wants to keep, alphabetical. Add new ones in order.
`;

export function parseDictionary(md: string): { head: string; entries: DictionaryEntry[] } {
  const lines = md.split(/\r?\n/);
  const first = lines.findIndex((l) => ENTRY.test(l));
  const head = (first < 0 ? lines : lines.slice(0, first)).join("\n").trimEnd();
  const entries: DictionaryEntry[] = [];
  for (const line of first < 0 ? [] : lines.slice(first)) {
    const m = ENTRY.exec(line.trim());
    if (m) {
      const added = ADDED.exec(m[3]!)?.[1];
      entries.push({ word: m[1]!.trim(), pronunciation: m[2]?.trim() || undefined, definition: m[3]!.replace(ADDED, "").trim(), added });
    } else if (line.trim() && entries.length) {
      // A definition that runs onto a second line belongs to the entry above.
      entries.at(-1)!.definition += ` ${line.trim()}`;
    }
  }
  return { head, entries };
}

const byWord = (a: DictionaryEntry, b: DictionaryEntry) => a.word.localeCompare(b.word, "en", { sensitivity: "base" });

export function renderDictionary(head: string, entries: DictionaryEntry[]): string {
  const today = dateKey();
  const top = /^updated:.*$/m.test(head) ? head.replace(/^updated:.*$/m, `updated: ${today}`) : head;
  const body = [...entries].sort(byWord).map((e) => {
    const def = e.definition.trim().replace(/\s+/g, " ");
    return `**${e.word}**${e.pronunciation ? ` (${e.pronunciation})` : ""}: ${def}${e.added ? ` *Added ${e.added}.*` : ""}`;
  });
  return `${top}\n\n${body.join("\n\n")}\n`;
}

export async function readDictionary(): Promise<Dictionary> {
  const md = await fs.readFile(abs(), "utf8").catch(() => "");
  return { path: DICTIONARY_PATH, entries: parseDictionary(md).entries.sort(byWord) };
}

const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const same = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" }) === 0;

/**
 * Add a word, or change one (`original` is the word being edited, so it can be renamed). Pulls first
 * and commits after, like Rook's own vault writes, so a word added from Telegram a minute ago survives.
 */
export async function saveWord(input: { word?: unknown; pronunciation?: unknown; definition?: unknown; original?: unknown }): Promise<Dictionary> {
  const word = clean(input.word, 80).replace(/\*/g, "");
  const definition = clean(input.definition, 1500);
  const pronunciation = clean(input.pronunciation, 80).replace(/[()]/g, "") || undefined;
  const original = clean(input.original, 80);
  if (!word) throw new Error("A word is required.");
  if (!definition) throw new Error("A definition is required.");
  await vault.pull();
  await vault.withGit(async () => {
    const md = await fs.readFile(abs(), "utf8").catch(() => newNote());
    const { head, entries } = parseDictionary(md);
    const at = entries.findIndex((e) => same(e.word, original || word));
    if (!original && at >= 0) throw new Error(`"${entries[at]!.word}" is already in your dictionary.`);
    if (original && at < 0) throw new Error(`"${original}" isn't in your dictionary anymore.`);
    if (original && !same(original, word) && entries.some((e) => same(e.word, word))) throw new Error(`"${word}" is already in your dictionary.`);
    const entry: DictionaryEntry = { word, pronunciation, definition, added: original ? entries[at]!.added : dateKey() };
    if (original) entries[at] = entry;
    else entries.push(entry);
    await fs.mkdir(path.dirname(abs()), { recursive: true });
    await fs.writeFile(abs(), renderDictionary(head, entries));
  });
  await vault.commit(`Rook: dictionary: ${original ? "edit" : "add"} ${word}`);
  return readDictionary();
}

export async function deleteWord(input: { word?: unknown }): Promise<Dictionary> {
  const word = clean(input.word, 80);
  if (!word) throw new Error("Which word?");
  await vault.pull();
  await vault.withGit(async () => {
    const md = await fs.readFile(abs(), "utf8").catch(() => "");
    const { head, entries } = parseDictionary(md);
    const kept = entries.filter((e) => !same(e.word, word));
    if (kept.length === entries.length) throw new Error(`"${word}" isn't in your dictionary.`);
    await fs.writeFile(abs(), renderDictionary(head, kept));
  });
  await vault.commit(`Rook: dictionary: remove ${word}`);
  return readDictionary();
}
