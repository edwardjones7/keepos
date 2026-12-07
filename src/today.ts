import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { dateKey } from "./time.ts";
import { roster, type RosterEntry } from "./agents.ts";
import { tickedEventsBetween, zonedMs, type CalEvent } from "./google.ts";
import { jobBoard } from "./hunt.ts";
import { portfolioBoard } from "./portfolio.mjs";
import type { Overview, PortfolioBoard } from "./web-types.ts";

/**
 * The dashboard's home screen data: the owner's day, read from what's already on disk or one cheap
 * API call away. Opening the app must never start a Claude run, because usage limits are shared
 * with his own Claude use.
 *
 * Vault notes, calendar entries and web headlines are untrusted. Everything here is returned as
 * plain text for the client to escape, and the only links let through are http(s).
 */

export interface NeedsYouItem {
  text: string;
  why: string;
  /** A dashboard hash route (#agents/<id> or #brain/<path>), ready for an href. */
  href: string;
  /** Due today. The client adds events starting within 2 hours, which depends on the current minute. */
  urgent: boolean;
}

export interface WorthKnowingItem {
  at: number;
  text: string;
  url?: string; // http(s) only
}

export interface PortfolioLine {
  text: string;
  dayChange: number;
  href: string;
}

/** GET /api/today: each section, or null if its source failed or has nothing to show. */
export interface Today {
  /** Today and tomorrow on the ticked calendars, soonest first. */
  events: CalEvent[] | null;
  openLoops: Overview["openLoops"] | null;
  /** Whatever could be checked; null only if nothing could. */
  needsYou: NeedsYouItem[] | null;
  /** Sources that failed, so an empty list is never read as "nothing needs you". */
  needsYouMissing: string[];
  worthKnowing: WorthKnowingItem[] | null;
  portfolio: PortfolioLine | null;
}

const DAY_MS = 86400_000;
const CALENDAR_TTL_MS = 5 * 60_000;
/** A hung source must not hold the page. A slow one still fills its cache for the next poll. */
const SOURCE_BUDGET_MS = 8_000;
const MAX_TEXT = 240;
const WORTH_KNOWING_NOTE = "Meta/Worth Knowing.md";
const HEARTBEAT_NOTE = "Meta/Rook Heartbeat.md";

// ---------- dates ----------

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);
/** Date.parse rolls 2026-02-30 over to March instead of refusing it. */
const realDay = (ymd: string) => {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().startsWith(ymd);
};

// ---------- stamped notes ----------

/** "- YYYY-MM-DD HH:MM · rest", the shape Rook's jobs write to both notes. */
function stamped(line: string): { ymd: string; hm: string; rest: string } | undefined {
  const m = /^\s*-\s+(\d{4}-\d{2}-\d{2})\s+(([01]\d|2[0-3]):[0-5]\d)\s+·\s+(.+?)\s*$/.exec(line);
  return m && realDay(m[1]) ? { ymd: m[1], hm: m[2], rest: m[4] } : undefined;
}

