import fs from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import cron from "node-cron";
import type { Bot, Context } from "grammy";
import { config } from "./config.ts";
import { log } from "./log.ts";
import * as vault from "./vault.ts";
import { pushMessage } from "./push.ts";
import { localMessageId, recordSent } from "./feedback.ts";
import { remember } from "./gate.ts";
import { googleAvailable, tickedEventsBetween, zonedMs } from "./google.ts";
import {
  HABITS_PATH, LOG_DIR, READING_PATH, addDays, bookFile, bookId, bookLine, dayOf, hmOf, defaultHabits, findBook, fromMin, habitLine, logHabit, logPath,
  mergeTakeaways, readEvents, readHabits, readingHabit, renderHabits, renderMonth, renderReading, setBook, shortDate, slug, summarize, toMin, undoHabit,
  type Book, type BookInput, type Habit, type HabitSummary, type HabitsSummary, type LogInput,
} from "./habits.mjs";
import type { HabitsBoard, HabitsBar } from "./web-types.ts";
import { changeCover, coverUrls, ensureCovers, lookupIsbn, useCoverPhoto } from "./covers.ts";
import { guideStates, readGuide, syncGuides } from "./guides.ts";

/**
 * The service side of the owner's habits (the engine is src/habits.mjs, shared with Rook's tools).
 * Everything here is plain code: the nudges, the Telegram buttons and the vault mirror spend no
 * Claude usage, so a habit system that pings and ticks several times a day costs nothing.
 *
 * One nudge a day, the evening sweep (HABIT_SWEEP_AT), and only if a habit is still open. Per-habit
 * nudges through the afternoon were 81% ignored (P-20261205-1): three near-identical pings a day is
 * wallpaper. The sweep names the next concrete tap instead of repeating the goal.
 */

const NUDGES_FILE = () => path.join(config.dataDir, "habit-nudges.json");
const QUIET_FROM = 23 * 60;
const QUIET_UNTIL = 7 * 60;

/** A Telegram message with tick buttons. Its top line is rebuilt from what's still open each time it's edited. */
interface CheckIn {
  id: number;
  at: number;
  kind: "nudge" | "sweep" | "status";
  /** The habits it nudged about. */
  ids: string[];
  busy: boolean;
  /** Habit id → the concrete next step, worked out when it was sent. */
  taps?: Record<string, string>;
}

interface NudgeState {
  date: string;
  /** Habit id → when it was nudged today. */
  nudged: Record<string, number>;
  sweep: number | null;
  /** Today's check-ins, kept in step with ticks from anywhere. */
  messages: CheckIn[];
}

const blank = (date: string): NudgeState => ({ date, nudged: {}, sweep: null, messages: [] });
async function loadNudges(): Promise<NudgeState> {
  const today = dayOf();
  try {
    const s = JSON.parse(await fs.readFile(NUDGES_FILE(), "utf8")) as NudgeState;
    return s.date === today ? s : blank(today);
  } catch {
    return blank(today);
  }
}
async function saveNudges(s: NudgeState) {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(NUDGES_FILE(), JSON.stringify(s, null, 2));
}

export const habitDefs = (): Habit[] => readHabits(config.vaultDir);
export const habitSummary = (): HabitsSummary => summarize(habitDefs(), readEvents(config.dataDir));

/* ---------------- busy days ---------------- */

let busyCache: { day: string; at: number; busy: boolean } | undefined;
/** A packed calendar today: 5+ hours of timed events, or 5+ of them. Then a nudge asks only for the minimum. */
async function busyToday(): Promise<boolean> {
  const day = dayOf();
  if (busyCache?.day === day && Date.now() - busyCache.at < 30 * 60_000) return busyCache.busy;
  let busy = false;
  try {
    if ((await googleAvailable()).calendar) {
      const events = (await tickedEventsBetween(new Date(zonedMs(day)), new Date(zonedMs(addDays(day, 1))))).filter((e) => !e.allDay);
      const hours = events.reduce((s, e) => s + Math.max(0, e.end - e.start), 0) / 3600_000;
      busy = hours >= 5 || events.length >= 5;
    }
  } catch (err) {
    log.warn("habits: calendar check failed", (err as Error).message);
  }
  busyCache = { day, at: Date.now(), busy };
  return busy;
}

/* ---------------- words and buttons ---------------- */

const unitOf = (h: Habit, n: number) => (h.unit ? `${n} ${n === 1 ? h.unit.replace(/s$/, "") : h.unit}` : "");

