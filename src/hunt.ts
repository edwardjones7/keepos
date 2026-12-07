import fs from "node:fs/promises";
import path from "node:path";
import cron from "node-cron";
import { config } from "./config.ts";
import { log } from "./log.ts";
import type { OutFile } from "./outbox.ts";
import { runTask } from "./rook.ts";
import { answersPath, filedAnswers } from "./answers.ts";
import type { JobBoard, JobCard, JobSource, JobTracking, OutreachBoard, OutreachCard, SignalCard, TodayInputs } from "./web-types.ts";
import { dateKey } from "./time.ts";
import { bridgeLive, checkpoints as readCheckpoints, incomeEntries, incomeSummary } from "./bridge.mjs";
import { logEvent, readEvents, type JobEvent } from "./job-events.mjs";
import { SIGNAL_LABELS, isHot, readJson as readData, writeJson as writeData, type Signal, type SignalSource } from "./job-signals.mjs";
import { readAlerts } from "./linkedin-alerts.mjs";
import { jobMail } from "./mail.mjs";
import { BUMP_AFTER_DAYS, bumpsDue, filedToday, outreachStats, outreachView } from "./outreach.mjs";

/**
 * The owner's go-ahead for Hunter to submit one job application. Only the owner's chats call this
 * (Telegram behind the owner check, the dashboard behind its login, via applyIntent below on
 * what he typed), and src/jobs-mcp.mjs only reads it: Hunter reads
 * untrusted job pages with a browser, so the approval must come from somewhere a page can't
 * reach. The tracker itself (postings.json) is written by jobs-mcp.mjs.
 */
const dir = () => path.join(config.dataDir, "jobs");

export interface Posting {
  company: string;
  title: string;
  url: string;
  status: string;
  locations?: string[];
}

interface Tracked extends Posting {
  track?: "A" | "B";
  stage?: string;
  note?: string;
  posted?: number;
  seenAt?: number;
  updatedAt?: number;
}

async function readJson<T>(f: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(path.join(dir(), f), "utf8")) as T;
  } catch {
    return fallback;
  }
}

export async function findPosting(id: string): Promise<Posting | undefined> {
  const k = id.trim().toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(k)) return undefined;
  return (await readJson<Record<string, Posting>>("postings.json", {}))[k];
}

/** The tracker for the dashboard. agentDir is the agent's vault folder, where packets live. */
const SOURCE_LABELS: Record<string, string> = {
  simplify: "New-grad list",
  boards: "Company boards",
  workday: "Workday employers",
  smartrecruiters: "SmartRecruiters",
  hn: "HN Who's Hiring",
  linkedin: "LinkedIn alerts",
  manual: "Added by hand",
};
const ALONG = ["applied", "interviewing", "offer", "accepted", "declined", "rejected"];

/** Per source: what it found overall and how good it was, plus the last scan's numbers and failures. */
async function jobSources(db: Record<string, Tracked & { source?: string }>): Promise<{ sources: JobSource[]; lastScanAt?: number }> {
  const scan = await readJson<{ last?: { at: number; stats: Record<string, { found: number; added: number; autoPassed: number; errors: string[] }> } }>("sources.json", {});
  const kindOf = (src = "") => {
    const k = src.split(":")[0] || "manual";
    return ["greenhouse", "lever", "ashby"].includes(k) ? "boards" : k;
  };
  const by = new Map<string, JobSource>();
  const get = (kind: string) => {
    if (!by.has(kind)) by.set(kind, { kind, label: SOURCE_LABELS[kind] ?? kind, total: 0, strong: 0, applied: 0, unscored: 0, errors: [] });
    return by.get(kind)!;
  };
  for (const p of Object.values(db)) {
    const s = get(kindOf(p.source));
    s.total++;
    if ((scoreOf(p.note) ?? 0) >= 8) s.strong++;
    if (ALONG.includes(p.status)) s.applied++;
    if (p.status === "new") s.unscored++;
  }
  for (const [kind, st] of Object.entries(scan.last?.stats ?? {})) {
    const s = get(kind);
    s.lastFound = st.found;
    s.lastAutoPassed = st.autoPassed;
    s.errors = st.errors ?? [];
  }
  // LinkedIn only reaches Hunter through alert emails the owner sets up, so say whether any have come.
  const alerts = await readAlerts(config.dataDir);
  const li = get("linkedin");
  li.note = !jobMail.mailConfigured()
    ? "Needs the job Gmail connected (JOB_MAIL_USER) to read LinkedIn alert emails."
    : alerts.lastMailAt
      ? `Last alert email ${Math.max(0, Math.round((Date.now() - alerts.lastMailAt) / 3600_000))}h ago, ${Object.keys(alerts.jobs).length} jobs from the last 3 weeks.`
      : "No alert emails yet. On LinkedIn, set job alerts to email daily, and have them reach the job Gmail (forward from jobalerts-noreply@linkedin.com if LinkedIn mails another address).";
  li.waiting = !alerts.lastMailAt;
  const sources = [...by.values()].sort((a, b) => b.strong - a.strong || b.total - a.total);
  return { sources, lastScanAt: scan.last?.at };
}

