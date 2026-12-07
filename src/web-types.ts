/**
 * The dashboard's JSON API contract, shared by src/web.ts (server) and
 * src/dashboard/index.html (client, which mirrors these shapes by hand).
 * Timestamps are unix milliseconds unless the name says otherwise.
 *
 * Every request must carry the header `X-Rook: 1`. Browsers can't add a custom
 * header cross-site without a CORS preflight (which the server never answers),
 * so a random web page can't drive Rook through the user's browser.
 */
import type { Habit, HabitsSummary } from "./habits.mjs";

export interface WindowUse {
  utilization: number; // 0..1
  resetsAt?: number; // unix SECONDS
}

/** GET /api/overview: everything the home screen needs, polled every ~20s. */
export interface Overview {
  now: number;
  /** The live browser is waiting for the owner (a captcha, a login), see src/live.ts. */
  handoff?: { reason: string; until: number } | null;
  /** Version of the dashboard page being served now; an open page with another one reloads itself. */
  page?: string;
  /** Courier waiting on a typed answer (src/live.ts), shown on every tab. */
  question?: { text: string; until: number } | null;
  /** Habits Rook has nudged about that are still open (src/habits.ts), shown on every tab. */
  habits?: HabitsBar | null;
  /** Virgil's Reddit replies waiting on Post (src/virgil.ts), shown on every tab. */
  reddit?: number;
  /** Instagram comments worth answering (src/comments.ts). */
  comments?: number;
  /** Discord posts and replies waiting on Send. */
  discordDrafts: number;
  /** Reels waiting on Post to YouTube (src/shorts.ts). */
  shorts: number;
  /** example.com (src/business-watch.ts): bookings, messages and sales since the business page was opened, and a call within the hour. */
  business?: { fresh: number; call?: { id: string; name: string; company?: string | null; startsAt: number; endsAt: number; meetUrl?: string | null } };
  timezone: string;
  service: {
    uptimeSec: number;
    startedAt: number;
    queueDepth: number;
    busy: boolean; // a run is in progress right now
    currentRun?: { label: string; startedAt: number; steps: string[]; agent?: string }; // live progress of the active run; agent = specialist working now
    currentRuns: { label: string; startedAt: number; steps: string[]; agent?: string }[]; // every run going now, oldest first (MAX_PARALLEL_RUNS); currentRun is the newest
    maxParallelRuns: number; // 1 = runs take turns
    chatModel: string;
    jobModel: string;
    fallbackModel?: string;
    permissionMode: string;
    gitSync: boolean;
    vaultDir: string;
    host: string; // server hostname
  };
  limits?: {
    status: string; // "allowed" | "allowed_warning" | "rejected"
    fiveHour?: WindowUse;
    sevenDay?: WindowUse;
    asOf: number;
  };
  usage: {
    today: UsageTotals;
    week: UsageTotals;
    /** Last 14 days, oldest first, in Rook's timezone. Days with no runs are present with zeros. */
    daily: Array<UsageTotals & { date: string }>;
    /** Last 7 days grouped by label ("chat", "wrapup", "job:morning-brief", ...), heaviest first. */
    byLabel: Array<UsageTotals & { label: string }>;
  };
  jobs: JobInfo[];
  sessions: {
    active: Array<{ key: string; channel?: string; agent?: string; turns: number; lastUsed: number; expiresAt: number }>;
    pendingWrapUps: number;
  };
  /**
   * Unchecked boxes in the latest Daily note that has any, most-carried first. Days carried comes
   * from the note's own tag, else from how far back the item appears in the last 14 notes.
   */
  openLoops: Array<{ text: string; note: string; date: string; daysCarried: number }>;
  /** Most recent vault commits (Rook's and the owner's). */
  vaultActivity: Array<{ hash: string; at: number; author: string; subject: string; files: string[] }>;
  /** Last 25 Claude runs, newest first. */
  recentRuns: RunInfo[];
}

export interface UsageTotals {
  runs: number;
  costUsd: number; // API-price equivalent, not billed on the subscription
  tokens: number; // input + output + cache read + cache write
  outputTokens: number;
  errors: number;
}

