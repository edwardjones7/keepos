import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { chat, ownerKey } from "./rook.ts";
import type { Notify } from "./jobs.ts";
import { isSilent } from "./silent.ts";
import { weatherAt } from "./weather.ts";
import { log } from "./log.ts";
import { heldForBrief } from "./gate.ts";

/**
 * Moments in the owner's day, reported by iPhone Shortcuts automations (alarm stopped, CarPlay,
 * arriving home...). Each POST /event/<name> on the voice server runs events/<name>.md as a
 * short proactive turn and the Shortcut speaks the reply. Add an event by adding a file.
 *
 * Frontmatter:
 *   cooldown  minutes before the event may run again (default 30). CarPlay reconnects at every
 *             stop, and each run spends the owner's shared Claude usage, so repeats get silence.
 *   quiet     local hours with no run at all, as "start-end" (e.g. 23-6). Optional.
 *   notify    true = also send the reply to Telegram, for when he didn't catch it out loud.
 *   weather   true = hand the run the current weather (Open-Meteo, no Claude usage).
 *   enabled   false = the endpoint stays silent.
 */
export interface DayEvent {
  name: string;
  cooldownMin: number;
  quiet?: [number, number];
  notify: boolean;
  weather: boolean;
  enabled: boolean;
  /** Arriving here: sets where the owner is (src/presence.ts). home, campus, gym and work set it by name. */
  place?: string;
  prompt: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const stateFile = () => path.join(config.dataDir, "events.json");

/** Read on every request, so a new or edited events/*.md works without a restart. */
export async function loadEvent(name: string): Promise<DayEvent | null> {
  if (!NAME.test(name)) return null;
  let raw: string;
  try {
    raw = await fs.readFile(path.join(config.eventsDir, `${name}.md`), "utf8");
  } catch {
    return null;
  }
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  const meta: Record<string, string> = m
    ? Object.fromEntries(
        m[1].split(/\r?\n/).filter((l) => l.includes(":")).map((l) => {
          const i = l.indexOf(":");
          // Trailing "# ..." comments allowed, so an event file can explain its own settings.
          return [l.slice(0, i).trim(), l.slice(i + 1).replace(/\s#.*$/, "").trim().replace(/^["']|["']$/g, "")];
        }),
      )
    : {};
  const q = meta.quiet?.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  const cooldown = Number(meta.cooldown);
  return {
    name,
    cooldownMin: Number.isFinite(cooldown) && cooldown >= 0 ? cooldown : 30,
    quiet: q ? [Number(q[1]), Number(q[2])] : undefined,
    notify: meta.notify === "true",
    weather: meta.weather === "true",
    enabled: meta.enabled !== "false",
    place: meta.place || undefined,
    prompt: (m ? m[2] : raw).trim(),
  };
}

async function loadState(): Promise<Record<string, number>> {
  try {
    return JSON.parse(await fs.readFile(stateFile(), "utf8"));
  } catch {
    return {};
  }
}

async function saveState(s: Record<string, number>) {
  await fs.mkdir(config.dataDir, { recursive: true });
  const tmp = stateFile() + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(s, null, 2));
  await fs.rename(tmp, stateFile());
}

/**
 * Messages the gate held while he was busy (src/gate.ts). Arriving or parking is the moment to hear
 * the ones that matter, out loud, instead of finding them later. They still arrive in the chat.
 */
async function heldMessages(): Promise<string[]> {
  const held = await heldForBrief().catch(() => []);
  if (!held.length) return [];
  return ["", `Messages held while he was busy (they'll also reach the chat on their own; say the one or two that matter in a sentence, skip the rest):`, ...held.slice(0, 6).map((h) => `- ${h.source}: ${h.text}`)];
}

function localHour(): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date()));
}

function inQuiet([start, end]: [number, number], h: number): boolean {
  return start <= end ? h >= start && h < end : h >= start || h < end;
}

function now(): string {
  return new Date().toLocaleString("en-US", { timeZone: config.timezone, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// Several automations can fire at once (alarm off, then Focus off a second later). Claiming the
// slot synchronously keeps two requests for the same event from both getting a run.
const inFlight = new Set<string>();

/**
 * Run an event and return what to speak, or "" for silence (cooldown, quiet hours, nothing worth
 * saying, or a failure: the owner didn't ask for this, so an error read aloud is worse than nothing).
 */
export async function fireEvent(ev: DayEvent, notify?: Notify, extra = ""): Promise<string> {
  if (!ev.enabled) return "";
  if (ev.quiet && inQuiet(ev.quiet, localHour())) {
    log.info(`event ${ev.name}: quiet hours, skipped`);
    return "";
  }
  if (inFlight.has(ev.name)) return "";
  const state = await loadState();
  const last = state[ev.name] ?? 0;
  if (Date.now() - last < ev.cooldownMin * 60_000) {
    log.info(`event ${ev.name}: in cooldown, skipped`);
    return "";
  }
  inFlight.add(ev.name);
  try {
    // Persisted before the run, so a restart mid-run can't let a reconnecting CarPlay fire it again.
    await saveState({ ...state, [ev.name]: Date.now() });
    const w = ev.weather ? await weatherAt().catch(() => null) : null;
    const prompt = [
      `[Event trigger: ${ev.name}, from the owner's iPhone automation. Your reply is spoken aloud by his phone.]`,
      `It's ${now()}.`,
      w ? `Weather${w.place ? ` in ${w.place}` : ""}: ${Math.round(w.tempF)}°F, ${w.conditions}${w.nextChange ? `, ${w.nextChange}` : ""}.` : "",
      extra ? `The automation also sent: ${extra}` : "",
      ...(await heldMessages()),
      "",
      ev.prompt,
      "",
      "If nothing is worth saying out loud, output exactly NOTHING_TO_SEND.",
    ].filter((l, i, a) => l || a[i - 1]).join("\n");
    log.info(`event ${ev.name}: running`);
    const r = await chat(ownerKey(), prompt, "voice", undefined, undefined, { proactive: true });
    if (r.isError || isSilent(r.text)) return "";
    if (ev.notify && notify) await notify(r.text, r.files, `event:${ev.name}`).catch((err) => log.warn(`event ${ev.name}: Telegram copy failed`, err));
    return r.text;
  } catch (err) {
    // A failed run said nothing, so give the slot back rather than eat the cooldown.
    const s = await loadState();
    if (last) s[ev.name] = last;
    else delete s[ev.name];
    await saveState(s).catch(() => {});
    log.warn(`event ${ev.name}: run failed`, err instanceof Error ? err.message : err);
    return "";
  } finally {
    inFlight.delete(ev.name);
  }
}
