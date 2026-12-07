import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { Bot, InputFile, type Api, type Context } from "grammy";
import { sendFormatted, sendWithRetry } from "./format.ts";
import { config } from "./config.ts";
import { agentKey, chat, logInstantReply, ownerKey, pendingWrapUps, resetSession, stopChat, talkingTo, talkTo } from "./rook.ts";
import { StoppedError } from "./claude.ts";
import { directAgents } from "./agents.ts";
import { loadJobs, pendingJobRetries, runJob } from "./jobs.ts";
import { queueDepth } from "./queue.ts";
import { log } from "./log.ts";
import { usageSummary } from "./usage.ts";
import { dashboardUrl } from "./web.ts";
import { LimitError, formatReset } from "./limits.ts";
import { checkPin, devEnabled, devRequest, devStatus, discard, ship } from "./dev.ts";
import { applyBrief, applyIntent, approve } from "./hunt.ts";
import { ANSWER_TAKEN, answerQuestion } from "./live.ts";
import { embedsAsLinks } from "./embeds.ts";
import { voiceFor } from "./call.ts";
import { approveAndPostNow, makeCard, revokeCard, setPaused } from "./herald.ts";
import { pdfPreview, vaultAbs, type OutFile } from "./outbox.ts";
import { fileExt, imagePrompt, MAX_PDF_BYTES, saveInboxImage } from "./inbox.ts";
import { recordReaction, recordReply } from "./feedback.ts";
import { habitsCommand, tryPage, tryTakeaway } from "./habits.ts";

const sh = promisify(exec);
const MAX_LEN = 4000; // Telegram's limit is 4096
const ALBUM_WAIT_MS = 1500;
const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 200 * 1024; // goes straight into the prompt, so keep it well short of the context window
// What Claude's Read tool can show the model. It goes by the extension, so the saved name must have the right one.
const IMAGE_EXT: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

interface ImageBatch {
  paths: string[];
  caption: string;
  timer?: NodeJS.Timeout;
}

