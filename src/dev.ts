import fs from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { config } from "./config.ts";
import { runClaude, StoppedError } from "./claude.ts";
import { enqueue } from "./queue.ts";
import type { ProgressFn } from "./progress.ts";
import { log } from "./log.ts";

/**
 * Dev mode: the owner changes Rook's own code from Telegram, or from the Dev terminal in the dashboard,
 * which shows each run live (tool calls and their output) and keeps one transcript for both.
 *
 *   /dev <pin> <request>  Claude edits a private git worktree (never the live code), we commit
 *                         and typecheck, and report a diff summary. Repeat to keep iterating.
 *   /ship <pin>           Fast-forward the live repo to the dev branch, push to GitHub, and hand
 *                         off to deploy/ship.sh, which restarts the service and rolls back by
 *                         itself if the bot does not come back online.
 *   /discard              Throw the unshipped work away.
 *
 * Settings come straight from env (not config.ts) so this module stays self-contained:
 *   DEV_PIN        required; dev mode is off without it. A stolen Telegram session alone
 *                  should not be enough to run code on the server.
 *   ROOK_DEV_DIR   worktree location, default: a "rook-dev" folder next to the repo.
 */
const run = promisify(execFile);
const PIN = process.env.DEV_PIN ?? "";
const BRANCH = "rook-dev";
const repoDir = config.root;
const devDir = path.resolve(process.env.ROOK_DEV_DIR || path.join(path.dirname(repoDir), "rook-dev"));
const stateFile = () => path.join(config.dataDir, "dev-session.json");
/** A dev conversation older than this starts fresh (unshipped commits are kept). */
const SESSION_IDLE_MS = 12 * 3600_000;

interface DevState {
  sessionId?: string;
  lastUsed?: number;
}

export function devEnabled(): boolean {
  return PIN.length > 0;
}

const samePin = (pin: string) => {
  const a = Buffer.from(pin), b = Buffer.from(PIN);
  return devEnabled() && a.length === b.length && timingSafeEqual(a, b);
};

/** Splits "<pin> rest" and checks the pin. Returns the rest, or null if the pin is wrong. */
export function checkPin(input: string): string | null {
  const [pin, ...rest] = input.trim().split(/\s+/);
  return samePin(pin ?? "") ? rest.join(" ") : null;
}

// ---------- the dashboard's second lock ----------
// The Dev terminal runs code on the server, so it asks for DEV_PIN on top of the dashboard PIN.
// The token is signed with the PIN itself: it survives a restart (shipping restarts the service mid-session),
// and changing DEV_PIN signs every device out. Wrong PINs lock it, like the dashboard's own PIN.
const TOKEN_MS = 8 * 3600_000;
const TRIES = 5;
const LOCK_MS = 15 * 60_000;
let misses = 0;
let lockedUntil = 0;
const sign = (exp: number) => createHmac("sha256", `rook-dev:${PIN}`).update(String(exp)).digest("base64url");

export type DevUnlock = { ok: true; token: string } | { ok: false; left: number } | { ok: false; retryAfterMs: number; lockedNow: boolean };

export function devUnlock(pin: string): DevUnlock {
  if (Date.now() < lockedUntil) return { ok: false, retryAfterMs: lockedUntil - Date.now(), lockedNow: false };
  if (samePin(pin)) {
    misses = 0;
    const exp = Date.now() + TOKEN_MS;
    return { ok: true, token: `${exp}.${sign(exp)}` };
  }
  misses++;
  if (misses < TRIES) return { ok: false, left: TRIES - misses };
  misses = 0;
  lockedUntil = Date.now() + LOCK_MS;
  return { ok: false, retryAfterMs: LOCK_MS, lockedNow: true };
}