/** One habit's nudge line: the next tap if there's one, smaller on a packed day, never a guilt line. */
function nudgeLine(h: HabitSummary, busy: boolean, tap?: string): string {
  const left = h.unit ? Math.max(0, h.goal - h.today.done) : 0;
  if (tap) return `${h.icon} ${tap}`;
  if (busy && h.unit && h.minimum < h.goal) return `${h.icon} ${h.name}: packed day. ${unitOf(h, h.minimum)} keeps it going.`;
  return `${h.icon} ${h.name}: ${h.unit ? `${unitOf(h, left)}${h.today.done ? " to go" : ""}` : "still to do"}.`;
}

/**
 * The next concrete tap for each open habit, so the nudge is something to do, not a reminder of the goal.
 * Job inputs: the drafts already waiting on Send. Reading: the book and the page he's on.
 */
async function nextTaps(open: HabitSummary[], s: HabitsSummary): Promise<Record<string, string>> {
  const taps: Record<string, string> = {};
  for (const h of open) {
    const left = h.unit ? Math.max(1, h.goal - h.today.done) : 0;
    try {
      if (h.unit && /page/i.test(h.unit) && s.reading.books.length) {
        const b = [...s.reading.books].sort((a, c) => (c.lastRead ?? "").localeCompare(a.lastRead ?? ""))[0]!;
        taps[h.id] = `${unitOf(h, left)} of ${b.title}, from page ${b.page}.`;
      } else if (h.unit && /input/i.test(h.unit)) {
        const { waitingEmails } = await import("./email-approval.ts");
        const waiting = (await waitingEmails()).filter((e) => !e.reply);
        if (!waiting.length) continue;
        const count = new Map<string, number>();
        for (const e of waiting) {
          const co = e.brief.split("\n")[0]!.split(" · ")[0]!.trim() || e.to[0]?.split("@")[1] || "an email";
          count.set(co, (count.get(co) ?? 0) + 1);
        }
        const names = [...count].map(([co, n]) => (n > 1 ? `${co} ×${n}` : co));
        const list = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(names.length === 2 ? " and " : ", ");
        taps[h.id] = `${list} ${waiting.length === 1 ? "is" : "are"} in drafts. Send ${waiting.length === 1 ? "it" : "them"}: that's ${Math.min(waiting.length, left)} of ${unitOf(h, h.goal)}.`;
      }
    } catch (err) {
      log.warn(`habits: no next step for ${h.id}`, (err as Error).message);
    }
  }
  return taps;
}

type Keyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
const clipTitle = (t: string, n = 24) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);

