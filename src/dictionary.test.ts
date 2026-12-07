import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// A throwaway vault with git sync off: never the real one.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "dictionary-test-"));
process.env.VAULT_DIR = path.join(root, "vault");
process.env.DATA_DIR = path.join(root, "data");
process.env.GIT_SYNC = "false";
const { parseDictionary, renderDictionary, readDictionary, saveWord, deleteWord, DICTIONARY_PATH } = await import("./dictionary.ts");

// The note as Rook wrote it on 2026-11-08 (trimmed).
const NOTE = `---
type: knowledge
domain: language
created: 2026-11-08
updated: 2026-11-08
tags: [dictionary, vocabulary, words]
---

# Dictionary

Words the owner wants to keep, alphabetical. Add new ones in order.

**Ambiguous**: Open to more than one interpretation; having a double meaning.

**Armamentarium** (ar-muh-men-TAIR-ee-um): The full range of equipment, tools, techniques or resources available to someone for a particular purpose. *Added 2026-11-08.*

**Hapax legomenon** (HAY-paks leh-GOM-uh-non): A word or phrase that occurs only once in a given text. Plural: hapax legomena.
`;

test("Rook's note reads into entries and writes back the same", () => {
  const { head, entries } = parseDictionary(NOTE);
  assert.deepEqual(entries.map((e) => e.word), ["Ambiguous", "Armamentarium", "Hapax legomenon"]);
  assert.equal(entries[1]!.pronunciation, "ar-muh-men-TAIR-ee-um");
  assert.equal(entries[1]!.added, "2026-11-08");
  assert.doesNotMatch(entries[1]!.definition, /Added/);
  assert.match(head, /^# Dictionary$/m);
  const again = renderDictionary(head, entries).replace(/^updated: .*$/m, "updated: 2026-11-08");
  assert.equal(again, NOTE);
});

test("add, edit, rename and remove keep the note alphabetical", async () => {
  const file = path.join(root, "vault", ...DICTIONARY_PATH.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, NOTE);
  await saveWord({ word: "Laconic", definition: "Using very few words." });
  let d = await readDictionary();
  assert.deepEqual(d.entries.map((e) => e.word), ["Ambiguous", "Armamentarium", "Hapax legomenon", "Laconic"]);
  assert.ok(d.entries[3]!.added);
  await assert.rejects(saveWord({ word: "laconic", definition: "dup" }), /already in your dictionary/);
  await assert.rejects(saveWord({ word: "Terse" }), /definition is required/);
  await saveWord({ original: "Laconic", word: "Brusque", definition: "Abrupt or offhand in speech or manner." });
  d = await readDictionary();
  assert.deepEqual(d.entries.map((e) => e.word), ["Ambiguous", "Armamentarium", "Brusque", "Hapax legomenon"]);
  await deleteWord({ word: "ambiguous" });
  d = await readDictionary();
  assert.deepEqual(d.entries.map((e) => e.word), ["Armamentarium", "Brusque", "Hapax legomenon"]);
  assert.match(await fs.readFile(file, "utf8"), /^# Dictionary$/m);
});