export async function jobBoard(agentDir: string): Promise<JobBoard> {
  const db = await readJson<Record<string, Tracked>>("postings.json", {});
  const appsDir = path.posix.join(agentDir, "Applications");
  const packets = await fs.readdir(path.join(config.vaultDir, appsDir)).catch(() => [] as string[]);
  const prepDir = path.posix.join(agentDir, "Prep");
  const preps = await fs.readdir(path.join(config.vaultDir, prepDir)).catch(() => [] as string[]);
  const prepOf = (id: string) => {
    const f = preps.find((x) => x.startsWith(`${id} `) && x.endsWith(".md"));
    return f ? path.posix.join(prepDir, f) : undefined;
  };
  // The owner's Pass from the dashboard shows at once; Hunter's tracker picks it up on his next call.
  const owner = await readJson<Record<string, { action: string; at: number }>>("postings-owner.json", {});
  for (const [id, d] of Object.entries(owner)) {
    const p = db[id];
    if (!p || ALONG.includes(p.status)) continue;
    if (d.action === "pass") db[id] = { ...p, status: "passed", note: p.note?.startsWith("The owner passed") ? p.note : `The owner passed (dashboard)${p.note ? ` · was: ${p.note}` : ""}`, updatedAt: Math.max(p.updatedAt ?? 0, d.at) };
    else if (d.action === "restore" && p.status === "passed" && /^the owner passed/.test(p.note ?? "")) db[id] = { ...p, status: "shortlisted", note: (p.note ?? "").replace(/^the owner passed \(dashboard\)( · was: )?/, ""), updatedAt: d.at };
  }
  const all = Object.entries(db);
  const postings = all
    .filter(([, p]) => p.status !== "new")
    .map(([id, p]): JobCard => {
      const packet = packets.find((f) => f.startsWith(`${id} `) && f.endsWith(".md"));
      return {
        id,
        company: p.company,
        title: p.title,
        locations: p.locations ?? [],
        // Posting links come from employers' sites and end up in an href.
        url: /^https:\/\//i.test(p.url) ? p.url : undefined,
        // A written packet means it only needs his go-ahead, whether or not Hunter updated the status.
        status: p.status === "shortlisted" && packet ? "packet-ready" : p.status,
        score: scoreOf(p.note),
        note: p.note || undefined,
        posted: p.posted || undefined,
        updatedAt: p.updatedAt ?? p.seenAt ?? 0,
        packetPath: packet ? path.posix.join(appsDir, packet) : undefined,
        prepPath: prepOf(id),
        track: p.track === "B" ? "B" : "A",
        stage: p.track === "B" ? p.stage : undefined,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 200);
  const outreach = await outreachBoard(prepOf);
  return { postings, unreviewed: all.length - all.filter(([, p]) => p.status !== "new").length, answers: await filedAnswers(), answersPath: answersPath(), ...(await jobSources(db)), outreach, tracking: await jobTracking(db), today: await todayBoard(db), ...(await bridgeBoard(db)) };
}

// ---------- today's inputs ----------

/**
 * The owner's rule: 3 job inputs a day by 10 PM. Hunter writes the
 * list (today.json, through the jobs tool); the owner's ticks and the inputs he logs himself go in their
 * own file, so the two processes never overwrite each other. Plain file reads: opening the page or
 * the evening check never costs a Claude run.
 */
const TODAY_GOAL = 3;

// ---------- bridge income and checkpoints (src/bridge.mjs) ----------

const INTERVIEWING = ["interviewing", "offer", "accepted"];

async function bridgeBoard(given: Record<string, Tracked> | null): Promise<Pick<JobBoard, "bridge" | "checkpoints">> {
  const db = given ?? (await readJson<Record<string, Tracked>>("postings.json", {}));
  const today = dateKey();
  const entries = await incomeEntries(config.dataDir);
  const live = bridgeLive(db, entries);
  const bSources = [...new Set(Object.values(db).filter((p) => p.track === "B" && p.status !== "passed" && p.status !== "closed").map((p) => p.company))];
  const checkpoints = await readCheckpoints(config.dataDir, today, { bLive: live, aInterview: Object.values(db).some((p) => p.track !== "B" && INTERVIEWING.includes(p.status)) });
  return {
    bridge: { live, ...incomeSummary(entries, today), entries: entries.slice(0, 30).map(({ id, paidOn, amount, source, hours, note, by }) => ({ id, paidOn, amount, source, hours, note, by })), bSources },
    checkpoints,
  };
}

/** The morning word on a checkpoint: 3 days out, and on the day if it isn't met. Plain code, no run. */
export function checkpointNudge(list: JobBoard["checkpoints"]): string | undefined {
  const lines = list.flatMap((c) => {
    if (c.met) return [];
    if (c.daysLeft === 0) return [`Today's the checkpoint: ${c.text}, not met yet.${c.ifMissed ? ` If it stays that way: ${c.ifMissed}.` : ""}`];
    if (c.daysLeft === 3) return [`3 days to: ${c.text} (${c.date}). Not met yet.`];
    return [];
  });
  return lines.length ? lines.join("\n") : undefined;
}

interface TodayFile { day?: string; items?: { track: "A" | "B"; text: string; why?: string; id?: string; url?: string; doneAt?: number }[] }
interface OwnerToday { day?: string; ticks?: Record<string, { done: boolean; at: number }>; logged?: { text: string; track: "A" | "B"; at: number }[] }

export async function todayBoard(db?: Record<string, Tracked>): Promise<TodayInputs> {
  const day = dateKey();
  const postings = db ?? (await readJson<Record<string, Tracked>>("postings.json", {}));
  const [t, e, approvals] = await Promise.all([
    readJson<TodayFile>("today.json", {}),
    readJson<OwnerToday>("today-owner.json", {}),
    readJson<Record<string, { at: number }>>("approvals.json", {}),
  ]);
  const ed: OwnerToday = e.day === day ? e : {};
  const live = bridgeLive(postings, await incomeEntries(config.dataDir));
  const items = (t.day === day ? t.items ?? [] : []).map((it) => {
    const key = it.id || it.text;
    const auto = Boolean(it.id && approvals[it.id] && dateKey(approvals[it.id].at) === day);
    const tick = ed.ticks?.[key];
    return {
      key,
      track: it.track === "A" ? ("A" as const) : ("B" as const),
      text: it.text,
      why: it.why,
      id: it.id,
      url: it.url && /^https:\/\//i.test(it.url) ? it.url : undefined,
      done: tick ? tick.done : Boolean(it.doneAt) || auto,
      auto: !tick && auto && !it.doneAt ? true : undefined,
    };
  });
  const logged = ed.logged ?? [];
  return { day, goal: TODAY_GOAL, done: items.filter((i) => i.done).length + logged.length, mix: live ? { A: 2, B: 1, live } : { A: 1, B: 2, live }, items, logged };
}

/** The owner ticking one of today's inputs on or off in the dashboard. */
export async function tickToday(key: string, done: boolean): Promise<void> {
  const day = dateKey();
  const t = await readJson<TodayFile>("today.json", {});
  if (t.day !== day || !(t.items ?? []).some((i) => (i.id || i.text) === key)) throw new Error("That isn't on today's list any more.");
  const e = await readJson<OwnerToday>("today-owner.json", {});
  const ed: OwnerToday = e.day === day ? e : { day, ticks: {}, logged: [] };
  ed.ticks = { ...ed.ticks, [key]: { done, at: Date.now() } };
  await writeAtomic("today-owner.json", ed);
  logEvent(config.dataDir, "today.tick", { key, done });
}

/** An input the owner did that wasn't on the list (a proposal sent, an email, a call). It counts toward the 3. */
export async function logInput(text: string, track: string): Promise<void> {
  const clean = String(text ?? "").trim().slice(0, 160);
  if (!clean) throw new Error("Say what you did.");
  const day = dateKey();
  const e = await readJson<OwnerToday>("today-owner.json", {});
  const ed: OwnerToday = e.day === day ? e : { day, ticks: {}, logged: [] };
  ed.logged = [...(ed.logged ?? []), { text: clean, track: track === "A" ? ("A" as const) : ("B" as const), at: Date.now() }].slice(-12);
  await writeAtomic("today-owner.json", ed);
  logEvent(config.dataDir, "today.logged", { text: clean, track });
}

/** Take back an input he logged by mistake. */
export async function unlogInput(at: number): Promise<void> {
  const day = dateKey();
  const e = await readJson<OwnerToday>("today-owner.json", {});
  if (e.day !== day) return;
  e.logged = (e.logged ?? []).filter((x) => x.at !== at);
  await writeAtomic("today-owner.json", e);
}

/** The evening nudge, from code: what's left of today's 3, while there's still time before 10 PM. */
export function todayNudge(t: TodayInputs): string | undefined {
  if (t.done >= t.goal) return undefined;
  const left = t.items.filter((i) => !i.done);
  return [
    `Job inputs today: ${t.done} of ${t.goal}. ${t.goal - t.done} more before 10 PM.`,
    ...left.slice(0, t.goal - t.done).map((i) => `- [${i.track}] ${i.text}${i.url ? `\n  ${i.url}` : ""}`),
    left.length ? "" : "Nothing left on Hunter's list: log what you did on the job tracker, or ask Hunter for one more.",
    "Tick them on the job tracker when they're done.",
  ].filter(Boolean).join("\n");
}

// ---------- tracking ----------

const DAY_MS = 86_400_000;
const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : undefined);

interface HunterRequest { id: string; at: number; status: string; by?: string; to: string[]; subject: string; sentAt?: number; decidedAt?: number; draft?: unknown }
async function hunterRequests(): Promise<HunterRequest[]> {
  const d = path.join(config.dataDir, "email-requests");
  const names = (await fs.readdir(d).catch(() => [] as string[])).filter((n) => n.endsWith(".json"));
  const all = await Promise.all(names.map((n) => fs.readFile(path.join(d, n), "utf8").then((t) => JSON.parse(t) as HunterRequest, () => undefined)));
  return all.filter((r): r is HunterRequest => Boolean(r) && r!.by === "Hunter");
}

/** One line per event for the activity feed, in plain words. Pure, for tests. */
export function eventLine(e: JobEvent, companyOf: (request?: unknown, to?: unknown) => string | undefined): { text: string; tone: "good" | "bad" | "you" | "" } | undefined {
  const co = String(e.company ?? companyOf(e.request, e.to) ?? "a company");
  const who = String(e.person ?? e.to ?? "someone");
  const title = e.title ? `, ${e.title}` : "";
  switch (e.type) {
    case "posting.status": {
      const to = String(e.to);
      if (to === "applied") return { text: `Applied to ${co}${title}`, tone: "good" };
      if (to === "interviewing") return { text: `Interviewing with ${co}${title}`, tone: "good" };
      if (to === "offer") return { text: `Offer from ${co}${title}`, tone: "good" };
      if (to === "accepted") return { text: `You accepted ${co}'s offer`, tone: "good" };
      if (to === "declined") return { text: `You declined ${co}'s offer`, tone: "you" };
      if (to === "rejected") return { text: `${co} said no${title}`, tone: "bad" };
      if (to === "packet-ready") return { text: `Packet ready for ${co}${title}`, tone: "" };
      if (to === "needs-you") return { text: `${co}${title} needs you to finish the application`, tone: "you" };
      if (to === "shortlisted") return { text: `Shortlisted ${co}${title}${e.note ? ` (${String(e.note).slice(0, 60)})` : ""}`, tone: "" };
      return undefined; // passed and closed are the bulk of the log and not news
    }
    case "posting.added": return { text: `Hunter added ${co}${title}`, tone: "" };
    case "posting.owner": return { text: `You ${e.action === "restore" ? "brought back" : "passed on"} ${co}${title}`, tone: "you" };
    case "application.approved": return { text: `You approved applying to ${co}${title}`, tone: "you" };
    case "target.created": return { text: `Hunter started on ${co}${e.source ? ` (from ${SOURCE_KIND_LABELS[String(e.source)] ?? e.source})` : ""}`, tone: "" };
    case "target.status": return e.to === "interviewing" ? { text: `Talking with ${co}`, tone: "good" } : e.to === "dead" ? { text: `${co} said no`, tone: "bad" } : undefined;
    case "target.owner": return { text: `You ${e.action === "restore" ? "brought back" : "passed on"} ${co}`, tone: "you" };
    case "email.found": return { text: `Found ${who}'s email at ${co} (${e.confidence ?? "?"})`, tone: "" };
    case "email.filed": return { text: `Hunter drafted ${e.kind === "bump" ? "a bump" : e.kind === "reply" ? "your reply" : "an email"} to ${who} at ${co}`, tone: "" };
    case "email.edited": return { text: `You edited the email to ${who} at ${co}`, tone: "you" };
    case "email.sent": return { text: `Sent to ${who} at ${co}${e.edited ? " (edited)" : ""}`, tone: "you" };
    case "email.dropped": return { text: `You turned down the email to ${who} at ${co}`, tone: "you" };
    case "email.replied": return { text: `${co} replied${e.hours !== undefined ? ` after ${Number(e.hours) < 24 ? `${e.hours}h` : `${Math.round(Number(e.hours) / 24)}d`}` : ""}`, tone: "good" };
    case "email.bounced": return { text: `Bounced: ${who} at ${co}${e.confidence ? ` (${e.confidence} address)` : ""}`, tone: "bad" };
    case "email.failed": return { text: `Couldn't send to ${who} at ${co}`, tone: "bad" };
    case "email.expired": return { text: `Email to ${who} at ${co} expired unsent`, tone: "" };
    default: return undefined;
  }
}

/**
 * Everything the hunt has done, measured: the applications funnel, the outreach funnel, what the owner
 * does with Hunter's drafts, how good the email finder is, the last two weeks, and an activity feed.
 */
async function jobTracking(db: Record<string, Tracked & { appliedAt?: number; source?: string }>): Promise<JobTracking> {
  const now = Date.now();
  const events = readEvents(config.dataDir);
  const ps = Object.entries(db);
  const reached = (stages: string[]) => {
    const ids = new Set(ps.filter(([, p]) => stages.includes(p.status)).map(([id]) => id));
    for (const e of events) if (e.type === "posting.status" && stages.includes(String(e.to))) ids.add(String(e.posting));
    return ids.size;
  };
  const scored = ps.filter(([, p]) => p.status !== "new").length;
  const strong = ps.filter(([, p]) => (scoreOf(p.note) ?? 0) >= 8).length;
  const applications = [
    { label: "Scored", count: scored },
    { label: "8/10 or better", count: strong },
    { label: "Applied", count: reached(ALONG) },
    { label: "Interviews", count: reached(["interviewing", "offer", "accepted", "declined"]) },
    { label: "Offers", count: reached(["offer", "accepted", "declined"]) },
  ];

  const { targets } = await outreachView(config.dataDir);
  const cold = targets.flatMap((t) => t.emails.filter((e) => !e.followupOf && !e.inReplyTo).map((e) => ({ t, e })));
  const sentCold = cold.filter(({ e }) => ["sent", "replied", "bounced"].includes(e.status));
  const outreach = [
    { label: "Companies", count: targets.length },
    { label: "People with an email", count: targets.reduce((n, t) => n + (t.people ?? []).filter((p) => p.email).length, 0) },
    { label: "Emails drafted", count: cold.length },
    { label: "Sent", count: sentCold.length },
    { label: "Replied", count: sentCold.filter(({ e }) => e.status === "replied").length },
    { label: "Talking", count: targets.filter((t) => t.status === "interviewing").length },
  ];

  const reqs = await hunterRequests();
  const decided = reqs.filter((r) => ["sent", "dropped", "failed"].includes(r.status) && !(r as { result?: string }).result?.startsWith("Replaced"));
  const sent = decided.filter((r) => r.status === "sent");
  const decisionMins = decided.filter((r) => r.decidedAt).map((r) => (r.decidedAt! - r.at) / 60_000);
  const replyHours = events.filter((e) => e.type === "email.replied" && typeof e.hours === "number").map((e) => e.hours as number);
  const byConf = new Map<string, { label: string; sent: number; bounced: number }>();
  for (const { t, e } of sentCold) {
    const c = (t.people ?? []).find((p) => p.email === e.to)?.emailConfidence ?? "unknown";
    const row = byConf.get(c) ?? { label: c, sent: 0, bounced: 0 };
    row.sent++;
    if (e.status === "bounced") row.bounced++;
    byConf.set(c, row);
  }

  const dayKey = (t: number) => new Date(t).toLocaleDateString("en-CA", { timeZone: config.timezone });
  const days = Array.from({ length: 14 }, (_, i) => ({ day: dayKey(now - (13 - i) * DAY_MS), applied: 0, emailsSent: 0, replies: 0 }));
  const bump = (t: number | undefined, k: "applied" | "emailsSent" | "replies") => {
    if (!t) return;
    const d = days.find((x) => x.day === dayKey(t));
    if (d) d[k]++;
  };
  for (const [, p] of ps) if (ALONG.includes(p.status)) bump(p.appliedAt, "applied");
  for (const r of sent) bump(r.sentAt, "emailsSent");
  for (const { e } of sentCold) if (e.reply) bump(e.reply.at, "replies");

  const byRequest = new Map(targets.flatMap((t) => t.emails.map((e) => [e.request, t.company] as const)));
  const byTo = new Map(targets.flatMap((t) => t.emails.map((e) => [e.to, t.company] as const)));
  const companyOf = (request?: unknown, to?: unknown) => byRequest.get(String(request)) ?? byTo.get(String(to ?? "").split(",")[0].trim());
  const feed = events
    .slice(-400)
    .reverse()
    .map((e) => ({ e, line: eventLine(e, companyOf) }))
    .filter((x): x is { e: JobEvent; line: NonNullable<ReturnType<typeof eventLine>> } => Boolean(x.line))
    .slice(0, 40)
    .map(({ e, line }) => ({ at: e.at, text: line.text, tone: line.tone }));

  return {
    since: events[0]?.at,
    applications,
    outreach,
    you: {
      sent: sent.length,
      dropped: decided.filter((r) => r.status === "dropped").length,
      edited: sent.filter((r) => r.draft).length,
      sendRate: pct(sent.length, decided.length),
      medianDecisionMin: median(decisionMins) !== undefined ? Math.round(median(decisionMins)!) : undefined,
      waiting: reqs.filter((r) => r.status === "new" || r.status === "asked").length,
    },
    medianReplyHours: median(replyHours),
    bounceRate: pct(sentCold.filter(({ e }) => e.status === "bounced").length, sentCold.length),
    finder: [...byConf.values()].sort((a, b) => b.sent - a.sent),
    days,
    feed,
  };
}

const SOURCE_KIND_LABELS: Record<string, string> = { ...SIGNAL_LABELS, posting: "Job posting", warm: "Warm intro", other: "Other" };
const PERSON_LABELS: Record<string, string> = { founder: "Founders and execs", engineer: "Engineers", recruiter: "Recruiters", other: "Others" };
const httpsOnly = (u?: string) => (u && /^https:\/\//i.test(u) ? u : undefined);

/** Hunter's outreach for the dashboard: targets, every email's state, reply rates and the signal feed. */
async function outreachBoard(prepOf: (id: string) => string | undefined): Promise<OutreachBoard> {
  const { targets } = await outreachView(config.dataDir);
  const due = new Set(bumpsDue(targets).map((d) => d.email.request));
  const cards: OutreachCard[] = targets.map((t) => {
    const quiet = t.emails.filter((e) => !e.followupOf && !e.inReplyTo && e.status === "sent" && e.sentAt && !t.emails.some((f) => f.followupOf === e.request));
    const next = quiet.length ? Math.min(...quiet.map((e) => e.sentAt! + BUMP_AFTER_DAYS * 86_400_000)) : undefined;
    return {
      id: t.id,
      company: t.company,
      domain: t.domain,
      about: t.about,
      why: t.why,
      score: t.score,
      note: t.note,
      status: t.status,
      passedByOwner: t.passedByOwner,
      source: { kind: t.source?.kind ?? "other", label: SOURCE_KIND_LABELS[t.source?.kind ?? "other"] ?? t.source?.kind ?? "Other", url: httpsOnly(t.source?.url), posting: t.source?.posting },
      people: (t.people ?? []).map((p) => ({ name: p.name, role: p.role, kind: p.kind, email: p.email, confidence: p.emailConfidence, linkedin: httpsOnly(p.linkedin), why: p.why })),
      emails: t.emails.map((e) => ({ id: e.request, to: e.to, person: e.person, subject: e.subject, kind: e.followupOf ? "bump" : e.inReplyTo ? "reply" : "cold", status: due.has(e.request) ? "bump due" : e.status, at: e.at, sentAt: e.sentAt, repliedAt: e.reply?.at, edited: e.edited, ...(e.status === "waiting" ? { body: e.body, brief: e.brief } : {}) })),
      nextBumpAt: next,
      prepPath: prepOf(t.id),
      updatedAt: t.updatedAt ?? t.createdAt ?? 0,
    };
  });
  const stats = outreachStats(targets);
  const label = (map: Record<string, string>) => (r: { key: string; sent: number; replied: number; rate: number }) => ({ ...r, label: map[r.key] ?? r.key });
  const db = await readData(config.dataDir, "signals.json", { items: {} as Record<string, Signal>, sources: {} as Record<string, SignalSource> });
  const reviewed = await readData(config.dataDir, "signals-reviewed.json", {} as Record<string, { as: string; target?: string }>);
  const now = Date.now();
  const signals: SignalCard[] = Object.values(db.items ?? {})
    .filter((s) => now - s.at < 4 * 86_400_000)
    .sort((a, b) => b.at - a.at)
    .slice(0, 40)
    .map((s) => {
      const r = reviewed[s.id];
      return { id: s.id, kind: s.kind, label: SIGNAL_LABELS[s.kind] ?? s.kind, company: s.company, title: s.title, url: httpsOnly(s.url), at: s.at, hot: isHot(s, now), likes: s.likes, amount: s.amount, state: r?.as === "target" ? "target" : r ? "looked at" : "new", target: r?.target };
    });
  const open = cards.filter((c) => !["passed", "dead"].includes(c.status));
  return {
    targets: open,
    closed: cards.filter((c) => ["passed", "dead"].includes(c.status)).slice(0, 30),
    filedToday: filedToday(targets, now, config.timezone),
    cap: config.outreachDailyCap,
    from: process.env.JOB_MAIL_USER && process.env.JOB_MAIL_PASS ? process.env.JOB_MAIL_USER : "",
    stats: { ...stats, bySource: stats.bySource.map(label(SOURCE_KIND_LABELS)), byPerson: stats.byPerson.map(label(PERSON_LABELS)) },
    bumpsDue: due.size,
    signals,
    signalSources: Object.entries(SIGNAL_LABELS).map(([kind, l]) => ({ kind, label: l, ...(db.sources?.[kind] ?? {}) })),
  };
}

/**
 * The owner passing on an outreach target (or taking it back) from the dashboard. Its own file, so the
 * jobs MCP server, which writes outreach.json, can never lose his decision or overwrite it.
 */
export async function setOutreachPass(id: string, passed: boolean): Promise<void> {
  const k = id.trim().toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(k)) throw new Error("Not a target id.");
  const { targets } = await outreachView(config.dataDir);
  if (!targets.some((t) => t.id === k)) throw new Error("No such target.");
  const d = await readData(config.dataDir, "outreach-owner.json", { passed: {} as Record<string, number> });
  if (passed) d.passed[k] = Date.now();
  else delete d.passed[k];
  await writeData(config.dataDir, "outreach-owner.json", d);
  logEvent(config.dataDir, "target.owner", { target: k, company: targets.find((t) => t.id === k)?.company, action: passed ? "pass" : "restore" });
}

/** Hunter writes the fit into the note ("9/10: ..."), so that's where the score comes from. */
function scoreOf(note?: string): number | undefined {
  const n = Number(/\b(10|[1-9])\s*\/\s*10\b/.exec(note ?? "")?.[1]);
  return n || undefined;
}

/**
 * The owner's go-ahead, read from what he typed: "/apply 3fa9c2", or plain words like "apply to
 * Stripe" or "yeah go ahead and apply". This runs in code on his own message, never in the model,
 * for the same reason approve() does. So it only fires when the words are unambiguous: the message
 * has to open with the go-ahead, with no question or "don't", and name exactly one posting.
 * Anything vaguer returns null and goes to Rook as a normal message, where Hunter's approval check
 * still refuses to submit.
 */
export type ApplyIntent = { go: string; posting: Posting } | { reply: string };

const APPLIABLE = ["shortlisted", "packet-ready", "needs-you"];
const WAITING = ["packet-ready", "needs-you"];
const CONSENT = String.raw`(?:(?:ok(?:ay)?|yes|yeah|yea|yep|yup|sure|alright|cool|great|perfect|nice|sounds good|looks good|lgtm)[\s,.!-]+)*`;
const LEAD_IN = String.raw`(?:(?:please|pls|go ahead(?: and)?|go|you can|let'?s|now|just|do it(?: and)?)[\s,]+)*`;
// "can you apply to X?" is a request, not a question about whether to.
const ASKING = /^\s*(?:hey[\s,]+)?(?:rook[\s,]+)?(?:can|could|would|will) you\s+(?:please\s+)?/i;
const GO_AHEAD = new RegExp(String.raw`^\s*${CONSENT}${LEAD_IN}(?:apply|submit (?:the |my |an )?application)\b(.*)$`, "is");
const NEGATED = /\b(?:don'?t|do not|dont|never|not|no|wait|hold|stop|cancel)\b/i;
const FILLER = new Set("to for at with the a an one job role position posting that this it please pls now and my me them application app there".split(" "));
// Words too common in company names to point at one company by themselves.
const COMMON_NAME_WORDS = new Set("bank health labs systems solutions software technologies technology group global international national american united first data digital capital financial services partners consulting energy media networks security insurance holdings company corporation industries university state city".split(" "));
const COMPANY_SUFFIX = /\b(?:inc|llc|ltd|corp|corporation|co|company|technologies|technology|group|holdings)\b\.?/g;
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];

const norm = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
/** The same posting reached two ways (Lever's page and its /apply form) gets two ids. */
const postingKey = (url: string) => url.toLowerCase().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\/apply$/, "");