export function habitButtons(s: HabitsSummary, undo?: string): Keyboard | undefined {
  const rows: Keyboard["inline_keyboard"] = [];
  for (const h of s.habits.filter((x) => !x.today.met)) {
    const books = h.unit && /page/i.test(h.unit) ? s.reading.books : [];
    if (books.length > 1) {
      // Reading two books: a button per book, so the pages go where he read them.
      const left = Math.max(1, h.goal - h.today.done);
      for (const b of books.slice(0, 4)) rows.push([{ text: `${h.icon} ${clipTitle(b.title)} +${left}`, callback_data: `hb:bk:${b.id}` }]);
      if (!h.today.kept && h.minimum < h.goal) rows.push([{ text: `Just ${h.minimum}`, callback_data: `hb:min:${h.id}` }]);
    } else if (h.unit) {
      const left = Math.max(1, h.goal - h.today.done);
      const row = [{ text: `${h.icon} ${unitOf(h, left)}`, callback_data: `hb:log:${h.id}` }];
      if (!h.today.kept && h.minimum < h.goal) row.push({ text: `Just ${h.minimum}`, callback_data: `hb:min:${h.id}` });
      rows.push(row);
    } else rows.push([{ text: `${h.icon} ${h.name} ✓`, callback_data: `hb:log:${h.id}` }]);
  }
  const u = undo && s.habits.find((h) => h.id === undo);
  if (u) rows.push([{ text: `↩ Undo ${u.name}`, callback_data: `hb:undo:${u.id}` }]);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

/** A check-in as it stands now: what's still open of what it asked about, then every habit. */
function messageText(m: Pick<CheckIn, "kind" | "ids" | "busy" | "taps">, s: HabitsSummary): string {
  let top: string;
  if (s.open.length === 0) top = `All habits done today. ${streakNote(s)}`.trim();
  else if (m.kind === "status") top = `Habits today · ${s.done}/${s.total}`;
  else {
    const still = s.habits.filter((h) => m.ids.includes(h.id) && !h.today.kept);
    top = still.length ? [m.kind === "sweep" ? "Still open today:" : "", ...still.map((h) => nudgeLine(h, m.busy, m.taps?.[h.id]))].filter(Boolean).join("\n") : "Done ✓";
  }
  const book = bookLine(s.reading);
  return [top, "", ...s.habits.map(habitLine), ...(book ? [book] : [])].join("\n");
}
function streakNote(s: HabitsSummary) {
  const top = [...s.habits].sort((a, b) => b.streak - a.streak)[0];
  return top && top.streak >= 2 ? `🔥 ${top.streak} days of ${top.name.toLowerCase()}.` : "";
}

/* ---------------- Telegram ---------------- */

let telegram: Bot["api"] | undefined;

async function send(m: Omit<CheckIn, "id" | "at">, s: HabitsSummary, source: string): Promise<void> {
  if (!telegram || !config.ownerId) return;
  const text = messageText(m, s);
  const sent = await telegram.sendMessage(config.ownerId, text, { reply_markup: habitButtons(s) });
  const st = await loadNudges();
  st.messages.push({ ...m, id: sent.message_id, at: Date.now() });
  await saveNudges(st);
  await recordSent(source, text, [sent.message_id || localMessageId()]);
  await remember(text.split("\n\n")[0]!, source);
  // The phone notification gets only the ask, not the whole list.
  void pushMessage(text.split("\n\n")[0]!, "habits", "/#habits");
}

/** After a tick from anywhere, today's check-ins show it and stop offering what's done. */
async function refreshMessages(undo?: { id: number; habit: string }) {
  if (!telegram || !config.ownerId) return;
  const st = await loadNudges();
  if (!st.messages.length) return;
  const s = habitSummary();
  for (const m of st.messages) {
    await telegram.editMessageText(config.ownerId, m.id, messageText(m, s), { reply_markup: habitButtons(s, undo?.id === m.id ? undo.habit : undefined) })
      .catch((err) => { if (!/not modified/i.test(String(err?.message))) log.warn("habits: couldn't update a check-in", err?.message); });
  }
}

/** /habits in Telegram: where today stands, with buttons. */
export async function habitsCommand(ctx: Context) {
  const s = habitSummary();
  const m = { kind: "status" as const, ids: [], busy: false };
  const sent = await ctx.reply(messageText(m, s), { reply_markup: habitButtons(s) });
  const st = await loadNudges();
  st.messages.push({ ...m, id: sent.message_id, at: Date.now() });
  await saveNudges(st);
}

/* ---------------- ticking, from any surface ---------------- */

export type Via = "telegram" | "dashboard" | "rook";

export async function tick(input: LogInput, via: Via) {
  const r = logHabit(config.dataDir, habitDefs(), { ...input, via });
  void afterChange();
  return r;
}
export async function untick(habit: string, via: Via) {
  const r = undoHabit(config.dataDir, habitDefs(), { habit, via });
  void afterChange();
  return r;
}
export async function book(input: BookInput & { coverPhoto?: string }, via: Via) {
  const { coverPhoto, ...rest } = input;
  const r = setBook(config.dataDir, habitDefs(), { ...rest, via });
  // A book added from a photo of its cover keeps that photo as its cover. Before afterChange, so its
  // cover search finds the book already has one.
  if (coverPhoto && input.title) await useCoverPhoto(bookId(input.title), coverPhoto).catch((err) => log.warn("habits: cover photo not kept", (err as Error).message));
  void afterChange();
  return r;
}

// The log's mtime as last handled here, so the watcher below only reacts to ticks from Rook's own tools.
let seen = 0;
const markSeen = () => { try { seen = statSync(logPath(config.dataDir)).mtimeMs; } catch { /* no log yet */ } };

async function afterChange(undo?: { id: number; habit: string }) {
  markSeen();
  await refreshMessages(undo).catch((err) => log.warn("habits: refresh failed", err));
  await afterReading().catch((err) => log.warn("habits: reading follow-up failed", err));
  scheduleMirror();
  void syncCovers();
  void syncGuides(guided(habitSummary())).catch((err) => log.warn("guides: sync failed", err));
}

const shelfOf = (s: HabitsSummary) => [...s.reading.books, ...s.reading.paused, ...s.reading.finished, ...s.reading.dropped, ...s.reading.wish];
/** Guides are for books he's opened: a wish costs no run until he starts it. */
const guided = (s: HabitsSummary) => shelfOf(s).filter((b) => b.status !== "wish");

/** Covers for books that don't have one yet, in the background. Fills in a missing author or page count on the way. */
async function syncCovers() {
  const s = habitSummary();
  await ensureCovers(shelfOf(s), (b, found) => {
    try {
      setBook(config.dataDir, habitDefs(), { title: b.id, ...(found.author ? { author: found.author } : {}), ...(found.pages ? { total: found.pages } : {}), edit: true, via: "lookup" });
    } catch (err) {
      log.warn(`covers: couldn't fill in ${b.title}`, (err as Error).message);
    }
  }).catch((err) => log.warn("covers: sync failed", err));
}

/** A book's refresher guide for the dashboard, or a fresh one written on the owner's say. */
export async function bookGuide(id: string, rewrite = false) {
  const b = shelfOf(habitSummary()).find((x) => x.id === id);
  if (!b) throw new Error("That book isn't on the shelf.");
  if (rewrite) await syncGuides([b], b.id);
  return readGuide(b);
}

/** A scanned barcode: the book, and where it already stands if it's on the shelf. */
export async function scanBook(code: string) {
  const found = await lookupIsbn(code);
  const s = habitSummary();
  const b = shelfOf(s).find((x) => x.isbn === found.isbn || x.id === bookId(found.title));
  return { ...found, onShelf: b ? { id: b.id, title: b.title, status: b.status } : null };
}

/** The book of that title already on a shelf, if any: a cover photo or typed title is checked against it. */
export function shelvedAs(title: string) {
  const b = shelfOf(habitSummary()).find((x) => x.id === bookId(title));
  return b ? { id: b.id, title: b.title, status: b.status } : null;
}

/** The dashboard's cover buttons: the next match, none, or back to the best match. */
export async function bookCover(id: string, action: "next" | "none" | "auto") {
  const b = shelfOf(habitSummary()).find((x) => x.id === id);
  if (!b) throw new Error("That book isn't on the shelf.");
  await changeCover(b, action);
  return habitsBoard();
}

/* ---------------- the shelf: drifting books, finished ones ---------------- */

const NOTES_FILE = () => path.join(config.dataDir, "reading-notes.json");
/** A drifting book is asked about at most this often. */
const ASK_EVERY_DAYS = 7;

interface ReadingNotes {
  /** Book id → the "still reading it?" question: when, its Telegram message, and whether it's still open. */
  asks: Record<string, { at: number; date: string; title: string; msg?: number; open: boolean }>;
  /** `id@date` of every finish already celebrated, so each is celebrated once. */
  celebrated: string[];
  /** Telegram message id → the book a reply to it is a takeaway for. */
  takeawayMsgs: Record<string, string>;
}
async function loadNotes(): Promise<ReadingNotes | null> {
  try {
    return JSON.parse(await fs.readFile(NOTES_FILE(), "utf8")) as ReadingNotes;
  } catch {
    return null;
  }
}
async function saveNotes(n: ReadingNotes) {
  await fs.mkdir(config.dataDir, { recursive: true });
  // Only the last 40 takeaway messages: replies to anything older go to Rook like any other reply.
  n.takeawayMsgs = Object.fromEntries(Object.entries(n.takeawayMsgs).slice(-40));
  n.celebrated = n.celebrated.slice(-200);
  await fs.writeFile(NOTES_FILE(), JSON.stringify(n, null, 2));
}
const finishKey = (b: Book) => `${b.id}@${b.finished}`;
const ordinal = (n: number) => `${n}${["th", "st", "nd", "rd"][n % 100 >= 11 && n % 100 <= 13 ? 0 : n % 10 <= 3 ? n % 10 : 0]}`;
const daysFrom = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400_000);

