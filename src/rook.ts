import { isSilent } from "./silent.ts";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { runClaude, StoppedError, TimeoutError, type RunOptions, type RunResult } from "./claude.ts";
import { turnPreamble, type Channel } from "./context.ts";
import { enqueue, enqueueLane, parallelRuns } from "./queue.ts";
import * as vault from "./vault.ts";
import { appendExchange, archiveEnabled, archivePath } from "./archive.ts";
import { directAgent, type DirectAgent } from "./agents.ts";
import { log } from "./log.ts";
import { LimitError } from "./limits.ts";
import { takeOutbox, withFileEmbeds, type OutFile } from "./outbox.ts";
import { dropCallRequests, ringRequested } from "./push.ts";
import type { ProgressFn } from "./progress.ts";
import { recordOwnerMessage } from "./feedback.ts";
import { noteOwnerActive } from "./gate.ts";

/**
 * Conversation sessions, keyed by conversation (e.g. "telegram:12345").
 * A session is resumed while it is active, and retired after SESSION_IDLE_HOURS
 * of silence or on /new. A retired session gets one last "wrap-up" turn that files
 * anything durable into the vault, so nothing said is lost when the chat resets.
 * Continuity across sessions comes from the vault, not from an ever-growing chat log.
 * A direct conversation with a specialist is its own session, so talking to Hunter never
 * mixes into the thread with Rook. See agentKey.
 */
interface Session {
  id: string;
  lastUsed: number;
  turns?: number;
  channel?: Channel;
  /** Set when this is a direct conversation with a specialist (their slug). */
  agent?: string;
  /**
   * The lane whose worktree the session ran in (src/vault.ts), unset for the vault itself. Claude Code
   * files a session under its working directory, so it can only be resumed from the same place.
   */
  lane?: string;
}

interface PendingWrapUp extends Session {
  attempts?: number;
  /** The conversation it came from, so a turn can file its own thread's wrap-up without touching others'. */
  key?: string;
}

interface Store {
  active: Record<string, Session>;
  wrapQueue: PendingWrapUp[];
}

const sessionsFile = () => path.join(config.dataDir, "sessions.json");

async function loadStore(): Promise<Store> {
  try {
    const raw = JSON.parse(await fs.readFile(sessionsFile(), "utf8"));
    if (raw && typeof raw === "object" && "active" in raw) return { active: raw.active ?? {}, wrapQueue: raw.wrapQueue ?? [] };
    return { active: raw ?? {}, wrapQueue: [] }; // old format: a bare key -> session map
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      // Corrupt file: keep a copy for inspection instead of silently losing every session.
      log.error("sessions.json unreadable, starting empty (copy saved as sessions.corrupt.json)", err);
      await fs.copyFile(sessionsFile(), path.join(config.dataDir, "sessions.corrupt.json")).catch(() => {});
    }
    return { active: {}, wrapQueue: [] };
  }
}