/**
 * The choices from the last "which one?", so his answer ("the platform one", "first", "2")
 * resolves in code too. Rook never saw that question, so it couldn't make sense of the answer.
 */
let asked: { ids: string[]; at: number } | undefined;
const ASK_TTL = 10 * 60_000;

export async function applyIntent(text: string): Promise<ApplyIntent | null> {
  const slash = /^\s*\/apply(?:@\w+)?(?:\s+(\S+))?/i.exec(text);
  if (slash) {
    asked = undefined;
    const id = (slash[1] ?? "").toLowerCase();
    const posting = id ? await findPosting(id) : undefined;
    if (!posting) return { reply: id ? `No posting with id "${id}". Ids are the 6-character codes in Hunter's messages.` : "Usage: /apply <id>, with the id from Hunter's message. Or just say \"apply to <company>\"." };
    return checked(id, posting);
  }

  const request = ASKING.exec(text);
  const said = request ? text.slice(request[0].length).replace(/\?+\s*$/, "") : text;
  if (said.includes("?") || NEGATED.test(said)) return null;
  const db = await readJson<Record<string, Posting>>("postings.json", {});
  const m = GO_AHEAD.exec(said);

  // An answer to the last "which one?": short, and it only has to pick among those choices.
  if (asked && Date.now() - asked.at < ASK_TTL && said.trim().split(/\s+/).length <= 8) {
    const choices = asked.ids.filter((id) => db[id]).map((id) => [id, db[id]!] as [string, Posting]);
    const answer = norm(m ? (m[1] ?? "") : said);
    // Without "apply" in it, every word has to be about the choices, so "first, check my email" isn't a pick.
    const known = new Set(choices.flatMap(([id, p]) => [id, ...norm(`${p.company} ${p.title}`).trim().split(" ")]));
    const onTopic = m || answer.trim().split(" ").every((w) => !w || FILLER.has(w) || known.has(w) || /^[1-8](?:st|nd|rd|th)?$/.test(w) || ORDINALS.includes(w) || /^(?:yes|yeah|ok|okay|the|one|do|go|with)$/.test(w));
    const picked = onTopic ? pick(answer, choices) : undefined;
    if (picked) {
      asked = undefined;
      return checked(picked[0], picked[1]);
    }
  }
  if (!m) return null;

  const rest = norm(m[1] ?? "");
  const words = rest.trim().split(" ").filter((w) => w && !FILLER.has(w));

  // An id anywhere in the message wins outright.
  const byId = words.find((w) => /^[0-9a-f]{6}$/.test(w) && db[w]);
  if (byId) return checked(byId, db[byId]!);

  const open = Object.entries(db).filter(([, p]) => APPLIABLE.includes(p.status));
  if (!words.length) {
    // Bare "apply": fine when only one application is waiting on him, which is what he's answering.
    const waiting = open.filter(([, p]) => WAITING.includes(p.status));
    if (waiting.length === 1) return checked(waiting[0]![0], waiting[0]![1]);
    return waiting.length ? whichOne("Which one?", waiting) : null;
  }

  const names = ([, p]: [string, Posting]) => {
    const full = norm(p.company);
    const short = norm(p.company.toLowerCase().replace(COMPANY_SUFFIX, ""));
    if ((full.trim() && rest.includes(full)) || (short.trim().length >= 3 && rest.includes(short))) return true;
    // People say part of the name ("apply to umbrella" for Umbrella Optics). Any distinctive word of
    // it counts; two companies sharing that word end up in "which one?", never a guess.
    return short.trim().split(" ").some((w) => w.length >= 4 && !COMMON_NAME_WORDS.has(w) && words.includes(w));
  };
  const named = sameJobOnce(open.filter(names));
  if (!named.length) {
    const done = Object.entries(db).find((e) => e[1].status === "applied" && names(e));
    // No company named: probably not about a job at all ("apply the fix"), so it's Rook's to read.
    return done ? checked(done[0], done[1]) : null;
  }
  if (named.length === 1) return checked(named[0]![0], named[0]![1]);
  const picked = pick(rest, named);
  if (picked) return checked(picked[0], picked[1]);
  return whichOne(`More than one ${named[0]![1].company} role is open.`, named);
}