export function createBot() {
  // With Telegram off there may be no token; the bot is still built, its calls answered locally (index.ts).
  const bot = new Bot(config.telegramToken || "0:telegram-off");

  // Security gate: Rook can edit the vault and read Gmail, so it answers exactly one person.
  bot.use(async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!config.ownerId) {
      await ctx.reply(`Setup mode. Your Telegram user id is ${uid}.\nPut TELEGRAM_OWNER_ID=${uid} in .env and restart Rook.`);
      return;
    }
    if (uid !== config.ownerId) {
      log.warn(`ignored message from non-owner ${uid}`);
      return;
    }
    await next();
  });

  // Feedback on proactive messages (src/feedback.ts): a reply to one, or a reaction on one. Plain bookkeeping,
  // awaited before the message is handled so a reply is on file before chat() logs a "followed".
  bot.use(async (ctx, next) => {
    const repliedTo = ctx.message?.reply_to_message?.message_id;
    if (repliedTo) await recordReply(repliedTo);
    await next();
  });
  bot.on("message_reaction", async (ctx) => {
    const emojis = ctx.messageReaction.new_reaction.flatMap((r) => (r.type === "emoji" ? [r.emoji] : []));
    await recordReaction(ctx.messageReaction.message_id, emojis);
  });

  bot.command("start", (ctx) => ctx.reply("Rook is online. Talk to me, send a voice note, a screenshot or a PDF, or /help."));

  bot.command("help", (ctx) =>
    ctx.reply(
      [
        "Just talk. Everything durable gets filed in the vault.",
        "",
        "/stop  stop what Rook is doing (and anything you sent after it)",
        "/new  start a fresh conversation (memory stays in the vault)",
        "/talk <name>  talk straight to a specialist, /talk rook to go back",
        "/habits  today's habits, with buttons to tick them off",
        "/jobs  list scheduled jobs",
        "/run <job>  run a job now",
        "/apply <id>  let Hunter submit that job application (or just say \"apply to <company>\")",
        "/make <id>  have Herald make that idea, all the way to review",
        "/post <id>  post a card now (approves it if it's waiting on you)",
        "/revoke <id>  pull an approved post back",
        "/pause, /resume  stop or restart all posting",
        "/status  health check",
        "",
        "/dev <pin> <change>  have Rook change its own code (not live yet)",
        "/ship <pin>  make it live (auto rollback if it breaks)",
        "/discard  drop unshipped changes",
      ].join("\n"),
    ),
  );

  bot.command("new", async (ctx) => {
    await ctx.reply("Fresh session. The vault still remembers everything.");
    // Not awaited: the wrap-up runs in the queue ahead of your next message,
    // and its one-line report arrives whenever it finishes.
    void resetSession(agentKey(key(ctx), (await talkingTo(key(ctx)))?.id))
      .then((report) => (report ? send(ctx, `🗂 From the last conversation: ${report}`) : undefined))
      .catch((err) => log.error("wrap-up after /new failed", err));
  });

  // Stops the thread you're in now. A run started on the dashboard counts: it's the same conversation.
  bot.command("stop", async (ctx) => {
    const who = await talkingTo(key(ctx));
    // Rook's own thread too: some messages go to Rook even mid-/talk (see handle).
    const n = stopChat(key(ctx)) + (who ? stopChat(key(ctx), who.id) : 0);
    await ctx.reply(n ? `Stopped${n > 1 ? ` (and ${n - 1} waiting after it)` : ""}. Anything already written to the vault stays.` : "Nothing running to stop.");
  });

  // Sticks until changed, so a back-and-forth with a specialist doesn't need the name on every message.
  bot.command("talk", async (ctx) => {
    const want = ctx.match.trim().replace(/^@/, "").toLowerCase();
    const team = await directAgents();
    const names = ["Rook", ...team.map((a) => a.name)].join(", ");
    if (!want) return ctx.reply(`You're talking to ${(await talkingTo(key(ctx)))?.name ?? "Rook"}. Switch with /talk <name>: ${names}.`);
    if (want === "rook") {
      await talkTo(key(ctx));
      return ctx.reply("Back to Rook.");
    }
    const who = team.find((a) => a.id === want);
    if (!who) return ctx.reply(`No active agent called "${want}". You can talk to ${names}.`);
    await talkTo(key(ctx), who.id);
    await ctx.reply(`You're talking to ${who.name} now. /talk rook goes back to Rook.`);
  });

  bot.command("status", async (ctx) =>
    ctx.reply(
      [
        `Online. Vault: ${config.vaultDir}`,
        ...(dashboardUrl() ? [`Dashboard: ${dashboardUrl()}`] : []),
        `Queue: ${queueDepth()} pending · Model: ${config.chatModel} · Uptime: ${Math.round(process.uptime() / 60)} min`,
        ...(pendingJobRetries().length ? [`Waiting on limit reset: ${pendingJobRetries().join(", ")}`] : []),
        ...((await pendingWrapUps()) ? [`Conversations waiting to be filed: ${await pendingWrapUps()}`] : []),
        "",
        await usageSummary(),
      ].join("\n"),
    ),
  );

  // Plain code, no run: where today's habits stand, with a button for each one still open.
  bot.command("habits", (ctx) => habitsCommand(ctx));

  bot.command("jobs", async (ctx) => {
    const jobs = await loadJobs();
    await ctx.reply(jobs.map((j) => `${j.enabled ? "✅" : "⏸"} ${j.name}  (${j.schedule})`).join("\n") || "No jobs.");
  });

  bot.command("run", async (ctx) => {
    const name = ctx.match.trim();
    const job = (await loadJobs()).find((j) => j.name === name);
    if (!job) return ctx.reply(`No job named "${name}". Try /jobs.`);
    await ctx.reply(`Running ${name}...`);
    void runJob(job, async (t, files) => {
      await send(ctx, t);
      await sendFiles(ctx, files);
    }).catch((err) => log.error(`/run ${name} failed`, err));
  });

  // The owner's go-ahead for one job application (Hunter, see src/hunt.ts). It's recorded here,
  // outside the model, and then handed to Rook as a normal message so progress shows live.
  // Plain words work too ("apply to Acme"): see the message:text handler.
  bot.command("apply", async (ctx) => {
    if (!(await tryApply(ctx, ctx.message?.text ?? `/apply ${ctx.match}`))) await ctx.reply("Usage: /apply <id>, with the id from Hunter's message.");
  });

  // Herald's posting controls. Handled here, outside the model, like /apply: see src/herald.ts.
  const cardId = (ctx: Context) => String(ctx.match ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
  bot.command("post", async (ctx) => {
    const id = cardId(ctx);
    if (!config.content) return ctx.reply("Herald is off (CONTENT=true turns it on).");
    if (!/^[0-9a-f]{6}$/.test(id)) return ctx.reply("Usage: /post <id>, with the card's 6-character id.");
    const reply = await approveAndPostNow(id, "Telegram").catch((err) => `Couldn't post: ${err.message}`);
    await ctx.reply(reply);
  });
  bot.command("make", async (ctx) => {
    const id = cardId(ctx);
    if (!/^[0-9a-f]{6}$/.test(id)) return ctx.reply("Usage: /make <id>, with the idea card's 6-character id.");
    await ctx.reply(await makeCard(id, "Telegram").then((c) => `Herald is making "${c.title ?? id}" now. It lands in review when it's done.`, (err) => `Couldn't start it: ${err.message}`));
  });
  bot.command("revoke", async (ctx) => {
    const id = cardId(ctx);
    if (!/^[0-9a-f]{6}$/.test(id)) return ctx.reply("Usage: /revoke <id>, with the card's 6-character id.");
    await ctx.reply(await revokeCard(id).then((c) => `"${c.title ?? id}" is back in review and won't post.`, (err) => `Couldn't revoke: ${err.message}`));
  });
  bot.command("pause", async (ctx) => {
    await setPaused(true);
    await ctx.reply("Posting paused. Nothing goes out until you send /resume.");
  });
  bot.command("resume", async (ctx) => {
    await setPaused(false);
    await ctx.reply("Posting resumed. Anything that missed its slot while paused waits for you.");
  });

  // Dev mode: Rook edits its own code (see src/dev.ts). PIN-gated on top of the owner check.
  bot.command("dev", async (ctx) => {
    if (!devEnabled()) return ctx.reply(await devStatus());
    const request = checkPin(ctx.match);
    if (request === null) return ctx.reply("Wrong or missing PIN. Usage: /dev <pin> <what to change>");
    if (!request) return ctx.reply(await devStatus());
    void handleDev(ctx, request);
  });

  bot.command("ship", async (ctx) => {
    if (checkPin(ctx.match) === null) return ctx.reply("Wrong or missing PIN. Usage: /ship <pin>");
    await ctx.reply("Checking and shipping…");
    void ship()
      .then((msg) => send(ctx, msg))
      .catch((err) => ctx.reply(`⚠️ Ship failed before restarting, nothing changed live: ${(err as Error).message}`));
  });

  bot.command("discard", async (ctx) => ctx.reply(await discard()));

  // Not awaited: grammy handles updates one at a time, so awaiting a long run would
  // block /status and /new until it finished. The run queue already keeps order.
  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    // Courier waiting on an answer for a form takes this message as it (src/live.ts), before Rook does.
    if (!text.startsWith("/") && (await answerQuestion(text, "telegram").catch(() => false))) return void (await ctx.reply(ANSWER_TAKEN));
    // Reading, in plain code: a reply to "Finished X" is its takeaway, and "page 142" is a page.
    if (await tryTakeaway(ctx, text).catch(() => false)) return;
    if (await tryPage(ctx, text).catch(() => false)) return;
    if (!(await tryApply(ctx, text))) void handle(ctx, text);
  });

  bot.on(["message:voice", "message:audio"], async (ctx) => {
    if (!config.transcribeCmd) {
      return ctx.reply("Voice notes need TRANSCRIBE_CMD set up (see README). For now, use the mic button on the iPhone keyboard. It works the same.");
    }
    const file = await ctx.getFile();
    const url = `https://api.telegram.org/file/bot${config.telegramToken}/${file.file_path}`;
    const tmp = path.join(os.tmpdir(), `rook-${Date.now()}${path.extname(file.file_path ?? ".ogg")}`);
    try {
      // A quick ack instead of echoing the transcript: the owner wants to talk, not proofread.
      await ctx.reply("Got it 🎧");
      await fs.writeFile(tmp, await download(url));
      const { stdout } = await sh(config.transcribeCmd.replaceAll("{input}", tmp), { timeout: 5 * 60_000 });
      const transcript = stdout.trim();
      if (!transcript) return ctx.reply("Couldn't make out that voice note.");
      log.info(`voice note: "${transcript.slice(0, 80)}"`);
      void handle(ctx, `[Voice note, transcribed]\n${transcript}`, { spoken: true });
    } catch (err) {
      log.error("transcription failed", err);
      await ctx.reply(`Transcription failed: ${(err as Error).message}`);
    } finally {
      fs.rm(tmp, { force: true }).catch(() => {});
    }
  });

  // Telegram delivers an album as one update per image with a shared media_group_id. Hold them
  // briefly so an album is one run, not one per image. The timer restarts after each download
  // because grammy won't hand us the next image until this handler returns.
  const batches = new Map<string, ImageBatch>();
  bot.on(["message:photo", "message:document"], async (ctx) => {
    const { document: doc, media_group_id: album, message_id: id, caption } = ctx.message;
    if (doc && isCsv(doc)) return receiveCsv(ctx, doc, caption);
    if (doc && isText(doc)) return receiveText(ctx, doc, caption);
    // Telegram re-encodes photos as JPEG. Any other file keeps its own extension, and the prompt tells Rook how to open it.
    const ext = doc ? (isPdf(doc) ? ".pdf" : (IMAGE_EXT[doc.mime_type ?? ""] ?? fileExt(doc.file_name ?? ""))) : ".jpg";
    if ((doc?.file_size ?? 0) > MAX_PDF_BYTES) return ctx.reply(`${doc?.file_name ?? "That file"} is over the 20 MB Telegram lets me download.`);

    const batchId = album ?? String(id);
    const batch = batches.get(batchId) ?? { paths: [], caption: "" };
    batches.set(batchId, batch);
    clearTimeout(batch.timer);
    batch.caption ||= caption ?? "";
    try {
      batch.paths.push(await saveImage(ctx, ext, doc?.file_name));
    } catch (err) {
      log.error("file download failed", err);
      await ctx.reply(`Couldn't download that file: ${(err as Error).message}`);
    } finally {
      batch.timer = setTimeout(() => {
        batches.delete(batchId);
        if (batch.paths.length) void handle(ctx, imagePrompt(batch.paths, batch.caption));
      }, album ? ALBUM_WAIT_MS : 0);
    }
  });

  bot.catch((err) => log.error("bot error", err.error));
  return bot;
}