async function saveStore(s: Store) {
  await fs.mkdir(config.dataDir, { recursive: true });
  // Write then rename, so a crash mid-write can never leave a half-written file.
  const tmp = `${sessionsFile()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(s, null, 2));
  await fs.rename(tmp, sessionsFile());
}

// Turns in different lanes finish in any order, so the store is never held across a run: each change
// reads it fresh and writes it back under this lock, or one turn's save would undo another's.
let storeTail: Promise<unknown> = Promise.resolve();
function updateStore<T>(fn: (s: Store) => T): Promise<T> {
  const run = storeTail.then(async () => {
    const s = await loadStore();
    const out = fn(s);
    await saveStore(s);
    return out;
  });
  storeTail = run.catch(() => {});
  return run;
}

// ---------- where a run works ----------

interface Place {
  /** Set when the run works in a lane's worktree; unset for the vault itself. */
  lane?: string;
  root: string;
  runDir: string;
}

/** A lane's own worktree when runs are parallel, else the vault itself, ready to work in. */
async function enter(lane: string | undefined): Promise<Place> {
  if (!lane) {
    await vault.pull();
    return { root: config.vaultDir, runDir: config.dataDir };
  }
  const root = await vault.prepareLane(lane);
  const runDir = path.join(config.dataDir, "runs", path.basename(vault.laneRoot(lane)));
  await fs.mkdir(runDir, { recursive: true });
  return { lane, root, runDir };
}

/** Save what the run wrote: merged back from its lane, or committed in the vault. */
async function leave(place: Place, message: string): Promise<vault.LaneSave> {
  return place.lane ? vault.saveLane(place.lane, message) : { files: await vault.commit(message) };
}

const chatLane = (thread: string) => `chat-${thread}`;
/** The lane a thread works in under the current setting: none when runs take turns in the vault. */
const placeFor = (lane: string) => (parallelRuns() ? lane : undefined);

/**
 * The owner's one conversation with Rook. Telegram, the dashboard, voice and Rook's own nudges all share it,
 * so whatever he says on one shows up and carries on in the other.
 */
export const ownerKey = () => `telegram:${config.ownerId}`;

/** The session key for one specialist within a conversation. No agent means Rook's own thread. */
export const agentKey = (key: string, agent?: string) => (agent ? `${key}:${agent}` : key);

/**
 * A reply made in code without a run (the "which Acme role?" for an application go-ahead), filed in the
 * conversation log like any turn. Unlogged, the dashboard wiped it on its next poll, so his message
 * seemed to go nowhere, and the other chat never saw it. Filed under the live session, so the thread
 * doesn't show a "new chat" break around it.
 */
export async function logInstantReply(key: string, channel: Channel, message: string, reply: string, agent?: string): Promise<void> {
  const who = agent ? await directAgent(agent) : undefined;
  const sessionId = (await loadStore()).active[agentKey(key, who?.id)]?.id ?? "instant";
  await vault.withGit(() => appendExchange({ channel, sessionId, message, reply, speaker: who?.name }));
}

/**
 * A proactive message (a job's output, an alert, a system notice) filed in the conversation log, so the
 * dashboard chat shows what Telegram got: in the named agent's thread when it speaks for one, else Rook's.
 * Under that thread's live session, like an instant reply, so it sits inline instead of breaking the
 * thread into a "new chat" around every ping. A paused or vault-less agent has no thread, so Rook keeps it.
 */
export async function logProactive(text: string, source: string, files: OutFile[] = [], agent?: string): Promise<void> {
  const who = agent ? await directAgent(agent) : undefined;
  const sessionId = (await loadStore()).active[agentKey(ownerKey(), who?.id)]?.id ?? "proactive";
  await vault.withGit(() => appendExchange({ channel: "proactive", sessionId, message: `${who?.name ?? "Rook"} sent this on their own (${source})`, reply: withFileEmbeds(text, files), speaker: who?.name }));
}

// Its own file because the session store is held in memory across a whole run and saved at the
// end, which would undo a switch made while a run is going. Survives a restart on purpose: a
// silent fall back to Rook mid-conversation would be worse than staying put.
const focusFile = () => path.join(config.dataDir, "chat-focus.json");
const readFocus = async (): Promise<Record<string, string>> => JSON.parse(await fs.readFile(focusFile(), "utf8").catch(() => "{}"));

/** Who a conversation is set to talk to. Undefined means Rook, including when the agent was paused since. */
export async function talkingTo(key: string): Promise<DirectAgent | undefined> {
  const id = (await readFocus())[key];
  return id ? directAgent(id) : undefined;
}

/** Point a conversation at a specialist, or back at Rook with no agent. */
export async function talkTo(key: string, agent?: string): Promise<void> {
  const focus = await readFocus();
  if (agent) focus[key] = agent;
  else delete focus[key];
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(focusFile(), JSON.stringify(focus, null, 2));
}

const isExpired = (s: Session) => Date.now() - s.lastUsed >= config.sessionIdleHours * 3600_000;

/** Take a session out of rotation, queueing a wrap-up if it was a real conversation. */
function retire(store: Store, key: string) {
  const s = store.active[key];
  if (!s) return;
  delete store.active[key];
  if (config.wrapUp && (s.turns ?? 1) >= config.wrapUpMinTurns) store.wrapQueue.push({ ...s, key });
}

function wrapUpPrompt(s: Session, agent?: string): string {
  const summary = archiveEnabled()
    ? `3. Append a short summary (3 to 6 lines: what it was about, what was decided, what is still open) to the conversation log \`${archivePath(s.lastUsed)}\` under the heading \`### Summary · session ${s.id.slice(0, 8)}\`.\n`
    : "";
  return `This conversation has ended. The owner went quiet or started a new one, and he is not here to answer.

Before it closes, make sure nothing worth keeping is lost:
1. Go back over the whole conversation above and list, for yourself, every durable fact, decision, commitment, deadline, idea or preference that came up.
2. For each one, check whether it is already in the right note (you may have filed it during the conversation). File only what is missing, in the right place per IDENTITY.md. Commitments go in that day's Daily note as unchecked boxes; dated items also go wherever IDENTITY.md says dated items go.
${summary}${agent ? "" : "4. If anything that came up changes Now.md (a goal, a project starting or dying, a key number, a deadline in the next two weeks), update that line of Now.md and its date.\n"}${agent ? `Bring your own memory file up to date too, as ${agent}.\n` : ""}
Do not pad, do not re-file what is already filed, do not invent anything.
Output one short line saying what you filed and where. If you filed nothing beyond the summary, output exactly NOTHING_TO_SEND and nothing else.`;
}