/** Two ids for one posting collapse to the one further along (a packet, or parked on him). */
function sameJobOnce(list: [string, Posting][]): [string, Posting][] {
  const byKey = new Map<string, [string, Posting]>();
  for (const e of list) {
    const k = postingKey(e[1].url);
    const have = byKey.get(k);
    if (!have || (WAITING.includes(e[1].status) && !WAITING.includes(have[1].status))) byKey.set(k, e);
  }
  return [...byKey.values()];
}

/** One of these, by position ("first", "2"), id, or title words only it has. */
function pick(said: string, list: [string, Posting][]): [string, Posting] | undefined {
  const words = said.trim().split(" ").filter((w) => w && !FILLER.has(w));
  const id = words.find((w) => list.some(([k]) => k === w));
  if (id) return list.find(([k]) => k === id);
  const position = (w: string) => (/^[1-8](?:st|nd|rd|th)?$/.test(w) ? Number(w[0]) - 1 : ORDINALS.indexOf(w));
  const n = words.map(position).find((i) => i >= 0);
  if (n !== undefined && list[n]) return list[n];
  // Title words that tell them apart: "new grad" is in both Hooli titles, "platform" in one.
  const titleWords = list.map(([, p]) => new Set(norm(p.title).trim().split(" ").filter((w) => w.length >= 3)));
  const scores = titleWords.map((t, i) => words.filter((w) => t.has(w) && titleWords.some((o, j) => j !== i && !o.has(w))).length);
  const best = Math.max(...scores);
  const top = scores.filter((s) => s === best);
  return best > 0 && top.length === 1 ? list[scores.indexOf(best)] : undefined;
}

