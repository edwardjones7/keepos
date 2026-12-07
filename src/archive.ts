import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { clock, dateKey } from "./time.ts";
import { log } from "./log.ts";
import { splitImagePrompt } from "./inbox.ts";
import { isSilent } from "./silent.ts";

/**
 * Plain-text log of every conversation, one vault note per day
 * (CONVERSATIONS_DIR/YYYY-MM-DD.md). Only what was said: no tool noise.
 * It makes "what did we say about X last week?" a grep instead of a blank,
 * and the session wrap-up appends its summary to the same file.
 */
export const archiveEnabled = () => Boolean(config.conversationsDir);

/** Vault-relative path of the log for the day containing `ms`. */
export function archivePath(ms = Date.now()): string {
  return `${config.conversationsDir}/${dateKey(ms)}.md`;
}

function header(ms: number): string {
  const d = dateKey(ms);
  return `---\ntype: conversation-log\ndate: ${d}\n---\n# Conversations ${d}\n\nWritten by the Rook service. Raw log of what the owner and Rook said; durable facts live in their proper notes.\n`;
}

async function append(ms: number, text: string): Promise<void> {
  const file = path.join(config.vaultDir, archivePath(ms));
  await fs.mkdir(path.dirname(file), { recursive: true });
  let exists = true;
  await fs.access(file).catch(() => (exists = false));
  await fs.appendFile(file, (exists ? "" : header(ms)) + text, "utf8");
}

export interface ThreadEntry {
  date: string;
  time: string;
  session: string;
  channel: string;
  /** Empty when Rook started the exchange itself. */
  user: string;
  images: string[];
  reply: string;
}

export type LogEntry =
  | { kind: "exchange"; time: string; channel: string; session: string; user: string; speaker: string; rook: string }
  | { kind: "summary"; session: string; text: string };

const unquote = (s: string) =>
  s
    .split(/\r?\n/)
    .map((l) => l.replace(/^> ?/, ""))
    .join("\n")
    .trim();

/** Parse one day's log back into exchanges and wrap-up summaries, in file order. */
export function parseLog(body: string): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const block of body.split(/^### /m).slice(1)) {
    const nl = block.indexOf("\n");
    const head = block.slice(0, nl).trim();
    const rest = block.slice(nl + 1);
    const sum = head.match(/^Summary · session (\S+)/);
    if (sum) {
      entries.push({ kind: "summary", session: sum[1], text: rest.trim() });
      continue;
    }
    const h = head.match(/^(\d\d:\d\d) · (\S+) · session (\S+)/);
    const m = rest.match(/\*\*the owner:\*\*\r?\n([\s\S]*?)\r?\n\r?\n\*\*(\w+):\*\*\r?\n([\s\S]*)$/);
    if (h && m) entries.push({ kind: "exchange", time: h[1], channel: h[2], session: h[3], user: unquote(m[1]), speaker: m[2], rook: unquote(m[3]) });
  }
  return entries;
}

export async function readLog(date: string): Promise<string | undefined> {
  return fs.readFile(path.join(config.vaultDir, config.conversationsDir, `${date}.md`), "utf8").catch(() => undefined);
}

/** Channels that are the owner's conversation, and so belong in the dashboard's threads. Jobs and tests stay out. */
const THREAD_CHANNELS = new Set(["web", "telegram", "voice", "call", "proactive"]);

/**
 * The owner's conversations from the last few days, by who answered (their slug). Telegram and the dashboard
 * share one session, so both appear here. A proactive turn's prompt is Rook's, not the owner's, so only its
 * reply shows, and a turn that chose to stay quiet doesn't show at all.
 */
