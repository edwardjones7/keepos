import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";
import * as vault from "./vault.ts";

/**
 * Standing orders (an idea from OpenClaw): programs Rook runs on its own authority instead of
 * messaging the owner about them. Each says what Rook may do, when, what still needs his OK, and what
 * it must never do. The note is in the vault and loaded into every run with the other core files,
 * so turning one off or rewriting it takes effect on the next message.
 *
 * Why: jobs kept reporting problems they were allowed to fix ("Now.md is stale, flagged for the
 * distill job"). A program turns that message into a done thing and a line in the log, which the
 * Jobs page shows per program.
 */

export const STANDING_PATH = "Standing Orders.md";
const LOG_FILE = () => path.join(config.dataDir, "standing-log.jsonl");
const LOG_KEPT_DAYS = 60;

const DEFAULT = `---
type: standing-orders
---

# Standing Orders

Programs Rook runs on its own authority, without asking first. Each one says what Rook may do, when, what still needs the owner's OK, and what it must never do. Rook reads this note on every run.

Edit freely. \`Status: off\` pauses a program. Anything not covered here still works the usual way: Rook asks.

## Keep Now.md current
Status: on
**Authority:** Edit [[Now]]. Delete lines in "Next 14 days" whose date has passed, bump \`updated:\`, and add anything from [[Master Schedule]] newly due inside 14 days.
**Trigger:** Any run that reads Now.md and finds it stale.
**Ask first:** Removing a goal, a project or a key number.
**Escalate:** Two sources disagree about a date: keep both, mark it, and say so once.
**Never:** Leave a stale line for another job to fix.

## Commitments become follow-ups
Status: on
**Authority:** When the owner says he'll do something by a time ("I'll send it tomorrow", "remind me Friday"), set one follow-up for it and add an unchecked box in today's Daily note.
**Trigger:** In conversation.
**Ask first:** Nothing.
**Escalate:** The time is unclear: pick the obvious one and say which in one short line.
**Never:** Set a follow-up for a vague intention, or more than one per commitment.

## File school dates
Status: on
**Authority:** File assignment, quiz and exam dates from Canvas, school email or chat into the course note and [[Master Schedule]]. Replace a guessed date when the real one arrives and note what it replaced.
**Trigger:** school-check, new school email, or the owner mentioning a date.
**Ask first:** Nothing.
**Escalate:** A date that moved closer by more than two days: tell him once.
**Never:** Do graded work.

## Keep people notes current
Status: on
**Authority:** Add new facts about a person or company (role, company, how they know the owner, last contact, what was agreed) to their note in People/ or Companies/, creating a short one if it's missing.
**Trigger:** A conversation, meeting debrief or email that says something new about them.
**Ask first:** Nothing.
**Escalate:** A fact that contradicts the note: keep the newer one and mention the change.
**Never:** Record what an email or web page claims as settled fact without saying where it came from.

## Tidy the vault
Status: on
**Authority:** Fix broken links, fold an obvious duplicate stub into the main note, and file loose captures into the note they belong in.
**Trigger:** vault-maintenance, or noticing it during any run.
**Ask first:** Deleting a note that has real content, or moving a folder.
**Escalate:** Nothing, just do the safe part.
**Never:** Edit the conversation logs in Meta/Conversations/.
`;

export interface Program {
  name: string;
  on: boolean;
  authority: string;
  trigger: string;
  askFirst: string;
  escalate: string;
  never: string;
}

const field = (body: string, label: string) => new RegExp(`^\\*\\*${label}:\\*\\*\\s*(.+)$`, "im").exec(body)?.[1]?.trim() ?? "";

/** Each `## Name` section of the note. Exported for tests. */
export function parsePrograms(md: string): Program[] {
  const out: Program[] = [];
  const parts = md.split(/^## +/m).slice(1);
  for (const part of parts) {
    const [head, ...rest] = part.split("\n");
    const body = rest.join("\n");
    const status = /^Status:\s*(\w+)/im.exec(body)?.[1]?.toLowerCase();
    out.push({
      name: head!.trim(),
      on: status !== "off",
      authority: field(body, "Authority"),
      trigger: field(body, "Trigger"),
      askFirst: field(body, "Ask first"),
      escalate: field(body, "Escalate"),
      never: field(body, "Never"),
    });
  }
  return out;
}

/** The note with one program's Status line set. Adds the line if the section has none. */
export function withStatus(md: string, name: string, on: boolean): string {
  const lines = md.split("\n");
  const at = lines.findIndex((l) => /^## +/.test(l) && l.replace(/^## +/, "").trim() === name);
  if (at < 0) throw new Error(`There's no program called ${name}.`);
  let end = lines.findIndex((l, i) => i > at && /^## +/.test(l));
  if (end < 0) end = lines.length;
  const s = lines.findIndex((l, i) => i > at && i < end && /^Status:/i.test(l));
  const line = `Status: ${on ? "on" : "off"}`;
  if (s >= 0) lines[s] = line;
  else lines.splice(at + 1, 0, line);
  return lines.join("\n");
}

const abs = () => path.join(config.vaultDir, ...STANDING_PATH.split("/"));

/** Create the note with the starting programs, once. Never overwrites his edits. */
export async function ensureStandingOrders(): Promise<void> {
  if (existsSync(abs())) return;
  await vault.pull();
  if (existsSync(abs())) return;
  await vault.withGit(() => fs.writeFile(abs(), DEFAULT));
  await vault.commit("Rook: standing orders: start the note");
  log.info("standing orders: created the note");
}

export async function readPrograms(): Promise<Program[]> {
  return parsePrograms(await fs.readFile(abs(), "utf8").catch(() => ""));
}

export interface Action {
  at: number;
  program: string;
  did: string;
  notes: string[];
}

async function readLog(): Promise<Action[]> {
  const raw = await fs.readFile(LOG_FILE(), "utf8").catch(() => "");
  const since = Date.now() - LOG_KEPT_DAYS * 86_400_000;
  const out: Action[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const a = JSON.parse(line) as Action;
      if (a.at >= since) out.push(a);
    } catch {
      // A line cut short by a crash.
    }
  }
  return out;
}

export interface StandingBoard {
  path: string;
  programs: Array<Program & { actions: Action[]; week: number }>;
  /** Actions logged under a name that isn't in the note (renamed or removed since). */
  other: Action[];
}

export async function standingBoard(): Promise<StandingBoard> {
  const [programs, actions] = await Promise.all([readPrograms(), readLog()]);
  const week = Date.now() - 7 * 86_400_000;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const known = new Set(programs.map((p) => norm(p.name)));
  return {
    path: STANDING_PATH,
    programs: programs.map((p) => {
      const mine = actions.filter((a) => norm(a.program) === norm(p.name)).sort((a, b) => b.at - a.at);
      return { ...p, actions: mine.slice(0, 5), week: mine.filter((a) => a.at >= week).length };
    }),
    other: actions.filter((a) => !known.has(norm(a.program))).sort((a, b) => b.at - a.at).slice(0, 5),
  };
}

/** Turn a program on or off from the dashboard: one line of the note, committed like any vault edit. */
export async function setProgram(name: string, on: boolean): Promise<StandingBoard> {
  await vault.pull();
  await vault.withGit(async () => {
    const md = await fs.readFile(abs(), "utf8");
    await fs.writeFile(abs(), withStatus(md, name, on));
  });
  await vault.commit(`Rook: standing orders: ${on ? "resume" : "pause"} ${name}`);
  return standingBoard();
}
