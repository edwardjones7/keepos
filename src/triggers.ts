import { isSilent } from "./silent.ts";
import fs from "node:fs/promises";
import path from "node:path";
import cron from "node-cron";
import { config } from "./config.ts";
import { chat, runTask } from "./rook.ts";
import type { OutFile } from "./outbox.ts";
import { eventsBetween, googleAvailable, unreadPrimary, type CalEvent, type Mail } from "./google.ts";
import { business, jobMail, type MailSummary } from "./mail.mjs";
import { log } from "./log.ts";

/**
 * Event triggers: Rook reacts to things as they happen instead of only on a schedule.
 *
 *  - Pre-meeting brief: ~15 min before a calendar event with another person (or whose
 *    title names someone in People/ or Companies/), a short brief from the vault.
 *  - Post-meeting debrief: right after such an event ends, "how did it go?" in the
 *    conversation, so the reply gets filed in Meetings/.
 *  - New email: new unread Primary mail goes through a cheap triage run that alerts
 *    only for real people who need the owner (leads, prospect replies, school), with a draft.
 *
 * Polling itself is plain HTTP (src/google.ts). Claude only runs when a trigger fires.
 * State in data/triggers.json makes each event fire once, even across restarts.
 */
const POLL = "*/5 * * * *";
const BRIEF_FROM_MIN = 8; // brief events starting 8-22 minutes from now
const BRIEF_TO_MIN = 22;
const DEBRIEF_WINDOW_MIN = 20; // ask about events that ended in the last 20 minutes
/** Email alerts wait outside these hours (local time), so nothing pings the owner at 2 AM. */
const QUIET_START = 23;
const QUIET_END = 8;

interface State {
  briefed: string[];
  debriefed: string[];
  emails: string[];
  emailPrimed?: boolean;
  businessPrimed?: boolean;
  jobsPrimed?: boolean;
}

const stateFile = () => path.join(config.dataDir, "triggers.json");

async function loadState(): Promise<State> {
  try {
    return { briefed: [], debriefed: [], emails: [], ...JSON.parse(await fs.readFile(stateFile(), "utf8")) };
  } catch {
    return { briefed: [], debriefed: [], emails: [] };
  }
}

async function saveState(s: State) {
  const trim = (a: string[]) => a.slice(-300);
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(stateFile(), JSON.stringify({ ...s, briefed: trim(s.briefed), debriefed: trim(s.debriefed), emails: trim(s.emails) }, null, 2));
}

function localHour(): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date()));
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" });
}

/** People/ and Companies/ note names, for matching event titles like "Call with Jane Doe". */
async function knownNames(): Promise<string[]> {
  const names: string[] = [];
  for (const d of ["People", "Companies"]) {
    try {
      for (const f of await fs.readdir(path.join(config.vaultDir, d))) if (f.endsWith(".md")) names.push(f.slice(0, -3));
    } catch {}
  }
  return names;
}

/** Only events with someone else in them deserve a brief. Classes and solo blocks don't. */
function involvesSomeone(e: CalEvent, names: string[]): string[] {
  if (e.allDay) return [];
  const title = e.summary.toLowerCase();
  const matched = names.filter((n) => n.length > 3 && title.includes(n.toLowerCase()));
  return [...new Set([...e.others, ...matched])];
}

const owner = () => `telegram:${config.ownerId}`;

