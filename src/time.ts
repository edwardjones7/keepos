import { config } from "./config.ts";

/** YYYY-MM-DD in Rook's timezone, not the server's. */
export function dateKey(ms = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(ms));
}

/** HH:MM (24h) in Rook's timezone. */
export function clock(ms = Date.now()): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
}