async function wrapUp(s: Session): Promise<string> {
  // Where the session ran, since that's the only place it can be resumed from.
  const place = await enter(s.lane);
  // If the agent was paused since, Rook files it instead so the conversation isn't lost.
  const who = s.agent ? await directAgent(s.agent) : undefined;
  const message = `${who?.name ?? "Rook"}: wrap up conversation ${s.id.slice(0, 8)}`;
  let r: RunResult;
  try {
    r = await runClaude({
      prompt: (await turnPreamble(false)) + wrapUpPrompt(s, who?.name),
      channel: "wrapup",
      resume: s.id,
      model: config.jobModel,
      label: "wrapup",
      agent: who?.id,
      vaultRoot: place.root,
      runDir: place.runDir,
    });
  } catch (err) {
    // Whatever it filed before failing is kept, as a commit after a stopped turn is.
    await leave(place, message).catch((e) => log.error("commit after a failed wrap-up failed", e));
    throw err;
  }
  const saved = await leave(place, message);
  if (r.isError) throw new Error(`wrap-up errored: ${r.text.slice(0, 200)}`);
  log.info(`wrapped up session ${s.id.slice(0, 8)}: ${saved.files.length} files changed${saved.parked ? `, parked on ${saved.parked}` : ""}`);
  return r.text;
}

/**
 * Run queued wrap-ups, all of them or just those `only` picks. Must be called from inside a queued
 * task, and with `only` limited to its own lane when runs are parallel: two runs in one worktree is
 * exactly what lanes exist to prevent.
 * Stops at a usage-limit refusal (the rest wait for the next sweep) and gives up
 * on a session after 3 other failures (e.g. its transcript is gone).
 * Returns each wrap-up's output by session id.
 */
async function drainWrapUps(only?: (w: PendingWrapUp) => boolean): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const tried = new Set<string>();
  for (;;) {
    const s = (await loadStore()).wrapQueue.find((w) => !tried.has(w.id) && (!only || only(w)));
    if (!s) break;
    tried.add(s.id);
    try {
      out.set(s.id, await wrapUp(s));
      await updateStore((st) => void (st.wrapQueue = st.wrapQueue.filter((w) => w.id !== s.id)));
    } catch (err) {
      if (err instanceof LimitError) {
        log.warn("wrap-up postponed: usage limit");
        break;
      }
      const attempts = (s.attempts ?? 0) + 1;
      log.warn(`wrap-up of ${s.id.slice(0, 8)} failed (attempt ${attempts})`, err);
      await updateStore((st) => {
        const w = st.wrapQueue.find((x) => x.id === s.id);
        if (w) w.attempts = attempts;
        if (attempts >= 3) st.wrapQueue = st.wrapQueue.filter((x) => x.id !== s.id);
      });
      if (attempts < 3) break;
    }
  }
  return out;
}

