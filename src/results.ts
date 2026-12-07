import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { readResults, type ResultRow } from "./film.mjs";
import { owner } from "./owner.mjs";

/**
 * Where the views go: Discord members, stars on the code-art repo, and the product waitlist signups.
 * Hourly and counts only, so nothing a stranger wrote passes through here.
 */
const EVERY = 3600_000;
const file = path.join(config.dataDir, "content", "results.jsonl");

interface Seen {
  guilds: { members?: number; channels: { id: string; name: string }[] }[];
  messages: { id: string; channel: string; bot?: boolean }[];
}

/** Each signup is one bot message in #product-waitlist. Old messages age out, so this counts on from the last one seen. */
export function countSignups(d: Seen, last: ResultRow | undefined): { waitlist?: number; waitlistSeen?: string } {
  const room = d.guilds.flatMap((g) => g.channels).find((c) => c.name.includes(owner.product.waitlistChannel))?.id;
  if (!room) return {};
  const ids = d.messages.filter((m) => m.channel === room && m.bot).map((m) => BigInt(m.id));
  const from = BigInt(last?.waitlistSeen ?? 0);
  const top = ids.reduce((a, b) => (b > a ? b : a), from);
  return { waitlist: (last?.waitlist ?? 0) + ids.filter((i) => i > from).length, waitlistSeen: String(top) };
}

async function stars(): Promise<number | undefined> {
  if (!config.contentRepo) return undefined;
  const res = await fetch(`https://api.github.com/repos/${config.contentRepo}`, { headers: { "User-Agent": "rook", Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`GitHub said ${res.status}`);
  return ((await res.json()) as { stargazers_count?: number }).stargazers_count;
}

export async function pollResults(warn: (m: string) => void): Promise<void> {
  const rows = await readResults(config.dataDir), last = rows.at(-1);
  if (last && Date.now() - last.at < EVERY - 60_000) return;
  const d = await fs.readFile(path.join(config.dataDir, "discord.json"), "utf8").then((s) => JSON.parse(s) as Seen, () => undefined);
  const row: ResultRow = { at: Date.now() };
  const n = d?.guilds.reduce((t, g) => t + (g.members ?? 0), 0);
  if (n) row.discord = n;
  if (d) Object.assign(row, countSignups(d, rows.findLast((r) => r.waitlistSeen)));
  row.stars = await stars().catch((e) => void warn(`results: ${(e as Error).message}`));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${JSON.stringify(row)}\n`);
}