async function calendarPass(state: State, notify: Notify) {
  const now = Date.now();
  const events = await eventsBetween(new Date(now - DEBRIEF_WINDOW_MIN * 60_000 - 3 * 3600_000), new Date(now + BRIEF_TO_MIN * 60_000));
  const names = await knownNames();

  for (const e of events) {
    const who = involvesSomeone(e, names);
    if (!who.length) continue;
    const minsToStart = (e.start - now) / 60_000;
    const minsSinceEnd = (now - e.end) / 60_000;

    if (minsToStart >= BRIEF_FROM_MIN && minsToStart <= BRIEF_TO_MIN && !state.briefed.includes(e.id)) {
      state.briefed.push(e.id);
      await saveState(state);
      await say(
        notify,
        "calendar-brief",
        [
          `[Event trigger: pre-meeting brief]`,
          `"${e.summary}" starts at ${fmtTime(e.start)}${e.location ? ` (${e.location})` : ""}. With: ${who.join(", ")}.`,
          e.description ? `Invite notes: ${e.description}` : "",
          "",
          "Send the owner a brief, max 6 short lines: who they are, the last thing discussed, open loops or what he owes them, and the one thing to get out of this meeting. Pull it from People/, Companies/, Meetings/ and Projects/. If the vault knows nothing about them, say so in one line and skip the rest.",
        ].filter(Boolean).join("\n"),
      );
    }

    if (minsSinceEnd >= 0 && minsSinceEnd <= DEBRIEF_WINDOW_MIN && !state.debriefed.includes(e.id)) {
      state.debriefed.push(e.id);
      await saveState(state);
      await say(
        notify,
        "calendar-debrief",
        [
          `[Event trigger: meeting just ended]`,
          `"${e.summary}" with ${who.join(", ")} ended at ${fmtTime(e.end)}.`,
          "",
          "Ask the owner in one or two lines how it went, naming the open loop that mattered most if the vault has one. When he answers, file it: a Meetings/ note (YYYY-MM-DD Title), update the person/company notes, and add any commitments to today's Daily note (schedule follow-ups for them).",
        ].join("\n"),
      );
    }
  }
}

interface Incoming {
  inbox: "gmail" | "business" | "jobs";
  id: string;
  from: string;
  subject: string;
  snippet: string;
  /** How Claude finds it again with that inbox's tools. */
  ref: string;
}

/** Each inbox is fetched and primed on its own, so one being down never blocks the other. */
async function fetchInbox(state: State, inbox: Incoming["inbox"]): Promise<Incoming[]> {
  let mails: Incoming[];
  if (inbox === "gmail") {
    mails = (await unreadPrimary()).map((m: Mail) => ({ inbox, id: m.id, from: m.from, subject: m.subject, snippet: m.snippet, ref: `gmail message id ${m.id}` }));
  } else {
    const box = inbox === "jobs" ? jobMail : business;
    mails = (await box.listUnread()).map((m: MailSummary) => ({ inbox, id: m.id, from: m.from, subject: m.subject, snippet: m.snippet, ref: `${inbox === "jobs" ? "jobmail" : "business"} uid ${m.uid}` }));
  }
  const primed = ({ gmail: "emailPrimed", business: "businessPrimed", jobs: "jobsPrimed" } as const)[inbox];
  if (!state[primed]) {
    // First run for this inbox: everything already unread is old news. Only alert on mail from now on.
    state.emails.push(...mails.map((m) => m.id));
    state[primed] = true;
    await saveState(state);
    log.info(`triggers: ${inbox} primed with ${mails.length} existing unread`);
    return [];
  }
  return mails.filter((m) => !state.emails.includes(m.id));
}

