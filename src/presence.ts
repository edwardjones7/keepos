import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";
import * as vault from "./vault.ts";

/**
 * Where the owner is and what he's doing, from his iPhone's Shortcuts automations (the same
 * POST /event/<name> calls that speak a brief). Plain code: every event updates this state,
 * whether or not it also runs Rook, so every run knows "driving since 5:10" or "at the gym", the
 * gate holds messages while he drives or has a Focus on, and the dashboard shows it.
 *
 * Health comes the same way: a nightly Shortcut reads Apple Health and posts /event/health.
 * Kept in data/health.jsonl, mirrored to Milo's folder so his runs read real numbers.
 */

const STATE = () => path.join(config.dataDir, "presence.json");
const HEALTH = () => path.join(config.dataDir, "health.jsonl");
export const HEALTH_NOTE = `${config.agentsDir}/Milo/Health Log.md`;
const EVENTS_KEPT = 60;
/** Past these, a reading is too old to state as fact. */
const PLACE_FRESH_MS = 12 * 3600_000;
const DRIVING_FRESH_MS = 3 * 3600_000;
const FOCUS_FRESH_MS = 12 * 3600_000;

/** Events that only update state: no event file needed, nothing spoken. */
export const STATE_ONLY = new Set(["car-off", "leave", "focus", "sleep", "health", "gym", "work"]);
/** Arriving here sets where he is. An event file can name its own place with `place:` in its frontmatter. */
const PLACES: Record<string, string> = { home: "home", campus: "campus", gym: "the gym", work: "work" };

export interface Presence {
  place?: { name: string; at: number };
  driving?: { on: boolean; at: number };
  focus?: { name: string; at: number } | null;
  awakeAt?: number;
  asleepAt?: number;
  events: Array<{ name: string; at: number; extra?: string }>;
}

async function load(): Promise<Presence> {
  try {
    return { events: [], ...JSON.parse(await fs.readFile(STATE(), "utf8")) };
  } catch {
    return { events: [] };
  }
}
let tail: Promise<unknown> = Promise.resolve();
function change(fn: (p: Presence) => void): Promise<Presence> {
  const run = tail.then(async () => {
    const p = await load();
    fn(p);
    p.events = p.events.slice(-EVENTS_KEPT);
    await fs.mkdir(config.dataDir, { recursive: true });
    const tmp = STATE() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(p));
    await fs.rename(tmp, STATE());
    return p;
  });
  tail = run.catch(() => {});
  return run;
}

