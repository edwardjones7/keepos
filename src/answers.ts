import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { parseLog, readLog } from "./archive.ts";
import { log } from "./log.ts";
import { dateKey } from "./time.ts";
import * as vault from "./vault.ts";
import type { FiledAnswer } from "./web-types.ts";

/**
 * Every question Courier asks the owner mid-application, with his answer, filed in the vault the moment
 * he answers (src/live.ts). Courier reads it through the `application` tool before asking anything
 * (src/jobs-mcp.mjs), so a question is asked once, not once per company. Code writes it rather than
 * Hunter, because a filing step in a prompt gets skipped. It's a plain note so the owner can fix an answer.
 */
export const answersPath = () => path.posix.join(config.agentsDir, "Hunter", "Answers.md");
const abs = () => path.join(config.vaultDir, ...answersPath().split("/"));

const HEADER = `---
type: reference
tags: [career, rook, agents]
---
# Application answers

Every question Courier asked the owner while filling in an application, and what he said, filed automatically when he answers (newest last). Courier reads this before asking anything, and Hunter folds the answers that hold for every application into [[Profile]]. Fix or delete anything that's wrong; Courier uses what's here.
`;

const quote = (s: string) => s.trim().split(/\r?\n/).map((l) => `> ${l}`.trimEnd()).join("\n");

function entry(at: number, title: string, question: string, answer: string): string {
  const when = new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at)).replace(",", "");
  return `\n## ${when} · ${title}\n\n**Courier asked:**\n${quote(question)}\n\n**the owner:**\n${quote(answer)}\n`;
}

/** "Acme Corp, Software Engineer (a1b2c3)" from the tracker, or just the id when it's gone. */
async function postingTitle(id?: string): Promise<string> {
  if (!id) return "No posting given";
  const db = JSON.parse(await fs.readFile(path.join(config.dataDir, "jobs", "postings.json"), "utf8").catch(() => "{}"));
  const p = db[id];
  return p ? `${p.company}, ${p.title} (${id})` : `Posting ${id}`;
}

async function appendEntries(text: string): Promise<void> {
  await fs.mkdir(path.dirname(abs()), { recursive: true });
  const exists = await fs.access(abs()).then(() => true, () => false);
  await fs.appendFile(abs(), (exists ? "" : HEADER) + text, "utf8");
}

/** File one answer and push it, so Courier's next application already has it. Never throws. */
export async function fileAnswer(a: { id?: string; question: string; answer: string; at?: number }): Promise<void> {
  try {
    const text = entry(a.at ?? Date.now(), await postingTitle(a.id), a.question, a.answer);
    await vault.pull();
    await vault.withGit(() => appendEntries(text));
    await vault.commit("Rook: file the owner's answer to Courier");
  } catch (err) {
    log.warn("could not file Courier's answer", (err as Error).message);
  }
}

/** The bank for the dashboard (Hunter's page), newest first. */
export async function filedAnswers(): Promise<FiledAnswer[]> {
  const body = await fs.readFile(abs(), "utf8").catch(() => "");
  const unquote = (s: string) => s.split(/\r?\n/).map((l) => l.replace(/^> ?/, "")).join("\n").trim();
  return body
    .split(/^## /m)
    .slice(1)
    .map((block) => {
      const head = block.slice(0, block.indexOf("\n")).trim();
      const [when, ...rest] = head.split(" · ");
      const q = block.match(/\*\*Courier asked:\*\*\r?\n([\s\S]*?)\r?\n\r?\n\*\*the owner:\*\*/);
      const ans = block.match(/\*\*the owner:\*\*\r?\n([\s\S]*)$/);
      return { when: when ?? "", posting: rest.join(" · "), question: unquote(q?.[1] ?? ""), answer: unquote(ans?.[1] ?? "") };
    })
    .filter((x) => x.question)
    .reverse();
}

/**
 * Once, when the bank doesn't exist yet: file the questions already answered in chat, from the
 * conversation log. Questions came in two shapes as this grew (Rook relaying, then Courier himself).
 */
export async function backfillAnswers(days = 14): Promise<void> {
  if (await fs.access(abs()).then(() => true, () => false)) return;
  const out: string[] = [];
  for (let d = days - 1; d >= 0; d--) {
    const date = dateKey(Date.now() - d * 86_400_000);
    let question: string | undefined;
    for (const e of parseLog((await readLog(date)) ?? "")) {
      if (e.kind !== "exchange") continue;
      if (e.channel === "proactive" && e.user.trim() === "Question from Courier") {
        question = e.rook.replace(/^Courier has a question for the application:\s*/i, "").replace(/\s*Just reply here:[\s\S]*$/i, "").trim();
      } else if (question && e.channel !== "proactive" && /^Got it, (passed to Courier|I'll use that)\.?$/i.test(e.rook.trim())) {
        out.push(entry(Date.parse(`${date}T${e.time}:00`), `From chat on ${date}`, question, e.user));
        question = undefined;
      }
    }
  }
  if (!out.length) return;
  await vault.withGit(() => appendEntries(out.join("")));
  await vault.commit("Rook: start the application answer bank from earlier chats");
  log.info(`filed ${out.length} earlier answer(s) to Courier in ${answersPath()}`);
}