function settledText(b: Book | null, title: string): string {
  if (!b) return `✓ ${title}: settled.`;
  if (b.status === "paused") return `⏸ Paused ${b.title} at page ${b.page}. It'll wait on the shelf.`;
  if (b.status === "dropped") return `✓ Dropped ${b.title} at page ${b.page}. No guilt: not every book earns the ending.`;
  if (b.status === "finished") return `✓ Finished ${b.title}.`;
  return `📖 Still reading ${b.title}. Got it.`;
}

/**
 * After any change, from anywhere: close "still reading?" questions that got answered (in Telegram,
 * the dashboard or chat, so the Telegram message stops offering buttons), and celebrate a newly
 * finished book once, asking for the one line he'll keep.
 */
async function afterReading() {
  const s = habitSummary();
  const r = s.reading;
  let n = await loadNotes();
  // First run: everything already finished counts as celebrated, so the history isn't replayed.
  if (!n) n = { asks: {}, celebrated: r.finished.map(finishKey), takeawayMsgs: {} };
  let changed = false;
  for (const [id, ask] of Object.entries(n.asks)) {
    if (!ask.open || r.stale.some((b) => b.id === id)) continue;
    ask.open = false;
    changed = true;
    if (telegram && config.ownerId && ask.msg) {
      const b = findBook(r, id);
      await telegram.editMessageText(config.ownerId, ask.msg, settledText(b, ask.title)).catch(() => {});
    }
  }
  for (const b of r.finished.filter((x) => !n!.celebrated.includes(finishKey(x)))) {
    n.celebrated.push(finishKey(b));
    changed = true;
    // Only fresh finishes: a book marked finished long after the fact isn't news.
    // A re-dated or undated finish gets a new key too: only a fresh, dated, tracked one is news.
    if (!telegram || !config.ownerId || b.backfill || !b.finished || daysFrom(b.finished, s.date) > 2) continue;
    const nth = b.finished!.startsWith(r.year.year) ? r.year.books : 0;
    const took = daysFrom(b.started, b.finished!) + 1;
    const text = [
      `🎉 Finished ${b.title}${b.author ? ` by ${b.author}` : ""}.`,
      [b.total ? `${b.total} pages` : "", `${took} ${took === 1 ? "day" : "days"}`, nth ? `your ${ordinal(nth)} book of ${r.year.year}` : ""].filter(Boolean).join(", ") + ".",
      "",
      `Reply to this with one line you'll keep from it and it goes in Knowledge/Books/${bookFile(b.title)}, next to the refresher guide I'm writing for it.`,
    ].join("\n");
    try {
      const sent = await telegram.sendMessage(config.ownerId, text);
      n.takeawayMsgs[String(sent.message_id)] = b.title;
      await recordSent("reading", text, [sent.message_id || localMessageId()]);
      void pushMessage(`🎉 Finished ${b.title}`, "habits", "/#library");
    } catch (err) {
      log.warn("habits: couldn't celebrate a finished book", (err as Error).message);
    }
  }
  if (changed) await saveNotes(n);
}