export interface JobInfo {
  name: string;
  schedule: string; // cron expression
  enabled: boolean;
  model?: string;
  webhook?: boolean; // posts to a Discord channel instead of messaging the owner
  nextRun?: number;
  pendingRetryAt?: number; // waiting for a usage-limit reset
  last?: { at: number; ok: boolean; durationMs: number; sent: boolean; summary: string };
}

export interface RunInfo {
  ts: number;
  label: string;
  channel: string;
  model: string;
  costUsd: number;
  tokens: number;
  numTurns: number;
  durationMs: number;
  isError: boolean;
}

/** GET /api/conversations -> list of days that have a conversation log, newest first. */
export interface ConversationDays {
  days: Array<{ date: string; exchanges: number }>;
}

/** GET /api/conversations/:date (YYYY-MM-DD) -> parsed log for that day. */
export interface ConversationDay {
  date: string;
  entries: Array<
    | { kind: "exchange"; time: string; channel: string; session: string; user: string; rook: string }
    | { kind: "summary"; session: string; text: string }
  >;
}

/** GET /api/daily/latest or /api/daily/:date -> a Daily note, raw markdown. */
export interface DailyNote {
  date: string;
  markdown: string;
  prev?: string; // date of the previous note, for paging
  next?: string;
}

/** GET /api/logs?n=200 -> recent service log lines from memory, oldest first. */
export interface Logs {
  lines: Array<{ ts: number; level: "INFO" | "WARN" | "ERROR"; text: string }>;
}

/**
 * POST /api/chat  body: { message: string }
 * Response: NDJSON stream (one JSON object per line), ending with "reply" or "error":
 */
export type ChatEvent =
  | { type: "queued"; position: number }
  | { type: "progress"; step: string }
  /** A call's reply, sent as soon as it's written so it can be spoken while the turn is still being saved. "reply" follows. */
  | { type: "said"; text: string }
  /** One sentence of a call's reply, sent while Rook is still writing the rest. "said" follows with the whole thing. */
  | { type: "say"; text: string }
  | { type: "reply"; text: string; filesChanged: string[]; freshSession: boolean; durationMs: number; costUsd: number }
  | { type: "error"; message: string; limitResetsAt?: number /* unix SECONDS */ }
  | { type: "stopped" };

// ---------- Agents: Rook's named specialists ----------

/**
 * GET /api/agents -> every specialist in the vault's Agents/ folder (including disabled ones),
 * plus Rook itself first, so the UI can show "the team". Personality and memory are raw
 * markdown from the vault; render them with the Brain reader's renderer.
 */
export interface AgentsList {
  agents: AgentInfo[];
}

export interface AgentInfo {
  name: string; // "Kairo", or "Rook" for the main agent
  id: string; // the slug Rook delegates with ("kairo"); "rook" for Rook
  isRook?: boolean;
  /**
   * Profile picture URL (served at /avatar/<id>, no X-Rook header needed, so it works in <img>),
   * with a cache-busting ?v=. Absent when the agent has none: fall back to the monogram.
   * Specialists: Agents/<Name>/avatar.(png|jpg|webp) in the vault. Rook: images/ in the repo.
   * The images are square photos of marble statues; show them as circles.
   */
  avatar?: string;
  enabled: boolean;
  description: string; // when Rook hands work to them (frontmatter)
  /**
   * The workspace shown on their page, from frontmatter `panel:`. Set by the file rather than the
   * agent's name so a rename keeps working. "jobs" = GET /api/agents/<id>/jobs; "school" = drawn
   * from their memory's Standing and Watch list sections. Absent = no workspace.
   */
  panel?: string;
  /** Id of the specialist they report to, from frontmatter `parent:`. Absent = they report to Rook. */
  parent?: string;
  /** Reads the open web, so it has no vault access and keeps no memory. */
  isolated?: boolean;
  model: string; // "sonnet", "haiku", ... ("inherit" when unset)
  tools?: string[]; // explicit restriction, if any; absent = same tools as Rook
  notePath?: string; // vault path of <Name>.md, openable in the Brain reader (#brain/<path>)
  memoryPath?: string; // vault path of Memory.md
  personality?: string; // markdown body of <Name>.md
  memory?: string; // markdown of Memory.md (absent until their first run)
  memoryUpdatedAt?: number;
  jobs: string[]; // scheduled jobs that hand work to this agent
  /** Working right now (a delegation in progress), with their live steps. */
  active?: { task: string; startedAt: number; steps: string[] };
  /** Recent delegations, newest first (max 20). */
  recent: AgentRun[];
  stats: { runs7d: number; lastRunAt?: number };
}

