import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { InlineKeyboard, type Bot } from "grammy";
import { config } from "./config.ts";
import { postDiscord, readForOwner } from "./discord.ts";
import { log } from "./log.ts";
import { pushMessage } from "./push.ts";

/**
 * What Rook can do about Discord from the chat without members' words entering his session:
 *  - ask: his question goes to the sealed reader and the answer goes straight to the owner, as a card and a
 *    Telegram message. Never through notify() or the conversation log, which Rook reads back.
 *    `wide` has it read the whole server for growth and revenue.
 *  - post: Rook's own words, waiting for the owner's tap. (reply cards are older drafts to a member, still sendable.)
 * One file per card. rook-mcp only ever creates them (ask, post) and this only ever updates them.
 */
export interface Card {
  id: string; at: number; kind: "ask" | "post" | "reply";
  status: "new" | "working" | "ready" | "sending" | "sent" | "dropped" | "failed";
  q?: string; text?: string; error?: string; wide?: boolean;
  guild?: string; channel?: string; channelName?: string;
  /** What a reply answers. */
  to?: { id: string; name: string; text: string };
  messageId?: number;
}
const ASKS_A_DAY = 20, DAY = 24 * 3600_000, MAX = 2000;
const dir = path.join(config.dataDir, "discord-desk");
const fileOf = (id: string) => path.join(dir, `${id}.json`);

async function save(c: Card): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(`${fileOf(c.id)}.tmp`, JSON.stringify(c), { mode: 0o600 });
  await fs.rename(`${fileOf(c.id)}.tmp`, fileOf(c.id));
}
async function read(id: string): Promise<Card | undefined> {
  try {
    const c = JSON.parse(await fs.readFile(fileOf(id), "utf8")) as Card;
    return c.id === id && ["ask", "post", "reply"].includes(c.kind) ? c : undefined;
  } catch {
    return undefined;
  }
}
async function all(): Promise<Card[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const got = await Promise.all(names.filter((n) => /^[0-9a-f]{8}\.json$/.test(n)).map((n) => read(n.slice(0, 8))));
  return got.filter((c): c is Card => !!c).sort((a, b) => a.at - b.at);
}

const isDraft = (c: Card) => c.kind !== "ask" && (c.status === "ready" || c.status === "new");
/** What the chat shows: drafts until he answers them, everything else for a day unless he closes it. */
export async function deskCards(): Promise<Card[]> {
  return (await all()).filter((c) => isDraft(c) || (Date.now() - c.at < DAY && (c.status === "working" || c.status === "failed" || (c.kind === "ask" && c.status !== "dropped"))));
}
export const deskWaiting = async (): Promise<number> => (await all()).filter(isDraft).length;

let telegram: Bot["api"] | undefined;
const opts = { link_preview_options: { is_disabled: true } };
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
function describe(c: Card): string {
  const err = c.error ? `\n\n${c.error}` : "";
  if (c.kind === "ask") return `Discord: ${c.q}${c.text ? `\n\n${clip(c.text, 3400)}` : ""}${err}`;
  const head = c.kind === "post" ? `Post this in #${c.channelName}?` : `Reply to ${c.to?.name} in #${c.channelName}?\n\nThey said: ${clip(c.to?.text ?? "", 600)}`;
  return `${head}${c.text ? `\n\n---\n${c.text}` : ""}${err}`;
}
const buttons = (id: string) => new InlineKeyboard().text("Send", `dsk:send:${id}`).text("Don't send", `dsk:drop:${id}`);
async function tell(c: Card): Promise<void> {
  if (!telegram || !config.ownerId) return;
  void pushMessage(describe(c), `discord-${c.id}`);
  const sent = await telegram.sendMessage(config.ownerId, describe(c), { ...opts, ...(isDraft(c) ? { reply_markup: buttons(c.id) } : {}) })
    .catch((err) => void log.warn(`discord desk: ${(err as Error).message}`));
  const now = sent && (await read(c.id));
  if (!sent || !now) return;
  await save({ ...now, messageId: sent.message_id });
  // Answered on the dashboard while this was on its way.
  if (isDraft(c) && !isDraft(now)) await telegram.editMessageText(config.ownerId, sent.message_id, `${describe(now)}\n\nAlready answered on the dashboard.`, opts).catch(() => {});
}
async function settle(c: Card, line: string): Promise<void> {
  if (c.messageId && telegram) await telegram.editMessageText(config.ownerId, c.messageId, `${describe({ ...c, error: undefined })}\n\n${line}`, opts).catch(() => {});
}