const driftButtons = (b: Book): Keyboard => ({ inline_keyboard: [[
  { text: "📖 Still reading", callback_data: `hb:dr:keep:${b.id}` },
  { text: "⏸ Pause it", callback_data: `hb:dr:pause:${b.id}` },
  { text: "Drop it", callback_data: `hb:dr:drop:${b.id}` },
]] });

/** Once a day, in the evening: the book that's drifted longest, if it hasn't been asked about this week. */
async function checkDrift(s: HabitsSummary) {
  if (!telegram || !config.ownerId || !s.reading.stale.length) return;
  const n = (await loadNotes()) ?? { asks: {}, celebrated: s.reading.finished.map(finishKey), takeawayMsgs: {} };
  if (Object.values(n.asks).some((a) => a.date === s.date)) return;
  const b = [...s.reading.stale].sort((a, c) => c.idle - a.idle).find((x) => {
    const last = n.asks[x.id];
    return !last || (!last.open && daysFrom(last.date, s.date) >= ASK_EVERY_DAYS);
  });
  if (!b) return;
  const text = `📚 You haven't opened ${b.title} in ${b.idle} days (page ${b.page}${b.total ? ` of ${b.total}` : ""}). Still reading it, or shelve it for now?`;
  n.asks[b.id] = { at: Date.now(), date: s.date, title: b.title, open: true };
  await saveNotes(n);
  const sent = await telegram.sendMessage(config.ownerId, text, { reply_markup: driftButtons(b) });
  n.asks[b.id]!.msg = sent.message_id;
  await saveNotes(n);
  await recordSent("reading", text, [sent.message_id || localMessageId()]);
  void pushMessage(text, "habits", "/#library");
}

/** The open "still reading?" question, for the dashboard's bar on every tab. */
async function openDrift(s: HabitsSummary): Promise<{ id: string; title: string; idle: number; page: number } | null> {
  const n = await loadNotes();
  if (!n) return null;
  for (const [id, ask] of Object.entries(n.asks)) {
    const b = ask.open && s.reading.stale.find((x) => x.id === id);
    if (b) return { id: b.id, title: b.title, idle: b.idle, page: b.page };
  }
  return null;
}

/** A Telegram reply to a "Finished X" message: the takeaway, saved without a Rook run. */
export async function tryTakeaway(ctx: Context, text: string): Promise<boolean> {
  const to = ctx.message?.reply_to_message?.message_id;
  if (!to || text.startsWith("/")) return false;
  const n = await loadNotes();
  const title = n?.takeawayMsgs[String(to)];
  if (!title) return false;
  await book({ title, takeaway: text }, "telegram");
  await ctx.reply(`Kept it in Knowledge/Books/${bookFile(title)}. Reply again to add another.`);
  return true;
}

