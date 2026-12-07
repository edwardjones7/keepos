export const HABITS_PATH: string;
export const READING_PATH: string;
export const LOG_DIR: string;
export const HISTORY_DAYS: number;
export function weekStart(day: string): string;
export function weekProgress(h: HabitSummary): string;

export interface Habit {
  id: string;
  name: string;
  icon: string;
  /** "week": ticks add up Monday to Sunday and the streak counts weeks. */
  every: "day" | "week";
  goal: number;
  /** "pages" for an amount; empty for a plain check. */
  unit: string;
  minimum: number;
  /** HH:MM it should be done by. */
  by: string;
  why: string;
  since: string;
  paused: boolean;
}

export interface HabitEvent {
  t: "log" | "undo" | "book" | "finish" | "shelf" | "lead" | "takeaway" | "remove";
  at: number;
  date: string;
  habit?: string;
  amount?: number;
  page?: number;
  note?: string;
  title?: string;
  total?: number;
  author?: string;
  /** log: the book the pages went to. book: its old title, for a rename. */
  book?: string;
  from?: string;
  /** shelf: what the book is now. */
  status?: "reading" | "paused" | "dropped";
  edit?: boolean;
  /** book: added already finished. finish: he doesn't remember when. */
  backfill?: boolean;
  /** book: added to the wish list, not started; whether he has a copy yet; why he wants it. */
  wish?: boolean;
  owned?: boolean;
  why?: string;
  isbn?: string;
  undated?: boolean;
  via?: string;
}

export type DayState = "off" | "met" | "min" | "miss" | "open";
export interface HabitDay { date: string; state: DayState; done: number }

export interface HabitSummary extends Habit {
  /** For a weekly habit, done and state are the week so far. due: on today's list (nudged, counted). */
  today: { done: number; state: DayState; met: boolean; kept: boolean; due: boolean; doneToday: number; daysLeft?: number };
  streak: number;
  best: number;
  /** Misses in a row, ending yesterday. */
  missRun: number;
  rate30: number | null;
  /** HH:MM he usually gets it in, once there are enough days to tell. */
  usual: string | null;
  worstDay: string | null;
  week: HabitDay[];
  history: HabitDay[];
  lastLog: HabitEvent | null;
}

export type BookStatus = "reading" | "paused" | "dropped" | "finished" | "wish";
export interface Book {
  id: string;
  title: string;
  author: string;
  total: number | null;
  page: number;
  started: string;
  status: BookStatus;
  /** The day it last changed status. */
  statusOn: string;
  finished: string | null;
  /** The last day anything happened to it (pages, a status, a "still reading"). */
  touched: string;
  lastRead: string | null;
  idle: number;
  pagesRead: number;
  pagesToday: number;
  /** Its own pages a day lately, or an even share of his reading before any tick named it. */
  pace: number | null;
  finishOn: string | null;
  /** The one ticks without a book go to, when he's reading more than one. */
  lead: boolean;
  takeaways: Array<{ date: string; text: string }>;
  /** Added already finished: when he started it and how long it took aren't known. */
  backfill: boolean;
  /** Finished, but he doesn't remember when: finished is "". */
  undated: boolean;
  /** Wish list: he has a copy already (else it's still to buy), and why he wants to read it. */
  owned: boolean;
  why: string;
  /** The edition he scanned, or "". */
  isbn: string;
}
export interface Reading {
  /** Books he's reading, the lead first. */
  books: Book[];
  paused: Book[];
  dropped: Book[];
  finished: Book[];
  /** Books he wants to read, the ones still to buy first. */
  wish: Book[];
  /** books[0]: what a tick that names no book moves. */
  book: Book | null;
  pace: number | null;
  finishOn: string | null;
  /** Pages today, across every book. */
  today: number;
  year: { year: string; books: number; pages: number };
  /** Books he's reading but hasn't touched in STALE_DAYS. */
  stale: Book[];
}

export interface HabitsSummary {
  date: string;
  now: string;
  habits: HabitSummary[];
  open: string[];
  done: number;
  total: number;
  /** Set to start on a later day: not due, not nudged, not counted yet. */
  upcoming: Habit[];
  reading: Reading;
}

export interface LogInput { habit: string; book?: string; amount?: number | "min" | string; minimum?: boolean; page?: number; note?: string; date?: string; via?: string }

export function dayOf(ms?: number): string;
export function hmOf(ms?: number): string;
export function addDays(day: string, n: number): string;
export function toMin(hm: unknown): number | null;
export function fromMin(min: number): string;
export function slug(s: unknown): string;
export function defaultHabits(today?: string): Habit[];
export function parseHabits(md: string): Habit[];
export function renderHabits(habits: Habit[], today?: string): string;
export function readHabits(vaultDir: string | undefined): Habit[];
export function findHabit(habits: Habit[], ref: unknown, openIds?: string[]): Habit | null;
export function readEvents(dataDir: string): HabitEvent[];
export function appendEvent(dataDir: string, ev: Omit<HabitEvent, "at"> & { at?: number }): void;
export function logPath(dataDir: string): string;
export function settledLogs(events: HabitEvent[]): HabitEvent[];
export function readingHabit(habits: Habit[]): Habit | null;
export function readingState(habits: Habit[], events: HabitEvent[], today?: string): Reading;
export function summarize(habits: Habit[], events: HabitEvent[], now?: number): HabitsSummary;
export function logHabit(dataDir: string, habits: Habit[], input: LogInput, now?: number): { habit: Habit; book: string | null; amount: number; summary: HabitsSummary };
export function alreadyLogged(habits: Habit[], events: HabitEvent[], input: LogInput & { extra?: boolean }, now?: number): string | null;
export function undoHabit(dataDir: string, habits: Habit[], input: { habit: string; date?: string; via?: string }, now?: number): { habit: Habit; summary: HabitsSummary };
export interface BookInput {
  title?: string;
  /** Its old title, to rename it to title. */
  from?: string;
  total?: number;
  page?: number;
  author?: string;
  finished?: boolean;
  /** YYYY-MM-DD: when it was finished, for a book read before tracking or finished on an earlier day. */
  finishedOn?: string;
  /** Finished, but he doesn't remember when. */
  undated?: boolean;
  /** Take it off the shelf entirely (a mistake). */
  remove?: boolean;
  status?: "reading" | "paused" | "dropped";
  lead?: boolean;
  takeaway?: string;
  /** Only correcting details: don't pick a paused book back up. */
  edit?: boolean;
  /** Put it on the wish list instead of starting it. Naming it later without wish starts it. */
  wish?: boolean;
  owned?: boolean;
  why?: string;
  /** 13 digits, from a scanned barcode: the edition, for its cover. */
  isbn?: string;
  via?: string;
}
export const STALE_DAYS: number;
export function bookId(title: string): string;
export function findBook(reading: Reading, ref: unknown): Book | null;
/** Throws an Error with .choices when the page could be more than one book. */
export function bookForPage(reading: Reading, page: number): Book | null;
export function setBook(dataDir: string, habits: Habit[], input: BookInput, now?: number): HabitsSummary;
export function bookFile(title: string): string;
export function mergeTakeaways(md: string | null, book: Book): string | null;
export function habitLine(h: HabitSummary): string;
export function bookLine(reading: Reading): string;
export function shortDate(day: string): string;
export function statusText(s: HabitsSummary): string;
export function weekText(s: HabitsSummary): string;
export function renderMonth(habits: Habit[], events: HabitEvent[], month: string): string;
export function renderReading(reading: Reading): string;
