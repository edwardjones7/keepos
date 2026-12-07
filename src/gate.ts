import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import cron from "node-cron";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { feedbackStats, type SourceStats } from "./feedback.ts";
import { googleAvailable, tickedEventsBetween } from "./google.ts";
import type { OutFile } from "./outbox.ts";
import { phoneBusy } from "./presence.ts";

/**
 * One gate every proactive message passes through before it reaches the owner (taken from OpenClaw's
 * delivery policies: active hours, idle-only, quiet results). Each job used to keep its own "already
 * said" list, so the habits nudge, the morning brief and the heartbeat repeated each other, and
 * 80%+ of some sources went unread. Plain code, no model run:
 *
 *  - No repeats: a message too close to one any source sent in the last day is dropped.
 *  - Not now: while the owner is in a calendar event or mid-chat with Rook, ordinary messages wait
 *    (at most HOLD_MAX_MS), and overnight they wait for the morning.
 *  - Roundup: a source he mostly ignores (or one he set that way) stops pinging and goes into
 *    one combined message at GATE_ROUNDUP_AT.
 *  - Mute: kept on the dashboard, never sent.
 *
 * Everything held or dropped is on the Jobs page, where he can send it anyway or change a source's mode.
 */

export type Mode = "auto" | "instant" | "normal" | "roundup" | "mute";
type Effective = Exclude<Mode, "auto">;
type Reason = "busy" | "quiet" | "roundup" | "muted" | "duplicate";
type Send = (text: string, files?: OutFile[], source?: string) => Promise<void>;

interface Item {
  id: string;
  at: number;
  source: string;
  text: string;
  files: OutFile[];
  reason: Reason;
  /** The source of the message this repeated. */
  dupOf?: string;
  status: "held" | "dropped" | "sent" | "discarded";
  decidedAt?: number;
  /** What the owner was in when it was held: a calendar event's title, or "chat". */
  busyWith?: string;
}

interface Said {
  at: number;
  source: string;
  words: string[];
}

interface State {
  items: Item[];
  said: Said[];
  modes: Record<string, Mode>;
  roundups: string[];
}

/**
 * Sources that always go straight out: something the owner asked for at a set time (a follow-up),
 * time-critical ones (a meeting brief, a call), and echoes of things already in the chat.
 */
const ALWAYS = new Set(["call", "ship", "followup", "calendar-brief", "calendar-debrief", "hunter-handoff", "courier-answer", "herald-post", "other", "roundup"]);
const passes = (source: string) => ALWAYS.has(source) || source.startsWith("event:");

const SAID_KEPT_MS = 24 * 3600_000;
const ITEMS_KEPT_MS = 3 * 86_400_000;
const HOLD_MAX_MS = 90 * 60_000;
const CHAT_ACTIVE_MS = 5 * 60_000;
const QUIET_FROM = 23;
const QUIET_UNTIL = 7;
/** How alike two messages must be (word overlap) to count as the same thing said twice. */
const SAME = 0.6;
/** Auto mode moves a source to the roundup once he's ignored this share of enough settled sends. */
const AUTO_IGNORED = 0.75;
const AUTO_MIN_SETTLED = 6;

const file = () => path.join(config.dataDir, "gate.json");
const blank = (): State => ({ items: [], said: [], modes: {}, roundups: [] });

let cache: State | undefined;
async function load(): Promise<State> {
  if (cache) return cache;
  try {
    cache = { ...blank(), ...JSON.parse(await fs.readFile(file(), "utf8")) } as State;
  } catch {
    cache = blank();
  }
  return cache;
}
// One write at a time, and every change goes through here, so two sends can't lose each other's update.
let tail: Promise<unknown> = Promise.resolve();
function change<T>(fn: (s: State) => T | Promise<T>): Promise<T> {
  const run = tail.then(async () => {
    const s = await load();
    const out = await fn(s);
    const now = Date.now();
    s.said = s.said.filter((x) => now - x.at < SAID_KEPT_MS);
    s.items = s.items.filter((x) => x.status === "held" || now - x.at < ITEMS_KEPT_MS);
    await fs.mkdir(config.dataDir, { recursive: true });
    const tmp = file() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(s));
    await fs.rename(tmp, file());
    return out;
  });
  tail = run.catch(() => {});
  return run;
}