function whichOne(lead: string, list: [string, Posting][]): ApplyIntent {
  const shown = list.slice(0, 8);
  asked = { ids: shown.map(([id]) => id), at: Date.now() };
  const lines = shown.map(([id, p], i) => `${i + 1}. ${p.company}, ${p.title}  (/apply ${id})`);
  return { reply: `${lead} Which one? Say the number or something from the title, or send its /apply:\n${lines.join("\n")}` };
}

function checked(id: string, posting: Posting): ApplyIntent {
  if (posting.status === "applied") return { reply: `Already applied to ${posting.company}, ${posting.title}.` };
  return { go: id.toLowerCase(), posting };
}

/**
 * What Rook (or Hunter, when the owner is talking to him directly) is told once the go-ahead is
 * recorded. Shared so Telegram and the dashboard start an application the same way.
 */
export function applyBrief(id: string, p: Posting, direct = false): string {
  // Hunter never drives the browser: Courier (his teammate, no vault access) does the form, so a
  // hostile application page can't reach the owner's notes. Hunter prepares the packet and records the outcome.
  return (
    `[the owner approved submitting ONE application to ${p.company}, ${p.title} (${p.url}), id ${id}.]\n` +
    (direct ? "It's yours to run: " : "Hand this to the hunter agent: ") +
    `make sure the packet is ready (write it if not, with every question you can answer from Profile), then hand the submission to the courier agent (Agent tool) with the id ${id}. ` +
    `Courier fills the form from mcp__jobs__application, checks mcp__jobs__approval, submits once and marks it applied. ` +
    `When Courier reports back, update the pipeline note and your memory, and tell the owner what was submitted, or exactly what's left for him if Courier stopped.`
  );
}

