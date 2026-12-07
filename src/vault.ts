import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { INDEX_PATH, refreshIndex } from "./vault-index.ts";

const exec = promisify(execFile);

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 });
  // trimEnd only: porcelain status lines start with a meaningful space.
  return stdout.trimEnd();
}
const git = (...args: string[]) => gitIn(config.vaultDir, ...args);

// One git operation on the vault at a time. Runs in lanes finish whenever they finish, and two
// merges or a merge and a pull racing on the same checkout is how a vault gets corrupted.
let gitTail: Promise<unknown> = Promise.resolve();
export function withGit<T>(fn: () => Promise<T>): Promise<T> {
  const run = gitTail.then(fn, fn);
  gitTail = run.catch(() => {});
  return run;
}

/** Pull the latest vault before a run. Never throws: a failed pull should not block a reply. */
export function pull(): Promise<void> {
  return withGit(pullNow);
}
async function pullNow() {
  if (!config.gitSync) return;
  try {
    await git("pull", "--rebase", "--autostash", "--quiet");
  } catch (err) {
    log.warn("git pull failed", err);
    await git("rebase", "--abort").catch(() => {});
  }
}

/** Commit and push whatever the run changed. Returns the list of changed files. */
export function commit(message: string): Promise<string[]> {
  return withGit(async () => {
    const files = await commitMain(message);
    if (files.length) await push();
    return files;
  });
}

/** Commit what's changed in the vault itself, without pushing. Never throws. */
async function commitMain(message: string): Promise<string[]> {
  // Only when a note changed, so the index never makes a commit on its own.
  const pre = await changedFiles().catch(() => []);
  // A new folder shows up as "Dir/" in porcelain status, not as its files.
  if (pre.some((f) => (f.endsWith(".md") && f !== INDEX_PATH) || f.endsWith("/"))) await refreshIndex();
  // With sync off the vault may not be a git repo at all (a fresh clone's tests, a plain folder).
  if (!config.gitSync) return changedFiles().catch(() => []);
  try {
    const files = await changedFiles();
    if (files.length === 0) return [];
    await git("add", "-A");
    await git("commit", "--quiet", "-m", message);
    return files;
  } catch (err) {
    log.error("git commit failed", err);
    return [];
  }
}

async function push() {
  try {
    await git("push", "--quiet");
  } catch {
    // Someone (desktop Obsidian) pushed in the meantime. Rebase and retry once.
    try {
      await git("pull", "--rebase", "--autostash", "--quiet");
      await git("push", "--quiet");
    } catch (err) {
      log.error("git push failed", err);
      await git("rebase", "--abort").catch(() => {});
    }
  }
}

// ---------- lanes: a worktree per conversation or job, so runs can overlap ----------

/**
 * Where a lane's worktree lives. The path is stable per lane on purpose: Claude Code files a session
 * under its working directory, so a conversation has to come back to the same folder to resume.
 * Beside the vault rather than in data/: Claude Code reads CLAUDE.md from every parent folder, and
 * under ~/rook that would hand Rook this repo's developer instructions.
 */
export const lanesDir = () => path.join(path.dirname(path.resolve(config.vaultDir)), `.${path.basename(path.resolve(config.vaultDir))}-lanes`);
export const laneRoot = (lane: string) => path.join(lanesDir(), lane.replace(/[^\w.-]+/g, "_"));

// Logs both sides of a clash keep everything: a duplicated line is better than a lost one. Kept in the
// clone's own info/attributes so the vault repo itself doesn't change.
let attributesDone = false;
async function ensureUnionMerge() {
  if (attributesDone) return;
  const common = path.resolve(config.vaultDir, await git("rev-parse", "--git-common-dir"));
  const file = path.join(common, "info", "attributes");
  const lines = [config.conversationsDir, config.dailyDir].filter(Boolean).map((d) => `${d}/** merge=union`);
  const have = await fs.readFile(file, "utf8").catch(() => "");
  const missing = lines.filter((l) => !have.split(/\r?\n/).includes(l));
  if (missing.length) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, (have && !have.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
  }
  attributesDone = true;
}

/**
 * Get a lane's worktree ready for a run: the latest vault, nothing left over from its last run.
 * Changes waiting in the vault itself (a photo the owner just sent lands in the inbox there, the
 * conversation log is appended there) are committed first, so the run can see them.
 */
export function prepareLane(lane: string): Promise<string> {
  return withGit(async () => {
    await ensureUnionMerge();
    await pullNow();
    if ((await commitMain("Rook: sync")).length) await push();
    const root = laneRoot(lane);
    const head = await git("rev-parse", "HEAD");
    const exists = await fs.access(path.join(root, ".git")).then(() => true, () => false);
    if (!exists) {
      await fs.rm(root, { recursive: true, force: true }); // a half-made one from a crash
      await git("worktree", "prune");
      await fs.mkdir(lanesDir(), { recursive: true });
      await git("worktree", "add", "--quiet", "--detach", root, head);
    } else {
      // A run that crashed mid-merge would leave one open.
      await gitIn(root, "rebase", "--abort").catch(() => {});
      await gitIn(root, "checkout", "--quiet", "--detach", "--force", head);
      await gitIn(root, "clean", "-fdq");
    }
    return root;
  });
}