/** GET /api/agents/<id>/content -> Herald's board. Image files are at /content-asset/<cardId>/<file>. */
export interface ContentBoard {
  posting: boolean;
  dryRun: boolean;
  paused: boolean;
  /** `staleAt`: when the card leaves the board on its own, if it will. */
  cards: (Omit<import("./content.mjs").Card, "spec"> & { staleAt?: number })[];
  score: import("./content.mjs").Scoreboard;
  /** Why the last nightly metrics read failed, usually a missing Instagram permission. */
  metricsError?: string;
  /** Idea cards Herald is making right now, after the owner tapped Make it. */
  making?: string[];
  /** What the owner approved, killed, rewrote or said in the last 30 days, newest first: what Maker and Critic learn from. */
  calls?: import("./content.mjs").Feedback[];
  /** Killed cards whose slot Herald is filling with another idea right now. */
  filling?: string[];
  /** Whether safe posts go out on the owner's silence (the veto window, src/publish.ts). */
  veto?: boolean;
  /** Cards that will go out at their time unless he kills them: id -> postAt. */
  vetoAt?: Record<string, string>;
  /** Whether Herald puts a trending song on posts that have none (src/herald.ts autoPickMusic). */
  autoMusic?: boolean;
  /** The Facebook Login connection that reaches Instagram's music library (src/ig-music.ts). */
  music?: { connected: boolean; expired?: boolean; username?: string; pageName?: string; expiresAt?: number };
  /** The capture inbox, newest first, and which drops Herald hasn't started on yet. */
  captures?: Record<string, any>[];
  capturesWaiting?: { queued: string[]; running: boolean };
}

/** GET /api/content/pulse -> every post, its numbers over time and what Herald made of it (src/pulse.ts). */
export interface PulseBoard {
  posts: (Omit<import("./posts.mjs").Post, "watched" | "captures" | "reactTries"> & {
    n?: Record<string, number>;
    readAt?: number;
    standing?: import("./posts.mjs").Standing;
    /** Its 24 hour count against the usual at 24 hours. */
    day?: number;
    /** Follows in its first 48 hours, an estimate. */
    follows?: number;
    /** Discord, stars and signups while it was in its first 48 hours, an estimate too. */
    led?: Partial<Record<import("./film.mjs").ResultField, number>>;
    note?: import("./posts.mjs").PostNote;
    /** The same idea on other platforms. */
    also: string[];
    files?: string[];
    heard?: string;
    missing?: string;
    /** [age in ms, count] for its first week, and the usual for posts still young. */
    curve: [number, number][];
    usualCurve: [number, number][];
  })[];
  followers: import("./posts.mjs").FollowerRow[];
  account?: import("./pulse.ts").AccountNumbers;
  ig?: { at: number; error?: string };
  x?: { at: number; error?: string };
  tt?: { at: number; error?: string };
  yt?: { at: number; error?: string };
  /** TikTok and Shorts versions ready to upload, by the post or card they came from. */
  kits: import("./kits.mjs").Kit[];
  /** What people said under his Instagram posts, newest first. Strangers' words: shown as text, never as markup. */
  comments: { list: (import("./comments.ts").Comment & { waiting: boolean })[]; error?: string };
  stories: import("./stories.ts").StoryFile;
  /** Clips to film next, and what became of the ones posted. */
  film: (import("./film.mjs").Film & { score?: { key: string; platform: string; value?: number; mult?: number; basis?: string }[] })[];
  planning: boolean;
  hits: import("./film.mjs").Hit[];
  /** Where views lead, each with its change over 1, 7 and 30 days. */
  results: { field: string; label: string; now?: number; change: (number | undefined)[] }[];
  inbound: { at: number; kind: string; channel?: string }[];
  tags: { tag: string; n: number; mult: number }[];
  /** Posts Herald is looking at right now. */
  working: string[];
  checking: boolean;
  runsToday: number;
  runsMax: number;
  /** Over the last 1, 7 and 30 days. Missing until there's a reading from back then. */
  gained: Record<import("./posts.mjs").PostPlatform, (number | undefined)[]>;
  followed: Record<import("./posts.mjs").PostPlatform, (number | undefined)[]>;
}

