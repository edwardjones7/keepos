import { config } from "./config.ts";
import { log } from "./log.ts";

export interface Weather {
  tempF: number;
  conditions: string;
  /** The next time precipitation starts or stops, as in "rain at 9". Absent if nothing changes soon. */
  nextChange?: string;
  /** Only set on the fallback location, because a phone's position has no name to show. */
  place?: string;
  asOf: number;
}

type Reading = Omit<Weather, "place">;

const CACHE_MS = 15 * 60_000;
const HOUR_MS = 60 * 60_000;
const LOOKAHEAD_MS = 12 * HOUR_MS;
// Weather is decoration on the home screen, so a slow Open-Meteo shouldn't hold up /api/weather for long.
const TIMEOUT_MS = 8_000;
// Each place the owner's phone reports gets its own key, and the process runs for weeks.
const MAX_CACHED = 32;
// Below this an hour counts as dry. Models scatter trace amounts that nobody would call rain.
const WET_MM = 0.1;

const CONDITIONS: Record<number, string> = {
  0: "Clear",
  1: "Mostly clear",
  2: "Partly cloudy",
  3: "Cloudy",
  45: "Fog",
  48: "Fog",
  51: "Light drizzle",
  53: "Drizzle",
  55: "Heavy drizzle",
  56: "Freezing drizzle",
  57: "Freezing drizzle",
  61: "Light rain",
  63: "Rain",
  65: "Heavy rain",
  66: "Freezing rain",
  67: "Freezing rain",
  71: "Light snow",
  73: "Snow",
  75: "Heavy snow",
  77: "Snow",
  80: "Showers",
  81: "Showers",
  82: "Heavy showers",
  85: "Snow showers",
  86: "Snow showers",
  95: "Thunderstorm",
  96: "Thunderstorm with hail",
  99: "Thunderstorm with hail",
};

export function conditionsFor(code: number): string {
  return CONDITIONS[code] ?? "Unknown";
}

/** About 1km. The owner's exact position never leaves the server, and nearby readings share a cache entry. */
export function roundCoord(n: number): number {
  return Math.round(n * 100) / 100;
}

// WMO codes below 51 are sky and fog. Everything from drizzle up is falling on you.
const isWetCode = (code: number) => code >= 51;

function precipWord(code: unknown): string {
  if (typeof code !== "number") return "rain";
  if (code >= 95) return "storms";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  return "rain";
}

function hourLabel(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hour12: true }).formatToParts(new Date(ms));
  return parts.find((p) => p.type === "hour")?.value ?? "";
}

/**
 * Compares against the current conditions rather than the first hourly slot, so the line can't
 * contradict the word next to it ("Rain, rain at 9").
 */
export function nextChangeFrom(hourly: any, wetNow: boolean, now: number): string | undefined {
  if (!Array.isArray(hourly?.time)) return undefined;
  for (let i = 0; i < hourly.time.length; i++) {
    // Open-Meteo's hourly precipitation is the sum of the preceding hour, so the 10:00 slot is rain from 9.
    const start = hourly.time[i] * 1000 - HOUR_MS;
    if (start <= now) continue;
    if (start > now + LOOKAHEAD_MS) break;
    const mm = hourly.precipitation?.[i];
    if (typeof mm !== "number") continue;
    const wet = mm >= WET_MM;
    if (wet === wetNow) continue;
    return wet ? `${precipWord(hourly.weather_code?.[i])} at ${hourLabel(start)}` : `dry by ${hourLabel(start)}`;
  }
  return undefined;
}

export function parseForecast(body: any, now: number): Reading {
  const temp = body?.current?.temperature_2m;
  const code = body?.current?.weather_code;
  if (typeof temp !== "number" || typeof code !== "number") throw new Error("Open-Meteo sent no current conditions");
  const reading: Reading = { tempF: Math.round(temp), conditions: conditionsFor(code), asOf: now };
  const nextChange = nextChangeFrom(body.hourly, isWetCode(code), now);
  if (nextChange) reading.nextChange = nextChange;
  return reading;
}

async function fetchReading(lat: number, lon: number): Promise<Reading> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: "temperature_2m,weather_code",
    hourly: "precipitation,weather_code",
    temperature_unit: "fahrenheit",
    // Epoch times, so hours read in Rook's timezone wherever the coordinates are.
    timeformat: "unixtime",
    // The slots run from the top of this hour and each looks back one, so 12 hours ahead needs a couple more.
    forecast_hours: "15",
  });
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
  return parseForecast(await res.json(), Date.now());
}

function locate(lat?: number, lon?: number): { lat: number; lon: number; place?: string } | null {
  if (typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon)) {
    return { lat: roundCoord(lat), lon: roundCoord(lon) };
  }
  const fallback = config.weatherFallback;
  if (fallback.lat === null || fallback.lon === null) return null;
  return { lat: roundCoord(fallback.lat), lon: roundCoord(fallback.lon), place: fallback.name || undefined };
}

// Keyed on coordinates alone and stored without a place: a phone standing at the fallback
// spot shares this entry, and shouldn't be handed the fallback's name.
const cache = new Map<string, Reading>();

function remember(key: string, reading: Reading) {
  cache.delete(key);
  cache.set(key, reading);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
}

export async function weatherAt(lat?: number, lon?: number): Promise<Weather | null> {
  const at = locate(lat, lon);
  if (!at) return null;
  const key = `${at.lat},${at.lon}`;
  const hit = cache.get(key);
  let reading: Reading;
  if (hit && Date.now() - hit.asOf < CACHE_MS) {
    reading = hit;
  } else {
    try {
      reading = await fetchReading(at.lat, at.lon);
      remember(key, reading);
    } catch (err) {
      // The coordinates stay out of this line: logs reach the dashboard's System tab.
      log.warn(`Weather refresh failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!hit) return null;
      // An old "rain at 9" can name an hour that has already passed.
      const { nextChange: _stale, ...kept } = hit;
      reading = kept;
    }
  }
  return at.place ? { ...reading, place: at.place } : { ...reading };
}