/** Apply one event to the state. Pure, for tests. */
export function applyEvent(p: Presence, name: string, extra: string, at: number, place?: string): void {
  p.events.push({ name, at, ...(extra && name !== "health" ? { extra: extra.slice(0, 80) } : {}) });
  const where = place || PLACES[name];
  if (where) {
    p.place = { name: where, at };
    p.driving = { on: false, at };
  }
  if (name === "car") p.driving = { on: true, at };
  if (name === "car-off") p.driving = { on: false, at };
  if (name === "leave") p.place = { name: "out", at };
  if (name === "wake") {
    p.awakeAt = at;
    p.asleepAt = undefined;
  }
  if (name === "sleep") p.asleepAt = at;
  if (name === "focus") {
    const f = extra.trim().replace(/^["']|["']$/g, "");
    p.focus = !f || /^(off|none|no focus|false)$/i.test(f) ? null : { name: f.slice(0, 40), at };
    if (p.focus && /sleep/i.test(p.focus.name)) p.asleepAt = at;
    if (!p.focus && p.asleepAt) p.awakeAt = at;
  }
}

export async function recordEvent(name: string, extra = "", place?: string): Promise<void> {
  const at = Date.now();
  await change((p) => applyEvent(p, name, extra, at, place));
  if (name === "health") await recordHealth(extra).catch((err) => log.warn("presence: health not saved", (err as Error).message));
}

export const presence = () => load();

const fmt = (at: number) => new Date(at).toLocaleTimeString("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" });

/** Why the gate should hold an ordinary message right now, from his phone, or undefined. */
export async function phoneBusy(now = Date.now()): Promise<string | undefined> {
  const p = await load();
  if (p.driving?.on && now - p.driving.at < DRIVING_FRESH_MS) return "driving";
  if (p.focus && now - p.focus.at < FOCUS_FRESH_MS) return `${p.focus.name} focus`;
  if (p.asleepAt && (!p.awakeAt || p.awakeAt < p.asleepAt) && now - p.asleepAt < PLACE_FRESH_MS) return "asleep";
  return undefined;
}

/** One or two lines for <rook_context>, only what's fresh enough to trust. "" when the phone has said nothing lately. */
export async function presenceLines(now = Date.now()): Promise<string> {
  const p = await load();
  const bits: string[] = [];
  if (p.driving?.on && now - p.driving.at < DRIVING_FRESH_MS) bits.push(`driving since ${fmt(p.driving.at)}`);
  else if (p.place && now - p.place.at < PLACE_FRESH_MS) bits.push(p.place.name === "out" ? `left home at ${fmt(p.place.at)}` : `at ${p.place.name} since ${fmt(p.place.at)}`);
  if (p.focus && now - p.focus.at < FOCUS_FRESH_MS) bits.push(`${p.focus.name} focus on`);
  if (p.awakeAt && now - p.awakeAt < 18 * 3600_000 && (!p.asleepAt || p.asleepAt < p.awakeAt)) bits.push(`up since ${fmt(p.awakeAt)}`);
  const h = (await readHealth()).at(-1);
  const healthBits = h && Date.parse(`${h.date}T12:00:00Z`) > now - 2 * 86_400_000 ? healthLine(h) : "";
  if (!bits.length && !healthBits) return "";
  return [
    bits.length ? `From the owner's phone: ${bits.join(", ")}. Use it to fit what you say to where he is (short and spoken-friendly while he drives), but don't announce that you know it.` : "",
    healthBits ? `Health (${h!.date}, from Apple Health): ${healthBits}. A short night means a lighter day: suggest the minimums, not more.` : "",
  ].filter(Boolean).join("\n");
}

/* ---------------- health ---------------- */

export interface HealthDay {
  date: string;
  sleepH?: number;
  steps?: number;
  restingHR?: number;
  hrv?: number;
  activeKcal?: number;
  workouts?: string;
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/**
 * What a hand-built Shortcut sends: JSON with any of these keys, any case, numbers or strings.
 * Sleep in hours, or in minutes when it's over 24. Exported for tests.
 */
export function parseHealth(raw: string, today: string): HealthDay | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  const get = (...keys: string[]) => {
    const k = Object.keys(o).find((x) => keys.includes(x.toLowerCase().replace(/[^a-z]/g, "")));
    return k ? o[k] : undefined;
  };
  let sleep = num(get("sleep", "sleephours", "sleepminutes", "asleep"));
  if (sleep !== undefined && sleep > 24) sleep = sleep / 60;
  const date = String(get("date") ?? "").match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? today;
  const d: HealthDay = {
    date,
    ...(sleep !== undefined ? { sleepH: Math.round(sleep * 10) / 10 } : {}),
    ...(num(get("steps")) !== undefined ? { steps: Math.round(num(get("steps"))!) } : {}),
    ...(num(get("restinghr", "restingheartrate", "rhr")) !== undefined ? { restingHR: Math.round(num(get("restinghr", "restingheartrate", "rhr"))!) } : {}),
    ...(num(get("hrv", "heartratevariability")) !== undefined ? { hrv: Math.round(num(get("hrv", "heartratevariability"))!) } : {}),
    ...(num(get("activekcal", "activeenergy", "activecalories", "calories")) !== undefined ? { activeKcal: Math.round(num(get("activekcal", "activeenergy", "activecalories", "calories"))!) } : {}),
  };
  const w = get("workouts", "workout");
  if (w) d.workouts = String(Array.isArray(w) ? w.join(", ") : w).replace(/\s+/g, " ").slice(0, 160);
  return Object.keys(d).length > 1 ? d : null;
}

export function healthLine(h: HealthDay): string {
  return [
    h.sleepH !== undefined ? `slept ${h.sleepH}h` : "",
    h.steps !== undefined ? `${h.steps.toLocaleString("en-US")} steps` : "",
    h.restingHR !== undefined ? `resting HR ${h.restingHR}` : "",
    h.hrv !== undefined ? `HRV ${h.hrv}` : "",
    h.activeKcal !== undefined ? `${h.activeKcal} active kcal` : "",
    h.workouts ? `workouts: ${h.workouts}` : "",
  ].filter(Boolean).join(", ");
}

export async function readHealth(): Promise<HealthDay[]> {
  const raw = await fs.readFile(HEALTH(), "utf8").catch(() => "");
  const by = new Map<string, HealthDay>();
  for (const line of raw.split("\n")) {
    try {
      if (line.trim()) {
        const d = JSON.parse(line) as HealthDay;
        by.set(d.date, { ...by.get(d.date), ...d });
      }
    } catch {
      // A line cut short by a crash.
    }
  }
  return [...by.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function recordHealth(raw: string) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone }).format(new Date());
  const d = parseHealth(raw, today);
  if (!d) throw new Error(`couldn't read the health numbers (${raw.slice(0, 80)})`);
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.appendFile(HEALTH(), JSON.stringify(d) + "\n");
  await mirrorHealth();
}