const busy = new Set<string>();
/** The owner's answer, from either place. `text` is what the dashboard was showing him, with his edits. */
export async function decideDesk(id: string, action: "send" | "drop", text?: unknown): Promise<{ ok: boolean; message: string }> {
  if (busy.has(id)) return { ok: false, message: "Already being handled." };
  busy.add(id);
  try {
    const c = await read(id);
    if (!c) return { ok: false, message: "That's gone." };
    if (action === "drop" && (c.kind === "ask" || c.status === "failed")) {
      await save({ ...c, status: "dropped" });
      return { ok: true, message: "Closed." };
    }
    if (!isDraft(c)) return { ok: false, message: c.status === "working" ? "Still drafting." : c.status === "sent" ? "Already sent." : "Not waiting any more." };
    if (action === "drop") {
      await save({ ...c, status: "dropped" });
      await settle(c, "Not sent.");
      return { ok: true, message: "Not sent." };
    }
    const words = (typeof text === "string" ? text : (c.text ?? "")).trim();
    if (!words) return { ok: false, message: "It needs some text." };
    if (words.length > MAX) return { ok: false, message: `Keep it under ${MAX} characters.` };
    const out: Card = { ...c, text: words };
    await save({ ...out, status: "sending" });
    try {
      await postDiscord(c.id, c.channel ?? "", words, c.to?.id);
    } catch (err) {
      const error = `Couldn't send: ${(err as Error).message}`;
      await save({ ...out, status: "ready", error });
      return { ok: false, message: error };
    }
    await save({ ...out, status: "sent", error: undefined });
    await settle(out, "Sent.");
    return { ok: true, message: "Sent." };
  } finally {
    busy.delete(id);
  }
}

function run(c: Card, work: Promise<string>): void {
  void work
    .then((text): Card => ({ ...c, status: "ready", text }), (err): Card => ({ ...c, status: "failed", error: `That didn't finish: ${(err as Error).message}` }))
    .then(finish)
    .catch((err) => log.error("discord desk", err));
}
async function finish(c: Card): Promise<void> {
  if ((await read(c.id))?.status === "dropped") return;
  await save(c);
  await tell(c);
}

async function tick(): Promise<void> {
  const cards = await all();
  let asked = cards.filter((x) => x.kind === "ask" && x.status !== "new" && Date.now() - x.at < DAY).length;
  for (const c of cards) {
    if (c.status !== "new") {
      if (Date.now() - c.at > 14 * DAY && !isDraft(c)) await fs.rm(fileOf(c.id), { force: true });
    } else if (c.kind === "post") {
      if (!busy.has(c.id)) await finish({ ...c, status: "ready" });
    } else if (c.kind === "ask") {
      if (asked++ >= ASKS_A_DAY) {
        await finish({ ...c, status: "failed", error: "That's all the Discord questions for today." });
        continue;
      }
      const started: Card = { ...c, status: "working" };
      await save(started);
      run(started, readForOwner(String(c.q ?? ""), c.wide === true));
    }
  }
}

/** Call once, after createBot and before startDiscord. */
export function startDiscordDesk(bot: Bot): void {
  telegram = bot.api;
  bot.callbackQuery(/^dsk:(send|drop):([0-9a-f]{8})$/, async (ctx) => {
    const [, action, id] = ctx.match;
    await ctx.answerCallbackQuery({ text: action === "send" ? "Sending…" : "Not sending." });
    const r = await decideDesk(id!, action as "send" | "drop");
    if (!r.ok) await ctx.reply(r.message).catch(() => {});
  });
  let on = true;
  setInterval(() => {
    if (on) return;
    on = true;
    void tick().catch((err) => log.error("discord desk", err)).finally(() => (on = false));
  }, 3000).unref();
  // A restart takes any reader with it. A send cut off may have gone out, so it isn't offered again.
  void (async () => {
    for (const c of await all()) {
      if (c.status === "working") await save({ ...c, status: "failed", error: "Rook restarted before finishing. Ask again." });
      else if (c.status === "sending") await save({ ...c, status: "failed", error: "Rook restarted while sending. Check the channel." });
    }
  })().catch((err) => log.error("discord desk", err)).finally(() => (on = false));
}
