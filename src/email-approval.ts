import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { InlineKeyboard, type Bot } from "grammy";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { pushMessage } from "./push.ts";
import { smtpSend } from "./smtp.ts";
import { logEvent } from "./job-events.mjs";

/**
 * Email from the owner's Gmail goes out only when he taps Send. Rook can't call Gmail's send_email
 * (claude.ts denies it): request_email_send in rook-mcp.mjs files the email here instead, and
 * this shows it to the owner in Telegram with Send / Don't send. A rule in the prompt wouldn't be
 * enough, because Rook reads mail and web pages that could try to talk it out of the rule.
 *
 * One file per request. rook-mcp only ever creates files and this only ever updates them, so
 * neither can overwrite the other's write.
 */
export interface EmailRequest {
  id: string;
  at: number;
  status: "new" | "asked" | "sending" | "sent" | "dropped" | "failed" | "expired";
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  threadId?: string;
  inReplyTo?: string;
  attachments?: string[];
  messageId?: number;
  result?: string;
  /** "jobs": from the Gmail the owner applies to jobs from, over SMTP (Hunter's outreach), so replies land where Hunter reads. Otherwise his main Gmail. */
  from?: "jobs";
  /** What the owner reads before deciding: the company, the job, the person (Hunter's outreach). */
  brief?: string;
  /** Which agent wrote it, for the heading the owner sees. */
  by?: string;
  sentAt?: number;
  /** Set when the owner changed it before sending: what the agent first wrote, kept so it can learn from his edits. */
  draft?: { subject: string; body: string };
  editedAt?: number;
  decidedAt?: number;
  /** The Message-ID it went out with, so a bump can thread under it. */
  sentMessageId?: string;
}

const EXPIRES_MS = 24 * 3600_000; // An approval a day later is probably for an email that's no longer right.
const MAX_BODY_SHOWN = 3000; // Telegram caps a message at 4096 characters, and the headers need room too.
const dir = () => path.join(config.dataDir, "email-requests");
const fileOf = (id: string) => path.join(dir(), `${id}.json`);

async function load(id: string): Promise<EmailRequest | undefined> {
  if (!/^[\w-]+$/.test(id)) return undefined;
  return JSON.parse(await fs.readFile(fileOf(id), "utf8").catch(() => "null")) ?? undefined;
}

async function save(r: EmailRequest) {
  const tmp = `${fileOf(r.id)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(r, null, 2));
  await fs.rename(tmp, fileOf(r.id));
}

async function pending(): Promise<EmailRequest[]> {
  const names = (await fs.readdir(dir()).catch(() => [] as string[])).filter((n) => n.endsWith(".json"));
  const all = await Promise.all(names.map((n) => load(n.slice(0, -5))));
  return all.filter((r): r is EmailRequest => Boolean(r) && (r!.status === "new" || r!.status === "asked"));
}

export function describe(r: EmailRequest): string {
  const body = r.body.length > MAX_BODY_SHOWN ? `${r.body.slice(0, MAX_BODY_SHOWN)}\n… (${r.body.length - MAX_BODY_SHOWN} more characters)` : r.body;
  const head = [
    `To: ${r.to.join(", ")}`,
    r.cc?.length ? `Cc: ${r.cc.join(", ")}` : "",
    r.bcc?.length ? `Bcc: ${r.bcc.join(", ")}` : "",
    `Subject: ${r.subject}`,
    r.attachments?.length ? `Attached: ${r.attachments.map((a) => path.basename(a)).join(", ")}` : "",
    r.threadId || r.inReplyTo ? "As a reply in the existing thread." : "",
  ].filter(Boolean);
  const brief = r.brief ? `${r.brief.slice(0, 900)}\n\n---` : "";
  return [brief, `${r.by || "Rook"} wants to send this from ${fromLabel(r)}:`, head.join("\n"), body].filter(Boolean).join("\n\n");
}

const jobAddress = () => process.env.JOB_MAIL_USER || "";
const fromLabel = (r: EmailRequest) => (r.from === "jobs" ? `your job Gmail (${jobAddress()})` : "your Gmail");

const buttons = (id: string) => new InlineKeyboard().text("Send", `email:send:${id}`).text("Don't send", `email:drop:${id}`);

/**
 * Sends through the same Gmail MCP server Rook uses (from MCP_CONFIG), so it uses the same login.
 * Spawned only for this one call.
 */
async function gmailSend(r: EmailRequest): Promise<{ text: string; messageId?: string }> {
  if (r.from === "jobs") {
    const user = jobAddress();
    const pass = (process.env.JOB_MAIL_PASS || "").replace(/\s+/g, "");
    if (!user || !pass) throw new Error("The job Gmail isn't set up (JOB_MAIL_USER / JOB_MAIL_PASS).");
    const { messageId } = await smtpSend({
      host: process.env.JOB_SMTP_HOST || "smtp.gmail.com", port: Number(process.env.JOB_SMTP_PORT || 465), user, pass,
      to: r.to, cc: r.cc, bcc: r.bcc, subject: r.subject, body: r.body, inReplyTo: r.inReplyTo,
    });
    return { text: `Sent from ${user}.`, messageId };
  }
  return { text: await mainGmailSend(r) };
}

async function mainGmailSend(r: EmailRequest): Promise<string> {
  if (!config.mcpConfig) throw new Error("MCP_CONFIG isn't set, so there's no Gmail server to send through.");
  const server = JSON.parse(await fs.readFile(config.mcpConfig, "utf8")).mcpServers?.gmail;
  if (!server?.command) throw new Error(`There's no "gmail" server in ${path.basename(config.mcpConfig)}.`);
  const args = {
    to: r.to, subject: r.subject, body: r.body,
    ...(r.cc?.length ? { cc: r.cc } : {}), ...(r.bcc?.length ? { bcc: r.bcc } : {}),
    ...(r.threadId ? { threadId: r.threadId } : {}), ...(r.inReplyTo ? { inReplyTo: r.inReplyTo } : {}),
    ...(r.attachments?.length ? { attachments: r.attachments } : {}),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args ?? [], {
      env: { ...process.env, ...(server.env ?? {}) },
      stdio: ["pipe", "pipe", "ignore"],
      // npx is a .cmd on Windows and needs a shell; an .exe doesn't, and a shell would split a path like "C:\Program Files\...".
      shell: process.platform === "win32" && !/\.exe$/i.test(server.command),
    });
    const done = (err: Error | null, text = "") => {
      clearTimeout(timer);
      child.kill();
      err ? reject(err) : resolve(text);
    };
    // npx may have to fetch the package first.
    const timer = setTimeout(() => done(new Error("Gmail didn't answer within 90 seconds. It may or may not have sent; check Sent before retrying.")), 90_000);
    const write = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          write({ method: "notifications/initialized" });
          write({ id: 2, method: "tools/call", params: { name: "send_email", arguments: args } });
        } else if (msg.id === 2) {
          const text = (msg.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("\n").trim();
          if (msg.error || msg.result?.isError) done(new Error(msg.error?.message || text || "Gmail refused the email."));
          else done(null, text);
        }
      }
    });
    child.on("error", (err) => done(err));
    child.on("exit", (code) => done(new Error(`The Gmail server exited (code ${code}) before answering.`)));
    write({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "rook", version: "1.0.0" } } });
  });
}

