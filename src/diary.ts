import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { config } from "./config.ts";
import * as vault from "./vault.ts";

const run = promisify(execFile);

/**
 * What Rook learned (OpenClaw's "dream diary", without the model run): every line Rook and its
 * agents added to the memory notes in the last days, read straight off the vault's git history, with
 * where it came from (a chat, or which job). The owner reads it on the Memory page and can forget a line
 * that's wrong, which takes it out of the note it's in.
 *
 * Why: memory was only checkable by opening notes one by one, and some of it comes from email and the
 * web, where a wrong or planted "fact" would otherwise sit unseen.
 */

const PATHS = ["People", "Companies", "Projects", "Decisions", "USER.md", "Now.md", ":(glob)Agents/*/Memory.md"];
/** The service's own housekeeping commits: indexes, logs and mirrors, not anything learned. */
const SKIP = /^(Rook: (refresh index|proactive feedback|market watch|habits|standing orders|forget)|Merge )/;
const MAX_ITEMS = 150;
/** Lines the owner took out, so Rook doesn't learn them again (a runtime rule in context.ts points here). */
export const FORGOTTEN_PATH = "Meta/Forgotten.md";
const FORGOTTEN_HEAD = "# Forgotten\n\nLines the owner removed from memory as wrong, from the Memory page. Don't add them back, and don't restate them as fact.\n\n";
const STATE = () => path.join(config.dataDir, "diary.json");

export interface Learned {
  id: string;
  at: number;
  commit: string;
  /** Where it came from: "chat", "Milo chat", "job: email-triage", "sync". */
  from: string;
  /** What the owner said in that chat, when it came from one. */
  said?: string;
  note: string;
  text: string;
  /** The commit made this note: the item stands for the whole note. */
  created?: boolean;
}

/** Where a commit came from, read off its message. Exported for tests. */
export function sourceOf(subject: string): { from: string; said?: string } {
  const job = /^Rook job: (.+)$/.exec(subject);
  if (job) return { from: `job: ${job[1]}` };
  const wrap = /^(\w+): wrap up conversation/.exec(subject);
  if (wrap) return { from: wrap[1] === "Rook" ? "end of a chat" : `end of a ${wrap[1]} chat` };
  const chat = /^(\w+) \(([^)]+)\): (.*)$/.exec(subject);
  if (chat) return { from: chat[1] === "Rook" ? `chat (${chat[2]})` : `${chat[1]} chat (${chat[2]})`, said: chat[3] };
  if (/^Rook: sync/.test(subject)) return { from: "sync" };
  return { from: subject.slice(0, 40) };
}

