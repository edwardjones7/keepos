import cron from "node-cron";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { runTask } from "./rook.ts";
import { jobMail } from "./mail.mjs";
import type { Notify } from "./jobs.ts";
import { apifyBudget } from "./leads.mjs";
import { SIGNAL_LABELS, isHot, readJson, refreshSignals, writeJson, type Signal } from "./job-signals.mjs";
import { bumpsDue, outreachView, type OutreachTarget } from "./outreach.mjs";
import { logEvent } from "./job-events.mjs";
import { ALERT_SENDERS, addAlert, jobsFromAlert, readAlerts, writeAlerts } from "./linkedin-alerts.mjs";

/**
 * The outreach side of Hunter, in plain code so a quiet day costs no runs:
 *  - every two hours (daytime), fetch hiring signals; wake Hunter only for HOT ones (fresh, fitting),
 *    at most a few times a day, because speed is the whole point of a hiring post.
 *  - every 15 minutes, read the job inbox for replies and bounces to the owner's outreach emails. A reply
 *    wakes Hunter at once to draft the answer (the inbox alert in triggers.ts already told the owner).
 *  - once a day, wake Hunter for bumps on emails that have gone quiet.
 *  - every hour, pull the jobs out of LinkedIn job alert emails for Hunter's scan (src/linkedin-alerts.mjs).
 * All of it writes only data/jobs/outreach-mail.json, outreach-wakes.json and linkedin-alerts.json, which nothing else writes.
 */
const DAY = 86_400_000;
const MAX_SIGNAL_WAKES = Math.max(0, Number(process.env.OUTREACH_WAKES_PER_DAY ?? 3));
const SIGNAL_WAKE_GAP = 3 * 3600_000;

interface Wakes {
  signals: number[]; // when Hunter was woken for signals
  woken: string[]; // signal ids already handed to him
  bumped: string[]; // email request ids he was already asked to bump
  replies: string[]; // "<address>:<uid>" replies he was already asked to answer
}

const dataDir = () => config.dataDir;
const loadWakes = async (): Promise<Wakes> => ({ signals: [], woken: [], bumped: [], replies: [], ...(await readJson(dataDir(), "outreach-wakes.json", {})) });
const saveWakes = (w: Wakes) => writeJson(dataDir(), "outreach-wakes.json", { signals: w.signals.slice(-50), woken: w.woken.slice(-500), bumped: w.bumped.slice(-500), replies: w.replies.slice(-500) });

const RELAY = "Then relay Hunter's answer to the owner exactly as he wrote it, signature included. If his answer is NOTHING_TO_SEND, or the agent is unavailable, output exactly NOTHING_TO_SEND.";

function localHour(): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date()));
}

async function wake(name: string, prompt: string, notify: Notify): Promise<void> {
  const r = await runTask(name, prompt, "haiku");
  if (r.isError) throw new Error(r.text);
  if (r.text && r.text.trim() !== "NOTHING_TO_SEND") await notify(r.text, r.files, "hunter");
}

export function signalPrompt(hot: Signal[]): string {
  const lines = hot.map((s) => `- ${s.id} · ${SIGNAL_LABELS[s.kind] ?? s.kind} · ${s.company || "?"} · ${s.title.slice(0, 140)}`).join("\n");
  return [
    "[Fresh hiring signals]",
    "Hand this whole job to the **hunter** agent (Agent tool) with this instruction:",
    `"Fresh hiring signals just came in, and speed is the point: being one of the first to reach a real person. Call mcp__jobs__signals for the details:\n${lines}\nFor each that fits the owner (your scoring, 7+): research the company, target it, pick up to 3 people (founders first at a startup), find_email for each, and file a short cold email per person with send_outreach (his voice, 4-6 lines). Skip the rest without comment. Report phone-sized: company, why, who you emailed. Output NOTHING_TO_SEND if none fit."`,
    "",
    RELAY,
  ].join("\n");
}