/** What the dashboard shows of a waiting email: everything Telegram shows, with attachments by name only. */
export interface EmailApproval {
  id: string;
  at: number;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  attachments: string[];
  reply: boolean;
  from: string; // the address it goes out from, or "" for his main Gmail
  by: string; // the agent that wrote it
  brief: string; // company, job, person: what he reads before Send ("" for Rook's own emails)
}

export async function waitingEmails(): Promise<EmailApproval[]> {
  return (await pending())
    .filter((r) => Date.now() - r.at <= EXPIRES_MS)
    .sort((a, b) => a.at - b.at)
    .map((r) => ({
      id: r.id, at: r.at, to: r.to, cc: r.cc ?? [], bcc: r.bcc ?? [], subject: r.subject, body: r.body,
      attachments: (r.attachments ?? []).map((a) => path.basename(a)), reply: Boolean(r.threadId || r.inReplyTo),
      from: r.from === "jobs" ? jobAddress() : "", by: r.by || "Rook", brief: r.brief ?? "",
    }));
}

// Set by startEmailApprovals, so a decision made on the dashboard also updates the Telegram message.
let telegram: Bot["api"] | undefined;
// Both places can be tapped at once; the file's status alone can't stop two sends that race.
const deciding = new Set<string>();

/**
 * The owner's answer, from Telegram or the dashboard. Only "send" ever sends, and only once: the request
 * leaves "new"/"asked" before Gmail is called, and a second answer finds it already handled.
 */
export async function decide(id: string, action: "send" | "drop", via: "telegram" | "dashboard"): Promise<{ ok: boolean; message: string }> {
  const r = await load(id);
  if (!r || deciding.has(id)) return { ok: false, message: r ? "Already being handled." : "That request is gone." };
  if (r.status !== "new" && r.status !== "asked") return { ok: false, message: `Already ${r.status}.` };
  if (Date.now() - r.at > EXPIRES_MS) return { ok: false, message: "That request expired. Ask Rook again." };
  deciding.add(id);
  const where = via === "dashboard" ? " (from the dashboard)" : "";
  const settle = (line: string) =>
    r.messageId && telegram ? telegram.editMessageText(config.ownerId, r.messageId, `${describe(r)}\n\n${line}`).catch((err) => log.warn("couldn't update the email approval message", err)) : undefined;
  try {
    const track = (type: string, extra: Record<string, unknown> = {}) =>
      logEvent(config.dataDir, type, { request: r.id, by: r.by || "Rook", to: r.to.join(", "), via, edited: Boolean(r.draft), waitedMin: Math.round((Date.now() - r.at) / 60_000), ...extra });
    if (action === "drop") {
      await save({ ...r, status: "dropped", decidedAt: Date.now() });
      track("email.dropped");
      await settle(`Not sent${where}.`);
      return { ok: true, message: "Not sent." };
    }
    await save({ ...r, status: "sending" });
    await settle(`Sending${where}…`);
    try {
      const sent = await gmailSend(r);
      await save({ ...r, status: "sent", result: sent.text, sentAt: Date.now(), decidedAt: Date.now(), ...(sent.messageId ? { sentMessageId: sent.messageId } : {}) });
      track("email.sent");
      log.info(`email ${r.id} sent to ${r.to.join(", ")} via ${via}`);
      await settle(`Sent${where}.`);
      return { ok: true, message: "Sent." };
    } catch (err) {
      const message = (err as Error).message;
      await save({ ...r, status: "failed", result: message });
      track("email.failed", { error: message.slice(0, 200) });
      log.error(`email ${r.id} failed to send`, err);
      await settle(`Couldn't send: ${message}`);
      return { ok: false, message: `Couldn't send: ${message}` };
    }
  } finally {
    deciding.delete(id);
  }
}