/** A line worth showing: real words, not frontmatter, a bare heading or a bare link. */
export function worthShowing(line: string): boolean {
  const t = line.trim();
  if (t.length < 20) return false;
  if (/^(---|#{1,6}\s|\w[\w-]*:\s*\S{0,40}$|<!--|\|[\s:-]+\|)/.test(t)) return false;
  // Frontmatter keys with long values ("tags: [a, b, c]") are labels, not facts.
  if (/^(tags|aliases|source|sources|org|status|type|updated|created|related|relationship|role|stage|agent|cssclasses):/i.test(t)) return false;
  return /[a-z]{3,}.*\s.*[a-z]{3,}/i.test(t);
}

const idOf = (commit: string, note: string, text: string) => createHash("sha1").update(`${commit}\0${note}\0${text}`).digest("hex").slice(0, 12);

/** Parse `git log -p` output into added lines. Exported for tests. */
export function parseLog(out: string): Learned[] {
  const items: Learned[] = [];
  let commit = "", at = 0, subject = "", note = "", created = false;
  for (const line of out.split("\n")) {
    if (line.startsWith("\u0001")) {
      [commit, at, subject] = (([c, t, s]) => [c ?? "", Number(t) * 1000, s ?? ""] as const)(line.slice(1).split("\u001f"));
      note = "";
      continue;
    }
    if (SKIP.test(subject)) continue;
    if (line.startsWith("diff --git ")) {
      created = false;
      continue;
    }
    if (line.startsWith("new file mode")) {
      created = true;
      continue;
    }
    if (line.startsWith("+++ ")) {
      note = line.startsWith("+++ b/") ? line.slice(6) : "";
      // A whole new note is one item, not every line of it: that's what the note link is for.
      if (note && created) {
        const text = `New note: ${note.split("/").pop()!.replace(/\.md$/, "")}`;
        items.push({ id: idOf(commit, note, text), at, commit: commit.slice(0, 8), ...sourceOf(subject), note, text, created: true });
        note = "";
      }
      continue;
    }
    if (!note || !line.startsWith("+") || line.startsWith("+++")) continue;
    const text = line.slice(1);
    if (!worthShowing(text)) continue;
    items.push({ id: idOf(commit, note, text), at, commit: commit.slice(0, 8), ...sourceOf(subject), note, text: text.trim() });
  }
  return items;
}

interface State {
  forgotten: string[];
  kept: string[];
}
const loadState = async (): Promise<State> => ({ forgotten: [], kept: [], ...JSON.parse(await fs.readFile(STATE(), "utf8").catch(() => "{}")) });
async function saveState(s: State) {
  s.forgotten = s.forgotten.slice(-500);
  s.kept = s.kept.slice(-2000);
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(STATE(), JSON.stringify(s));
}

let cache: { at: number; days: number; items: Learned[] } | undefined;
async function learned(days: number): Promise<Learned[]> {
  if (cache && cache.days === days && Date.now() - cache.at < 60_000) return cache.items;
  const { stdout } = await run("git", ["-C", config.vaultDir, "log", `--since=${days}.days`, "--no-merges", "-p", "--unified=0", "--no-color", "--format=%x01%H%x1f%at%x1f%s", "--", ...PATHS], { maxBuffer: 50 * 1024 * 1024 });
  const items = parseLog(stdout);
  // The same line added twice (an edit that rewrote it) shows once, the newest.
  const seen = new Set<string>();
  const unique = items.filter((i) => {
    const k = `${i.note}\0${i.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  cache = { at: Date.now(), days, items: unique };
  return unique;
}

export interface DiaryBoard {
  items: Array<Learned & { kept: boolean; stillThere: boolean }>;
  fresh: number;
  days: number;
}

export async function diaryBoard(days = 7): Promise<DiaryBoard> {
  const [items, st] = await Promise.all([learned(days), loadState()]);
  const shown = items.filter((i) => !st.forgotten.includes(i.id)).slice(0, MAX_ITEMS);
  const files = new Map<string, string>();
  for (const n of new Set(shown.map((i) => i.note))) files.set(n, await fs.readFile(path.join(config.vaultDir, ...n.split("/")), "utf8").catch(() => ""));
  // A line rewritten since shows as its newer version, so the old one is left out. A new note counts while the note exists.
  const out = shown
    .map((i) => ({ ...i, kept: st.kept.includes(i.id), stillThere: i.created ? files.get(i.note) !== "" : (files.get(i.note) ?? "").includes(i.text) }))
    .filter((i) => i.stillThere);
  return { items: out, fresh: out.filter((i) => !i.kept && i.stillThere).length, days };
}

/** "Looks right": hides nothing, just stops it counting as new. */
export async function keepLearned(id: string): Promise<void> {
  const st = await loadState();
  if (!st.kept.includes(id)) st.kept.push(id);
  await saveState(st);
}

/** Take a learned line back out of its note, and commit that like any vault edit. */
export async function forgetLearned(id: string): Promise<void> {
  const item = (await learned(cache?.days ?? 7)).find((i) => i.id === id);
  if (!item) throw new Error("That line isn't in the last week's memory any more.");
  if (item.created) throw new Error("That's a whole note. Open it in Brain to change or delete it.");
  await vault.pull();
  const abs = path.join(config.vaultDir, ...item.note.split("/"));
  let removed = false;
  await vault.withGit(async () => {
    const md = await fs.readFile(abs, "utf8").catch(() => "");
    const lines = md.split("\n");
    const at = lines.findIndex((l) => l.trim() === item.text);
    if (at < 0) return;
    lines.splice(at, 1);
    await fs.writeFile(abs, lines.join("\n"));
    removed = true;
    const fabs = path.join(config.vaultDir, ...FORGOTTEN_PATH.split("/"));
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone }).format(new Date());
    const had = await fs.readFile(fabs, "utf8").catch(() => FORGOTTEN_HEAD);
    await fs.mkdir(path.dirname(fabs), { recursive: true });
    await fs.writeFile(fabs, `${had.replace(/\n*$/, "\n")}- ${day} · [[${item.note.replace(/\.md$/, "")}]] · ${item.text.replace(/^[-*]\s+/, "")}\n`);
  });
  if (removed) await vault.commit(`Rook: forget a line in ${item.note} (the owner, from the Memory page)`);
  const st = await loadState();
  st.forgotten.push(id);
  await saveState(st);
  cache = undefined;
}