export async function approve(id: string): Promise<void> {
  const k = id.trim().toLowerCase();
  const approvals = await readJson<Record<string, { at: number }>>("approvals.json", {});
  approvals[k] = { at: Date.now() };
  await writeAtomic("approvals.json", approvals);
  const p = await findPosting(k);
  logEvent(config.dataDir, "application.approved", { posting: k, company: p?.company, title: p?.title });
}

/**
 * The owner passing on a posting from the dashboard (or taking it back). Its own file: the jobs MCP
 * server writes postings.json and applies this on its next call (applyOwner), so neither process
 * overwrites the other.
 */
export async function setPostingPass(id: string, pass: boolean): Promise<void> {
  const k = id.trim().toLowerCase();
  const p = await findPosting(k);
  if (!p) throw new Error("No such posting.");
  if (pass && ALONG.includes(p.status)) throw new Error("That application is already out.");
  const d = await readJson<Record<string, { action: string; at: number }>>("postings-owner.json", {});
  d[k] = { action: pass ? "pass" : "restore", at: Date.now() };
  await writeAtomic("postings-owner.json", d);
  logEvent(config.dataDir, "posting.owner", { posting: k, company: p.company, title: p.title, action: pass ? "pass" : "restore" });
}

// ---------- follow-ups ----------

