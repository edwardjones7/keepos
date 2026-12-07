import cron from "node-cron";
import { InlineKeyboard, type Bot } from "grammy";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { pushMessage } from "./push.ts";
import { runTask } from "./rook.ts";
import type { Notify } from "./jobs.ts";
import { owner } from "./owner.mjs";
import { wordsRe } from "./owner-patterns.mjs";
import {
  allReplies, canPost, canRead, checkReply, commentStats, postComment as redditPost, dailyCap, productUrl, isWaiting, loadReply, mentionsProduct, newPosts, readJson, saveReply, stats,
  subsFromEnv, termsFromEnv, termsIn, threadFromPost, writeJson, EXPIRES_H, MAX_REPLY,
  type RedditReply, type RedditThread, type SubNote,
} from "./reddit.mjs";

/**
 * Virgil, the product's Reddit voice, in plain code so a quiet day costs no runs:
 *  - every half hour in the daytime, read /new in the watched subs and keep threads that match what
 *    someone looking to practise says. Virgil wakes only when there are fresh ones, a few times a day.
 *  - every reply he files waits on the owner: Post / Don't post in Telegram and on the dashboard. Post
 *    checks the reply again (checkReply) and then this posts it from Virgil's account. Without the
 *    account's login yet, the dashboard offers Copy and Open thread, and the owner marks it posted.
 *  - hourly, read back the score of what posted, so Virgil learns what lands.
 * Writes data/reddit/threads.json and wakes.json, and updates replies/<id>.json. Nothing else writes those.
 */
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const WAKES_PER_DAY = Math.max(0, Number(process.env.VIRGIL_WAKES_PER_DAY ?? 3));
const WAKE_GAP = 2 * HOUR;
const KEEP_THREADS = 3 * DAY;
const TOPICS = wordsRe(owner.product.topics);
const dataDir = () => config.dataDir;

interface Threads { items: Record<string, RedditThread>; checkedAt?: number; error?: string }

function localHour(): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date()));
}

