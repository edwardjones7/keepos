import { config } from "./config.ts";
import { pushMessage, setCallFallback } from "./push.ts";
import { createBot, sendVaultFile, split } from "./telegram.ts";
import { sendFormatted, sendWithRetry } from "./format.ts";
import { jobAgent, scheduleJobs, type Notify } from "./jobs.ts";
import { log } from "./log.ts";
import cron from "node-cron";
import fs from "node:fs/promises";
import path from "node:path";
import { startMarketWatch } from "./market-watch.ts";
import { recordDailyValue } from "./portfolio.mjs";
import { API_CONSTANTS, InputFile } from "grammy";
import { readSocials, startHeraldTelegram, startPublisher } from "./herald.ts";
import { logProactive, sweepIdleSessions } from "./rook.ts";
import { dashboardUrl, startWeb } from "./web.ts";
import { startHandoffWatcher } from "./live.ts";
import { startFollowups } from "./followups.ts";
import { startJobFollowups } from "./hunt.ts";
import { startOutreachWatch } from "./outreach-watch.ts";
import { backfillAnswers } from "./answers.ts";
import { embedsAsLinks } from "./embeds.ts";
import { startEmailApprovals } from "./email-approval.ts";
import { startRedditApprovals, startVirgil } from "./virgil.ts";
import { startHabits } from "./habits.ts";
import { startTriggers } from "./triggers.ts";
import { publishStats } from "./stats.ts";
import { freshDiscord, startDiscord } from "./discord.ts";
import { startFresh } from "./fresh.ts";
import { freshFeeds, freshPosts } from "./pulse.ts";
import { startDiscordDesk } from "./discord-desk.ts";
import { startShorts } from "./shorts.ts";
import { startBusinessWatch } from "./business-watch.ts";
import { startVoice } from "./voice.ts";
import { queueDepth } from "./queue.ts";
import { localMessageId, recordSent, writeFeedbackNote } from "./feedback.ts";
import { gated, startGate } from "./gate.ts";
import { ensureStandingOrders } from "./standing.ts";
import type { OutFile } from "./outbox.ts";

// Sources whose text is already in the conversation log: proactive chat() turns (follow-ups,
// meeting briefs), the browser handoff live.ts files itself, and the echo of a dashboard answer.
const IN_LOG_ALREADY = new Set(["followup", "calendar-brief", "calendar-debrief", "hunter-handoff", "courier-answer", "herald-post"]);
// Alerts raised in code on an agent's behalf (application follow-ups, market moves, posting news).
const ALERT_AGENT: Record<string, string> = { hunter: "hunter", "market-alert": "argus", herald: "herald", virgil: "virgil" };