export interface LaneSave {
  files: string[];
  /** The run's changes clashed with another run's and are parked on this branch instead of merged. */
  parked?: string;
}

/**
 * Merge a lane's run back into the vault and push. The run's commit is replayed on top of whatever
 * landed meanwhile, then fast-forwarded in, so history stays a straight line. If it clashes with a
 * note another run changed, nothing is forced: the run is kept on a rook/parked/* branch and the
 * caller tells the owner.
 */
export async function saveLane(lane: string, message: string): Promise<LaneSave> {
  const root = laneRoot(lane);
  // The index is rebuilt from the merged vault below; a lane's copy would only clash with other lanes'.
  const files = (await changedFiles(root)).filter((f) => f !== INDEX_PATH);
  if (!files.length) {
    // The turn still added to the conversation log, which lives in the vault itself.
    await commit("Rook: sync");
    return { files: [] };
  }
  await gitIn(root, "add", "-A", "--", ".", `:!${INDEX_PATH}`);
  await gitIn(root, "commit", "--quiet", "-m", message);
  // Rebase needs a clean tree, and the only thing left is the lane's stale index copy.
  await gitIn(root, "reset", "--quiet", "--hard", "HEAD");
  await gitIn(root, "clean", "-fdq");
  return withGit(async () => {
    await pullNow();
    await commitMain("Rook: sync");
    const head = await git("rev-parse", "HEAD");
    try {
      await gitIn(root, "rebase", "--quiet", head);
    } catch (err) {
      await gitIn(root, "rebase", "--abort").catch(() => {});
      const parked = `rook/parked/${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}-${path.basename(root)}`;
      await gitIn(root, "branch", "--force", parked, "HEAD").catch(() => {});
      await git("push", "--quiet", "origin", parked).catch(() => {}); // so a reset of the server can't lose it
      log.error(`lane ${lane}: changes clash with the vault, parked on ${parked}`, err);
      return { files, parked };
    }
    const sha = await gitIn(root, "rev-parse", "HEAD");
    try {
      await git("merge", "--quiet", "--ff-only", sha);
    } catch {
      // Something wrote to the vault since the sync commit above; commit it too and go again.
      await commitMain("Rook: sync");
      await gitIn(root, "rebase", "--quiet", await git("rev-parse", "HEAD"));
      await git("merge", "--quiet", "--ff-only", await gitIn(root, "rev-parse", "HEAD"));
    }
    if (await refreshIndex()) {
      await git("add", "--", INDEX_PATH);
      await git("commit", "--quiet", "-m", "Rook: refresh index");
    }
    await push();
    return { files };
  });
}

/** Say what a parked run means, for the reply or job message it belongs to. */
export const parkedNote = (s: LaneSave) =>
  s.parked ? `\n\n⚠️ Another task changed the same notes at the same time, so what I just wrote is on the vault branch ${s.parked} instead of merged. Nothing was lost; merge it when you're at a computer.` : "";

/** The latest vault commits with their files. Never throws. */
export async function recentCommits(n = 20): Promise<Array<{ hash: string; at: number; author: string; subject: string; files: string[] }>> {
  try {
    const out = await git("log", `-${n}`, "--name-only", "--pretty=format:\x1e%h\x1f%ct\x1f%an\x1f%s");
    return out
      .split("\x1e")
      .filter((c) => c.trim())
      .map((c) => {
        const [head, ...files] = c.split("\n");
        const [hash, ct, author, subject] = head.split("\x1f");
        return { hash, at: Number(ct) * 1000, author, subject, files: files.map((f) => f.trim().replace(/^"|"$/g, "")).filter(Boolean) };
      });
  } catch {
    return [];
  }
}

/** Notes changed in the last `hours`, newest first. Never throws. */
export async function recentlyChanged(hours: number, max = 30): Promise<string[]> {
  try {
    const out = await git("log", `--since=${hours} hours ago`, "--name-only", "--pretty=format:", "--", "*.md");
    const seen = new Set<string>();
    for (const f of out.split("\n").map((l) => l.trim()).filter(Boolean)) seen.add(f.replace(/^"|"$/g, ""));
    return [...seen].slice(0, max);
  } catch {
    return [];
  }
}

export async function changedFiles(root = config.vaultDir): Promise<string[]> {
  const out = await gitIn(root, "status", "--porcelain");
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3).replace(/^"|"$/g, ""));
}