/** Read /new in every watched sub; returns the threads not seen before. */
export async function scan(): Promise<RedditThread[]> {
  const db = await readJson<Threads>(dataDir(), "threads.json", { items: {} });
  if (!canRead()) {
    await writeJson(dataDir(), "threads.json", { ...db, checkedAt: Date.now(), error: "Reddit won't answer without an app key, so nothing is being watched yet. Add REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET to .env." });
    return [];
  }
  const terms = termsFromEnv();
  const added: RedditThread[] = [];
  const errors: string[] = [];
  for (const sub of subsFromEnv()) {
    try {
      for (const p of await newPosts(sub)) {
        const t = threadFromPost(p);
        if (!t || db.items[t.id]) continue;
        // Self-promotion boards (SideProject, IndieDev) are about building, so any post there on the product's topics fits.
        const matched = termsIn(`${t.title}\n${t.body}`, terms);
        if (!matched.length && !(/sideproject|indiedev/.test(t.sub) && TOPICS.test(`${t.title} ${t.body}`))) continue;
        db.items[t.id] = { ...t, matched };
        added.push(db.items[t.id]);
      }
    } catch (err) {
      errors.push(`r/${sub}: ${(err as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, 1500)); // public JSON allows few requests a minute
  }
  for (const [id, t] of Object.entries(db.items)) if (Date.now() - t.at > KEEP_THREADS) delete db.items[id];
  await writeJson(dataDir(), "threads.json", { items: db.items, checkedAt: Date.now(), ...(errors.length ? { error: errors.join("; ").slice(0, 400) } : {}) });
  if (errors.length) log.warn(`virgil scan: ${errors.join("; ")}`);
  return added;
}

export function wakePrompt(fresh: RedditThread[]): string {
  const lines = fresh.slice(0, 12).map((t) => `- ${t.id} · r/${t.sub} · ${t.title.slice(0, 120)}`).join("\n");
  return [
    "[Fresh Reddit threads for the product]",
    "Hand this whole job to the **virgil** agent (Agent tool) with this instruction:",
    `"New threads came in where someone may want to get better at ${owner.product.topics.join(" or ")}:\n${lines}\nCall mcp__reddit__history first, then mcp__reddit__leads. Read the ones worth it (thread), check the sub's rules the first time (rules, note_sub). For each where you can genuinely help, file one reply (file_reply). Skip the rest with a reason (skip). Most replies should just help; name the product only where someone is asking for a tool or a way to practise, and then say it's ours. Report phone-sized: what you filed and where, or output NOTHING_TO_SEND if nothing was worth a reply."`,
    "",
    "Then relay Virgil's answer to the owner exactly as he wrote it. If his answer is NOTHING_TO_SEND, or the agent is unavailable, output exactly NOTHING_TO_SEND.",
  ].join("\n");
}

async function scanAndWake(notify: Notify): Promise<void> {
  const fresh = await scan();
  if (!fresh.length || !WAKES_PER_DAY) return;
  const wakes = await readJson<{ at: number[] }>(dataDir(), "wakes.json", { at: [] });
  const recent = wakes.at.filter((t) => Date.now() - t < DAY);
  if (recent.length >= WAKES_PER_DAY || (recent.length && Date.now() - Math.max(...recent) < WAKE_GAP)) return;
  const waiting = (await allReplies(dataDir())).filter((r) => isWaiting(r));
  if (waiting.length >= dailyCap()) return; // he'd only file more for the owner to wade through
  await writeJson(dataDir(), "wakes.json", { at: [...recent, Date.now()] });
  const r = await runTask("virgil", wakePrompt(fresh), "haiku");
  if (r.isError) throw new Error(r.text);
  if (r.text && r.text.trim() !== "NOTHING_TO_SEND") await notify(r.text, r.files, "virgil");
}

/** Scores of what posted in the last week, and whether mods removed it. */
async function refreshScores(): Promise<void> {
  const posted = (await allReplies(dataDir())).filter((r) => r.status === "posted" && r.commentId && Date.now() - (r.postedAt || 0) < 7 * DAY);
  if (!posted.length) return;
  const got = await commentStats(posted.map((r) => r.commentId!));
  for (const r of posted) {
    const s = got[r.commentId!];
    if (s && (s.score !== r.score || s.removed !== Boolean(r.removed))) await saveReply(dataDir(), { ...r, score: s.score, removed: s.removed });
  }
}

export function startVirgil(notify: Notify) {
  const guard = (what: string, fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      log.error(`virgil ${what} failed`, err);
    }
  };
  // Daytime only: a reply at 4am from a "person" reads wrong, and the owner is asleep for the Post tap.
  cron.schedule("7,37 * * * *", guard("scan", async () => { const h = localHour(); if (h >= 8 && h < 23) await scanAndWake(notify); }), { timezone: config.timezone });
  cron.schedule("51 * * * *", guard("scores", refreshScores), { timezone: config.timezone });
  log.info(`virgil: watching ${subsFromEnv().map((s) => `r/${s}`).join(", ")}${!canRead() ? " (no Reddit app key yet: nothing to read until there is)" : canPost() ? "" : " (no Reddit login yet: replies are posted by hand)"}`);
}

// ---------- Post / Don't post ----------

export function describe(r: RedditReply): string {
  const text = r.text.length > 3000 ? `${r.text.slice(0, 3000)}…` : r.text;
  return [
    `Virgil wants to reply in r/${r.sub}${r.mentions ? " (names the product)" : ""}:`,
    `"${r.title.slice(0, 200)}"\n${r.url}`,
    r.why ? `Why: ${r.why}` : "",
    "---",
    text,
  ].filter(Boolean).join("\n\n");
}

const buttons = (id: string) => new InlineKeyboard().text(canPost() ? "Post" : "I posted it", `reddit:post:${id}`).text("Don't post", `reddit:drop:${id}`);
let telegram: Bot["api"] | undefined;
const deciding = new Set<string>();

/**
 * The owner's answer, from Telegram or the dashboard. "post" posts from Virgil's account when it's
 * connected; without the login it means the owner posted it himself and only records that.
 */
export async function decideReply(id: string, action: "post" | "drop", via: "telegram" | "dashboard", reason = ""): Promise<{ ok: boolean; message: string }> {
  const r = await loadReply(dataDir(), id);
  if (!r || deciding.has(id)) return { ok: false, message: r ? "Already being handled." : "That reply is gone." };
  if (!isWaiting(r)) return { ok: false, message: r.status === "new" || r.status === "asked" ? "That reply expired." : `Already ${r.status}.` };
  deciding.add(id);
  const where = via === "dashboard" ? " (from the dashboard)" : "";
  const settle = (line: string) =>
    r.messageId && telegram ? telegram.editMessageText(config.ownerId, r.messageId, `${describe(r)}\n\n${line}`, { link_preview_options: { is_disabled: true } }).catch(() => {}) : undefined;
  try {
    if (action === "drop") {
      await saveReply(dataDir(), { ...r, status: "dropped", reason: reason.replace(/\s+/g, " ").trim().slice(0, 200), decidedAt: Date.now() });
      await settle(`Not posted${where}.`);
      return { ok: true, message: "Not posted. Virgil will see why." };
    }
    const subs = await readJson<Record<string, SubNote>>(dataDir(), "subs.json", {});
    const problems = checkReply(r, await allReplies(dataDir()), { sub: subs[r.sub], posting: true });
    if (problems.length) {
      await settle(`Can't post: ${problems.join(" ")}`);
      return { ok: false, message: `Can't post: ${problems.join(" ")}` };
    }
    if (!canPost()) {
      await saveReply(dataDir(), { ...r, status: "posted", manual: true, postedAt: Date.now(), decidedAt: Date.now() });
      await settle(`Marked as posted by you${where}.`);
      return { ok: true, message: "Marked as posted." };
    }
    await saveReply(dataDir(), { ...r, status: "posting" });
    await settle(`Posting${where}…`);
    try {
      const out = await redditPost(r.threadId, r.text);
      await saveReply(dataDir(), { ...r, status: "posted", postedAt: Date.now(), decidedAt: Date.now(), commentId: out.commentId, permalink: out.permalink, score: 1 });
      log.info(`virgil reply ${r.id} posted in r/${r.sub} via ${via}`);
      await settle(`Posted${where}.${out.permalink ? ` ${out.permalink}` : ""}`);
      return { ok: true, message: "Posted." };
    } catch (err) {
      const message = (err as Error).message;
      await saveReply(dataDir(), { ...r, status: "failed", result: message });
      log.error(`virgil reply ${r.id} failed`, err);
      await settle(`Couldn't post: ${message}`);
      return { ok: false, message: `Couldn't post: ${message}` };
    }
  } finally {
    deciding.delete(id);
  }
}

/** The owner rewording a reply before it posts. The first draft is kept so Virgil learns from the edit. */
export async function editReply(id: string, text: unknown): Promise<{ ok: boolean; message: string }> {
  const r = await loadReply(dataDir(), id);
  if (!r || deciding.has(id)) return { ok: false, message: r ? "It's being posted right now." : "That reply is gone." };
  if (!isWaiting(r)) return { ok: false, message: `Already ${r.status}.` };
  const next = typeof text === "string" ? text.replace(/\r\n/g, "\n").trim() : "";
  if (!next) return { ok: false, message: "It needs some text." };
  if (next.length > MAX_REPLY) return { ok: false, message: `Keep it under ${MAX_REPLY} characters.` };
  if (next === r.text) return { ok: true, message: "No changes." };
  const edited: RedditReply = { ...r, text: next, mentions: mentionsProduct(next), draft: r.draft ?? r.text };
  const subs = await readJson<Record<string, SubNote>>(dataDir(), "subs.json", {});
  const problems = checkReply(edited, await allReplies(dataDir()), { sub: subs[r.sub] });
  if (problems.length) return { ok: false, message: problems.join(" ") };
  await saveReply(dataDir(), edited);
  if (r.messageId && telegram) await telegram.editMessageText(config.ownerId, r.messageId, describe(edited), { reply_markup: buttons(r.id), link_preview_options: { is_disabled: true } }).catch(() => {});
  return { ok: true, message: "Saved." };
}

/** What a chat card shows of a waiting reply. */
export async function waitingReplies() {
  return (await allReplies(dataDir()))
    .filter((r) => isWaiting(r))
    .map((r) => ({ id: r.id, at: r.at, by: r.by, sub: r.sub, title: r.title, url: r.url, text: r.text, why: r.why, mentions: r.mentions, connected: canPost() }));
}

/** Virgil's page: what's waiting, what posted and how it did, and what he's watching. */
export async function virgilBoard() {
  const [replies, threads, subs] = await Promise.all([
    allReplies(dataDir()),
    readJson<Threads>(dataDir(), "threads.json", { items: {} }),
    readJson<Record<string, SubNote>>(dataDir(), "subs.json", {}),
  ]);
  const found = Object.values(threads.items);
  return {
    connected: canPost(),
    canRead: canRead(),
    cap: dailyCap(),
    expiresH: EXPIRES_H,
    product: productUrl(),
    subs: subsFromEnv().map((s) => ({ name: s, promo: subs[s]?.promo ?? "unknown", note: subs[s]?.note ?? "", found: found.filter((t) => t.sub === s).length })),
    checkedAt: threads.checkedAt ?? null,
    scanError: threads.error ?? "",
    found24h: found.filter((t) => Date.now() - t.at < DAY).length,
    stats: stats(replies),
    waiting: replies.filter((r) => isWaiting(r)).map((r) => ({ id: r.id, at: r.at, sub: r.sub, title: r.title, url: r.url, text: r.text, why: r.why, mentions: r.mentions })),
    recent: replies.filter((r) => !isWaiting(r)).slice(-30).reverse().map((r) => ({
      id: r.id, at: r.at, sub: r.sub, title: r.title, url: r.url, text: r.text, mentions: r.mentions,
      status: r.status === "new" || r.status === "asked" ? "expired" : r.status, reason: r.reason ?? "", permalink: r.permalink ?? "", score: r.score ?? null,
      removed: Boolean(r.removed), edited: Boolean(r.draft), manual: Boolean(r.manual), postedAt: r.postedAt ?? null, result: r.result ?? "",
    })),
  };
}

/** Show new replies to the owner in Telegram, expire stale ones, and act on his taps. Call once, after createBot. */
export function startRedditApprovals(bot: Bot) {
  telegram = bot.api;
  bot.callbackQuery(/^reddit:(post|drop):([0-9a-f]{8})$/, async (ctx) => {
    const [, action, id] = ctx.match;
    await ctx.answerCallbackQuery({ text: action === "post" ? (canPost() ? "Posting…" : "Marked.") : "Not posting." });
    const r = await decideReply(id, action as "post" | "drop", "telegram");
    if (!r.ok) await ctx.reply(r.message).catch(() => {});
  });
  let busy = false;
  const tick = async () => {
    if (busy || !config.ownerId) return;
    busy = true;
    try {
      for (const r of await allReplies(dataDir())) {
        if (r.status !== "new" && r.status !== "asked") continue;
        if (!isWaiting(r)) {
          await saveReply(dataDir(), { ...r, status: "expired" });
          if (r.messageId) await bot.api.editMessageText(config.ownerId, r.messageId, `${describe(r)}\n\nExpired, not posted. The thread has moved on.`, { link_preview_options: { is_disabled: true } }).catch(() => {});
          continue;
        }
        if (r.status !== "new") continue;
        const sent = await bot.api.sendMessage(config.ownerId, describe(r), { reply_markup: buttons(r.id), link_preview_options: { is_disabled: true } });
        void pushMessage(describe(r), `reddit-${r.id}`, "/#agents/virgil");
        const now = await loadReply(dataDir(), r.id);
        if (now?.status === "new") await saveReply(dataDir(), { ...now, status: "asked", messageId: sent.message_id });
        else if (now) {
          await saveReply(dataDir(), { ...now, messageId: sent.message_id });
          await bot.api.editMessageText(config.ownerId, sent.message_id, `${describe(now)}\n\nAlready answered on the dashboard.`, { link_preview_options: { is_disabled: true } }).catch(() => {});
        }
      }
    } catch (err) {
      log.error("reddit approvals check failed", err);
    } finally {
      busy = false;
    }
  };
  setInterval(tick, 5000).unref();
}