export async function dashboardThreads(days = 14, perThread = 60): Promise<Record<string, ThreadEntry[]>> {
  if (!archiveEnabled()) return {};
  const dir = path.join(config.vaultDir, config.conversationsDir);
  const files = (await fs.readdir(dir).catch(() => [] as string[]))
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f) && f.slice(0, 10) <= dateKey())
    .sort()
    .slice(-days);
  const threads: Record<string, ThreadEntry[]> = {};
  for (const f of files) {
    const date = f.slice(0, 10);
    for (const e of parseLog((await readLog(date)) ?? "")) {
      if (e.kind !== "exchange" || !THREAD_CHANNELS.has(e.channel)) continue;
      const proactive = e.channel === "proactive";
      if (proactive && isSilent(e.rook)) continue;
      const { text, images } = proactive ? { text: "", images: [] } : splitImagePrompt(e.user);
      (threads[e.speaker.toLowerCase()] ||= []).push({ date, time: e.time, session: e.session, channel: e.channel, user: text, images, reply: e.rook });
    }
  }
  for (const id of Object.keys(threads)) threads[id] = threads[id].slice(-perThread);
  return threads;
}

const clip = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

/**
 * A compact memory of the last few days' conversations, for the start of a fresh session.
 * Each conversation is its wrap-up summary if it has one, otherwise its last few exchanges.
 * The most recent conversation also keeps its final exchanges word for word, so Rook knows
 * exactly where things left off. Oldest conversations are dropped first to stay in budget.
 */
export async function recentConversations(days: number, maxChars = 7000): Promise<string> {
  if (!archiveEnabled() || days <= 0) return "";
  const dir = path.join(config.vaultDir, config.conversationsDir);
  const files = (await fs.readdir(dir).catch(() => [] as string[]))
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f) && f.slice(0, 10) <= dateKey())
    .sort()
    .slice(-days);

  interface Conv { date: string; time: string; channel: string; exchanges: Array<{ time: string; user: string; speaker: string; rook: string }>; summary?: string }
  const convs = new Map<string, Conv>(); // insertion order = chronological
  for (const f of files) {
    const date = f.slice(0, 10);
    for (const e of parseLog((await readLog(date)) ?? "")) {
      if (e.kind === "summary") {
        const c = convs.get(e.session);
        if (c) c.summary = e.text;
        continue;
      }
      if (!convs.has(e.session)) convs.set(e.session, { date, time: e.time, channel: e.channel, exchanges: [] });
      convs.get(e.session)!.exchanges.push({ time: e.time, user: e.user, speaker: e.speaker, rook: e.rook });
    }
  }

  const when = (date: string, time: string) => {
    const label = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
    return `${date === dateKey() ? "Today" : label} ${time}`;
  };
  const exch = (x: { user: string; speaker: string; rook: string }) => `  the owner: ${clip(x.user, 300)}\n  ${x.speaker}: ${clip(x.rook, 450)}`;

  const list = [...convs.values()];
  const blocks = list.map((c, i) => {
    const last = i === list.length - 1;
    const head = `- ${when(c.date, c.time)} (${c.channel}, ${c.exchanges.length} message${c.exchanges.length === 1 ? "" : "s"})`;
    const parts = [head];
    if (c.summary) parts.push(`  Summary: ${clip(c.summary, 700)}`);
    const tail = c.summary ? (last ? c.exchanges.slice(-2) : []) : c.exchanges.slice(last ? -4 : -2);
    if (tail.length) parts.push(...(last && c.summary ? ["  How it ended:"] : []), ...tail.map(exch));
    return parts.join("\n");
  });

  // Keep the newest conversations that fit the budget.
  const kept: string[] = [];
  let size = 0;
  for (const b of blocks.reverse()) {
    if (size + b.length > maxChars && kept.length) break;
    kept.unshift(b);
    size += b.length;
  }
  return kept.join("\n");
}

export async function appendExchange(e: { channel: string; sessionId: string; message: string; reply: string; speaker?: string; ts?: number }) {
  if (!archiveEnabled()) return;
  const ts = e.ts ?? Date.now();
  const quote = (s: string) => s.trim().replace(/\r?\n/g, "\n> ");
  try {
    await append(
      ts,
      `\n### ${clock(ts)} · ${e.channel} · session ${e.sessionId.slice(0, 8)}\n\n**the owner:**\n> ${quote(e.message)}\n\n**${e.speaker ?? "Rook"}:**\n> ${quote(e.reply || "(no reply)")}\n`,
    );
  } catch (err) {
    log.warn("could not append to conversation log", err);
  }
}