/**
 * Applications that have gone quiet. Plain code once a day, so a quiet week costs nothing: Hunter
 * is only woken when something is due, and each posting gets at most one nudge per stage.
 */
const FOLLOW_UP_DAYS = [10, 21];
const DAY = 86_400_000;

interface Applied extends Tracked {
  appliedAt?: number;
}

/** Which applied postings have crossed their next follow-up stage. Pure, for tests. */
export function followUpsDue(db: Record<string, Applied>, nudged: Record<string, number>, now = Date.now()): { id: string; p: Applied; days: number; stage: number }[] {
  return Object.entries(db).flatMap(([id, p]) => {
    if (p.status !== "applied") return [];
    // Postings applied to before appliedAt existed fall back to when the status last changed.
    const days = Math.floor((now - (p.appliedAt ?? p.updatedAt ?? now)) / DAY);
    const stage = FOLLOW_UP_DAYS.filter((d) => days >= d).length;
    return stage > (nudged[id] ?? 0) ? [{ id, p, days, stage }] : [];
  });
}

export function followUpPrompt(due: { id: string; p: Posting; days: number }[]): string {
  const lines = due.map(({ id, p, days }) => `- ${id} · ${p.company} · ${p.title} · applied ${days} days ago`).join("\n");
  return [
    "[Job follow-up check]",
    "These applications have gone quiet. Hand this whole job to the **hunter** agent (Agent tool) with this instruction:",
    `"Follow-up check. No news recorded on these yet:\n${lines}\nFirst search the job-applications inbox (mcp__jobmail) for anything from each company since he applied, and update the tracker if there's a rejection, an interview, an offer or a request (track as rejected, interviewing or offer). For any still silent, draft a short follow-up he could send (email if there's a recruiter or contact address in the thread, otherwise a LinkedIn note), and say who it would go to. Never send anything. Report phone-sized, or NOTHING_TO_SEND if there's nothing worth his time."`,
    "",
    "Then relay Hunter's answer to the owner exactly as he wrote it, signature included. If his answer is NOTHING_TO_SEND, or the agent is unavailable, output exactly NOTHING_TO_SEND.",
  ].join("\n");
}