// "page 142", "p142", "on page 142 of dune": logged in plain code, no Rook run.
const PAGE_RE = /^\s*(?:i'?m\s+|i\s+am\s+)?(?:(?:on|at)\s+)?(?:page|pg\.?|p\.?)\s*(\d{1,4})(?:\s+(?:of|in)\s+(.{2,80}?))?\s*[.!]?\s*$/i;

/** A bare page number from Telegram. Returns false when it isn't one, so Rook gets the message. */
export async function tryPage(ctx: Context, text: string): Promise<boolean> {
  const m = PAGE_RE.exec(text);
  if (!m) return false;
  const defs = habitDefs();
  const rh = readingHabit(defs);
  const s = habitSummary();
  if (!rh || !s.reading.books.length) return false;
  const page = Number(m[1]);
  if (m[2] && !findBook(s.reading, m[2])) return false;
  try {
    const r = logHabit(config.dataDir, defs, { habit: rh.id, page, ...(m[2] ? { book: m[2] } : {}), via: "telegram" });
    void afterChange();
    await ctx.reply(pageReply(r.summary, rh.id, r.book, r.amount, page));
  } catch (err) {
    const choices = (err as Error & { choices?: Array<{ id: string; title: string; page: number }> }).choices;
    if (!choices) {
      await ctx.reply((err as Error).message);
      return true;
    }
    await ctx.reply(`Page ${page} of which book?`, { reply_markup: { inline_keyboard: choices.slice(0, 5).map((c) => [{ text: `${clipTitle(c.title, 30)} (p.${c.page})`, callback_data: `hb:pg:${page}:${c.id}` }]) } });
  }
  return true;
}

function pageReply(s: HabitsSummary, habit: string, title: string | null, amount: number, page?: number): string {
  const h = s.habits.find((x) => x.id === habit)!;
  const b = title ? findBook(s.reading, title) : null;
  const where = b?.status === "finished" ? `🎉 ${b.title}: finished!` : b ? `📖 ${b.title}${page ? ` → p.${page}` : ` p.${b.page}`} (+${amount})` : `📖 +${amount}`;
  const day = h.today.met ? `Today ${h.today.done}/${h.goal} ✓` : `Today ${h.today.done}/${h.goal}, ${Math.max(0, h.goal - h.today.done)} to go`;
  const eta = b?.finishOn ? ` · done ~${shortDate(b.finishOn)}` : "";
  return `${where}${eta}\n${day}${h.streak ? `  🔥 ${h.streak}` : ""}`;
}

export function registerHabitButtons(bot: Bot) {
  telegram = bot.api;
  // Registered after createBot's owner gate, so only the owner's taps get here.
  bot.callbackQuery(/^hb:(log|min|undo):([\w-]+)$/, async (ctx) => {
    const [, action, id] = ctx.match;
    const h = habitSummary().habits.find((x) => x.id === id);
    if (!h) return void ctx.answerCallbackQuery({ text: "That habit isn't tracked anymore." });
    try {
      if (action === "undo") {
        await untick(id!, "telegram");
        return void ctx.answerCallbackQuery({ text: `Took back ${h.name}.` });
      }
      // An old message's button, after it was already done somewhere else: don't count it twice.
      if (h.today.met) return void ctx.answerCallbackQuery({ text: `${h.name} is already done today.` });
      const amount = action === "min" ? "min" : h.unit ? Math.max(1, h.goal - h.today.done) : undefined;
      const { summary } = logHabit(config.dataDir, habitDefs(), { habit: id!, amount, via: "telegram" });
      const now = summary.habits.find((x) => x.id === id)!;
      await ctx.answerCallbackQuery({ text: `${now.icon} ${now.name}${now.unit ? ` +${unitOf(now, action === "min" ? now.minimum : Math.max(1, h.goal - h.today.done))}` : ""} ✓${now.streak ? `  🔥 ${now.streak}` : ""}` });
      const msg = ctx.callbackQuery.message?.message_id;
      await afterChange(msg ? { id: msg, habit: id! } : undefined);
    } catch (err) {
      await ctx.answerCallbackQuery({ text: (err as Error).message.slice(0, 190) }).catch(() => {});
    }
  });
  // A book's own button in a check-in: what's left of today's pages, into that book.
  bot.callbackQuery(/^hb:bk:([\w-]+)$/, async (ctx) => {
    const id = ctx.match[1]!;
    const defs = habitDefs(), rh = readingHabit(defs), s = habitSummary();
    const h = rh && s.habits.find((x) => x.id === rh.id);
    const b = s.reading.books.find((x) => x.id === id);
    if (!h || !b) return void ctx.answerCallbackQuery({ text: "That book isn't on the go anymore." });
    if (h.today.met) return void ctx.answerCallbackQuery({ text: `${h.name} is already done today.` });
    try {
      const r = logHabit(config.dataDir, defs, { habit: h.id, book: b.title, amount: Math.max(1, h.goal - h.today.done), via: "telegram" });
      await ctx.answerCallbackQuery({ text: pageReply(r.summary, h.id, r.book, r.amount).replace(/\n/g, " · ").slice(0, 190) });
      const msg = ctx.callbackQuery.message?.message_id;
      await afterChange(msg ? { id: msg, habit: h.id } : undefined);
    } catch (err) {
      await ctx.answerCallbackQuery({ text: (err as Error).message.slice(0, 190) }).catch(() => {});
    }
  });
  // "Page 142 of which book?": the answer.
  bot.callbackQuery(/^hb:pg:(\d+):([\w-]+)$/, async (ctx) => {
    const page = Number(ctx.match[1]), id = ctx.match[2]!;
    const defs = habitDefs(), rh = readingHabit(defs), b = findBook(habitSummary().reading, id);
    if (!rh || !b) return void ctx.answerCallbackQuery({ text: "That book isn't on the shelf anymore." });
    try {
      const r = logHabit(config.dataDir, defs, { habit: rh.id, book: b.title, page, via: "telegram" });
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(pageReply(r.summary, rh.id, r.book, r.amount, page)).catch(() => {});
      await afterChange();
    } catch (err) {
      await ctx.answerCallbackQuery({ text: (err as Error).message.slice(0, 190) }).catch(() => {});
    }
  });
  // "Still reading it?": the answer. afterReading edits the question to say what was decided.
  bot.callbackQuery(/^hb:dr:(keep|pause|drop):([\w-]+)$/, async (ctx) => {
    const [, action, id] = ctx.match;
    const b = findBook(habitSummary().reading, id);
    if (!b) return void ctx.answerCallbackQuery({ text: "That book isn't on the shelf anymore." });
    try {
      await book({ title: b.title, status: action === "keep" ? "reading" : action === "pause" ? "paused" : "dropped" }, "telegram");
      await ctx.answerCallbackQuery();
    } catch (err) {
      await ctx.answerCallbackQuery({ text: (err as Error).message.slice(0, 190) }).catch(() => {});
    }
  });
}

/* ---------------- nudges ---------------- */

const sweepMin = () => toMin(config.habitSweepAt) ?? 20 * 60 + 30;

let checking = false;
export async function checkNudges() {
  if (checking || !config.habitNudges || !telegram) return;
  checking = true;
  try {
    const now = toMin(hmOf())!;
    if (now < QUIET_UNTIL || now >= QUIET_FROM) return;
    const s = habitSummary();
    if (!s.total) return;
    const st = await loadNudges();
    const open = s.habits.filter((h) => h.today.due);
    const sweepAt = sweepMin();
    // An hour before the sweep, so the two never land together.
    if (now >= sweepAt - 60) await checkDrift(s).catch((err) => log.warn("habits: drift check failed", err));
    const busy = open.length ? await busyToday() : false;
    if (now >= sweepAt && !st.sweep) {
      // The evening sweep: one message with everything still open, or nothing at all.
      st.sweep = Date.now();
      for (const h of open) st.nudged[h.id] ??= Date.now();
      await saveNudges(st);
      if (open.length) await send({ kind: "sweep", ids: open.map((h) => h.id), busy, taps: await nextTaps(open, s) }, s, "habits");
    }
  } catch (err) {
    log.warn("habits: nudge check failed", err);
  } finally {
    checking = false;
  }
}

/* ---------------- the vault: the note, the mirror ---------------- */

/** Create Habits/Habits.md with the owner's starting habits, once. */
async function ensureNote() {
  const abs = path.join(config.vaultDir, ...HABITS_PATH.split("/"));
  if (existsSync(abs)) return;
  await vault.pull();
  if (existsSync(abs)) return;
  await vault.withGit(async () => {
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, renderHabits(defaultHabits()));
  });
  await vault.commit("Rook: habits: start the habits note");
  log.info("habits: created the habits note");
}