/**
 * End the conversation now (/new). Resolves once its wrap-up has run, with the
 * wrap-up's one-line report, or undefined if there was nothing to report.
 */
export function resetSession(key: string): Promise<string | undefined> {
  return enqueue(async () => {
    const id = await updateStore((st) => {
      const id = st.active[key]?.id;
      retire(st, key);
      return id;
    });
    const results = await drainWrapUps();
    const text = id ? results.get(id) : undefined;
    return text && !isSilent(text) ? text : undefined;
  });
}

/** Retire idle sessions and run their wrap-ups. Called on a timer by the service. */
export function sweepIdleSessions(): Promise<void> {
  return enqueue(async () => {
    const queued = await updateStore((st) => {
      for (const [key, s] of Object.entries(st.active)) if (isExpired(s)) retire(st, key);
      return st.wrapQueue.length;
    });
    if (queued) await drainWrapUps();
  });
}

/** Read-only view of the sessions, for the dashboard. */
export async function sessionsSnapshot() {
  const store = await loadStore();
  return {
    active: Object.entries(store.active).map(([key, s]) => ({
      key,
      channel: s.channel,
      agent: s.agent,
      turns: s.turns ?? 1,
      lastUsed: s.lastUsed,
      expiresAt: s.lastUsed + config.sessionIdleHours * 3600_000,
    })),
    pendingWrapUps: store.wrapQueue.length,
  };
}

export async function pendingWrapUps(): Promise<number> {
  return (await loadStore()).wrapQueue.length;
}

export interface ChatReply extends RunResult {
  filesChanged: string[];
  freshSession: boolean;
  /** Files Rook chose to show with this reply. */
  files: OutFile[];
}

// Every chat turn that's running or waiting in the queue, per thread, so Stop (dashboard) and /stop
// (Telegram) can cancel it. Per thread rather than per channel because both share one conversation.
const pending = new Map<string, Set<AbortController>>();

/**
 * Which of a conversation's threads have a turn running or queued: "rook" for Rook's own, else the
 * specialist's slug. Lets the dashboard offer Stop for a message sent from Telegram or another tab.
 */
export function runningThreads(key: string): string[] {
  return [...pending].filter(([k, set]) => set.size && (k === key || k.startsWith(`${key}:`))).map(([k]) => (k === key ? "rook" : k.slice(key.length + 1)));
}

/**
 * Cancel the thread's running turn and any queued behind it. Returns how many were cancelled.
 * A stopped turn rejects with StoppedError; whatever it already wrote to the vault is kept.
 */
export function stopChat(key: string, agent?: string): number {
  const set = pending.get(agentKey(key, agent));
  if (!set?.size) return 0;
  for (const c of set) c.abort();
  return set.size;
}

/**
 * Send a message within a conversation: to Rook, or straight to a specialist when agent (a slug) is set.
 * proactive: the message is Rook's own prompt (a follow-up or trigger), not something the owner typed. It's
 * logged that way so the dashboard shows only the reply.
 * signal: aborting stops the turn (or drops it if it's still waiting in the queue) with StoppedError. stopChat does the same.
 */
/**
 * onText: the reply's words the moment the run ends, before the turn is logged, committed and pushed (a second or two).
 * A live call speaks them right away; everything else waits for the full ChatReply.
 */
