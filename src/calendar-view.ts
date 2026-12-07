import { googleAvailable, shownCalendars, tickedEventsBetween, zonedMs, type CalEvent } from "./google.ts";

/**
 * The dashboard's Calendar page: the owner's Google Calendar mirrored read-only, the calendars he has
 * ticked in Google, in their colors. He changes things in Google's own app; this page only
 * re-reads, so a short cache keeps a page left open (it refreshes every minute) off Google's quota
 * without letting an edit take long to show.
 */
const TTL_MS = 45_000;
const MAX_DAYS = 42;
const cache = new Map<string, { at: number; board: CalendarBoard }>();

export interface CalendarBoard {
  connected: boolean;
  calendars: { id: string; name: string; color: string; primary: boolean }[];
  /** Each day asked for, with its local midnight, so the page can place events across DST changes. */
  days: { date: string; start: number }[];
  events: CalEvent[];
  at: number;
}

const ymd = /^\d{4}-\d{2}-\d{2}$/;
function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export async function calendarBoard(from: string, days: number, fresh = false): Promise<CalendarBoard> {
  if (!ymd.test(from) || Number.isNaN(Date.parse(from))) throw new Error("from must be YYYY-MM-DD");
  const n = Math.min(MAX_DAYS, Math.max(1, Math.floor(days) || 7));
  const key = `${from}|${n}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.board;

  const dayList = Array.from({ length: n + 1 }, (_, i) => addDays(from, i)).map((date) => ({ date, start: zonedMs(date) }));
  if (!(await googleAvailable()).calendar) return { connected: false, calendars: [], days: dayList.slice(0, n), events: [], at: Date.now() };
  const [calendars, events] = await Promise.all([
    shownCalendars(),
    tickedEventsBetween(new Date(dayList[0].start), new Date(dayList[n].start)),
  ]);
  const board = { connected: true, calendars, days: dayList.slice(0, n), events, at: Date.now() };
  // Old ranges pile up as he pages through months; keep the map small.
  if (cache.size > 20) cache.clear();
  cache.set(key, { at: Date.now(), board });
  return board;
}