/** The last 60 days as a table in Milo's folder, so his runs read the numbers like any note. */
async function mirrorHealth() {
  const days = (await readHealth()).slice(-60).reverse();
  const cell = (v: number | string | undefined) => (v === undefined || v === "" ? "" : String(v));
  const md = [
    "---",
    "type: health-log",
    "---",
    "",
    "# Health Log",
    "",
    "Written by the Rook service from Apple Health (a nightly iPhone Shortcut), newest first. Don't edit by hand: it's rewritten on every sync.",
    "",
    "| Date | Sleep (h) | Steps | Resting HR | HRV | Active kcal | Workouts |",
    "|---|---|---|---|---|---|---|",
    ...days.map((d) => `| ${d.date} | ${cell(d.sleepH)} | ${cell(d.steps)} | ${cell(d.restingHR)} | ${cell(d.hrv)} | ${cell(d.activeKcal)} | ${cell(d.workouts?.replace(/\|/g, "/"))} |`),
    "",
  ].join("\n");
  const abs = path.join(config.vaultDir, ...HEALTH_NOTE.split("/"));
  await vault.pull();
  await vault.withGit(async () => {
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, md);
  });
  await vault.commit("Rook: health: sync from Apple Health");
}

/* ---------------- the dashboard ---------------- */

/** The automations to build in Shortcuts, in the order worth building them. */
const AUTOMATIONS = [
  { event: "wake", when: "Alarm: is stopped (any alarm)", does: "Speaks your morning brief: weather, first class, what's due.", speaks: true },
  { event: "car", when: "CarPlay: connects", does: "Speaks where you're probably headed and what's next. Messages hold while you drive.", speaks: true },
  { event: "car-off", when: "CarPlay: disconnects", does: "Marks the drive over, so held messages come through.", speaks: false },
  { event: "home", when: "Arrive: Home", does: "Speaks what came in while you were out and what's left today.", speaks: true },
  { event: "leave", when: "Leave: Home", does: "Marks you out of the house.", speaks: false },
  { event: "campus", when: "Arrive: your campus (pick the location)", does: "Speaks your classes for the rest of today and what's due.", speaks: true },
  { event: "gym", when: "Arrive: your gym", does: "Marks you at the gym, so nothing ordinary interrupts.", speaks: false },
  { event: "focus", when: "Focus: each Focus you use, turns on and turns off", does: "Holds ordinary messages while a Focus is on. Send the Focus name as the body when it turns on, and off when it turns off.", speaks: false },
  { event: "health", when: "Time of Day: 9:00 AM, daily", does: "Sends last night's sleep and yesterday's steps, resting heart rate, HRV and workouts. Milo and the morning brief use them.", speaks: false },
];

export async function presenceBoard() {
  const p = await load();
  const last = (e: string) => [...p.events].reverse().find((x) => x.name === e)?.at ?? null;
  return {
    state: { place: p.place ?? null, driving: p.driving ?? null, focus: p.focus ?? null, awakeAt: p.awakeAt ?? null, asleepAt: p.asleepAt ?? null },
    busy: (await phoneBusy()) ?? null,
    events: p.events.slice(-25).reverse(),
    health: (await readHealth()).slice(-30),
    setup: {
      ready: Boolean(config.askToken && config.webHost),
      base: config.webHost ? `http://${config.webHost}:${config.voicePort}` : "",
      token: config.askToken || "",
      automations: AUTOMATIONS.map((a) => ({ ...a, lastAt: last(a.event) })),
    },
  };
}