/** GET /api/agents/<id>/jobs -> Hunter's tracker, read-only. Approving stays in Telegram (src/hunt.ts). */
export interface JobBoard {
  postings: JobCard[]; // everything past "new", most recently touched first
  unreviewed: number; // scanned but not scored yet
  answers: FiledAnswer[]; // the owner's answers to Courier's questions, newest first (src/answers.ts)
  answersPath: string; // the vault note they're filed in
  sources: JobSource[]; // where postings come from and how each source is doing, best first
  lastScanAt?: number;
  outreach: OutreachBoard;
  tracking: JobTracking;
  today: TodayInputs;
  bridge: BridgeIncome;
  checkpoints: JobCheckpoint[];
}

/** Track B money (src/bridge.mjs): what's actually been paid, logged by the owner or by Hunter from what the owner said. */
export interface BridgeIncome {
  live: boolean; // a B source is working or paid, or anything's been logged
  total: number;
  month: number;
  setAside: number; // the tax share of the total
  setAsideRate: number; // 0.3
  sources: { source: string; total: number; payments: number; hours?: number; perHour?: number; first: string; last: string }[];
  entries: { id: string; paidOn: string; amount: number; source: string; hours?: number; note?: string; by: "hunter" | "owner" }[]; // newest first, up to 30
  bSources: string[]; // names of Track B companies in the tracker, for the log form's suggestions
}

/** A dated goal from the plan (src/bridge.mjs checkpoints), shown as a countdown. */
export interface JobCheckpoint {
  id: string;
  date: string; // YYYY-MM-DD
  text: string;
  kind: string; // b-live | a-interview | manual
  ifMissed?: string;
  met: boolean;
  auto: boolean; // met on its own (B pays, an interview), not marked
  daysLeft: number; // negative once past
}

/** The owner's daily job inputs (src/hunt.ts todayBoard): Hunter lines them up, the owner ticks them, 3 a day by 10 PM. */
export interface TodayInputs {
  day: string; // YYYY-MM-DD in the owner's timezone
  goal: number;
  done: number;
  mix: { A: number; B: number; live: boolean }; // live: a Track B source is working or paid
  items: TodayInput[];
  logged: { text: string; track: "A" | "B"; at: number }[]; // inputs the owner did on his own and logged
}

export interface TodayInput {
  key: string; // posting id, else the text: what a tick is filed under
  track: "A" | "B";
  text: string;
  why?: string;
  id?: string;
  url?: string; // https only
  done: boolean;
  auto?: boolean; // done because he gave /apply on it today
}

/** The whole hunt, measured (src/hunt.ts jobTracking, from data/jobs/events.jsonl and the trackers). */
export interface JobTracking {
  since?: number; // when the event log starts
  applications: { label: string; count: number }[]; // scored > 8+ > applied > interviews > offers
  outreach: { label: string; count: number }[]; // companies > people > drafted > sent > replied > talking
  you: { sent: number; dropped: number; edited: number; sendRate?: number; medianDecisionMin?: number; waiting: number };
  medianReplyHours?: number;
  bounceRate?: number; // percent of sent cold emails
  finder: { label: string; sent: number; bounced: number }[]; // by how sure the address was
  days: { day: string; applied: number; emailsSent: number; replies: number }[]; // the last 14, oldest first
  feed: { at: number; text: string; tone: "good" | "bad" | "you" | "" }[]; // newest first
}

/** One place Hunter finds postings (src/jobs-mcp.mjs scan), for the Sources strip on his page. */
export interface JobSource {
  kind: string; // "simplify" | "boards" | "workday" | "smartrecruiters" | "hn" | "linkedin" | "manual"
  label: string;
  total: number; // postings from it in the tracker
  strong: number; // scored 8 or more
  applied: number; // applied or further along
  unscored: number;
  lastFound?: number; // on the last scan: new postings that got past the filters
  lastAutoPassed?: number;
  errors: string[]; // from the last scan
  note?: string; // how the source is set up, when that's on the owner (LinkedIn alerts)
  waiting?: boolean; // set up isn't done yet

}

/** GET /api/dictionary: the owner's words, alphabetical (src/dictionary.ts). */
export interface Dictionary {
  path: string; // the vault note
  entries: DictionaryEntry[];
}

