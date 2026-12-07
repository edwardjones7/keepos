import { inspect } from "node:util";

const ts = () => new Date().toISOString();

type Level = "INFO" | "WARN" | "ERROR";

/** The last few hundred log lines, kept in memory for the dashboard's System tab. */
const RING_SIZE = 500;
const ring: Array<{ ts: number; level: Level; text: string }> = [];

// grammy's network errors carry the full request URL, and that URL contains the bot token.
const TELEGRAM_TOKEN = /\b(?:bot)?\d{6,}:[\w-]{30,}/g;

/** Everything is flattened and redacted here, because a nested error field can hold the token too. */
function format(a: unknown[]): string {
  return a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 3 }))).join(" ").replace(TELEGRAM_TOKEN, "bot***");
}

function write(level: Level, out: (...a: unknown[]) => void, a: unknown[]) {
  const text = format(a);
  ring.push({ ts: Date.now(), level, text: text.slice(0, 4000) });
  if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
  out(ts(), level, text);
}

export const log = {
  info: (...a: unknown[]) => write("INFO", console.log, a),
  warn: (...a: unknown[]) => write("WARN", console.warn, a),
  error: (...a: unknown[]) => write("ERROR", console.error, a),
};

export function recentLogs(n = 200) {
  return ring.slice(-n);
}