let mirrorTimer: NodeJS.Timeout | undefined;
/** The log's vault copy, a minute after the last tick, so a burst of taps is one commit. */
function scheduleMirror() {
  clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(() => void mirror().catch((err) => log.warn("habits: mirror failed", err)), 60_000);
  mirrorTimer.unref();
}
async function mirror() {
  const file = logPath(config.dataDir);
  if (!existsSync(file)) return;
  await vault.pull();
  const defs = habitDefs();
  const events = readEvents(config.dataDir);
  const month = dayOf().slice(0, 7);
  // Last month too, for the first days of a month, when a late tick can still land on it.
  const months = [...new Set([addDays(dayOf(), -3).slice(0, 7), month])];
  await vault.withGit(async () => {
    for (const m of months) {
      const abs = path.join(config.vaultDir, ...LOG_DIR.split("/"), `${m}.md`);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, renderMonth(defs, events, m));
    }
    const reading = summarize(defs, events).reading;
    await fs.writeFile(path.join(config.vaultDir, ...READING_PATH.split("/")), renderReading(reading));
    // Each book's takeaways into its own note, wherever he kept them from (a Telegram reply, the dashboard, chat).
    for (const b of [...reading.finished, ...reading.books, ...reading.paused, ...reading.dropped].filter((x) => x.takeaways.length)) {
      const abs = path.join(config.vaultDir, "Knowledge", "Books", `${bookFile(b.title)}.md`);
      const md = await fs.readFile(abs, "utf8").catch(() => null);
      const next = mergeTakeaways(md, b);
      if (!next) continue;
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, next);
    }
  });
  await vault.commit("Rook: habits log");
}