export function devTokenOk(token: string | undefined): boolean {
  if (!devEnabled() || !token) return false;
  const [exp, sig] = token.split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const want = Buffer.from(sign(Number(exp))), got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

// ---------- the terminal's transcript ----------
// Every dev turn, from Telegram or the dashboard, as terminal lines: what the owner asked, each tool call with the
// start of its output, Claude's text, and the result. On disk, so a reload or a restart keeps the history.
export type DevLineKind = "you" | "tool" | "out" | "text" | "err" | "info" | "ok";
export interface DevLine { seq: number; at: number; kind: DevLineKind; text: string }
const MAX_LINES = 1500;
const logFile = () => path.join(config.dataDir, "dev-log.jsonl");
let lines: DevLine[] | undefined;
let busy: { since: number; request: string } | undefined;
let current: AbortController | undefined;
// Claude's text as it streamed, so the final reply (the same words) isn't printed a second time.
let streamed = new Set<string>();

async function transcript(): Promise<DevLine[]> {
  if (lines) return lines;
  const raw = await fs.readFile(logFile(), "utf8").catch(() => "");
  lines = raw.split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as DevLine];
    } catch {
      return [];
    }
  }).slice(-MAX_LINES);
  return lines;
}

let writing = Promise.resolve();
async function say(kind: DevLineKind, text: string) {
  const all = await transcript();
  const line: DevLine = { seq: (all.at(-1)?.seq ?? 0) + 1, at: Date.now(), kind, text: text.slice(0, 8000) };
  all.push(line);
  if (all.length > MAX_LINES) all.splice(0, all.length - MAX_LINES);
  // Rewritten whole every so often, so the file holds what's kept and doesn't grow forever.
  const whole = line.seq % 200 === 0;
  writing = writing
    .then(() => (whole ? fs.writeFile(logFile(), all.map((l) => JSON.stringify(l)).join("\n") + "\n") : fs.appendFile(logFile(), JSON.stringify(line) + "\n")))
    .catch((err) => log.warn("dev: transcript write failed", err));
}

/** For the dashboard: the lines after `since`, and where things stand. */
export async function devSnapshot(since = 0) {
  const all = await transcript();
  const ahead = (await exists(path.join(devDir, ".git"))) ? await aheadCount() : 0;
  return {
    enabled: devEnabled(),
    lines: all.filter((l) => l.seq > since),
    busy: busy ?? null,
    ahead,
    diffStat: ahead ? await git(repoDir, "diff", "--stat", `HEAD...${BRANCH}`).catch(() => "") : "",
    live: await git(repoDir, "log", "-1", "--format=%h %s").catch(() => ""),
    branch: BRANCH,
  };
}

export function devBusy(): boolean {
  return Boolean(busy);
}

/** Stops the dev run going now, if there is one. */
export function stopDev(): boolean {
  if (!current) return false;
  current.abort();
  return true;
}

/** The whole unshipped change, for the terminal's `diff`. */
export async function devDiff(): Promise<string> {
  if (!(await exists(path.join(devDir, ".git")))) return "";
  const d = await git(repoDir, "diff", `HEAD...${BRANCH}`).catch(() => "");
  return d.length > 300_000 ? d.slice(0, 300_000) + "\n… (cut off: the diff is over 300 KB)" : d;
}

/** Forget the Claude conversation, so the next request starts fresh. Unshipped commits stay. */
export async function devNewSession(): Promise<string> {
  if (busy) return "A dev run is going. Stop it first.";
  await saveState({});
  const msg = "New dev session: the next request starts a fresh conversation. Unshipped changes are kept.";
  await say("info", msg);
  return msg;
}

const rel = (p: unknown) => {
  const s = String(p ?? "");
  return s.startsWith(devDir) ? path.relative(devDir, s).split(path.sep).join("/") : s;
};
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + "…" : s);

/** A tool call as one line, the way Claude Code prints it: Name(the argument that matters). */
function toolLine(name: string, input: any = {}): string {
  const arg = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? "";
  const where = name === "Grep" && input.path ? ` in ${rel(input.path)}` : "";
  return `${name}(${clip(rel(arg).replace(/\s+/g, " ").trim(), 160)}${where})`;
}