async function checkSignals(notify: Notify): Promise<void> {
  const added = await refreshSignals(dataDir(), { secContact: process.env.SEC_CONTACT || "", apifyToken: process.env.APIFY_TOKEN || "", apifyBudget: () => apifyBudget() });
  // No early return when nothing is new: hot ones Hunter hasn't been handed (a night's worth, or a
  // run cut off by a restart) still go to him, within the daily wake limit.
  if (added.length) log.info(`outreach: ${added.length} new hiring signal(s)`);
  const hour = localHour();
  if (hour < 8 || hour >= 21 || !MAX_SIGNAL_WAKES) return;
  const w = await loadWakes();
  const now = Date.now();
  const today = w.signals.filter((t) => now - t < DAY);
  if (today.length >= MAX_SIGNAL_WAKES || (today.length && now - Math.max(...today) < SIGNAL_WAKE_GAP)) return;
  const db = await readJson(dataDir(), "signals.json", { items: {} as Record<string, Signal> });
  const reviewed = await readJson(dataDir(), "signals-reviewed.json", {} as Record<string, unknown>);
  const hot = Object.values(db.items).filter((s) => isHot(s, now) && !reviewed[s.id] && !w.woken.includes(s.id)).slice(0, 6);
  if (!hot.length) return;
  w.signals.push(now);
  w.woken.push(...hot.map((s) => s.id));
  await saveWakes(w);
  log.info(`outreach: waking Hunter for ${hot.length} hot signal(s)`);
  await wake("job-signals", signalPrompt(hot), notify);
}

/** Replies and bounces in the job inbox for addresses the owner emailed. Pure, for tests. */
export function matchMail(
  mails: { from: string; subject: string; snippet: string; date: number; uid: number }[],
  sent: { to: string; sentAt: number }[],
): { replies: Record<string, { at: number; uid: number; subject: string }>; bounces: Record<string, { at: number; uid: number }> } {
  const replies: Record<string, { at: number; uid: number; subject: string }> = {};
  const bounces: Record<string, { at: number; uid: number }> = {};
  for (const m of mails) {
    const from = m.from.toLowerCase();
    const daemon = /mailer-daemon|postmaster|mail delivery/i.test(from) || /delivery status notification|undeliverable|delivery has failed|address not found/i.test(m.subject);
    for (const s of sent) {
      if (m.date < s.sentAt) continue;
      if (daemon) {
        if (`${m.subject} ${m.snippet}`.toLowerCase().includes(s.to)) bounces[s.to] = { at: m.date, uid: m.uid };
      } else if (from.includes(s.to) || from.includes(`<${s.to}>`)) {
        if (!replies[s.to] || replies[s.to].at > m.date) replies[s.to] = { at: m.date, uid: m.uid, subject: m.subject.slice(0, 150) };
      }
    }
  }
  return { replies, bounces };
}

async function checkMail(notify: Notify): Promise<void> {
  const { targets } = await outreachView(dataDir());
  const sent = targets.flatMap((t) => t.emails.filter((e) => e.sentAt && Date.now() - e.sentAt < 30 * DAY).map((e) => ({ to: e.to, sentAt: e.sentAt! })));
  if (!sent.length) return;
  const since = Math.min(...sent.map((s) => s.sentAt));
  const mails = await jobMail.listRecent({ days: Math.ceil((Date.now() - since) / DAY) + 1, max: 300 });
  const found = matchMail(mails, sent);
  const before = await readJson(dataDir(), "outreach-mail.json", { replies: {}, bounces: {} } as ReturnType<typeof matchMail>);
  const merged = { replies: { ...before.replies, ...found.replies }, bounces: { ...before.bounces, ...found.bounces } };
  if (JSON.stringify(merged) !== JSON.stringify(before)) await writeJson(dataDir(), "outreach-mail.json", merged);

  const w = await loadWakes();
  const fresh = Object.entries(found.replies).filter(([to, r]) => !w.replies.includes(`${to}:${r.uid}`));
  const bounced = Object.entries(found.bounces).filter(([to, b]) => !w.replies.includes(`bounce:${to}:${b.uid}`));
  if (!fresh.length && !bounced.length) return;
  w.replies.push(...fresh.map(([to, r]) => `${to}:${r.uid}`), ...bounced.map(([to, b]) => `bounce:${to}:${b.uid}`));
  await saveWakes(w);
  const targetOf = (to: string) => targets.find((x) => x.emails.some((e) => e.to === to));
  for (const [to, r] of fresh) {
    const t = targetOf(to);
    const sentAt = sent.filter((s) => s.to === to && s.sentAt <= r.at).map((s) => s.sentAt).sort((a, b) => b - a)[0];
    logEvent(config.dataDir, "email.replied", { to, target: t?.id, company: t?.company, source: t?.source?.kind, subject: r.subject, hours: sentAt ? Math.round((r.at - sentAt) / 360_000) / 10 : undefined });
  }
  for (const [to] of bounced) {
    const t = targetOf(to);
    const p = t?.people?.find((x) => x.email === to);
    logEvent(config.dataDir, "email.bounced", { to, target: t?.id, company: t?.company, confidence: p?.emailConfidence });
  }
  const who = (to: string) => {
    const t = targets.find((x) => x.emails.some((e) => e.to === to));
    const p = t?.people?.find((x) => x.email === to);
    return `${p?.name ?? to} at ${t?.company ?? "?"} (target ${t?.id ?? "?"})`;
  };
  const lines = [
    ...fresh.map(([to, r]) => `- REPLY from ${who(to)}: "${r.subject}", jobmail uid ${r.uid}`),
    ...bounced.map(([to]) => `- BOUNCED: ${to}, ${who(to)}`),
  ].join("\n");
  log.info(`outreach: ${fresh.length} repl(ies), ${bounced.length} bounce(s)`);
  await wake(
    "job-outreach-mail",
    [
      "[Outreach mail]",
      "Hand this whole job to the **hunter** agent (Agent tool) with this instruction:",
      `"Mail on the owner's outreach:\n${lines}\nFor a reply: read it (mcp__jobmail__read), set the target's status (replied, or interviewing if they want to talk, or dead if it's a no), and draft his answer with send_outreach (in_reply_to = its Message-ID, subject Re: theirs) so he can send it with one tap. If they want to talk, offer two concrete times and start a prep note. For a bounce: try that person's next likely address (find_email), or another person. The owner already got an inbox alert, so report in one or two lines what you drafted."`,
      "",
      RELAY,
    ].join("\n"),
    notify,
  );
}

