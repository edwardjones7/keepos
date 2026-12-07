import { config } from "./config.ts";
import { dateKey } from "./time.ts";

/** Subscription rate-limit state, as reported by the CLI's `rate_limit_event`. */
export interface RateLimitInfo {
  status: string; // "allowed" | "allowed_warning" | "rejected"
  type?: string; // which window triggered it, e.g. "five_hour"
  resetsAt?: number; // unix seconds
  fiveHour?: { utilization: number; resetsAt?: number };
  sevenDay?: { utilization: number; resetsAt?: number };
  at: number; // when we saw it (ms)
}

/** Thrown when a run is refused because the subscription usage limit is used up. */
export class LimitError extends Error {
  constructor(message: string, readonly resetsAt?: number) {
    super(message);
    this.name = "LimitError";
  }
}

// Subscription-limit wording only. Transient 429/overload errors must not match: those are not worth an hour's back-off.
const LIMIT_TEXT = /usage limit|hit your (usage )?limit|out of (extra )?usage|(5-hour|five.hour|weekly|session) limit/i;

export function parseRateLimit(raw: any): RateLimitInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const win = (w: any) => (w ? { utilization: Number(w.utilization ?? 0), resetsAt: w.resetsAt } : undefined);
  return {
    status: String(raw.status ?? "unknown"),
    type: raw.rateLimitType,
    resetsAt: raw.resetsAt,
    fiveHour: win(raw.unifiedWindows?.five_hour),
    sevenDay: win(raw.unifiedWindows?.seven_day),
    at: Date.now(),
  };
}

/**
 * Decide whether a failed run was a usage-limit refusal.
 * Prefer the structured rate-limit event; fall back to the error text,
 * which in older CLI versions looked like "Claude AI usage limit reached|1730000000".
 */
export function detectLimit(text: string, rl?: RateLimitInfo): LimitError | undefined {
  const rejected = rl?.status === "rejected";
  if (!rejected && !LIMIT_TEXT.test(text)) return undefined;
  const epoch = text.match(/\|(\d{10})\b/)?.[1];
  const resetsAt = (rejected ? rl?.resetsAt : undefined) ?? (epoch ? Number(epoch) : undefined) ?? rl?.resetsAt;
  return new LimitError(text.trim() || "Usage limit reached", resetsAt);
}

export function formatReset(resetsAt?: number): string {
  if (!resetsAt) return "unknown";
  const d = new Date(resetsAt * 1000);
  const sameDay = dateKey(d.getTime()) === dateKey();
  return new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone,
    ...(sameDay ? { timeStyle: "short" } : { weekday: "short", hour: "numeric", minute: "2-digit" }),
  }).format(d);
}