export interface DictionaryEntry {
  word: string;
  pronunciation?: string; // "ar-muh-men-TAIR-ee-um"
  definition: string;
  added?: string; // YYYY-MM-DD
}

/** One question Courier asked mid-application and what the owner said. */
export interface FiledAnswer {
  when: string; // "2026-11-12 18:10"
  posting: string; // "Acme Corp, Software Engineer (a1b2c3)"
  question: string;
  answer: string;
}

export interface JobCard {
  id: string; // what /apply takes
  company: string;
  title: string;
  locations: string[];
  url?: string; // https only; employer-supplied, so never trust anything else in an href
  status: string;
  score?: number; // 1-10, read from "9/10" in the note
  note?: string;
  posted?: number;
  updatedAt: number;
  packetPath?: string; // vault path of the application packet, openable in the Brain reader
  prepPath?: string; // vault path of Hunter's interview prep note, once there's an interview
  track: "A" | "B"; // A: full-time career, B: part-time or contract income now
  stage?: string; // track B: which step of getting paid (src/jobs-mcp.mjs B_STAGES)
}

/** Hunter's outreach (src/outreach.mjs): emailing real people at companies that are hiring. Part of JobBoard. */
export interface OutreachBoard {
  targets: OutreachCard[]; // not passed or dead, most recently touched first
  closed: OutreachCard[]; // passed or dead, newest first, for Restore
  filedToday: number; // cold emails filed today
  cap: number; // the daily cap
  from: string; // the address they go out from, "" = his main Gmail
  stats: { sent: number; replied: number; bounced: number; bySource: OutreachRate[]; byPerson: OutreachRate[] };
  bumpsDue: number;
  signals: SignalCard[]; // the last few days of hiring signals, newest first
  signalSources: { kind: string; label: string; at?: number; found?: number; error?: string }[];
}

export interface OutreachRate {
  key: string; // a lead source ("hn-job", "funding"...) or who got it ("founder", "engineer"...)
  label: string;
  sent: number;
  replied: number;
  rate: number; // percent
}

export interface OutreachCard {
  id: string;
  company: string;
  domain?: string;
  about?: string; // what the company does, stage, size, where
  why?: string;
  score?: number;
  note?: string;
  status: string; // researching | ready | contacted | replied | interviewing | passed | dead
  passedByOwner: boolean;
  source: { kind: string; label: string; url?: string; posting?: string };
  people: { name: string; role?: string; kind?: string; email?: string; confidence?: string; linkedin?: string; why?: string }[];
  emails: { id: string; to: string; person?: string; subject: string; kind: "cold" | "bump" | "reply"; status: string; at: number; sentAt?: number; repliedAt?: number; body?: string; brief?: string; edited?: boolean }[];
  nextBumpAt?: number; // when a quiet cold email becomes due for its one bump
  prepPath?: string;
  updatedAt: number;
}

export interface SignalCard {
  id: string;
  kind: string;
  label: string;
  company: string;
  title: string;
  url?: string;
  at: number;
  hot: boolean;
  likes?: number;
  amount?: number;
  state: "new" | "looked at" | "target";
  target?: string;
}

/** GET /api/agents/<id>/leads -> Scraper's lead list (src/leads.mjs), best first. POST /api/leads/<id>/status { status } moves one. */
export interface LeadsBoard {
  leads: LeadRow[];
  counts: Record<string, number>; // per status
  total: number;
  hot: number; // pays for leads with nothing to follow up, not skipped
  /** Apify spend this month, when live ad checks are set up (APIFY_TOKEN). */
  adBudget?: { used: number; cap: number; resets?: string };
}

