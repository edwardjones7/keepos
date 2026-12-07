import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { enqueue } from "./queue.ts";
import * as vault from "./vault.ts";

/**
 * Which proactive messages land. Every message Rook sends on its own (jobs, triggers, follow-ups,
 * market alerts) is logged with its source, and the owner's reaction is read off what he does anyway:
 * replying to it, writing soon after, or a Telegram reaction. All plain code, so tracking costs no
 * Claude runs (usage is shared with the owner's own subscription). A daily summary goes into the vault,
 * where the heartbeat and the weekly self-review read it and learn to ping less about noise.
 *
 * One append-only jsonl in data/, so a restart loses nothing: outcomes are worked out from the log
 * whenever they're needed, never held in memory.
 */

/** Writing within this long after a proactive message (and before the next one) counts as following it up. */
export const FOLLOW_WINDOW_MS = 30 * 60_000;
/** No sign of life for this long and the message counts as ignored. */
export const IGNORE_AFTER_MS = 6 * 3600_000;
const SUMMARY_DAYS = 14;
// Older records only matter to the 14-day summary, so the file is trimmed to keep each read cheap.
const KEEP_DAYS = 30;
const PREVIEW_CHARS = 120;
const USEFUL = new Set(["👍", "❤", "❤️", "🔥"]);
const NOISE = new Set(["👎"]);

type Reaction = "useful" | "noise" | "none";

interface Sent {
  type: "sent";
  at: number;
  source: string;
  preview: string;
  /** Every Telegram message it went out as (long texts are split). Any of them can be replied to or reacted to. */
  telegramMessageIds: number[];
}

interface Outcome {
  type: "replied" | "followed" | "reaction";
  at: number;
  /** The first Telegram message id of the proactive message this is about. */
  ref: number;
  reaction?: Reaction;
}

type Rec = Sent | Outcome;

const file = () => path.join(config.dataDir, "proactive.jsonl");

// Appends and the daily trim are chained so a trim never drops a line written while it ran.
let lock: Promise<unknown> = Promise.resolve();
const locked = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
};

async function readAll(): Promise<Rec[]> {
  const raw = await fs.readFile(file(), "utf8").catch(() => "");
  const out: Rec[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A line cut short by a crash mid-write. Skip it rather than lose the whole log.
    }
  }
  return out;
}

function append(rec: Rec): Promise<void> {
  return locked(async () => {
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.appendFile(file(), JSON.stringify(rec) + "\n");
  });
}

/** Log a proactive message once it's sent. Never throws: feedback must not break a notification. */
export async function recordSent(source: string, text: string, telegramMessageIds: number[], at = Date.now()): Promise<void> {
  if (!telegramMessageIds.length) return;
  const preview = text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
  await append({ type: "sent", at, source, preview, telegramMessageIds }).catch((err) => log.warn("feedback: could not log a proactive message", err));
}

const findSent = (recs: Rec[], messageId: number) => recs.find((r): r is Sent => r.type === "sent" && r.telegramMessageIds.includes(messageId));

/**
 * A stand-in message id for a send with Telegram off, so each proactive message is its own record:
 * outcomes are keyed by the first id, and a shared 0 lumped them all together. Negative, so it
 * can never be a real Telegram id.
 */
let lastLocal = 0;
export function localMessageId(): number {
  lastLocal = Math.max(lastLocal + 1, Date.now());
  return -lastLocal;
}

let lastReplyAt = 0;

/** The owner replied (Telegram reply_to) to one of Rook's messages. Replies to ordinary chat answers are ignored. */
export async function recordReply(messageId: number, at = Date.now()): Promise<void> {
  try {
    const sent = findSent(await readAll(), messageId);
    if (!sent) return;
    lastReplyAt = at;
    await append({ type: "replied", at, ref: sent.telegramMessageIds[0] });
  } catch (err) {
    log.warn("feedback: could not record a reply", err);
  }
}

/** The owner wrote to Rook (Telegram or dashboard). If the latest proactive message was recent, he likely acted on it. */
export async function recordOwnerMessage(at = Date.now()): Promise<void> {
  // The same message as a reply just recorded: that already says more than "followed", and it may be
  // about an older message, so it shouldn't credit the latest one.
  if (at - lastReplyAt < 10_000) return;
  try {
    const recs = await readAll();
    let latest: Sent | undefined;
    for (const r of recs) if (r.type === "sent" && r.at <= at && (!latest || r.at >= latest.at)) latest = r;
    if (!latest || at - latest.at > FOLLOW_WINDOW_MS) return;
    const ref = latest.telegramMessageIds[0];
    if (recs.some((r) => r.type === "followed" && r.ref === ref)) return;
    await append({ type: "followed", at, ref });
  } catch (err) {
    log.warn("feedback: could not record a follow-up", err);
  }
}

/** A Telegram reaction on one of Rook's messages. The newest reaction wins, and removing it clears it. */
export async function recordReaction(messageId: number, emojis: string[], at = Date.now()): Promise<void> {
  const reaction: Reaction = emojis.some((e) => NOISE.has(e)) ? "noise" : emojis.some((e) => USEFUL.has(e)) ? "useful" : "none";
  try {
    const sent = findSent(await readAll(), messageId);
    if (!sent) return;
    await append({ type: "reaction", at, ref: sent.telegramMessageIds[0], reaction });
  } catch (err) {
    log.warn("feedback: could not record a reaction", err);
  }
}