const isCsv = (doc: { file_name?: string; mime_type?: string }) => doc.mime_type === "text/csv" || /.csv$/i.test(doc.file_name ?? "");
const isText = (doc: { file_name?: string; mime_type?: string }) => doc.mime_type === "text/plain" || /\.(txt|md)$/i.test(doc.file_name ?? "");
const isPdf = (doc: { file_name?: string; mime_type?: string }) => doc.mime_type === "application/pdf" || /\.pdf$/i.test(doc.file_name ?? "");

/**
 * A brokerage positions export for Argus. Kept out of the vault and out of the prompt: the raw file
 * has full account numbers, and the portfolio import tool deletes it once it's parsed.
 */
async function receiveCsv(ctx: Context, doc: { file_size?: number }, caption?: string) {
  if (!config.portfolio) return ctx.reply("I can't read CSVs yet. Portfolio tools are off (PORTFOLIO=true turns them on).");
  if ((doc.file_size ?? 0) > MAX_CSV_BYTES) return ctx.reply("That CSV is too big for a positions export.");
  try {
    const dir = path.join(config.dataDir, "portfolio", "inbox");
    await fs.mkdir(dir, { recursive: true });
    const file = await ctx.getFile();
    const out = path.join(dir, `${Date.now()}-${ctx.msg!.message_id}.csv`);
    await fs.writeFile(out, await download(`https://api.telegram.org/file/bot${config.telegramToken}/${file.file_path}`), { mode: 0o600 });
  } catch (err) {
    log.error("csv download failed", err);
    return ctx.reply(`Couldn't download that file: ${(err as Error).message}`);
  }
  const note = "[the owner sent a CSV, saved for the portfolio tools. Hand this to the argus agent: run import, then give him the headline numbers and anything that stands out. If import says it isn't a positions export, pass on what it says.]";
  void handle(ctx, caption ? `${caption}

${note}` : note, { rook: true });
}