export interface LeadRow {
  id: string;
  domain: string;
  name: string;
  url?: string; // the spa's site, from a crawl; still check it's http(s) before using it in an href
  city?: string;
  state?: string;
  status: "researching" | "unverified" | "qualified" | "ready" | "contacted" | "replied" | "booked" | "skip";
  score?: number; // 0-10 fit for speed to lead
  why?: string[]; // what earned the score
  hot?: boolean; // ads (live or a form-fill pixel) + a way in for leads + nothing that follows up
  chain?: boolean;
  owner?: { name: string; role?: string; source?: string; verified: boolean };
  email?: { address: string; source?: string; verified: boolean; generic: boolean; mx: boolean };
  reviews?: { count: number; rating?: number; source?: string };
  ads?: {
    runs: "yes" | "no" | "not checked";
    source?: string; // Ad Library link (from code) or the page the model cited
    by?: "apify"; // checked in the Ad Library by code, rather than reported by the model
    count?: number | string; // "6+" when there are more than we fetched
    since?: string; // YYYY-MM-DD of the oldest live ad
    ctas?: string[];
    instantForm?: boolean; // the buttons suggest Meta instant forms
    landing?: string[];
    offer?: string; // the advertiser's own ad text: display as a quote only
  };
  notes?: string;
  checks?: string[]; // why a field stayed unverified
  signals?: {
    metaPixel: boolean;
    googleAds: boolean;
    tiktokPixel: boolean;
    leadEvents: string[]; // pixel events that fire on a form fill ("Meta Lead")
    offers: { url: string; label: string }[]; // promo pages linked from the home page
    formsTo: { crm: string[]; plain: string[] }; // where form submissions land
    noFollowUp: boolean;
    forms: string[];
    booking: string[];
    responders: string[]; // chat or lead-response tools already on the site
    social: Record<string, string>;
    phones: string[];
    otherEmails: string[];
    npi?: { npi: string; org: string; official?: string; title?: string; url: string };
    pages?: number;
  };
  updatedAt: number;
}

/** GET /api/agents/<id>/portfolio -> Argus's panel, read-only. { empty: true } until the first CSV is imported. */
export type PortfolioBoard = { empty: true } | PortfolioData;

export type PortfolioPeriod = "1m" | "3m" | "6m" | "ytd" | "1y";

export interface PortfolioData {
  empty?: undefined;
  source: "snaptrade" | "csv";
  retrievedAt: number;
  syncedAt: number | null; // SnapTrade's own last holdings sync, never presented as brokerage's
  notices: string[]; // failed accounts and anything else that makes these numbers incomplete
  activity: PortfolioActivity[] | null; // null when there's no SnapTrade, or it failed
  news: { symbol: string; title: string; source: string; url?: string; at: number }[]; // outside text: render it escaped, and only https links
  earnings: { symbol: string; date: string; when: string; estimate: string }[] | null;
  valueHistory: { date: string; value: number; exact: boolean }[]; // exact = saved by Rook; otherwise SnapTrade's estimate
  asOf: string; // when brokerage says the CSV was downloaded
  ageDays: number;
  session: number; // the latest market session the prices come from
  total: number;
  dayChange: number;
  dayPct: number; // a fraction, like every percentage here
  cash: number;
  top5: number;
  positions: number;
  accounts: number;
  cost: number;
  gain: number;
  benchmark: { symbol: string; returns: Partial<Record<PortfolioPeriod, number | null>> };
  starts: Record<PortfolioPeriod, number>;
  holdings: PortfolioHolding[];
  series: { dates: number[]; portfolio: number[]; benchmark: number[] }; // today's shares valued each day, so returns are of the holdings, not of the owner's trades
  noPrice: string[];
}

export interface PortfolioActivity {
  date: string;
  type: string;
  symbol: string;
  units: number | null;
  price: number | null;
  amount: number | null;
  currency: string;
}

export interface PortfolioHolding {
  symbol: string;
  name: string;
  kind: "security" | "cash" | "option" | "other";
  price: number | null;
  value: number;
  weight: number;
  cost: number | null;
  gain: number | null;
  gainPct: number | null;
  dayPct: number | null;
  dayLagged: boolean; // a fund whose last price is from before the latest session
  returns: Partial<Record<PortfolioPeriod, number | null>>;
  spark: number[];
}

export interface AgentRun {
  at: number;
  task: string; // the short description Rook gave the delegation
  durationMs?: number;
  via: string; // what triggered it: "chat", "job:school-check", ...
  ok?: boolean;
}

/*
 * Live progress now attributes a subagent's steps: while Kairo works, Overview.service.currentRun
 * steps and the chat stream's progress events read "Kairo: reading Canvas" (agent name, colon,
 * step), and the delegation itself reads "handing to Kairo: <task>". Overview.service.currentRun
 * also gains `agent?: string` (the name of the specialist working right now, if any).
 */