/* ---------------- repeats ---------------- */

const STOP = new Set("the a an and or but to of in on at for with from by is are was were be been it its this that these those you your he his him she her they them we our i me my not no yes do does did have has had will would can could should just still also so if then than as up out about into over after before today tomorrow tonight now".split(" "));
/** The words that carry a message, for comparing two of them. Numbers and emoji don't: "3 left" and "2 left" is still the same nudge. */
export function wordsOf(text: string): string[] {
  const ws = text.toLowerCase().replace(/https?:\/\/\S+/g, " ").match(/[a-z][a-z'’-]{2,}/g) ?? [];
  return [...new Set(ws.filter((w) => !STOP.has(w)))];
}
export function overlap(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const B = new Set(b);
  const both = a.filter((w) => B.has(w)).length;
  return both / (a.length + b.length - both);
}
/** Short messages need an exact match: two words in common says nothing. */
export function repeats(words: string[], said: Said[]): Said | undefined {
  return said.find((s) => (words.length < 5 || s.words.length < 5 ? words.join(" ") === s.words.join(" ") && words.length > 0 : overlap(words, s.words) >= SAME));
}

/* ---------------- is the owner busy ---------------- */

let ownerActiveAt = 0;
/** The owner wrote to Rook. Called from rook.ts on every message of his. */
export function noteOwnerActive(at = Date.now()) {
  ownerActiveAt = at;
}

let calCache: { at: number; title?: string } | undefined;
/** The timed event he's in right now, if any. Cached for a few minutes: this runs every minute. */
async function inEvent(): Promise<string | undefined> {
  if (calCache && Date.now() - calCache.at < 4 * 60_000) return calCache.title;
  let title: string | undefined;
  try {
    if ((await googleAvailable()).calendar) {
      const now = Date.now();
      const events = await tickedEventsBetween(new Date(now - 6 * 3600_000), new Date(now + 60_000));
      const on = events.find((e) => !e.allDay && e.start <= now && e.end > now);
      if (on) title = on.summary || "an event";
    }
  } catch (err) {
    log.warn("gate: calendar check failed", (err as Error).message);
  }
  calCache = { at: Date.now(), title };
  return title;
}

async function busyWith(): Promise<string | undefined> {
  if (Date.now() - ownerActiveAt < CHAT_ACTIVE_MS) return "chat";
  // Driving, a Focus mode or asleep, from his iPhone (src/presence.ts).
  const phone = await phoneBusy().catch(() => undefined);
  if (phone) return phone;
  return inEvent();
}

const hourNow = () => Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date()));
const quietNow = () => {
  const h = hourNow();
  return h >= QUIET_FROM || h < QUIET_UNTIL;
};

/* ---------------- modes ---------------- */

/** What auto works out for a source from how the owner answered it over the last two weeks. */
export function autoMode(s: SourceStats | undefined): Effective {
  if (!s) return "normal";
  const settled = s.sent - s.pending;
  const answered = s.replied + s.followed + s.useful;
  if (settled >= AUTO_MIN_SETTLED && s.ignored / settled >= AUTO_IGNORED && answered <= 1) return "roundup";
  return "normal";
}

let statsCache: { at: number; by: Map<string, SourceStats> } | undefined;
async function statsBy(): Promise<Map<string, SourceStats>> {
  if (statsCache && Date.now() - statsCache.at < 10 * 60_000) return statsCache.by;
  const by = new Map((await feedbackStats().catch(() => [] as SourceStats[])).map((s) => [s.source, s]));
  statsCache = { at: Date.now(), by };
  return by;
}

async function modeOf(source: string, s: State): Promise<Effective> {
  if (passes(source)) return "instant";
  const set = s.modes[source];
  if (set && set !== "auto") return set;
  return autoMode((await statsBy()).get(source));
}