// Mail that's plainly from a machine. Triage would ignore it anyway, so it isn't worth a run.
// Not used on the job applications inbox: interview invites and rejections often come from no-reply addresses.
// "noreply" anywhere in the address is never a person; a word like "news" only counts as the whole name ("bob.news@" is a person).
const AUTOMATED = /(no[._-]?reply|do[._-]?not[._-]?reply|mailer-daemon)[^@\s]*@|(^|[<\s"])(notifications?|postmaster|bounces?|newsletters?|marketing|updates|news|alerts)@/i;
const worthTriage = (m: Incoming) => m.inbox === "jobs" || !AUTOMATED.test(m.from);

async function emailPass(state: State, notify: Notify, inboxes: Incoming["inbox"][]) {
  const fresh: Incoming[] = [];
  for (const inbox of inboxes) {
    try {
      fresh.push(...(await fetchInbox(state, inbox)));
    } catch (err) {
      log.warn(`triggers: ${inbox} check failed`, (err as Error).message);
    }
  }
  const h = localHour();
  if (h >= QUIET_START || h < QUIET_END) return; // left unseen, so it's picked up at 8 AM
  if (!fresh.length) return;
  state.emails.push(...fresh.map((m) => m.id));
  await saveState(state);
  const wanted = fresh.filter(worthTriage);
  if (!wanted.length) return;

  const label = { gmail: "Personal Gmail", business: "The business work inbox (you@example.com)", jobs: `Job applications Gmail (${jobMail.mailConfig.user})` };
  const r = await runTask(
    "email-triage",
    [
      "[Event trigger: new email]",
      "New unread mail for the owner:",
      ...wanted.map((m, i) => `${i + 1}. [${label[m.inbox]}] From: ${m.from}\n   Subject: ${m.subject}\n   Preview: ${m.snippet}\n   (${m.ref})`),
      "",
      "Decide which of these need the owner today: a real person writing to him, a lead or prospect reply (check People/, Companies/ and the business pipeline notes), a client, school (professor, group, deadline), money, or a job/recruiter. Ignore automated notifications, receipts, newsletters and security alerts. The business inbox is his business email: a real person there is usually worth flagging. The job applications inbox is where employers answer: a recruiter, an interview or assessment invite, an offer or a rejection always matters (say which company and role, and check Hunter's pipeline in Agents/Hunter/), but a plain \"we received your application\" doesn't.",
      "If none need him, output exactly NOTHING_TO_SEND.",
      "Otherwise: for each one that does, one line on which inbox, who and why it matters. For anything that needs a reply, create a draft reply in the SAME inbox (do NOT send it), in the owner's voice per SOUL.md: Gmail mail with the gmail tools, the business mail with the business `draft` tool (reply_to_uid), job applications mail with the jobmail `draft` tool (reply_to_uid). Tell him the draft is waiting. Prospect replies first: speed to lead.",
    ].join("\n"),
    "haiku",
  );
  if (!isSilent(r.text) && !r.isError) await notify(`📬 ${r.text}`, r.files, "email-triage");
}

type Notify = (text: string, files?: OutFile[], source?: string) => Promise<void>;

/** Run a trigger through the owner's conversation, so his reply lands in the same thread. */
async function say(notify: Notify, source: string, prompt: string) {
  try {
    const r = await chat(owner(), prompt, config.telegram ? "telegram" : "web", undefined, undefined, { proactive: true });
    if (!isSilent(r.text)) await notify(r.text, r.files, source);
  } catch (err) {
    log.error("trigger run failed", err);
  }
}

let running = false;

export async function startTriggers(notify: Notify) {
  const avail = await googleAvailable();
  const inboxes: Incoming["inbox"][] = [
    ...(avail.gmail ? ["gmail" as const] : []),
    ...(business.mailConfigured() ? ["business" as const] : []),
    ...(jobMail.mailConfigured() ? ["jobs" as const] : []),
  ];
  if (!config.ownerId || (!avail.calendar && !inboxes.length)) {
    log.info("triggers: off (no Google tokens or IMAP mail, or no owner)");
    return;
  }
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const state = await loadState();
      if (avail.calendar) await calendarPass(state, notify).catch((err) => log.warn("triggers: calendar pass failed", err.message));
      if (inboxes.length) await emailPass(state, notify, inboxes).catch((err) => log.warn("triggers: email pass failed", err.message));
    } finally {
      running = false;
    }
  };
  cron.schedule(POLL, () => void tick());
  void tick();
  log.info(`triggers: on (calendar ${avail.calendar}, mail: ${inboxes.join(", ") || "none"}), polling every 5 min`);
}