// ---------- System: the machine Rook runs on ----------

/**
 * GET /api/system -> hardware, OS and live resource use of the host. Cheap enough to poll every
 * ~5s while the System tab is open. Optional fields are missing when the host can't report them
 * (e.g. no GPU, no temperature sensors, or running on Windows during development).
 */
export interface SystemInfo {
  sampledAt: number;
  host: {
    hostname: string;
    os: string; // e.g. "Ubuntu 24.04.1 LTS"
    kernel: string; // e.g. "6.8.0-45-generic"
    arch: string; // "x64", "arm64"
    platform: string; // "linux", "win32"
    model?: string; // vendor + product, e.g. "Acme Mini PC"
    virtualization?: string; // "kvm", "wsl", ... when virtualised
    bootedAt: number;
    uptimeSec: number;
    timezone: string;
  };
  cpu: {
    model: string;
    cores: number; // physical, when known
    threads: number; // logical
    mhz?: number;
    usagePct: number; // 0..100 across all threads, sampled over ~0.5s
    perThreadPct: number[];
    load: [number, number, number]; // 1/5/15 min load average (0s on Windows)
    tempC?: number;
  };
  memory: { totalBytes: number; usedBytes: number; availableBytes: number; swapTotalBytes: number; swapUsedBytes: number };
  disks: Array<{ mount: string; device: string; fs: string; sizeBytes: number; usedBytes: number }>;
  gpus: Array<{ name: string; vendor?: string; driver?: string; memTotalMB?: number; memUsedMB?: number; utilPct?: number; tempC?: number }>;
  network: Array<{ name: string; addresses: string[]; mac?: string; rxBytes?: number; txBytes?: number; tailscale?: boolean }>;
  temps: Array<{ label: string; c: number }>;
  software: { node: string; claude?: string; tailscale?: string; rookCommit?: string; rookCommitSubject?: string };
  process: { pid: number; rssBytes: number; heapUsedBytes: number; uptimeSec: number };
  /**
   * What's running right now, busiest first (like `top`): CPU % is measured since the previous
   * poll (100 = one full thread), so it reflects current use, not a lifetime average. Processes
   * with the same name, service and user are one row (`members` lists them; the row's pid,
   * command and keep are its busiest member's, CPU and memory are totals). Top 25 rows, kernel
   * threads left out. Linux only; empty elsewhere. `tag` marks rows worth recognising at a glance.
   */
  processes: Array<{
    pid: number;
    user: string;
    name: string;
    command: string; // full command line, trimmed
    cpuPct: number;
    memBytes: number; // resident
    startedAt: number;
    tag?: "rook" | "claude" | "tailscale" | "desktop" | "system";
    /** The systemd service it belongs to; stopping that is what keeps it from coming back. */
    unit?: { name: string; scope: "system" | "user" };
    /** Why the dashboard won't end it (the machine or KeepOS needs it). Absent means it can be ended. */
    keep?: string;
    members?: Array<{ pid: number; command: string; cpuPct: number; memBytes: number; startedAt: number; keep?: string }>;
  }>;
  processCount: number;
  /** Kernel threads, counted but not listed. */
  kernelThreads: number;
}

/** POST /api/processes/:pid/kill {name, startedAt, force} -> whether it's gone. */
export interface KillResult { ok: true; gone: boolean; message: string }
/** POST /api/services/stop {name, scope, disable} */
export interface StopServiceResult { ok: true; message: string }

// ---------- Brain: the vault as Obsidian shows it ----------

/**
 * GET /api/brain/index -> the whole vault graph. Small: ~300 notes, a few thousand edges.
 * Node ids are vault-relative paths ("People/Jane.md"); unresolved link targets (notes that
 * don't exist yet, which Obsidian shows as ghost nodes) get ids like "?Some Name".
 */
export interface BrainIndex {
  builtAt: number;
  notes: BrainNode[];
  /** Undirected-for-display links: [sourceIndex, targetIndex, count, coEdits?] into `notes`. Duplicates merged.
   *  coEdits = commits in the last 120 days that changed both notes (the link thickens with it). */
  edges: Array<[number, number, number] | [number, number, number, number]>;
  /** Obsidian colour groups, first match wins: a note whose path starts with any prefix gets the colour. */
  groups: Array<{ name: string; prefixes: string[]; color: string /* #rrggbb */ }>;
  folders: string[]; // top-level folders, for filters
}