/** Today's alerts from the heartbeat note, newest first. */
export function parseHeartbeat(md: string, day: string): Array<{ hm: string; text: string }> {
  return md
    .split(/\r?\n/)
    .map(stamped)
    .filter((l) => l?.ymd === day)
    .map((l) => ({ hm: l!.hm, text: l!.rest.slice(0, MAX_TEXT) }))
    .sort((a, b) => b.hm.localeCompare(a.hm));
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\S*$/i;

/** Headlines come off the web, so a link is only kept if it parses as http(s). Normalised, so no tab or newline tricks survive. */
function safeLink(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The last 24 hours of the Worth Knowing note, newest first, at most 4. A bad link costs the item
 * its link, not its headline. Stamps over an hour ahead are mistakes, and would sit on top for days.
 */
export function parseWorthKnowing(md: string, now: number): WorthKnowingItem[] {
  const items: WorthKnowingItem[] = [];
  for (const line of md.split(/\r?\n/)) {
    const l = stamped(line);
    if (!l) continue;
    const at = zonedMs(l.ymd, l.hm);
    if (now - at > DAY_MS || at - now > 3600_000) continue;
    const parts = l.rest.split(/\s+·\s+/);
    const hasLink = SCHEME.test(parts.at(-1)!);
    const text = (hasLink ? parts.slice(0, -1) : parts).join(" · ").trim();
    if (!text) continue; // a link with no headline
    const url = hasLink ? safeLink(parts.at(-1)!) : undefined;
    items.push({ at, text: text.slice(0, MAX_TEXT), ...(url ? { url } : {}) });
  }
  return items.sort((a, b) => b.at - a.at).slice(0, 4);
}

// ---------- Kairo's report card ----------

export interface Deadline {
  day: string; // YYYY-MM-DD
  days: number; // from today; 0 = today
  what: string;
}

/** One `## Heading` section of a memory note, as its bullet lines. Same rule as memorySection in the dashboard. */
function memorySection(md: string, heading: string): string[] {
  const m = new RegExp(`^##\\s+${heading}\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, "mi").exec(md);
  return m ? m[1].split("\n").filter((l) => /^\s*-\s+/.test(l)).map((l) => l.replace(/^\s*-\s+/, "").trim()) : [];
}

const WEEKDAY = String.raw`(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b\.?`;
const WATCH_ROW = new RegExp(String.raw`^(\d{4}-\d{2}-\d{2})\b\s*(?:${WEEKDAY})?\s*[:·–—-]?\s*(.+)$`, "i");
const SHORT_DATE = /\b(\d{1,2})\/(\d{1,2})\b/;

/** "**Course** | 85.0% (B) | ↓ | Exam 2 Mon 11/9 | high", or an older free-text line with "Next: ...". */
function standingNext(raw: string): { name: string; next: string } | undefined {
  const line = raw.replace(/\*\*/g, "");
  const cols = line.split(/\s+\|\s+/);
  if (cols.length >= 5) return { name: cols[0], next: cols[3] };
  const next = /Next:\s*(.+?)\.(?:\s|$)/.exec(line)?.[1];
  return next ? { name: (/^([^:(]+)/.exec(line)?.[1] ?? line).trim(), next } : undefined;
}

/** "Mon 11/9" carries no year: it's this year's date, or next year's once it's well behind us. */
function shortDateDay(next: string, day: string): string | undefined {
  const m = SHORT_DATE.exec(next);
  if (!m) return undefined;
  const on = (y: number) => `${y}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  const year = Number(day.slice(0, 4));
  if (!realDay(on(year))) return undefined;
  return daysBetween(day, on(year)) < -180 ? on(year + 1) : on(year);
}

/**
 * Upcoming deadlines from Kairo's memory, soonest first, with the lines that couldn't be read.
 * Dates live in two places: `## Watch list` ("2026-11-09 Mon: Exam 2") and the next-up column of
 * `## Standing`, which is the only place some of them appear. An exam listed in both counts once.
 *
 * The rules follow parseStanding and deadlineRow in the dashboard, with two differences: `day`
 * is passed in, so it's Rook's day and not the browser's, and only a real weekday is skipped after
 * the date, so "2026-11-09 Chemistry exam" keeps its first word.
 */
export function parseReportCard(memory: string, day: string): { deadlines: Deadline[]; unparsed: string[] } {
  const deadlines: Deadline[] = [];
  const unparsed: string[] = [];

  for (const raw of memorySection(memory, "Watch list")) {
    const m = WATCH_ROW.exec(raw.replace(/\*\*/g, ""));
    if (!m || !realDay(m[1])) {
      unparsed.push(raw);
      continue;
    }
    const days = daysBetween(day, m[1]);
    if (days >= 0) deadlines.push({ day: m[1], days, what: m[2].trim().slice(0, MAX_TEXT) });
  }

  for (const raw of memorySection(memory, "Standing")) {
    const row = standingNext(raw);
    if (!row) {
      unparsed.push(raw);
      continue;
    }
    const on = shortDateDay(row.next, day);
    if (!on) continue; // "Final TBD" and the like: nothing dated, which is normal
    const days = daysBetween(day, on);
    if (days < 0) continue;
    const label = row.next.replace(SHORT_DATE, "").replace(new RegExp(WEEKDAY, "i"), "").replace(/\s+/g, " ").trim();
    const same = (d: Deadline) => d.day === on && [row.name, label].some((s) => s && d.what.toLowerCase().includes(s.toLowerCase()));
    if (!deadlines.some(same)) deadlines.push({ day: on, days, what: `${row.name}: ${label || row.next}`.slice(0, MAX_TEXT) });
  }

  return { deadlines: deadlines.sort((a, b) => a.days - b.days), unparsed };
}

// ---------- the sources ----------

const agentHref = (a: RosterEntry) => `#agents/${encodeURIComponent(a.id)}`;
const noteHref = (p: string) => `#brain/${p.split("/").map(encodeURIComponent).join("/")}`;

/** A note the jobs haven't written yet is just empty. Anything else is a real failure. */
async function readNote(note: string): Promise<string> {
  try {
    return await fs.readFile(path.join(config.vaultDir, ...note.split("/")), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

let calendar: { day: string; at: number; events: CalEvent[] } | undefined;

async function calendarEvents(): Promise<CalEvent[]> {
  const day = dateKey();
  if (calendar?.day === day && Date.now() - calendar.at < CALENDAR_TTL_MS) return calendar.events;
  const events = await tickedEventsBetween(new Date(zonedMs(day)), new Date(zonedMs(addDays(day, 2))));
  calendar = { day, at: Date.now(), events };
  return events;
}

async function hunterItems(team: RosterEntry[]): Promise<NeedsYouItem[]> {
  const agent = team.find((a) => a.panel === "jobs");
  if (!agent) return [];
  const { postings, today, checkpoints } = await jobBoard(path.posix.dirname(agent.notePath));
  // A plan checkpoint coming up unmet: from 3 days out, urgent on the day and after.
  const due: NeedsYouItem[] = checkpoints
    .filter((c) => !c.met && c.daysLeft <= 3 && c.daysLeft >= -2)
    .map((c) => ({
      text: c.text,
      why: `${agent.name}: checkpoint ${c.daysLeft > 0 ? `in ${c.daysLeft} day${c.daysLeft === 1 ? "" : "s"}` : c.daysLeft === 0 ? "today" : "passed"}${c.ifMissed ? `. If missed: ${c.ifMissed}` : ""}`,
      href: agentHref(agent),
      urgent: c.daysLeft <= 0,
    }));
  // Today's job inputs he hasn't done, until the 3 are in. Urgent from 6 PM: the line is 10 PM.
  const short = today.goal - today.done;
  const inputs: NeedsYouItem[] = short > 0
    ? today.items.filter((i) => !i.done).slice(0, short).map((i) => ({
        text: `[${i.track}] ${i.text}`,
        why: `${agent.name}: job input ${today.done + 1} of ${today.goal} today`,
        href: agentHref(agent),
        urgent: Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date())) >= 18,
      }))
    : [];
  return due.concat(inputs, postings
    .filter((p) => p.status === "packet-ready" || p.status === "needs-you")
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .map((p) => ({
      text: `${p.company}, ${p.title}`,
      why: p.status === "needs-you" ? `${agent.name}: stuck, needs you. /apply ${p.id} to pick it up` : `${agent.name}: packet ready, /apply ${p.id}`,
      href: agentHref(agent),
      urgent: false,
    })));
}

let unparsedLogged = 0;

function kairoItems(team: RosterEntry[]): NeedsYouItem[] {
  const agent = team.find((a) => a.panel === "school");
  if (!agent?.memory) return [];
  const { deadlines, unparsed } = parseReportCard(agent.memory, dateKey());
  // A count only, since these lines are the owner's grades and logs shouldn't hold vault content. Only
  // on a change, or the 60-second poll would push everything else out of the log.
  if (unparsed.length !== unparsedLogged) log.info(`today: ${unparsed.length} line(s) in ${agent.name}'s report card not parsed`);
  unparsedLogged = unparsed.length;
  // These are dates without times, so 48 hours means today, tomorrow and the day after.
  return deadlines
    .filter((d) => d.days <= 2)
    .map((d) => ({
      text: d.what,
      why: `${agent.name}: due ${d.days === 0 ? "today" : d.days === 1 ? "tomorrow" : "in 2 days"}`,
      href: agentHref(agent),
      urgent: d.days === 0,
    }));
}

async function heartbeatItems(): Promise<NeedsYouItem[]> {
  // An alert is a notice, not a deadline, so it never counts as urgent. If it did, one alert
  // would pin Needs you to the top for the rest of the day.
  return parseHeartbeat(await readNote(HEARTBEAT_NOTE), dateKey())
    .map((a) => ({ text: a.text, why: `Rook flagged this at ${a.hm}`, href: noteHref(HEARTBEAT_NOTE), urgent: false }));
}

/**
 * Null until Argus has holdings. `day` decides whether the move reads as today's or the last session's.
 * Percent only, no dollars: Home is the screen most likely to be read over the owner's shoulder.
 */
export function portfolioLine(board: PortfolioBoard, day: string, href: string): PortfolioLine | null {
  if (board.empty) return null;
  const move = board.dayChange === 0 ? "Flat" : `${board.dayChange > 0 ? "Up" : "Down"} ${Math.abs(board.dayPct * 100).toFixed(1)}%`;
  const when = dateKey(board.session) === day
    ? "today"
    : `on ${new Date(board.session).toLocaleDateString("en-US", { timeZone: config.timezone, month: "short", day: "numeric" })}`;
  return { text: `${move} ${when}${board.notices.length ? " (incomplete)" : ""}`, dayChange: board.dayChange, href };
}

async function portfolioItem(team: RosterEntry[]): Promise<PortfolioLine | null> {
  const agent = team.find((a) => a.panel === "portfolio");
  return agent ? portfolioLine(await portfolioBoard(config.dataDir), dateKey(), agentHref(agent)) : null;
}

// ---------- putting it together ----------

export interface Sources {
  events: () => Promise<CalEvent[]>;
  openLoops: () => Promise<Overview["openLoops"]>;
  hunter: () => Promise<NeedsYouItem[]>;
  kairo: () => Promise<NeedsYouItem[]>;
  heartbeat: () => Promise<NeedsYouItem[]>;
  worthKnowing: () => Promise<WorthKnowingItem[]>;
  portfolio: () => Promise<PortfolioLine | null>;
}

function bounded<T>(source: () => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve().then(source), late]).finally(() => clearTimeout(timer));
}

/** Run every source and shape the response. Separate from today() so each source can be made to fail. */
export async function collect(s: Sources, budgetMs = SOURCE_BUDGET_MS): Promise<Today> {
  const [events, openLoops, hunter, kairo, heartbeat, worthKnowing, portfolio] = await Promise.allSettled([
    bounded(s.events, budgetMs),
    bounded(s.openLoops, budgetMs),
    bounded(s.hunter, budgetMs),
    bounded(s.kairo, budgetMs),
    bounded(s.heartbeat, budgetMs),
    bounded(s.worthKnowing, budgetMs),
    bounded(s.portfolio, budgetMs),
  ]);
  const value = <T>(name: string, r: PromiseSettledResult<T>): T | null => {
    if (r.status === "fulfilled") return r.value;
    log.warn(`today: ${name} failed`, (r.reason as Error)?.message ?? r.reason);
    return null;
  };
  const needs = { Kairo: value("kairo", kairo), Heartbeat: value("heartbeat", heartbeat), Hunter: value("hunter", hunter) };
  const found = Object.values(needs).filter((n) => n !== null);
  return {
    events: value("events", events),
    openLoops: value("openLoops", openLoops),
    // Partial on purpose: one broken source must not hide a real deadline from a healthy one.
    needsYou: found.length ? found.flat().sort((a, b) => Number(b.urgent) - Number(a.urgent)) : null,
    needsYouMissing: Object.entries(needs).filter(([, n]) => n === null).map(([name]) => name),
    worthKnowing: value("worthKnowing", worthKnowing),
    portfolio: value("portfolio", portfolio),
  };
}

/** openLoops lives in src/web.ts, which will import this file, so it's passed in. */
export async function today(deps: { openLoops: () => Promise<Overview["openLoops"]> }): Promise<Today> {
  const team = roster();
  return collect({
    events: calendarEvents,
    openLoops: deps.openLoops,
    hunter: async () => hunterItems(await team),
    kairo: async () => kairoItems(await team),
    heartbeat: heartbeatItems,
    worthKnowing: async () => parseWorthKnowing(await readNote(WORTH_KNOWING_NOTE), Date.now()),
    portfolio: async () => portfolioItem(await team),
  });
}