export interface SourceStats {
  source: string;
  sent: number;
  replied: number;
  followed: number;
  useful: number;
  noise: number;
  ignored: number;
  /** Too recent to call yet. */
  pending: number;
  lastIgnored: Array<{ at: number; preview: string }>;
}

/** Per-source outcomes for messages sent in the last `days`, busiest source first. */
export async function feedbackStats(now = Date.now(), days = SUMMARY_DAYS): Promise<SourceStats[]> {
  const recs = await readAll();
  const since = now - days * 86_400_000;
  const outcomes = new Map<number, { replied: boolean; followed: boolean; reaction: Reaction }>();
  for (const r of recs) {
    if (r.type === "sent") continue;
    const o = outcomes.get(r.ref) ?? { replied: false, followed: false, reaction: "none" as Reaction };
    if (r.type === "replied") o.replied = true;
    if (r.type === "followed") o.followed = true;
    if (r.type === "reaction") o.reaction = r.reaction ?? "none"; // records are in time order, so the last one stands
    outcomes.set(r.ref, o);
  }
  const by = new Map<string, SourceStats>();
  for (const r of recs) {
    if (r.type !== "sent" || r.at < since) continue;
    const s = by.get(r.source) ?? { source: r.source, sent: 0, replied: 0, followed: 0, useful: 0, noise: 0, ignored: 0, pending: 0, lastIgnored: [] };
    by.set(r.source, s);
    s.sent++;
    const o = outcomes.get(r.telegramMessageIds[0]);
    if (o?.replied) s.replied++;
    else if (o?.followed) s.followed++;
    if (o?.reaction === "useful") s.useful++;
    if (o?.reaction === "noise") s.noise++;
    if (o && (o.replied || o.followed || o.reaction !== "none")) continue;
    if (now - r.at < IGNORE_AFTER_MS) s.pending++;
    else {
      s.ignored++;
      s.lastIgnored.push({ at: r.at, preview: r.preview });
    }
  }
  for (const s of by.values()) s.lastIgnored = s.lastIgnored.slice(-3).reverse();
  return [...by.values()].sort((a, b) => b.sent - a.sent || a.source.localeCompare(b.source));
}

const when = (at: number) =>
  new Date(at).toLocaleString("en-US", { timeZone: config.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const cell = (s: string) => s.replace(/\|/g, "\\|");

export async function feedbackMarkdown(now = Date.now()): Promise<string> {
  const stats = await feedbackStats(now);
  const lines = [
    "# Proactive Feedback",
    "",
    `Written by Rook's code every morning (no model run). How the owner responded to the messages Rook sent on its own over the last ${SUMMARY_DAYS} days, by source (a job name, or a trigger like email-triage).`,
    "",
    "- **Replied**: he replied to the message in Telegram.",
    "- **Followed**: he wrote to Rook within 30 minutes after it, before the next proactive message (weaker signal).",
    "- **👍 / 👎**: his Telegram reaction (👍 ❤️ 🔥 count as useful).",
    "- **Ignored**: no reply, follow-up or reaction within 6 hours. Messages younger than that aren't counted yet.",
    "",
    `Updated ${when(now)}.`,
    "",
  ];
  if (!stats.length) return [...lines, "Nothing sent in this period.", ""].join("\n");
  lines.push("| Source | Sent | Replied | Followed | 👍 | 👎 | Ignored | Ignored % |", "|---|---|---|---|---|---|---|---|");
  for (const s of stats) {
    const settled = s.sent - s.pending;
    const pct = settled ? `${Math.round((s.ignored / settled) * 100)}%` : "–";
    lines.push(`| ${cell(s.source)} | ${s.sent} | ${s.replied} | ${s.followed} | ${s.useful} | ${s.noise} | ${s.ignored} | ${pct} |`);
  }
  const ignored = stats.filter((s) => s.lastIgnored.length);
  if (ignored.length) {
    lines.push("", "## Recently ignored", "");
    for (const s of ignored) {
      lines.push(`### ${s.source}`, "");
      for (const i of s.lastIgnored) lines.push(`- ${when(i.at)} · ${i.preview}`);
      lines.push("");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

async function trim(now: number) {
  await locked(async () => {
    const recs = await readAll();
    const cutoff = now - KEEP_DAYS * 86_400_000;
    const kept = recs.filter((r) => r.at >= cutoff);
    if (kept.length === recs.length) return;
    const tmp = file() + ".tmp";
    await fs.writeFile(tmp, kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : ""));
    await fs.rename(tmp, file());
  });
}

/**
 * Write the summary note into the vault and commit it. Inside the run queue, like every vault write,
 * so it never races a run's pull/commit; it pulls first so the commit lands on top of the latest vault.
 */
export function writeFeedbackNote(now = Date.now()): Promise<void> {
  if (!config.feedbackNote) return Promise.resolve();
  return enqueue(async () => {
    await trim(now).catch((err) => log.warn("feedback: could not trim the log", err));
    await vault.pull();
    const abs = path.join(config.vaultDir, config.feedbackNote);
    const text = await feedbackMarkdown(now);
    if ((await fs.readFile(abs, "utf8").catch(() => "")) === text) return;
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, text);
    await vault.commit("Rook: proactive feedback summary");
  });
}