/* ---------------- the gate ---------------- */

let send: Send | undefined;

/** Let a message through now: remember it for the repeat check, then hand it on. */
async function out(text: string, files: OutFile[], source: string) {
  await change((s) => void s.said.push({ at: Date.now(), source, words: wordsOf(text) }));
  await send!(text, files, source);
}

/** Something sent outside notify (the habits check-in), so a job repeating it is caught. */
export function remember(text: string, source: string): Promise<void> {
  return change((s) => void s.said.push({ at: Date.now(), source, words: wordsOf(text) }));
}

/** The gate itself, wrapped around the real send in index.ts. */
export function gated(raw: Send): Send {
  send = raw;
  return async (text, files = [], source = "other") => {
    if (!text.trim() && !files.length) return;
    const s = await load();
    const mode = await modeOf(source, s);
    if (mode === "instant") return out(text, files, source);
    const words = wordsOf(text);
    const dup = repeats(words, s.said);
    const hold = (reason: Reason, extra: Partial<Item> = {}) =>
      change((st) => void st.items.push({ id: randomUUID().slice(0, 8), at: Date.now(), source, text, files, reason, status: reason === "duplicate" || reason === "muted" ? "dropped" : "held", ...extra }));
    if (dup) {
      log.info(`gate: dropped a repeat from ${source} (already said by ${dup.source})`);
      return hold("duplicate", { dupOf: dup.source });
    }
    if (mode === "mute") return hold("muted");
    if (mode === "roundup") return hold("roundup");
    if (quietNow()) return hold("quiet");
    const busy = await busyWith();
    if (busy) return hold("busy", { busyWith: busy });
    return out(text, files, source);
  };
}

/** Held messages whose wait is over go out, each checked again for repeats of what went out meanwhile. */
async function release() {
  if (!send) return;
  const s = await load();
  const waiting = s.items.filter((i) => i.status === "held" && (i.reason === "busy" || i.reason === "quiet"));
  if (!waiting.length) return;
  if (quietNow()) return;
  const busy = await busyWith();
  for (const i of waiting) {
    if (busy && i.reason === "busy" && Date.now() - i.at < HOLD_MAX_MS) continue;
    const dup = repeats(wordsOf(i.text), (await load()).said);
    await change((st) => {
      const it = st.items.find((x) => x.id === i.id);
      if (!it) return;
      Object.assign(it, dup ? { status: "dropped", reason: "duplicate", dupOf: dup.source } : { status: "sent" }, { decidedAt: Date.now() });
    });
    if (!dup) await out(i.text, i.files, i.source).catch((err) => log.warn("gate: a held message failed to send", err));
  }
}

const roundupTimes = () => config.gateRoundupAt.split(",").map((t) => t.trim()).filter((t) => /^\d{1,2}:\d{2}$/.test(t));
const hm = () => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit", hourCycle: "h23" }).format(new Date()).replace(/^24/, "00");
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone }).format(new Date());

/** Everything in the roundup, as one message: each source's text under its name. */
export function roundupText(items: Pick<Item, "source" | "text" | "at">[]): string {
  const by = new Map<string, string[]>();
  for (const i of items) by.set(i.source, [...(by.get(i.source) ?? []), i.text.trim()]);
  const parts = [...by].map(([src, texts]) => `**${src}**\n${texts.join("\n\n")}`);
  return [`Roundup: ${items.length === 1 ? "1 message" : `${items.length} messages`} that didn't need to interrupt you.`, ...parts].join("\n\n");
}

async function roundup(force = false) {
  if (!send) return;
  const now = hm().padStart(5, "0");
  const due = roundupTimes().find((t) => t.padStart(5, "0") === now);
  const s = await load();
  if (!force && (!due || s.roundups.includes(`${today()} ${due}`))) return;
  const items = s.items.filter((i) => i.status === "held" && i.reason === "roundup");
  await change((st) => {
    if (due) st.roundups = [...st.roundups, `${today()} ${due}`].slice(-20);
    for (const i of st.items) if (items.some((x) => x.id === i.id)) Object.assign(i, { status: "sent", decidedAt: Date.now() });
  });
  if (!items.length) return;
  await out(roundupText(items), items.flatMap((i) => i.files), "roundup").catch((err) => log.warn("gate: roundup failed", err));
}

