import { isSilent } from "./silent.ts";
import fs from "node:fs/promises";
import path from "node:path";
import cron from "node-cron";
import { config } from "./config.ts";
import { chat, ownerKey } from "./rook.ts";
import type { Notify } from "./jobs.ts";
import { log } from "./log.ts";

/**
 * Follow-ups Rook schedules for itself through the `rook` MCP server (src/rook-mcp.mjs).
 * Every minute, anything due is sent by running it through the owner's Telegram conversation,
 * so when he replies, Rook knows what it asked.
 */
interface Followup {
  id: string;
  at: number;
  message: string;
  context?: string;
  createdAt: number;
  sentAt?: number;
  cancelledAt?: number;
}

const file = () => path.join(config.dataDir, "followups.json");

async function load(): Promise<Followup[]> {
  try {
    return JSON.parse(await fs.readFile(file(), "utf8"));
  } catch {
    return [];
  }
}

/** Read-modify-write of the whole file is fine: the MCP server writes rarely and atomically. */
async function markSent(id: string) {
  const items = await load();
  const item = items.find((i) => i.id === id);
  if (!item) return;
  item.sentAt = Date.now();
  // Keep a month of history for the weekly self-review, drop the rest.
  const cutoff = Date.now() - 30 * 86400_000;
  const kept = items.filter((i) => !(i.sentAt || i.cancelledAt) || (i.sentAt ?? i.cancelledAt ?? 0) > cutoff);
  const tmp = file() + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(kept, null, 2));
  await fs.rename(tmp, file());
}

export async function pendingFollowups(): Promise<Followup[]> {
  return (await load()).filter((i) => !i.sentAt && !i.cancelledAt).sort((a, b) => a.at - b.at);
}

let running = false;

async function tick(notify: Notify) {
  if (running || !config.ownerId) return;
  running = true;
  try {
    for (const f of await pendingFollowups()) {
      if (f.at > Date.now()) break;
      // Mark first: a crash mid-send should drop one reminder, never repeat it forever.
      await markSent(f.id);
      const prompt = [
        `[Scheduled follow-up you set for yourself on ${new Date(f.createdAt).toLocaleString("en-US", { timeZone: config.timezone })}]`,
        `Follow up: ${f.message}`,
        f.context ? `Context: ${f.context}` : "",
        "",
        "Send the owner this follow-up now in one or two direct lines. Check first in case it is already done: the vault, and for a habit (reading, stretch, job inputs) the habits tool, since he ticks those on the dashboard. If it's done, say so briefly, or output NOTHING_TO_SEND if it isn't worth mentioning.",
      ].filter(Boolean).join("\n");
      try {
        const r = await chat(ownerKey(), prompt, config.telegram ? "telegram" : "web", undefined, undefined, { proactive: true });
        if (!isSilent(r.text)) await notify(r.text, r.files, "followup");
      } catch (err) {
        log.error(`follow-up ${f.id} failed`, err);
        await notify(`⏰ Follow-up: ${f.message}`, [], "followup").catch(() => {});
      }
    }
  } finally {
    running = false;
  }
}

export function startFollowups(notify: Notify) {
  cron.schedule("* * * * *", () => void tick(notify).catch((err) => log.error("follow-up tick failed", err)));
  log.info("follow-ups: checking every minute");
}
