import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * Minimal direct Google API access for the event triggers. Polling Calendar and Gmail
 * every few minutes through Claude would burn the subscription, so the cheap "anything
 * new?" checks happen here with plain fetch, and Claude only runs when there is something.
 *
 * Reuses the OAuth client and refresh tokens the Gmail/Calendar MCP servers already
 * saved (GOOGLE_DIR, default ~/.gmail-mcp). Read-only calls only.
 */
const dir = process.env.GOOGLE_DIR || path.join(os.homedir(), ".gmail-mcp");

interface Client {
  id: string;
  secret: string;
}
type Service = "calendar" | "gmail";

const cache = new Map<Service, { token: string; expires: number }>();

async function readJson(file: string): Promise<any> {
  return JSON.parse(await fs.readFile(path.join(dir, file), "utf8"));
}

async function client(): Promise<Client> {
  const k = await readJson("gcp-oauth.keys.json");
  const c = k.installed ?? k.web;
  return { id: c.client_id, secret: c.client_secret };
}

async function refreshToken(service: Service): Promise<string> {
  if (service === "gmail") return (await readJson("credentials.json")).refresh_token;
  const t = await readJson("gcal-tokens.json");
  return (t.normal ?? Object.values(t)[0] as any).refresh_token;
}

async function accessToken(service: Service): Promise<string> {
  const hit = cache.get(service);
  if (hit && hit.expires > Date.now() + 60_000) return hit.token;
  const c = await client();
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, refresh_token: await refreshToken(service), grant_type: "refresh_token" }),
  });
  const j: any = await res.json();
  if (!res.ok) throw new Error(`Google token refresh (${service}) failed: ${j.error_description ?? j.error ?? res.status}`);
  cache.set(service, { token: j.access_token, expires: Date.now() + j.expires_in * 1000 });
  return j.access_token;
}

async function get(service: Service, url: string): Promise<any> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${await accessToken(service)}` } });
  const j: any = await res.json();
  if (!res.ok) throw new Error(`Google ${service} ${res.status}: ${j.error?.message ?? ""}`);
  return j;
}

export async function googleAvailable(): Promise<{ calendar: boolean; gmail: boolean }> {
  const ok = (f: string) => fs.access(path.join(dir, f)).then(() => true, () => false);
  const keys = await ok("gcp-oauth.keys.json");
  return { calendar: keys && (await ok("gcal-tokens.json")), gmail: keys && (await ok("credentials.json")) };
}

export interface CalEvent {
  id: string;
  summary: string;
  start: number;
  end: number;
  allDay: boolean;
  location?: string;
  /** Attendee names/emails, excluding the owner himself. */
  others: string[];
  description?: string;
  /** Set by tickedEventsBetween, for the dashboard's Calendar page. */
  calendarId?: string;
  /** The event's own color in Google, else its calendar's. */
  color?: string;
  link?: string;
}

export async function eventsBetween(from: Date, to: Date): Promise<CalEvent[]> {
  const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "50" });
  const j = await get("calendar", `https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`);
  return (j.items ?? [])
    .filter((e: any) => e.status !== "cancelled")
    .map((e: any) => ({
      id: e.id,
      summary: e.summary ?? "(no title)",
      start: Date.parse(e.start?.dateTime ?? e.start?.date),
      end: Date.parse(e.end?.dateTime ?? e.end?.date),
      allDay: !e.start?.dateTime,
      location: e.location,
      description: e.description?.slice(0, 500),
      others: (e.attendees ?? []).filter((a: any) => !a.self && !a.resource).map((a: any) => a.displayName || a.email),
    }));
}

const wallClock = new Intl.DateTimeFormat("en-US", {
  timeZone: config.timezone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
});

/** How far Rook's timezone is ahead of UTC at this moment, in ms. */
function zoneOffset(ms: number): number {
  const p = Object.fromEntries(wallClock.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant of a wall-clock time in Rook's timezone. The offset is taken twice because the first
 * guess can land on the other side of a DST change. Pass a real date: an invalid one throws.
 */
export function zonedMs(ymd: string, hm = "00:00"): number {
  const wall = Date.parse(`${ymd}T${hm}:00Z`);
  return wall - zoneOffset(wall - zoneOffset(wall));
}

const plain = (html: string | undefined, n: number) =>
  (html ?? "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim().slice(0, n);

let calendarCache: { at: number; list: any[] } | undefined;
async function calendars(): Promise<any[]> {
  // The list (which calendars are ticked, their colors) changes rarely, but every refresh of the
  // dashboard's Calendar page reads it, so a minute's staleness is the price of not asking each time.
  if (calendarCache && Date.now() - calendarCache.at < 60_000) return calendarCache.list;
  const out: any[] = [];
  let page = "";
  do {
    const j = await get("calendar", `https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    out.push(...(j.items ?? []));
    page = j.nextPageToken ?? "";
  } while (page);
  calendarCache = { at: Date.now(), list: out };
  return out;
}