/* ---------------- the dashboard ---------------- */

export interface GateBoard {
  held: Array<Pick<Item, "id" | "at" | "source" | "text" | "reason" | "busyWith">>;
  dropped: Array<Pick<Item, "id" | "at" | "source" | "text" | "reason" | "dupOf" | "decidedAt">>;
  sources: Array<{ source: string; mode: Mode; effective: Effective; fixed: boolean; sent: number; ignoredPct: number | null }>;
  roundupAt: string[];
  busy: string | null;
  quiet: boolean;
}

export async function gateBoard(): Promise<GateBoard> {
  const s = await load();
  const stats = await statsBy();
  const names = new Set([...stats.keys(), ...Object.keys(s.modes), ...s.items.map((i) => i.source)]);
  const sources = await Promise.all([...names].filter((n) => !n.startsWith("event:") && n !== "roundup").map(async (source) => {
    const st = stats.get(source);
    const settled = st ? st.sent - st.pending : 0;
    return { source, mode: s.modes[source] ?? "auto", effective: await modeOf(source, s), fixed: passes(source), sent: st?.sent ?? 0, ignoredPct: settled ? Math.round((st!.ignored / settled) * 100) : null };
  }));
  sources.sort((a, b) => Number(a.fixed) - Number(b.fixed) || b.sent - a.sent || a.source.localeCompare(b.source));
  const pick = ({ id, at, source, text, reason, busyWith, dupOf, decidedAt }: Item) => ({ id, at, source, text, reason, busyWith, dupOf, decidedAt });
  return {
    held: s.items.filter((i) => i.status === "held").sort((a, b) => b.at - a.at).map(pick),
    dropped: s.items.filter((i) => i.status === "dropped").sort((a, b) => b.at - a.at).slice(0, 30).map(pick),
    sources,
    roundupAt: roundupTimes(),
    busy: (await busyWith()) ?? null,
    quiet: quietNow(),
  };
}

/** Send a held or dropped message now, or throw it away. */
export async function decideItem(id: string, action: "send" | "discard"): Promise<void> {
  const item = (await load()).items.find((i) => i.id === id);
  if (!item) throw new Error("That message is gone.");
  if (item.status !== "held" && item.status !== "dropped") throw new Error(`Already ${item.status}.`);
  await change((s) => {
    const it = s.items.find((i) => i.id === id);
    if (it) Object.assign(it, { status: action === "send" ? "sent" : "discarded", decidedAt: Date.now() });
  });
  if (action === "send") await out(item.text, item.files, item.source);
}

export async function setMode(source: string, mode: Mode): Promise<void> {
  if (!["auto", "instant", "normal", "roundup", "mute"].includes(mode)) throw new Error("Unknown mode.");
  if (!source || passes(source)) throw new Error("That source always goes straight through.");
  await change((s) => {
    if (mode === "auto") delete s.modes[source];
    else s.modes[source] = mode;
  });
}

/** What's waiting while he was busy (driving, a Focus, a meeting), for a spoken brief to cover. */
export async function heldForBrief(): Promise<Array<{ source: string; text: string }>> {
  const s = await load();
  return s.items.filter((i) => i.status === "held" && i.reason === "busy").map((i) => ({ source: i.source, text: i.text.replace(/\s+/g, " ").slice(0, 300) }));
}

export async function sendRoundupNow(): Promise<void> {
  await roundup(true);
}

export function startGate() {
  cron.schedule("* * * * *", () => {
    void release().catch((err) => log.warn("gate: release failed", err));
    void roundup().catch((err) => log.warn("gate: roundup failed", err));
  }, { timezone: config.timezone });
}