/** GET /api/brain/firing?since=<seq> -> the live layer of the Brain page (polled while it's open). */
export interface BrainFiring {
  seq: number; // pass back as since
  /** Notes (or folders, for a search; "" = the whole vault) a run touched, oldest first. agent = the specialist that did. */
  events: Array<{ seq: number; at: number; path: string; kind: "read" | "write" | "search"; agent?: string }>;
  agents: string[]; // specialists working right now, by display name
  runs: Array<{ label: string; agent?: string; step?: string; startedAt: number }>;
}

export interface BrainNode {
  id: string; // vault path, or "?Name" for an unresolved link target
  title: string; // file name without .md
  folder: string; // top-level folder ("" for root notes)
  unresolved?: boolean;
  mtime?: number;
  touched?: number; // last git commit that changed it (else mtime): the graph's heat
  size?: number; // bytes
  degree: number; // links in + out (merged), drives node size
}

/** GET /api/brain/note?path=People/Jane.md -> one note, ready to read. */
export interface BrainNote {
  path: string;
  title: string;
  folder: string;
  mtime: number;
  frontmatter?: string; // raw YAML between the --- fences, without the fences
  markdown: string; // body without frontmatter
  raw?: string; // the whole file, frontmatter included, exactly as on disk
  /**
   * Every [[target]] / ![[target]] in the body, keyed by the raw target text (before any "|" or "#"),
   * mapped to the vault path it resolves to, or null if unresolved. Use it to make wikilinks clickable.
   * Attachment targets (images, pdf) resolve to their vault path too; load them from /vault-file/<path>.
   */
  links: Record<string, string | null>;
  backlinks: Array<{ path: string; title: string; context: string /* the line that links here, trimmed */ }>;
  outgoing: string[]; // resolved note paths this note links to, unique
}

/** GET /api/brain/search?q=... -> title matches first, then full-text matches. Max 40 results. */
export interface BrainSearch {
  q: string;
  results: Array<{ path: string; title: string; folder: string; titleMatch: boolean; snippets: string[] /* up to 3 matching lines */ }>;
}

/**
 * GET /vault-preview/<vault path>.pdf -> page one as a PNG, 404 if pdftoppm isn't installed.
 *   ?page=N -> page N at 150 dpi, with the page count in an x-pdf-pages header (the dashboard's PDF viewer). /chat-image/<pdf>?page=N too.
 * GET /vault-file/<vault path> -> raw attachment (png, jpg, gif, webp, svg, pdf). No X-Rook header
 * needed, so it works in <img src>. Only files that exist in the vault index are served.
 */

/** POST /api/chat/new ->{ ok: true, report?: string } after the dashboard conversation's wrap-up. */
/** POST /api/jobs/:name/run -> { ok: true } immediately; the job's message goes to Telegram as usual. */
/** GET /api/today -> Today (src/today.ts): the home screen's sections, each a value or null. Starts no Claude run. */
/** GET /api/weather?lat=&lon= -> { weather: Weather | null } (src/weather.ts). Both optional; without them, the configured fallback. */
/** GET /api/health -> { ok: true } (no X-Rook header needed). */

/** GET /api/habits: today, streaks, history and reading (src/habits.ts, engine in src/habits.mjs). */
export interface HabitsBoard extends HabitsSummary {
  /** Book id → its cover image on this server (src/covers.ts), for books that have one. */
  covers: Record<string, string>;
  /** Book id → its refresher guide (src/guides.ts): being written, ready, or failed. */
  guides: Record<string, { state: "writing" | "ready" | "failed"; at: number }>;
  paused: Habit[];
  path: string;
  sweepAt: string;
  nudgesOn: boolean;
  /** Habit id → when Rook nudged about it today. */
  nudged: Record<string, number>;
  /** Habit id → HH:MM of today's nudge still to come. */
  nextNudge: Record<string, string>;
}

export interface HabitsBar {
  open: number;
  total: number;
  waiting: Array<{ id: string; name: string; icon: string; by: string }>;
  /** A book Rook asked "still reading it?" about, still unanswered. Answered on any tab or in Telegram. */
  book?: { id: string; title: string; idle: number; page: number } | null;
}
