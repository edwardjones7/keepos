import { GrammyError, HttpError } from "grammy";
import { log } from "./log.ts";

/**
 * Claude writes markdown; Telegram only understands a small HTML subset. Convert the common
 * cases and escape everything else. Anything unusual falls back to plain text at send time
 * (see sendFormatted), so a conversion slip never loses a message.
 */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function toTelegramHtml(md: string): string {
  const stash: string[] = [];
  const hold = (html: string) => `\u0000${stash.push(html) - 1}\u0000`;

  let s = md.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_, code: string) => hold(`<pre>${esc(code.replace(/\n$/, ""))}</pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${esc(code)}</code>`));
  s = esc(unlink(s));

  s = s
    .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
    .replace(/^(\s*)[-*]\s+/gm, "$1• ")
    .replace(/^&gt;\s?(.*)$/gm, "<blockquote>$1</blockquote>")
    .replace(/<\/blockquote>\n<blockquote>/g, "\n")
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/__(.+?)__/g, "<b>$1</b>")
    .replace(/(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, "<i>$1</i>")
    .replace(/(?<!\w)_(?!\s)([^_\n]+?)(?<!\s)_(?!\w)/g, "<i>$1</i>")
    .replace(/~~(.+?)~~/g, "<s>$1</s>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t: string, u: string) => `<a href="${u.replace(/"/g, "&quot;")}">${t}</a>`);

  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => stash[Number(i)]);
}

/** Obsidian links mean nothing in Telegram, so keep just the words. */
const unlink = (s: string) => s.replace(/\[\[(?:[^\]|]+\|)?([^\]]+)\]\]/g, "$1");

/** The same message with its markdown removed, for when Telegram won't take the HTML. */
export function toPlainText(md: string): string {
  return unlink(md)
    .replace(/```[^\n]*\n?/g, "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^(\s*)[-*]\s+/gm, "$1• ")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)");
}

/**
 * Send as HTML, falling back to plain text only when Telegram rejects the request itself. A network
 * failure says nothing about the markup: treating it as a rejection is what put raw ** on the owner's phone.
 */
export async function sendFormatted<T>(send: (text: string, opts?: { parse_mode: "HTML" }) => Promise<T>, text: string): Promise<T> {
  try {
    return await send(toTelegramHtml(text), { parse_mode: "HTML" });
  } catch (err) {
    if (!(err instanceof GrammyError) || err.error_code !== 400) throw err;
    log.warn(`Telegram rejected a message's formatting, sending it plain: ${err.description}`);
    return await send(toPlainText(text));
  }
}

const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];
const transient = (err: unknown) => err instanceof HttpError || (err instanceof GrammyError && err.error_code >= 500);

/**
 * A message exists only in memory until it reaches Telegram, so a brief blip would throw away a whole
 * run (and the subscription usage it cost). A refused request (blocked bot) won't fix itself by waiting.
 */
export async function sendWithRetry<T>(send: () => Promise<T>, delays = RETRY_DELAYS_MS): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await send();
    } catch (err) {
      if (!transient(err) || i >= delays.length) throw err;
      log.warn(`Telegram unreachable (${(err as Error).message}), retrying in ${delays[i] / 1000}s`);
      await new Promise((r) => setTimeout(r, delays[i]));
    }
  }
}