export function bumpPrompt(due: { target: OutreachTarget; email: { request: string; to: string }; days: number }[]): string {
  const lines = due.map((d) => `- ${d.target.id} · ${d.target.company} · ${d.email.to} · email ${d.email.request} · ${d.days} days quiet`).join("\n");
  return [
    "[Outreach bumps]",
    "Hand this whole job to the **hunter** agent (Agent tool) with this instruction:",
    `"These outreach emails have had no answer:\n${lines}\nFor each, check the job inbox for anything from them first. If still silent, file one short bump with send_outreach (followup_of = the email id): two or three lines, new information if you have it (something he shipped, a link), no guilt-tripping. One bump is all anyone gets. Report in a line or two, or NOTHING_TO_SEND."`,
    "",
    RELAY,
  ].join("\n");
}

async function checkBumps(notify: Notify): Promise<void> {
  const w = await loadWakes();
  const due = bumpsDue((await outreachView(dataDir())).targets).filter((d) => !w.bumped.includes(d.email.request)).slice(0, 8);
  if (!due.length) return;
  w.bumped.push(...due.map((d) => d.email.request));
  await saveWakes(w);
  log.info(`outreach: waking Hunter for ${due.length} bump(s)`);
  await wake("job-outreach-bumps", bumpPrompt(due), notify);
}

/** New LinkedIn job alert emails in the job inbox: their jobs go to linkedin-alerts.json. No run, no message. */
async function checkAlerts(): Promise<void> {
  const state = await readAlerts(dataDir());
  const seen = new Set(state.mails);
  const found = new Map<string, Awaited<ReturnType<typeof jobMail.searchMail>>[number]>();
  for (const sender of ALERT_SENDERS) for (const m of await jobMail.searchMail(sender, { days: 3, max: 30 })) found.set(m.id, m);
  const fresh = [...found.values()].filter((m) => !seen.has(m.id)).sort((a, b) => a.date - b.date);
  if (!fresh.length) return;
  let added = 0;
  for (const m of fresh) {
    const mail = await jobMail.readMail(m.uid);
    added += addAlert(state, { key: m.id, date: m.date, subject: m.subject }, jobsFromAlert(String(mail.text ?? "")));
  }
  await writeAlerts(dataDir(), state);
  log.info(`outreach: ${fresh.length} LinkedIn alert email(s), ${added} new job(s) for the scan`);
}

export function startOutreachWatch(notify: Notify): void {
  const guard = (what: string, fn: () => Promise<void>) => () => void fn().catch((err) => log.warn(`outreach ${what} failed`, (err as Error).message));
  // Signals around the clock (a 3 AM post is still fresh at 8), wakes only in the daytime.
  cron.schedule("10 */2 * * *", guard("signal check", () => checkSignals(notify)), { timezone: config.timezone });
  if (jobMail.mailConfigured()) {
    cron.schedule("*/15 * * * *", guard("mail check", () => checkMail(notify)), { timezone: config.timezone });
    cron.schedule("40 * * * *", guard("LinkedIn alert check", checkAlerts), { timezone: config.timezone });
    setTimeout(guard("LinkedIn alert check", checkAlerts), 90_000).unref();
  }
  cron.schedule("30 10 * * *", guard("bump check", () => checkBumps(notify)), { timezone: config.timezone });
  // First fill at boot, so Hunter's daily hunt has signals even right after a restart.
  setTimeout(guard("signal check", () => checkSignals(notify)), 60_000).unref();
}