/** The first lines of a tool's output: enough to see what happened, not the whole file. */
function outputLines(content: unknown): string {
  const text = Array.isArray(content) ? content.map((c: any) => (c?.type === "text" ? c.text : c?.type === "image" ? "[image]" : "")).join("\n") : String(content ?? "");
  const all = text.replace(/\r/g, "").split("\n");
  while (all.length && !all.at(-1)!.trim()) all.pop();
  const shown = all.slice(0, 8).map((l) => clip(l, 220));
  if (all.length > 8) shown.push(`… +${all.length - 8} lines`);
  return shown.join("\n");
}

/** Raw stream-json events into terminal lines. A subagent's own tool calls show indented; its text doesn't. */
function onEvent(ev: any) {
  const sub = Boolean(ev.parent_tool_use_id);
  if (ev.type === "assistant") {
    for (const b of ev.message?.content ?? []) {
      if (b.type === "text" && b.text?.trim() && !sub) {
        streamed.add(b.text.trim());
        void say("text", b.text.trim());
      }
      else if (b.type === "tool_use") void say("tool", (sub ? "  ↳ " : "") + toolLine(b.name, b.input));
    }
  } else if (ev.type === "user" && !sub) {
    for (const b of ev.message?.content ?? []) {
      if (b.type !== "tool_result") continue;
      const out = outputLines(b.content);
      if (out || b.is_error) void say(b.is_error ? "err" : "out", out || "(failed)");
    }
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim();
}

async function exists(p: string) {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

async function loadState(): Promise<DevState> {
  try {
    return JSON.parse(await fs.readFile(stateFile(), "utf8"));
  } catch {
    return {};
  }
}

async function saveState(s: DevState) {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(stateFile(), JSON.stringify(s, null, 2));
}

/** Commits on the dev branch that are not live yet. */
async function aheadCount(): Promise<number> {
  return Number(await git(repoDir, "rev-list", "--count", `HEAD..${BRANCH}`).catch(() => "0"));
}

async function ensureWorktree() {
  if (await exists(path.join(devDir, ".git"))) return;
  await git(repoDir, "worktree", "add", "-B", BRANCH, devDir, "HEAD");
  // Share the live node_modules so typecheck works without a second install.
  await fs.symlink(path.join(repoDir, "node_modules"), path.join(devDir, "node_modules"), "junction").catch(() => {});
}

/** Start the dev branch from the latest live code, unless there is unshipped work on it. */
async function freshBase() {
  await git(repoDir, "pull", "--ff-only", "--quiet").catch((err) => log.warn("dev: pull of live repo failed", err));
  if ((await aheadCount()) === 0) await git(devDir, "reset", "--hard", "--quiet", await git(repoDir, "rev-parse", "HEAD"));
}

async function typecheck(): Promise<{ ok: boolean; output: string }> {
  try {
    await run("npx", ["tsc", "--noEmit"], { cwd: devDir, shell: process.platform === "win32", maxBuffer: 10 * 1024 * 1024 });
    return { ok: true, output: "" };
  } catch (err: any) {
    return { ok: false, output: String(err.stdout || err.message).slice(0, 1500) };
  }
}

function systemPrompt(via: "telegram" | "web"): string {
  return `# Rook dev mode

You are Rook, changing your own source code. The owner asked for this ${via === "web" ? "from the Dev terminal in his dashboard" : "over Telegram from his phone"}.

- Working directory: a private git worktree of the Rook repo on branch \`${BRANCH}\`. The live service runs from a different folder; nothing you do here is live until the owner sends /ship.
- Read AGENTS.md and CLAUDE.md first and follow them.
- Make the change, then run \`npm run typecheck\` and fix every error.
- Do NOT: commit, push, switch branches, restart or deploy anything, run \`npm start\`, or touch the live repo, the vault, \`.env\` or \`mcp.json\`. The Rook service commits, typechecks and deploys for you.
- If you need a new npm dependency or a new env var, do not install or set it. Say so in your reply.
- If the request is unclear or risky, ask one question instead of guessing.
- Keep the change as small as the request allows.

Your final reply goes to ${via === "web" ? "his dashboard's terminal" : "The owner's phone"}: plain text, short. What changed, which files, and anything he must do before shipping.`;
}

export interface DevReply {
  text: string;
  diffStat: string;
  ahead: number;
  typecheckOk: boolean;
  typecheckOutput: string;
}

export async function devRequest(request: string, onProgress?: ProgressFn, via: "telegram" | "web" = "telegram"): Promise<DevReply> {
  // One at a time: a second request would edit the same worktree under the first.
  if (busy) throw new Error("A dev run is already going. Wait for it, or stop it first.");
  busy = { since: Date.now(), request };
  streamed = new Set();
  const ctl = new AbortController();
  current = ctl;
  await say("you", `${via === "telegram" ? "[telegram] " : ""}${request}`);
  try {
    const r = await devTurn(request, onProgress, via, ctl.signal);
    if (r.text.trim() && !streamed.has(r.text.trim())) await say("text", r.text.trim());
    if (r.ahead) await say(r.typecheckOk ? "ok" : "err", `${r.ahead} unshipped commit${r.ahead > 1 ? "s" : ""} on ${BRANCH}, typecheck ${r.typecheckOk ? "passes" : "fails"}\n${r.diffStat}${r.typecheckOk ? "" : `\n${r.typecheckOutput}`}`);
    else await say("info", "No code changes yet.");
    return r;
  } catch (err) {
    await say("err", err instanceof StoppedError ? "Stopped. Edits already made stay in the worktree and get committed with the next request." : `Dev run failed, nothing changed live: ${(err as Error).message}`);
    throw err;
  } finally {
    busy = undefined;
    current = undefined;
  }
}

function devTurn(request: string, onProgress: ProgressFn | undefined, via: "telegram" | "web", signal: AbortSignal): Promise<DevReply> {
  return enqueue(async () => {
    await ensureWorktree();
    const state = await loadState();
    const resume = state.sessionId && Date.now() - (state.lastUsed ?? 0) < SESSION_IDLE_MS ? state.sessionId : undefined;
    if (!resume) await freshBase();

    const r = await runClaude({
      prompt: request,
      channel: via,
      label: "dev",
      cwd: devDir,
      systemPrompt: systemPrompt(via),
      resume,
      onProgress,
      onEvent,
      signal,
    });
    await saveState({ sessionId: r.sessionId, lastUsed: Date.now() });

    if (await git(devDir, "status", "--porcelain")) {
      // Never stage node_modules: in the worktree it is a link to the live install, and
      // committing it once replaced the live packages with a dangling link on /ship.
      await git(devDir, "add", "-A", "--", ".", ":(exclude)node_modules");
      await git(devDir, "commit", "--quiet", "-m", oneLine(request));
    }
    const tc = await typecheck();
    return {
      text: r.text,
      diffStat: await git(repoDir, "diff", "--stat", `HEAD...${BRANCH}`).catch(() => ""),
      ahead: await aheadCount(),
      typecheckOk: tc.ok,
      typecheckOutput: tc.output,
    };
  });
}

export async function discard(): Promise<string> {
  const msg = await discardWork();
  await say("info", msg);
  return msg;
}

async function discardWork(): Promise<string> {
  if (busy) return "A dev run is going. Stop it first, then discard.";
  if (!(await exists(path.join(devDir, ".git")))) return "Nothing to discard.";
  const n = await aheadCount();
  await git(devDir, "reset", "--hard", "--quiet", await git(repoDir, "rev-parse", "HEAD"));
  await saveState({});
  return n ? `Discarded ${n} unshipped change${n > 1 ? "s" : ""}.` : "Nothing unshipped. Dev session reset.";
}

/**
 * Make the dev branch live. Returns a message for the owner. The restart itself happens in
 * deploy/ship.sh, launched outside the service so it survives the restart it triggers.
 */
export async function ship(): Promise<string> {
  if (busy) return "A dev run is going. Let it finish or stop it, then ship.";
  const msg = await shipWork();
  await say(msg.startsWith("🚀") ? "ok" : "err", msg);
  return msg;
}

function shipWork(): Promise<string> {
  return enqueue(async () => {
    if (process.platform !== "linux") return "Shipping only works on the server.";
    if (!(await exists(path.join(devDir, ".git"))) || (await aheadCount()) === 0) return "Nothing to ship.";

    // If live moved on since the dev session started (another agent pushed), replay on top.
    await git(repoDir, "pull", "--ff-only", "--quiet").catch(() => {});
    try {
      await git(devDir, "rebase", "--quiet", await git(repoDir, "rev-parse", "HEAD"));
    } catch {
      await git(devDir, "rebase", "--abort").catch(() => {});
      return "Live code changed underneath this work and it doesn't apply cleanly. Ask /dev to rebase onto the latest live code, then ship.";
    }
    const tc = await typecheck();
    if (!tc.ok) return `Not shipping: typecheck fails.\n${tc.output}`;

    // Belt and braces: refuse anything that touches installed packages or secrets.
    const touched = (await git(repoDir, "diff", "--name-only", `HEAD...${BRANCH}`)).split("\n");
    const forbidden = touched.filter((f) => /^(node_modules|\.env|mcp\.json|data\/)/.test(f));
    if (forbidden.length) return `Not shipping: the change touches ${forbidden.join(", ")}, which must never be committed. /discard and try again.`;

    const prev = await git(repoDir, "rev-parse", "HEAD");
    await git(repoDir, "merge", "--ff-only", "--quiet", BRANCH);
    const head = await git(repoDir, "rev-parse", "--short", "HEAD");
    const summary = await git(repoDir, "log", "--format=- %s", `${prev}..HEAD`);
    let pushed = true;
    await git(repoDir, "push", "--quiet", "origin", "HEAD").catch((err) => {
      pushed = false;
      log.warn("dev: push failed", err);
    });

    const unit = `rook-ship-${Date.now()}`;
    const child = spawn(
      "sudo",
      [
        "-n", "systemd-run", `--unit=${unit}`, "--collect", "--quiet",
        `--uid=${process.getuid?.()}`, `--gid=${process.getgid?.()}`,
        `--setenv=HOME=${process.env.HOME}`, `--setenv=PATH=${process.env.PATH}`,
        "/bin/bash", path.join(repoDir, "deploy", "ship.sh"), repoDir, prev,
      ],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    await saveState({});

    return [
      `🚀 Shipping ${head}:`,
      summary,
      pushed ? "" : "⚠️ Push to GitHub failed; live has it, GitHub doesn't yet.",
      "Restarting now. I'll confirm in about 30s, or roll back by myself if I don't come back up.",
    ].filter(Boolean).join("\n");
  });
}

export async function devStatus(): Promise<string> {
  if (!devEnabled()) return "Dev mode is off. Set DEV_PIN in .env on the server to turn it on.";
  if (!(await exists(path.join(devDir, ".git")))) return "Dev mode is on. No dev session yet.";
  const n = await aheadCount();
  if (!n) return "Dev mode is on. Nothing unshipped.";
  const stat = await git(repoDir, "diff", "--stat", `HEAD...${BRANCH}`).catch(() => "");
  return `${n} unshipped change${n > 1 ? "s" : ""}:\n${stat}\n\n/ship <pin> to deploy, /discard to drop.`;
}

function oneLine(s: string, max = 72): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t || "Dev change";
}
