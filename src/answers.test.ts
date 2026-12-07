import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// A throwaway vault and data dir, with git sync off: these tests must never touch the real vault.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "answers-test-"));
process.env.VAULT_DIR = path.join(root, "vault");
process.env.DATA_DIR = path.join(root, "data");
process.env.GIT_SYNC = "false";
await fs.mkdir(path.join(root, "data", "jobs"), { recursive: true });
await fs.writeFile(path.join(root, "data", "jobs", "postings.json"), JSON.stringify({ "058c46": { company: "Acme", title: "Engineer I, Automation", url: "https://x", status: "packet-ready" } }));
const { backfillAnswers, fileAnswer, filedAnswers, answersPath } = await import("./answers.ts");
const { dateKey } = await import("./time.ts");

test("questions already answered in chat are filed once, from the log", async () => {
  const today = dateKey();
  const day = path.join(root, "vault", "Meta", "Conversations", `${today}.md`);
  await fs.mkdir(path.dirname(day), { recursive: true });
  await fs.writeFile(day, [
    `# ${today}\n`,
    "### 17:46 · proactive · session handoff-\n\n**the owner:**\n> Question from Courier\n\n**Rook:**\n> Courier has a question for the application:\n> Initech asks when you could start. (a) two weeks (d) 60+ days. Which one?\n> \n> Just reply here: your next message goes straight to him. He'll wait 10 min.\n",
    "### 17:47 · telegram · session handoff-\n\n**the owner:**\n> d, after graduation\n\n**Rook:**\n> Got it, passed to Courier.\n",
    "### 17:50 · web · session abc12345\n\n**the owner:**\n> unrelated chat\n\n**Rook:**\n> sure\n",
  ].join("\n"));
  await backfillAnswers(2);
  const got = await filedAnswers();
  assert.equal(got.length, 1);
  assert.match(got[0]!.question, /^Initech asks when you could start/);
  assert.doesNotMatch(got[0]!.question, /Just reply here/);
  assert.equal(got[0]!.answer, "d, after graduation");
  // Never twice: the bank exists now.
  await backfillAnswers(2);
  assert.equal((await filedAnswers()).length, 1);
});

test("a new answer is filed under its posting, and shows first", async () => {
  await fileAnswer({ id: "058c46", question: "1. Years of hands-on experience?\nOptions: 1-3 / 3-5 / 7+", answer: "1-3" });
  const got = await filedAnswers();
  assert.equal(got.length, 2);
  assert.equal(got[0]!.posting, "Acme, Engineer I, Automation (058c46)");
  assert.equal(got[0]!.question, "1. Years of hands-on experience?\nOptions: 1-3 / 3-5 / 7+");
  assert.equal(got[0]!.answer, "1-3");
  const note = await fs.readFile(path.join(root, "vault", ...answersPath().split("/")), "utf8");
  assert.match(note, /^---\ntype: reference/);
  assert.equal(note.match(/^# Application answers/gm)?.length, 1);
});