export function chat(key: string, message: string, channel: Channel, onProgress?: ProgressFn, agent?: string, { proactive = false, signal: outer, timeoutMs, exclusive = false, onText, onTextDelta, onTextEnd }: { proactive?: boolean; signal?: AbortSignal; timeoutMs?: number; exclusive?: boolean; onText?: (text: string) => void; onTextDelta?: (text: string) => void; onTextEnd?: () => void } = {}): Promise<ChatReply> {
  // The owner writing at all, from Telegram or the dashboard, is a sign he acted on Rook's last nudge (src/feedback.ts).
  if (!proactive && key === ownerKey()) {
    void recordOwnerMessage();
    noteOwnerActive();
  }
  // Registered now, not when the turn starts, so a message still waiting in the queue can be stopped too.
  const thread = agentKey(key, agent);
  const ctl = new AbortController();
  if (outer?.aborted) ctl.abort();
  else outer?.addEventListener("abort", () => ctl.abort(), { once: true });
  const signal = ctl.signal;
  if (!pending.has(thread)) pending.set(thread, new Set());
  pending.get(thread)!.add(ctl);
  const lane = chatLane(thread);
  const turn = async () => {
    if (signal.aborted) throw new StoppedError("stopped");
    const who = agent ? await directAgent(agent) : undefined;
    if (agent && !who) throw new Error(`There's no active agent called ${agent}.`);
    key = agentKey(key, who?.id);
    // Specialists start from their own memory, so they skip Rook's recent-conversation preamble.
    // Notes for names he used come along with his own messages to Rook (src/recall.ts), not with Rook's proactive prompts.
    const recall = !who && !proactive ? { message, onFound: (names: string[]) => onProgress?.(`remembering ${names.join(", ")}`) } : undefined;
    const preamble = (isFresh: boolean) => turnPreamble(who ? false : isFresh, channel, recall);
    const speaker = { model: who?.model, agent: who?.id, task: who ? oneLine(message, 120) : undefined };
    const here = placeFor(lane);
    let existing: Session | undefined = (await loadStore()).active[key];
    // A session from before MAX_PARALLEL_RUNS changed lives in another folder and can't be resumed here.
    const moved = existing && existing.lane !== here;
    if (existing && (moved || isExpired(existing))) {
      // The sweep usually gets here first. If not, wrap up before starting fresh,
      // so the new session can already see what the old one filed.
      await updateStore((st) => retire(st, key));
      existing = undefined;
      // With lanes, only this thread's own wrap-up, in this lane: others belong to their own lanes or the sweep.
      const mine = parallelRuns() ? ((w: PendingWrapUp) => w.key === key && w.lane === here) : undefined;
      if (!moved && (await loadStore()).wrapQueue.some((w) => !mine || mine(w))) {
        onProgress?.("filing the last conversation first");
        await drainWrapUps(mine);
      }
    }
    const resume = existing?.id;

    const place = await enter(here);
    await takeOutbox(place.runDir);
    await dropCallRequests(place.runDir);
    const where = { vaultRoot: place.root, runDir: place.runDir, onTextDelta, onTextEnd };
    const commitMessage = `${who?.name ?? "Rook"} (${channel}): ${oneLine(message)}`;
    let result: RunResult;
    let fresh = !resume;
    try {
      result = await runWithFallback({ prompt: (await preamble(fresh)) + message, channel, resume, onProgress, label: "chat", signal, timeoutMs, ...speaker, ...where });
    } catch (err) {
      if (err instanceof StoppedError) {
        // Keep whatever it wrote before the stop instead of leaving the vault dirty for the next run.
        // The session is left as it was: the cut-off turn isn't logged, so the owner can rephrase and resend.
        await leave(place, `${who?.name ?? "Rook"} (${channel}, stopped): ${oneLine(message)}`).catch((e) => log.error("commit after stop failed", e));
        throw err;
      }
      // A timeout may already have edited files, so never silently re-run the message.
      if (!resume || err instanceof LimitError || err instanceof TimeoutError) {
        if (place.lane) await leave(place, commitMessage).catch((e) => log.error("commit after a failed turn failed", e));
        throw err;
      }
      // A stale or missing session should not break the conversation: start fresh,
      // and still give the old one its wrap-up (it may work later, e.g. after a transient crash).
      log.warn("resume failed, starting a fresh session", err);
      await updateStore((st) => retire(st, key));
      fresh = true;
      result = await runWithFallback({ prompt: (await preamble(true)) + message, channel, onProgress, label: "chat", signal, timeoutMs, ...speaker, ...where });
    }
    if (!result.isError && result.text.trim()) onText?.(result.text);
    const files = await takeOutbox(place.runDir);
    // The log lives in the vault itself, which lanes merge into, so it's written under the git lock.
    if (channel !== "cli") await vault.withGit(() => appendExchange({ channel: proactive ? "proactive" : channel, sessionId: result.sessionId, message, reply: withFileEmbeds(result.text, files), speaker: who?.name }));
    const saved = await leave(place, commitMessage);
    // After the merge, so a file sent from the lane is already in the vault when the reply goes out.
    void ringRequested(place.runDir).catch((err) => log.error("call failed", err));

    await updateStore((st) => {
      st.active[key] = {
        id: result.sessionId,
        lastUsed: Date.now(),
        turns: (fresh ? 0 : (existing?.turns ?? 1)) + 1,
        channel,
        agent: who?.id,
        lane: here,
      };
    });
    return { ...result, text: result.text + vault.parkedNote(saved), filesChanged: saved.files, freshSession: fresh, files };
  };
  // A job application drives the one shared browser, so it runs alone.
  const run = exclusive ? enqueue(turn) : enqueueLane(lane, turn);
  const done = () => {
    const set = pending.get(thread);
    set?.delete(ctl);
    if (!set?.size) pending.delete(thread);
  };
  run.then(done, done);
  return run;
}