/** Google's palette for an event's own color (colorId "1".."11"); it never changes, so it's read once. */
let eventColors: Record<string, string> | undefined;
async function eventPalette(): Promise<Record<string, string>> {
  if (!eventColors) {
    const j = await get("calendar", "https://www.googleapis.com/calendar/v3/colors");
    eventColors = Object.fromEntries(Object.entries(j.event ?? {}).map(([k, v]: [string, any]) => [k, v.background]));
  }
  return eventColors;
}

/** The calendars shown on the dashboard's Calendar page: the ticked ones, as Google names and colors them. */
export async function shownCalendars(): Promise<{ id: string; name: string; color: string; primary: boolean }[]> {
  return (await calendars()).filter((c) => c.selected).sort((a, b) => Number(!!b.primary) - Number(!!a.primary))
    .map((c) => ({ id: c.id, name: c.summaryOverride ?? c.summary ?? c.id, color: c.backgroundColor ?? "#4285f4", primary: !!c.primary }));
}

/**
 * Events on the calendars the owner has ticked in Google Calendar, soonest first, the same set as
 * `schedule` in src/calendar-mcp.mjs (a separate process, so it can't share this). Unlike
 * eventsBetween, an all-day event's start and end are midnights in Rook's timezone, and `end` is
 * exclusive, as Google gives it. A multi-day event can start before `from`.
 */
export async function tickedEventsBetween(from: Date, to: Date): Promise<CalEvent[]> {
  // An event shared across calendars keeps only its first copy, and only the primary copy marks
  // The owner as `self`, so the primary calendar goes first to keep him out of `others`.
  const shown = (await calendars()).filter((c) => c.selected).sort((a, b) => Number(!!b.primary) - Number(!!a.primary));
  const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "250" });
  const pageAll = async (id: string) => {
    const items: any[] = [];
    let page = "";
    do {
      const j = await get("calendar", `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(id)}/events?${q}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
      items.push(...(j.items ?? []));
      page = j.nextPageToken ?? "";
    } while (page);
    return { items };
  };
  const [lists, palette] = await Promise.all([Promise.all(shown.map((c) => pageAll(c.id))), eventPalette().catch(() => ({}) as Record<string, string>)]);

  const seen = new Set<string>();
  const out: CalEvent[] = [];
  shown.forEach((c, i) => {
    for (const e of lists[i].items ?? []) {
      if (e.status === "cancelled") continue;
      if ((e.attendees ?? []).some((a: any) => a.self && a.responseStatus === "declined")) continue;
      const allDay = !e.start?.dateTime;
      const start = allDay ? zonedMs(e.start.date) : Date.parse(e.start.dateTime);
      const end = allDay ? zonedMs(e.end.date) : Date.parse(e.end.dateTime);
      // Google matches all-day events in the calendar's own timezone, so a UTC calendar returns
      // yesterday's holiday for a range starting at the owner's midnight.
      if (allDay && (end <= from.getTime() || start >= to.getTime())) continue;
      // Repeats of a recurring event share an iCalUID, so the start has to be part of the key.
      const key = `${e.iCalUID ?? e.id}|${start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: e.id,
        summary: e.summary ?? "(no title)",
        start,
        end,
        allDay,
        location: e.location,
        // Holiday calendars put boilerplate ("To hide observances...") in every description.
        description: c.id.includes("#holiday@") ? undefined : plain(e.description, 500) || undefined,
        others: (e.attendees ?? []).filter((a: any) => !a.self && !a.resource).map((a: any) => a.displayName || a.email),
        calendarId: c.id,
        color: (e.colorId && palette[e.colorId]) || c.backgroundColor,
        link: e.htmlLink,
      });
    }
  });
  return out.sort((a, b) => a.start - b.start);
}

export interface Mail {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  snippet: string;
  date: number;
}

/** Unread mail in the Primary tab (Google's own filter already drops promos and social). */
export async function unreadPrimary(max = 15): Promise<Mail[]> {
  const q = new URLSearchParams({ q: "in:inbox is:unread category:primary newer_than:2d", maxResults: String(max) });
  const list = await get("gmail", `https://gmail.googleapis.com/gmail/v1/users/me/messages?${q}`);
  const out: Mail[] = [];
  for (const m of list.messages ?? []) {
    try {
      const d = await get("gmail", `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`);
      const h = (n: string) => d.payload?.headers?.find((x: any) => x.name === n)?.value ?? "";
      out.push({ id: d.id, threadId: d.threadId, from: h("From"), subject: h("Subject"), snippet: d.snippet ?? "", date: Number(d.internalDate) });
    } catch (err) {
      log.warn(`gmail: could not read message ${m.id}`, (err as Error).message);
    }
  }
  return out;
}