async function main() {
  log.info(`Rook starting. Vault: ${config.vaultDir}, TZ: ${config.timezone}, git sync: ${config.gitSync}`);

  if (!config.ownerId) log.warn("TELEGRAM_OWNER_ID is not set. It names the owner's conversation, so set it even with Telegram off.");

  const bot = createBot();
  // Telegram off: the bot never connects, and anything a module sends through it is answered here, locally.
  // Each of those modules also shows the same thing on the dashboard and pings the phone itself.
  if (!config.telegram) {
    log.info("Telegram is off (TELEGRAM_ENABLED=false or no token): everything goes through the dashboard and phone notifications");
    bot.api.config.use(async (_prev, method) => ({ ok: true, result: (method.startsWith("send") ? { message_id: 0, date: 0, chat: { id: config.ownerId, type: "private" } } : true) as any }));
  }

  // Proactive messages go to the owner's private chat (same id as the user id).
  // Each one is logged with its source (src/feedback.ts) so Rook can learn which pings the owner ignores.
  const deliver = async (text: string, files: OutFile[] = [], source = "other") => {
    if (!config.ownerId) return log.warn("no TELEGRAM_OWNER_ID, dropping notification");
    // A live panel token ({{ui:jobs}}) can't be drawn in Telegram or a push, so it goes as a link.
    text = await embedsAsLinks(text);
    if (config.telegram) {
      const ids: number[] = [];
      for (const chunk of split(text)) ids.push((await sendWithRetry(() => sendFormatted((t, o) => bot.api.sendMessage(config.ownerId, t, o), chunk))).message_id);
      await recordSent(source, text, ids);
      for (const f of files) await sendWithRetry(() => sendVaultFile(bot.api, config.ownerId, f));
    } else await recordSent(source, text, [localMessageId()]);
    // Calls ring the phone themselves (push.ts); everything else also goes to phones set to "Everything".
    if (source !== "call") void pushMessage(text, source);
    // And into the dashboard chat, which is the same conversation. Turns that ran through chat() are
    // already in the log, and a few notices are echoes of something filed there, so they'd show twice.
    // An agent's alert goes in that agent's thread: a job says so with `agent:`, code alerts by source.
    if (!IN_LOG_ALREADY.has(source) && !source.startsWith("event:"))
      void (async () => logProactive(text, source, files, ALERT_AGENT[source] ?? (await jobAgent(source))))().catch((err) => log.warn("could not file a proactive message in the chat log", err));
  };
  // Every proactive message goes through the gate (src/gate.ts): repeats dropped, ignored sources
  // rolled up, and nothing ordinary while he's in a meeting or mid-chat.
  const notify: Notify = gated(deliver);
  startGate();
  setCallFallback((text, source) => notify(text, [], source));

  await scheduleJobs(notify);
  startPublisher(
    (text) => notify(text, [], "herald"),
    async (files) => {
      if (config.telegram) for (const f of files) await sendWithRetry(() => bot.api.sendDocument(config.ownerId, new InputFile(f)));
    },
    (text) => notify(text, [], "herald-post"),
  );
  startWeb(notify);
  startHandoffWatcher((text) => notify(text, [], "hunter-handoff"), dashboardUrl());
  startFollowups(notify);
  // Plain code once a day; wakes Hunter only for applications that have gone quiet.
  if (config.jobHunt) startJobFollowups(notify);
  // Hiring signals, outreach replies and bumps: plain code that wakes Hunter only when there's something to act on.
  if (config.jobHunt) startOutreachWatch(notify);
  // Once: seed the answer bank (src/answers.ts) from questions already answered in chat.
  if (config.jobHunt) void backfillAnswers().catch((err) => log.warn("answer bank backfill failed", (err as Error).message));
  startEmailApprovals(bot);
  if (config.virgil) {
    startRedditApprovals(bot);
    startVirgil(notify);
  }
  startHeraldTelegram(bot);
  if (config.discord) startDiscordDesk(bot);
  if (config.content) startShorts(bot);
  if (config.discord) startDiscord();
  startFresh({ posts: freshPosts, accounts: () => Promise.all([readSocials(), freshFeeds()]), ...(config.discord ? { discord: freshDiscord } : {}) });
  // Plain code: habit nudges, the evening sweep and the tick buttons. No model run.
  startHabits(bot);
  void ensureStandingOrders().catch((err) => log.warn("standing orders: couldn't create the note", err));
  startVoice(notify);
  void startTriggers(notify).catch((err) => log.error("triggers failed to start", err));

  // Retire idle conversations and file what they said (see rook.ts). Also runs once at boot,
  // so sessions that went idle while Rook was down still get wrapped up.
  const sweep = () => void sweepIdleSessions().catch((err) => log.error("session sweep failed", err));
  cron.schedule("*/15 * * * *", sweep);
  // Plain code, so it spends no Claude usage. 8 PM because mutual funds post their closing price hours after the market shuts.
  if (config.marketWatch) startMarketWatch(notify);
  if (config.businessSite) startBusinessWatch(notify);
  if (config.snaptrade) {
    cron.schedule("0 20 * * 1-5", () => {
      recordDailyValue(config.dataDir).then(({ date }) => log.info(`saved the portfolio value for ${date}`), (err) => log.warn("portfolio value not saved", (err as Error).message));
    }, { timezone: config.timezone });
  }
  sweep();
  // Plain code, no model run. Early, so the day's heartbeats read yesterday's verdicts.
  cron.schedule("30 6 * * *", () => void writeFeedbackNote().catch((err) => log.warn("feedback note not written", (err as Error).message)), { timezone: config.timezone });
  // Plain code: counts only, no model run. Keeps the public README and the blog post's numbers current.
  if (config.statsRepoDir) {
    const stats = () => void publishStats().catch((err) => log.warn("stats not published", (err as Error).message));
    cron.schedule("15 6 * * *", stats, { timezone: config.timezone });
    stats();
  }

  // What deploy/ship.sh said (a ship's result, written just after this boot or while Rook was down), into the chat.
  const shipNotes = () => void readShipNotes().catch((err) => log.warn("ship notes not read", (err as Error).message));
  cron.schedule("* * * * *", shipNotes);
  shipNotes();

  // Cosmetic (the command menu), so a network blip here must not take the bot down.
  if (config.telegram) await bot.api.setMyCommands([
    { command: "new", description: "Fresh conversation" },
    { command: "talk", description: "Talk straight to a specialist" },
    { command: "habits", description: "Today's habits" },
    { command: "jobs", description: "List scheduled jobs" },
    { command: "run", description: "Run a job now" },
    { command: "status", description: "Health check" },
  ]).catch((err) => log.warn("setMyCommands failed (menu not updated)", err.message));

  // Graceful shutdown: stop taking new messages, but let the run in progress finish and
  // send its reply first. Several agents deploy Rook, and a restart used to silently drop
  // whatever the owner had just asked. systemd allows this via TimeoutStopSec + KillMode=mixed
  // (deploy/rook.service), so the claude child process isn't killed out from under us.
  const DRAIN_MAX_MS = 150_000;
  const stop = async () => {
    log.info(`shutting down${queueDepth() ? `, finishing ${queueDepth()} task(s) first` : ""}`);
    if (config.telegram) await bot.stop().catch(() => {});
    const deadline = Date.now() + DRAIN_MAX_MS;
    while (queueDepth() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
    if (queueDepth() > 0) log.warn(`gave up waiting on ${queueDepth()} task(s)`);
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  // deploy.sh and ship.sh wait for this line to know the new code came up; without it they roll back.
  if (!config.telegram) return log.info("Rook online");
  // message_reaction isn't sent by default; it's how a 👍 or 👎 on a proactive message reaches src/feedback.ts.
  await bot.start({ allowed_updates: [...API_CONSTANTS.DEFAULT_UPDATE_TYPES, "message_reaction"], onStart: (me) => log.info(`Telegram bot @${me.username} online`) });
}

/** deploy/ship.sh's messages, one per line, filed in Rook's chat. The phone already got them as notifications. */
async function readShipNotes() {
  const file = path.join(config.dataDir, "ship-notes.txt");
  const text = await fs.readFile(file, "utf8").catch(() => "");
  if (!text.trim()) return;
  await fs.rm(file, { force: true });
  for (const line of text.split("\n").filter(Boolean)) await logProactive(JSON.parse(line) as string, "ship", [], undefined);
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