/**
 * Telegram turns a message that's too long to send into a message.txt attachment, so a text file is
 * usually just the owner talking. Pass it through as the message itself rather than a file to go read.
 */
async function receiveText(ctx: Context, doc: { file_name?: string; file_size?: number }, caption?: string) {
  if ((doc.file_size ?? 0) > MAX_TEXT_BYTES) return ctx.reply("That text file is too big to read in one go (200 KB max).");
  let body: string;
  try {
    const file = await ctx.getFile();
    body = (await download(`https://api.telegram.org/file/bot${config.telegramToken}/${file.file_path}`)).toString("utf8").replace(/^\uFEFF/, "").trim();
  } catch (err) {
    log.error("text file download failed", err);
    return ctx.reply(`Couldn't download that file: ${(err as Error).message}`);
  }
  if (!body) return ctx.reply(`${doc.file_name ?? "That file"} is empty.`);
  const name = doc.file_name ?? "message.txt";
  void handle(ctx, caption ? `${caption}\n\n[Attached ${name}]\n${body}` : name === "message.txt" ? body : `[Attached ${name}]\n${body}`);
}

/** Telegram's file server occasionally resets the connection; one blip shouldn't lose a voice note or image. */
async function download(url: string, attempts = 3): Promise<Buffer> {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (i >= attempts) throw err;
      log.warn(`telegram file download failed (attempt ${i}), retrying`, (err as Error).message);
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

async function saveImage(ctx: Context, ext: string, title?: string): Promise<string> {
  const file = await ctx.getFile();
  return saveInboxImage(await download(`https://api.telegram.org/file/bot${config.telegramToken}/${file.file_path}`), ext, title);
}

// Only the owner gets this far, so every chat with the bot is his one conversation, the same one the dashboard shows.
function key(_ctx: Context) {
  return ownerKey();
}

/**
 * spoken: it was a voice note, so answer in the voice channel and with a voice note too.
 * rook: goes to Rook even during a /talk, because the text tells Rook who to hand it to.
 */
/**
 * If the message is the owner's go-ahead for a job application, record it (outside the model) and
 * start it, or answer a "which one?" without spending a run. False means it's a normal message.
 */
async function tryApply(ctx: Context, text: string): Promise<boolean> {
  const intent = await applyIntent(text).catch((err) => (log.warn("apply intent failed", err), null));
  if (!intent) return false;
  if ("reply" in intent) {
    await ctx.reply(intent.reply);
    void logInstantReply(key(ctx), "telegram", text, intent.reply, (await talkingTo(key(ctx)))?.id).catch((err) => log.warn("could not log the apply reply", err));
    return true;
  }
  await approve(intent.go);
  const who = await talkingTo(key(ctx));
  const direct = who?.id === "hunter";
  // Workday alone is an account, an email check and five to seven pages: more than one normal run's time.
  void handle(ctx, applyBrief(intent.go, intent.posting, direct), { rook: !direct, timeoutMs: config.applyTimeoutMs });
  return true;
}

async function handle(ctx: Context, text: string, { spoken = false, rook = false, timeoutMs }: { spoken?: boolean; rook?: boolean; timeoutMs?: number } = {}) {
  // Keep the "typing..." indicator alive while Rook works (it expires after ~5s).
  const typing = setInterval(() => ctx.replyWithChatAction("typing").catch(() => {}), 4500);
  void ctx.replyWithChatAction("typing").catch(() => {});
  const progress = liveStatus(ctx);
  if (queueDepth() > 0) progress.update("waiting for another task to finish");
  try {
    const who = rook ? undefined : await talkingTo(key(ctx));
    // Only an application sets timeoutMs, and it drives the one shared browser, so it runs alone.
    const r = await chat(key(ctx), text, spoken ? "voice" : "telegram", progress.update, who?.id, { timeoutMs, exclusive: timeoutMs !== undefined });
    await progress.done();
    let out = r.text || "(no reply)";
    if (r.isError) out = `⚠️ ${out}`;
    // Voice in, voice out. Text only when speech isn't available or fails, so nothing is lost.
    if (!(spoken && !r.isError && (await sendVoice(ctx, out, who?.id)))) await send(ctx, out);
    await sendFiles(ctx, r.files);
  } catch (err) {
    await progress.done();
    if (err instanceof StoppedError) return; // /stop already said so
    if (err instanceof LimitError) {
      log.warn("chat refused: usage limit", err.message);
      await ctx.reply(
        (err.resetsAt ? `⏸ Usage limit hit. It resets ${formatReset(err.resetsAt)}.\n` : `⏸ ${err.message}\n`) +
          `Your message wasn't processed, so send it again after that.` +
          (config.limitFallbackModel ? "" : `\n(Tip: set LIMIT_FALLBACK_MODEL=haiku to keep a lighter Rook available.)`),
      );
      return;
    }
    log.error("chat failed", err);
    await ctx.reply(`⚠️ Something broke: ${(err as Error).message}`);
  } finally {
    clearInterval(typing);
  }
}

async function handleDev(ctx: Context, request: string) {
  const progress = liveStatus(ctx);
  progress.update(queueDepth() > 0 ? "waiting for another task to finish" : "opening my own code");
  try {
    const r = await devRequest(request, progress.update);
    await progress.done();
    const lines = [r.text || "(no reply)", ""];
    if (r.ahead) {
      lines.push(`Unshipped (${r.ahead} commit${r.ahead > 1 ? "s" : ""}):`, r.diffStat || "(no file changes)");
      lines.push(r.typecheckOk ? "Typecheck: ✅" : `Typecheck: ❌\n${r.typecheckOutput}`);
      lines.push("", r.typecheckOk ? "/ship <pin> to go live · /dev <pin> … to keep going · /discard" : "/dev <pin> fix the typecheck · /discard");
    } else {
      lines.push("No code changes yet.");
    }
    await send(ctx, lines.join("\n"));
  } catch (err) {
    await progress.done();
    log.error("dev request failed", err);
    await ctx.reply(`⚠️ Dev run failed, nothing changed live: ${(err as Error).message}`);
  }
}

/**
 * A single status message that shows what Rook is doing ("reading Projects/X.md").
 * Created lazily on the first step, so quick replies never flash one; edits are
 * throttled to stay inside Telegram's rate limits; deleted when the reply lands.
 */
function liveStatus(ctx: Context) {
  const EDIT_EVERY_MS = 2500;
  const steps: string[] = [];
  let msgId: number | undefined;
  let shown = "";
  let lastEdit = 0;
  let timer: NodeJS.Timeout | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  let finished = false;

  const render = () =>
    [`⏳ Working${steps.length > 4 ? ` (${steps.length} steps)` : ""}…`, ...steps.slice(-4).map((s) => `• ${s}`)].join("\n");

  const flush = () => {
    timer = undefined;
    chain = chain.then(async () => {
      if (finished) return;
      const body = render();
      if (body === shown) return;
      lastEdit = Date.now();
      shown = body;
      if (msgId === undefined) msgId = (await ctx.reply(body)).message_id;
      else await ctx.api.editMessageText(ctx.chat!.id, msgId, body);
    }).catch(() => {});
  };

  return {
    update: (step: string) => {
      if (finished || steps.at(-1) === step) return;
      steps.push(step);
      if (timer) return;
      timer = setTimeout(flush, Math.max(0, EDIT_EVERY_MS - (Date.now() - lastEdit)));
    },
    done: async () => {
      finished = true;
      if (timer) clearTimeout(timer);
      await chain;
      if (msgId !== undefined) await ctx.api.deleteMessage(ctx.chat!.id, msgId).catch(() => {});
    },
  };
}

/** Rook's reply as a Telegram voice message via SPEAK_CMD (local Kokoro/Piper). Returns false if it couldn't, so the caller sends text. */
async function sendVoice(ctx: Context, text: string, agent?: string): Promise<boolean> {
  if (!config.speakCmd) return false;
  const voice = await voiceFor(agent);
  const out = path.join(os.tmpdir(), `rook-say-${Date.now()}.ogg`);
  try {
    void ctx.replyWithChatAction("record_voice").catch(() => {});
    await new Promise<void>((resolve, reject) => {
      // KOKORO_VOICE picks who is speaking for speak_kokoro.py; Piper's speak.sh ignores it.
      const child = exec(config.speakCmd.replaceAll("{output}", out), { timeout: 2 * 60_000, env: { ...process.env, KOKORO_VOICE: voice } }, (err) => (err ? reject(err) : resolve()));
      child.stdin?.end(text.replace(/[*_`#>]/g, ""));
    });
    await ctx.replyWithVoice(new InputFile(out));
    return true;
  } catch (err) {
    log.warn("voice reply failed, sending text instead", (err as Error).message);
    return false;
  } finally {
    fs.rm(out, { force: true }).catch(() => {});
  }
}

async function send(ctx: Context, text: string) {
  text = await embedsAsLinks(text);
  for (const chunk of split(text)) await sendWithRetry(() => sendFormatted((t, o) => ctx.reply(t, o), chunk));
}

const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // Telegram's limit for sendPhoto; bigger goes as a document

/** One vault file into a chat. A PDF goes as a picture of page one plus the real file, so it reads without opening. */
export async function sendVaultFile(api: Api, chatId: number, f: OutFile): Promise<void> {
  const abs = vaultAbs(f.path);
  const caption = f.caption ? { caption: f.caption } : {};
  if (/\.(png|jpe?g|webp)$/i.test(f.path) && (await fs.stat(abs)).size <= MAX_PHOTO_BYTES) {
    await api.sendPhoto(chatId, new InputFile(abs, f.name), caption);
    return;
  }
  if (/\.pdf$/i.test(f.path)) {
    const preview = await pdfPreview(abs);
    // The preview is a nicety: the document below still has to go out if it fails.
    if (preview) await api.sendPhoto(chatId, new InputFile(preview, "preview.png")).catch((err) => log.warn("pdf preview failed to send", err));
  }
  await api.sendDocument(chatId, new InputFile(abs, f.name), caption);
}

async function sendFiles(ctx: Context, files: OutFile[] = []) {
  for (const f of files) {
    try {
      await sendVaultFile(ctx.api, ctx.chat!.id, f);
    } catch (err) {
      log.error(`could not send ${f.path}`, err);
      await ctx.reply(`⚠️ Couldn't send ${f.name}: ${(err as Error).message}`);
    }
  }
}

export function split(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > MAX_LEN) {
    let cut = rest.lastIndexOf("\n", MAX_LEN);
    if (cut < MAX_LEN / 2) cut = MAX_LEN;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