/* ---------------- editing the habits themselves (the dashboard) ---------------- */

const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

async function rewrite(change: (habits: Habit[]) => Habit[], message: string) {
  await vault.pull();
  await vault.withGit(async () => {
    const abs = path.join(config.vaultDir, ...HABITS_PATH.split("/"));
    const habits = change(readHabits(config.vaultDir));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, renderHabits(habits));
  });
  await vault.commit(message);
}

export async function saveHabitDef(input: Record<string, unknown>): Promise<HabitsBoard> {
  const name = clean(input.name, 60).replace(/^#+\s*/, "");
  if (!name) throw new Error("A habit needs a name.");
  const goal = Number(input.goal) || 1;
  const unit = clean(input.unit, 20).toLowerCase();
  const minimum = Math.min(Number(input.minimum) || goal, goal);
  const by = toMin(input.by);
  if (goal <= 0 || goal > 5000) throw new Error("The goal has to be a positive number.");
  if (by === null) throw new Error("Give a time it should be done by, like 21:30.");
  const original = clean(input.original, 40);
  await rewrite((habits) => {
    const at = original ? habits.findIndex((h) => h.id === original) : -1;
    if (original && at < 0) throw new Error("That habit isn't in the note anymore.");
    let id = at >= 0 ? habits[at]!.id : slug(name) || "habit";
    while (at < 0 && habits.some((h) => h.id === id)) id += "-2";
    const next: Habit = {
      id, name, icon: clean(input.icon, 8) || "•", every: input.every === "week" ? "week" : "day", goal, unit: goal === 1 && !unit ? "" : unit, minimum, by: fromMin(by),
      why: clean(input.why, 300), since: at >= 0 ? habits[at]!.since : dayOf(), paused: input.paused === true,
    };
    if (at >= 0) habits[at] = next;
    else habits.push(next);
    return habits;
  }, `Rook: habits: ${original ? "edit" : "add"} ${name}`);
  return habitsBoard();
}

export async function deleteHabitDef(input: { id?: unknown }): Promise<HabitsBoard> {
  const id = clean(input.id, 40);
  let name = id;
  await rewrite((habits) => {
    const h = habits.find((x) => x.id === id);
    if (!h) throw new Error("That habit isn't in the note.");
    name = h.name;
    return habits.filter((x) => x.id !== id);
  }, `Rook: habits: remove ${id}`);
  log.info(`habits: removed ${name}; its history stays in the log`);
  return habitsBoard();
}

/* ---------------- what the dashboard reads ---------------- */

export async function habitsBoard(): Promise<HabitsBoard> {
  const defs = habitDefs();
  const s = summarize(defs, readEvents(config.dataDir));
  const st = await loadNudges();
  return {
    ...s,
    paused: defs.filter((h) => h.paused),
    path: HABITS_PATH,
    sweepAt: config.habitSweepAt,
    nudgesOn: config.habitNudges,
    nudged: st.nudged,
    nextNudge: Object.fromEntries(s.habits.filter((h) => h.today.due && !st.nudged[h.id]).map((h) => [h.id, fromMin(sweepMin())])),
    covers: await coverUrls(),
    guides: await guideStates(),
  };
}

/**
 * For the bar on every dashboard tab: habits Rook has already nudged about that are still open.
 * Quiet until a nudge has gone out, so the dashboard doesn't nag before Telegram does.
 */
export async function habitsBar(): Promise<HabitsBar | null> {
  try {
    const s = habitSummary();
    if (!s.total) return null;
    const st = await loadNudges();
    const waiting = s.habits.filter((h) => h.today.due && st.nudged[h.id]);
    return { open: s.open.length, total: s.total, waiting: waiting.map((h) => ({ id: h.id, name: h.name, icon: h.icon, by: h.by })), book: await openDrift(s) };
  } catch {
    return null;
  }
}


export function startHabits(bot: Bot) {
  registerHabitButtons(bot);
  void ensureNote().catch((err) => log.warn("habits: couldn't create the habits note", err));
  // Books already on the shelf get their covers and guides once the service has settled.
  setTimeout(() => {
    void syncCovers();
    void syncGuides(guided(habitSummary())).catch((err) => log.warn("guides: sync failed", err));
  }, 30_000).unref();
  // Plain code every 5 minutes: nudges and the evening sweep. No model run.
  cron.schedule("*/5 * * * *", () => void checkNudges(), { timezone: config.timezone });
  // Rook's chat tool writes the log from its own process, so look for that too.
  markSeen();
  setInterval(() => {
    const file = logPath(config.dataDir);
    if (existsSync(file) && statSync(file).mtimeMs > seen) void afterChange();
  }, 20_000).unref();
}