type Notify = (text: string, files?: OutFile[], source?: string) => Promise<void>;

export function startJobFollowups(notify: Notify): void {
  cron.schedule("0 11 * * *", () => void checkFollowUps(notify).catch((err) => log.warn("job follow-up check failed", (err as Error).message)), { timezone: config.timezone });
  // Checkpoints 3 days out and on the day. Plain code, no Claude run.
  cron.schedule("0 8 * * *", () => void bridgeBoard(null).then((b) => { const m = checkpointNudge(b.checkpoints); return m ? notify(m, undefined, "hunter") : undefined; }).catch((err) => log.warn("checkpoint check failed", (err as Error).message)), { timezone: config.timezone });
  // 8:30 PM leaves time to do one before the 10 PM line. Plain code, no Claude run.
  cron.schedule("30 20 * * *", () => void todayBoard().then((t) => { const m = todayNudge(t); return m ? notify(m, undefined, "hunter") : undefined; }).catch((err) => log.warn("today's inputs check failed", (err as Error).message)), { timezone: config.timezone });
}

async function checkFollowUps(notify: Notify): Promise<void> {
  const db = await readJson<Record<string, Applied>>("postings.json", {});
  const nudged = await readJson<Record<string, number>>("followups.json", {});
  const due = followUpsDue(db, nudged);
  if (!due.length) return;
  // Recorded before the run, so a failed or refused run doesn't nudge the same ones every day.
  for (const d of due) nudged[d.id] = d.stage;
  await writeAtomic("followups.json", nudged);
  log.info(`job follow-ups: waking Hunter for ${due.length} application(s)`);
  const r = await runTask("job-followup", followUpPrompt(due), "haiku");
  if (r.isError) throw new Error(r.text);
  if (r.text && r.text !== "NOTHING_TO_SEND") await notify(r.text, r.files, "hunter");
}

async function writeAtomic(f: string, v: unknown): Promise<void> {
  await fs.mkdir(dir(), { recursive: true });
  const tmp = path.join(dir(), `${f}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(v, null, 1));
  await fs.rename(tmp, path.join(dir(), f));
}