/**
 * One-shot run with no conversation, used by scheduled jobs. exclusive: the job reorganizes the
 * vault (maintenance, distill), so it runs alone in the vault itself rather than beside other runs.
 */
export function runTask(name: string, prompt: string, model?: string, { exclusive = false }: { exclusive?: boolean } = {}): Promise<ChatReply> {
  const lane = `job-${name}`;
  const task = async () => {
    const place = await enter(exclusive ? undefined : placeFor(lane));
    await takeOutbox(place.runDir);
    await dropCallRequests(place.runDir);
    const message = `Rook job: ${name}`;
    let result: RunResult;
    try {
      result = await runWithFallback({ prompt: (await turnPreamble(true)) + prompt, channel: "job", model: model ?? config.jobModel, label: `job:${name}`, vaultRoot: place.root, runDir: place.runDir });
    } catch (err) {
      if (place.lane) await leave(place, message).catch((e) => log.error("commit after a failed job failed", e));
      throw err;
    }
    const files = await takeOutbox(place.runDir);
    const saved = await leave(place, message);
    void ringRequested(place.runDir).catch((err) => log.error("call failed", err));
    // A silent job stays silent; its parked branch is in the log.
    const text = result.text + (isSilent(result.text) ? "" : vault.parkedNote(saved));
    return { ...result, text, filesChanged: saved.files, freshSession: true, files };
  };
  return exclusive ? enqueue(task) : enqueueLane(lane, task);
}

/**
 * Run Claude; if the usage limit refuses it and LIMIT_FALLBACK_MODEL is set, try once more
 * on that model. Some limits are metered per model, so a smaller one may still have room.
 */
async function runWithFallback(opts: RunOptions): Promise<RunResult> {
  try {
    return await runClaude(opts);
  } catch (err) {
    const fallback = config.limitFallbackModel;
    const model = opts.model ?? config.chatModel;
    if (!(err instanceof LimitError) || !fallback || fallback === model) throw err;
    log.warn(`usage limit on ${model}, retrying on ${fallback}`);
    opts.onProgress?.(`usage limit on ${model}, switching to ${fallback}`);
    return await runClaude({ ...opts, model: fallback });
  }
}

function oneLine(s: string, max = 60): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
