import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { formatReset, type RateLimitInfo } from "./limits.ts";
import { log } from "./log.ts";
import { dateKey } from "./time.ts";

/**
 * Per-run usage log (data/usage.jsonl) plus the latest subscription rate-limit snapshot.
 * Cost is the CLI's API-list-price equivalent: on a subscription nothing is billed per token,
 * but it is a good relative measure of how heavy a run was.
 */
export interface UsageEntry {
  ts: number;
  channel: string;
  label?: string;
  model: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  numTurns: number;
  durationMs: number;
  isError: boolean;
}

const usageFile = () => path.join(config.dataDir, "usage.jsonl");
const rateFile = () => path.join(config.dataDir, "ratelimit.json");

export async function recordUsage(e: UsageEntry, rl?: RateLimitInfo): Promise<void> {
  try {
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.appendFile(usageFile(), JSON.stringify(e) + "\n");
    if (rl) await fs.writeFile(rateFile(), JSON.stringify(rl, null, 2));
  } catch (err) {
    log.warn("could not record usage", err);
  }
}

export async function lastRateLimit(): Promise<RateLimitInfo | undefined> {
  try {
    return JSON.parse(await fs.readFile(rateFile(), "utf8"));
  } catch {
    return undefined;
  }
}

export async function entriesSince(ms: number): Promise<UsageEntry[]> {
  try {
    const raw = await fs.readFile(usageFile(), "utf8");
    return raw
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as UsageEntry];
        } catch {
          return [];
        }
      })
      .filter((e) => e.ts >= ms);
  } catch {
    return [];
  }
}

function sum(es: UsageEntry[]) {
  const tokens = es.reduce((n, e) => n + e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens, 0);
  const cost = es.reduce((n, e) => n + e.costUsd, 0);
  return `${es.length} runs, ${(tokens / 1e6).toFixed(2)}M tokens, ~$${cost.toFixed(2)}`;
}

const pct = (u?: number) => (u === undefined ? "?" : `${Math.round(u * 100)}%`);

/** Phone-sized usage summary for /status. */
export async function usageSummary(): Promise<string> {
  const week = await entriesSince(Date.now() - 7 * 86400_000);
  const todayKey = dateKey();
  const today = week.filter((e) => dateKey(e.ts) === todayKey);
  const rl = await lastRateLimit();
  const lines = [`Today: ${sum(today)}`, `7 days: ${sum(week)}`];
  if (rl) {
    const age = Math.round((Date.now() - rl.at) / 60_000);
    lines.push(
      `5h window: ${pct(rl.fiveHour?.utilization)} used, resets ${formatReset(rl.fiveHour?.resetsAt)}`,
      `Week: ${pct(rl.sevenDay?.utilization)} used, resets ${formatReset(rl.sevenDay?.resetsAt)}`,
      `(as of ${age} min ago${rl.status === "rejected" ? ", LIMIT HIT" : ""})`,
    );
  }
  lines.push("$ = API-price equivalent, not billed on the subscription.");
  return lines.join("\n");
}