/**
 * The owner rewriting an email before he sends it, from the dashboard. Only while it's still waiting
 * on him; the first draft is kept (draft) so the agent that wrote it can see what he changed. The
 * Telegram message is updated too, so both places show what would actually go out.
 */
export async function editEmail(id: string, change: { subject?: unknown; body?: unknown }): Promise<{ ok: boolean; message: string }> {
  const r = await load(id);
  if (!r || deciding.has(id)) return { ok: false, message: r ? "It's being sent right now." : "That request is gone." };
  if (r.status !== "new" && r.status !== "asked") return { ok: false, message: `Already ${r.status}.` };
  if (Date.now() - r.at > EXPIRES_MS) return { ok: false, message: "That request expired." };
  const subject = typeof change.subject === "string" ? change.subject.replace(/\s+/g, " ").trim() : r.subject;
  const body = typeof change.body === "string" ? change.body.replace(/\r\n/g, "\n").trim() : r.body;
  if (!subject || !body) return { ok: false, message: "It needs a subject and a body." };
  if (subject.length > 200 || body.length > 8000) return { ok: false, message: "That's too long." };
  if (subject === r.subject && body === r.body) return { ok: true, message: "No changes." };
  const next: EmailRequest = { ...r, subject, body, draft: r.draft ?? { subject: r.subject, body: r.body }, editedAt: Date.now() };
  await save(next);
  logEvent(config.dataDir, "email.edited", { request: r.id, by: r.by || "Rook", to: r.to.join(", "), beforeSubject: r.subject, afterSubject: subject, beforeBody: r.body, afterBody: body });
  if (r.messageId && telegram) {
    await telegram.editMessageText(config.ownerId, r.messageId, describe(next), { reply_markup: buttons(r.id) }).catch((err) => log.warn("couldn't update the email approval message", err));
  }
  return { ok: true, message: "Saved. Send it when you're ready." };
}

/** Show new requests to the owner in Telegram, expire stale ones, and act on his taps. Call once, after createBot. */
export function startEmailApprovals(bot: Bot) {
  telegram = bot.api;
  // Registered after createBot's owner gate, so only the owner's taps get here.
  bot.callbackQuery(/^email:(send|drop):([\w-]+)$/, async (ctx) => {
    const [, action, id] = ctx.match;
    await ctx.answerCallbackQuery({ text: action === "send" ? "Sending…" : "Not sending." });
    const r = await decide(id, action as "send" | "drop", "telegram");
    if (!r.ok) await ctx.reply(r.message).catch(() => {});
  });

  let busy = false;
  const tick = async () => {
    if (busy || !config.ownerId) return;
    busy = true;
    try {
      for (const r of await pending()) {
        if (Date.now() - r.at > EXPIRES_MS) {
          await save({ ...r, status: "expired" });
          logEvent(config.dataDir, "email.expired", { request: r.id, by: r.by || "Rook", to: r.to.join(", ") });
          if (r.messageId) await bot.api.editMessageText(config.ownerId, r.messageId, `${describe(r)}\n\nExpired after a day, not sent.`).catch(() => {});
          continue;
        }
        if (r.status !== "new") continue;
        const sent = await bot.api.sendMessage(config.ownerId, describe(r), { reply_markup: buttons(r.id) });
        // The phone hears about it whether or not Telegram is on; Send / Don't send is on its card in the chat.
        void pushMessage(describe(r), `email-${r.id}`);
        // Re-read: the owner may have answered on the dashboard while this message was going out.
        const now = await load(r.id);
        if (now?.status === "new") await save({ ...now, status: "asked", messageId: sent.message_id });
        else if (now) {
          await save({ ...now, messageId: sent.message_id });
          await bot.api.editMessageText(config.ownerId, sent.message_id, `${describe(r)}\n\nAlready answered on the dashboard.`).catch(() => {});
        }
      }
    } catch (err) {
      log.error("email approvals check failed", err);
    } finally {
      busy = false;
    }
  };
  // Often enough that the question lands while Rook is still replying. unref: the bot keeps the process alive.
  setInterval(tick, 3000).unref();
  return tick;
}
