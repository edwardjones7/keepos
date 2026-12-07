import fs from "node:fs/promises";
import path from "node:path";
import cron from "node-cron";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { earnings, filings, headlines } from "./market-news.mjs";
import * as vault from "./vault.ts";
import { liveMoves, watchSnapshot } from "./portfolio.mjs";
import { runTask } from "./rook.ts";
import type { OutFile } from "./outbox.ts";

/**
 * The market watcher: plain code polls prices, SEC filings and headlines all day, and Argus only
 * runs when something trips, to judge whether it's a good play, a bad one, or nothing.
 *
 * Nothing from outside reaches the prompt. Rook runs with full shell access and a headline is
 * anyone's text, so an event carries only checked tickers, numbers, SEC form types and the fixed
 * topic names below. Iris reads the real articles, in a sandbox with no vault and no shell.
 *
 * Each Argus run costs the owner's shared usage, so runs are capped. Only a notable event messages
 * him, and only with Argus's read on it: a holding moving 5%+, a new SEC filing, earnings inside
 * 48 hours, or one of his own watch levels. Everything else, and anything Argus couldn't look at
 * (cap hit, run failed), goes to Argus's memory instead. Bare "no analysis" alerts were 83% ignored
 * (P-20261205-2). State in data/market-watch.json survives restarts.
 */
const TICK = "*/5 * * * *";
const MOVE_STEP = 0.05; // a holding alerts at 5%, again at 10%, and so on
const MIN_WEIGHT = 0.02; // below this a holding can't change the picture
const PORTFOLIO_STEP = 0.025;
const WATCH_STEP = 0.07; // tickers he doesn't own need a bigger move to matter
const NEWS_MIN_WEIGHT = 0.03;
const FILINGS_EVERY_MIN = 15;
const NEWS_EVERY_MIN = 30;
const MAX_RUNS_PER_DAY = 4;
const RUN_GAP_MS = 45 * 60_000;
const SEVERE_MOVE = 0.1;
const SEVERE_PORTFOLIO = 0.04;
/** No alerts overnight. Whatever turns up waits for the morning. */
const ALERT_FROM_HOUR = 7;
const ALERT_TO_HOUR = 22;
const SEEN_KEPT = 3000;
const FILING_FORMS = new Set(["8-K", "6-K", "SC 13D"]);
const EARNINGS_WITHIN_MS = 48 * 3600_000;
const ALERT_LOG_KEPT = 40;

/** Headlines that can change a thesis. Generic "why it's down" pieces are left to the price trigger. */
const TOPICS: [string, RegExp][] = [
  ["guidance change", /\b(cuts?|raises?|lowers?|slashes|withdraws?)\b.{0,30}\b(guidance|outlook|forecast)\b/i],
  ["merger or acquisition", /\b(to acquire|acquisition of|merger|takeover|buyout)\b/i],
  ["leadership change", /\b(ceo|cfo)\b.{0,30}\b(resigns?|steps? down|ousted|fired|departs?|to leave)\b/i],
  ["analyst rating change", /\b(downgrades?|upgrades?|downgraded|upgraded)\b/i],
  ["legal or regulatory trouble", /\b(sec (probe|charges|investigation)|subpoena|antitrust|fraud|class action|doj)\b/i],
  ["bankruptcy or going concern", /\b(bankruptcy|chapter 11|going concern)\b/i],
  ["dilution", /\b(share offering|secondary offering|stock offering|dilution)\b/i],
  ["product recall or safety", /\b(recall|fda (rejects?|approves?|approval))\b/i],
  ["short seller report", /\b(short[- ]seller|short report)\b/i],
  ["dividend or buyback change", /\b(dividend (cut|suspended|hike|raised)|buyback)\b/i],
];

export const topicOf = (title: string): string | undefined => TOPICS.find(([, re]) => re.test(title))?.[0];

export interface MarketEvent {
  key: string;
  line: string; // safe to put in a prompt: built only from checked values
  severe: boolean;
  /** Worth messaging the owner about, with Argus's read. The rest only goes to Argus's memory. */
  notable?: boolean;
  at: number;
}

export interface WatchState {
  seen: string[];
  pending: MarketEvent[];
  primed: boolean;
  runsDate: string;
  runs: number;
  lastRun: number;
  lastFilings: number;
  lastNews: number;
  lastEarnings?: string;
}

export const emptyState = (): WatchState => ({ seen: [], pending: [], primed: false, runsDate: "", runs: 0, lastRun: 0, lastFilings: 0, lastNews: 0 });

export interface Holding { symbol: string; weight: number; dayPct: number | null }
export interface Target { symbol: string; below?: number; above?: number }

const pct = (n: number) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`;
/** The last thing between the outside world and a prompt: anything else is dropped. */
const safeSymbol = (s: string) => /^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(s);

function fresh(state: WatchState, key: string, line: string, severe: boolean, out: MarketEvent[], now: number, notable = false) {
  if (state.seen.includes(key)) return;
  state.seen.push(key);
  out.push({ key, line, severe, notable, at: now });
}

/** Price triggers. One alert per step, per direction, per day, so a falling stock doesn't repeat itself. */
export function priceEvents(state: WatchState, date: string, holdings: Holding[], portfolioPct: number | null, watch: { symbol: string; price: number; dayPct: number | null }[], targets: Target[], now = Date.now()): MarketEvent[] {
  const out: MarketEvent[] = [];
  for (const h of holdings) {
    if (h.dayPct == null || !safeSymbol(h.symbol) || h.weight < MIN_WEIGHT) continue;
    const step = Math.floor(Math.abs(h.dayPct) / MOVE_STEP);
    if (step < 1) continue;
    const dir = h.dayPct > 0 ? "up" : "down";
    fresh(state, `move:${h.symbol}:${date}:${dir}:${step}`, `${h.symbol} is ${pct(h.dayPct)} today, and it's ${(h.weight * 100).toFixed(1)}% of the portfolio`, Math.abs(h.dayPct) >= SEVERE_MOVE, out, now, true);
  }
  if (portfolioPct != null) {
    const step = Math.floor(Math.abs(portfolioPct) / PORTFOLIO_STEP);
    if (step >= 1) fresh(state, `portfolio:${date}:${portfolioPct > 0 ? "up" : "down"}:${step}`, `The whole portfolio is ${pct(portfolioPct)} today`, Math.abs(portfolioPct) >= SEVERE_PORTFOLIO, out, now);
  }
  for (const w of watch) {
    if (!safeSymbol(w.symbol)) continue;
    if (w.dayPct != null && Math.abs(w.dayPct) >= WATCH_STEP) {
      fresh(state, `watchmove:${w.symbol}:${date}:${w.dayPct > 0 ? "up" : "down"}`, `${w.symbol}, on his watchlist, is ${pct(w.dayPct)} today`, false, out, now);
    }
    const t = targets.find((x) => x.symbol === w.symbol);
    if (t?.below != null && w.price <= t.below) fresh(state, `target:${w.symbol}:below:${t.below}`, `${w.symbol} fell to $${w.price.toFixed(2)}, through his watch level of $${t.below}`, false, out, now, true);
    if (t?.above != null && w.price >= t.above) fresh(state, `target:${w.symbol}:above:${t.above}`, `${w.symbol} rose to $${w.price.toFixed(2)}, through his watch level of $${t.above}`, false, out, now, true);
  }
  return out;
}

export function filingEvents(state: WatchState, items: { symbol: string; form: string; url: string }[], now = Date.now()): MarketEvent[] {
  const out: MarketEvent[] = [];
  for (const f of items) {
    if (!safeSymbol(f.symbol) || !FILING_FORMS.has(f.form)) continue;
    fresh(state, `filing:${f.url}`, `${f.symbol} filed a new ${f.form} with the SEC`, false, out, now, true);
  }
  return out;
}

/** One alert per topic per ticker per day: ten outlets on the same story is still one story. */
export function newsEvents(state: WatchState, date: string, items: { symbol: string; title: string }[], now = Date.now()): MarketEvent[] {
  const out: MarketEvent[] = [];
  for (const n of items) {
    const topic = topicOf(n.title);
    if (!topic || !safeSymbol(n.symbol)) continue;
    fresh(state, `news:${n.symbol}:${topic}:${date}`, `${n.symbol} has headlines about a ${topic}`, false, out, now);
  }
  return out;
}

/** Earnings for a holding inside the next 48 hours, once per report. */
export function earningsEvents(state: WatchState, items: { symbol: string; date: string; when: string }[], now = Date.now()): MarketEvent[] {
  const out: MarketEvent[] = [];
  for (const e of items) {
    if (!safeSymbol(e.symbol) || !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) continue;
    // The calendar date is the report day; noon UTC keeps "inside 48h" from slipping a day either way.
    if (Date.parse(`${e.date}T12:00:00Z`) - now > EARNINGS_WITHIN_MS) continue;
    const when = e.when === "before the open" || e.when === "after the close" ? ` ${e.when}` : "";
    fresh(state, `earnings:${e.symbol}:${e.date}`, `${e.symbol}, which he holds, reports earnings on ${e.date}${when}`, false, out, now, true);
  }
  return out;
}

/** Whether Argus can run now. A severe event skips the gap, never the daily cap. */
export function canRun(state: WatchState, date: string, severe: boolean, now = Date.now()): boolean {
  const used = state.runsDate === date ? state.runs : 0;
  if (used >= MAX_RUNS_PER_DAY) return false;
  return severe || now - state.lastRun >= RUN_GAP_MS;
}

/** "- AMD below 150 | why" in Argus's Watchlist note. Exported for tests. */
export function parseWatchlist(md: string): Target[] {
  const out: Target[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\s*-\s+([A-Z][A-Z0-9.\-]{0,11})\b(.*)$/.exec(line);
    if (!m) continue;
    const below = /\bbelow\s+\$?(\d+(?:\.\d+)?)/i.exec(m[2]), above = /\babove\s+\$?(\d+(?:\.\d+)?)/i.exec(m[2]);
    out.push({ symbol: m[1], ...(below ? { below: Number(below[1]) } : {}), ...(above ? { above: Number(above[1]) } : {}) });
  }
  return out.slice(0, 30);
}

export function alertPrompt(lines: string[]): string {
  return [
    "[Market alert]",
    "The market watcher tripped. Hand this whole job to the **argus** agent (Agent tool) with this instruction:",
    `"Market alert. These just happened:\n${lines.map((l) => `- ${l}`).join("\n")}\nFollow your instructions for a market alert. Decide if any of this is a good play, a bad play, or nothing."`,
    "",
    "Then relay Argus's answer to the owner exactly as he wrote it, signature included. If his answer is NOTHING_TO_SEND, or the agent is unavailable, output exactly NOTHING_TO_SEND.",
  ].join("\n");
}

type Notify = (text: string, files?: OutFile[], source?: string) => Promise<void>;
const stateFile = () => path.join(config.dataDir, "market-watch.json");

async function loadState(): Promise<WatchState> {
  return fs.readFile(stateFile(), "utf8").then((raw) => ({ ...emptyState(), ...JSON.parse(raw) }), () => emptyState());
}

async function saveState(s: WatchState) {
  s.seen = s.seen.slice(-SEEN_KEPT);
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(stateFile(), JSON.stringify(s));
}

const parts = (now: Date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, weekday: "short", hour: "numeric", hourCycle: "h23", minute: "numeric", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekend: p.weekday === "Sat" || p.weekday === "Sun" };
};

async function watchlist(): Promise<Target[]> {
  const raw = await fs.readFile(path.join(config.vaultDir, config.agentsDir, "Argus", "Watchlist.md"), "utf8").catch(() => "");
  return parseWatchlist(raw);
}

/** Everything new since the last tick. Run from the cron and from a dry run. */
export async function scan(state: WatchState, now = new Date()): Promise<MarketEvent[]> {
  const { date, hour, minute, weekend } = parts(now);
  const open = !weekend && (hour > 9 || (hour === 9 && minute >= 30)) && hour < 16;
  const t = now.getTime();
  const events: MarketEvent[] = [];
  const snap = await watchSnapshot(config.dataDir);
  const targets = await watchlist();

  if (open) {
    const held = new Set(snap.holdings.map((h) => h.symbol));
    const others = targets.filter((x) => !held.has(x.symbol)).map((x) => x.symbol);
    const moves = await liveMoves(others);
    const watch = [...moves].map(([symbol, m]) => ({ symbol, price: m.price, dayPct: m.today ? m.dayPct : null }));
    events.push(...priceEvents(state, date, snap.holdings, snap.dayPct, watch, targets, t));
  }

  const symbols = [...new Set([...snap.holdings.map((h) => h.symbol), ...targets.map((x) => x.symbol)])];
  const quiet = hour < ALERT_FROM_HOUR || hour >= ALERT_TO_HOUR;
  if (!quiet && process.env.SEC_CONTACT && t - state.lastFilings >= FILINGS_EVERY_MIN * 60_000) {
    state.lastFilings = t;
    const { items } = await filings(symbols, 3);
    const found = filingEvents(state, items, t);
    if (state.primed) events.push(...found);
  }
  if (!quiet && t - state.lastNews >= NEWS_EVERY_MIN * 60_000) {
    state.lastNews = t;
    const big = new Set([...snap.holdings.filter((h) => h.weight >= NEWS_MIN_WEIGHT).map((h) => h.symbol), ...targets.map((x) => x.symbol)]);
    const { items } = await headlines([...big], 1);
    const found = newsEvents(state, date, items, t);
    if (state.primed) events.push(...found);
  }
  if (!quiet && state.lastEarnings !== date && snap.holdings.length) {
    state.lastEarnings = date;
    const held = snap.holdings.filter((h) => h.weight >= MIN_WEIGHT).map((h) => h.symbol);
    const { items } = await earnings(held, 3).catch(() => ({ items: [] as { symbol: string; date: string; when: string }[] }));
    events.push(...earningsEvents(state, items, t));
  }
  // The first pass only learns what's already out there, or every old filing would alert at once.
  // Quiet hours fetch neither, so a start overnight has to leave that to the morning's first pass.
  if (!quiet) state.primed = true;
  return events;
}

/**
 * What didn't reach the owner goes into Argus's memory, under its own heading, so his next run sees it
 * and nothing is lost. Kept short: the last ALERT_LOG_KEPT lines.
 */
const ALERT_LOG_HEADING = "## Alerts not sent";
export function withAlertLog(md: string, lines: string[]): string {
  const all = md.split(/\r?\n/);
  let at = all.findIndex((l) => l.trim() === ALERT_LOG_HEADING);
  if (at < 0) {
    while (all.length && !all[all.length - 1]!.trim()) all.pop();
    all.push("", ALERT_LOG_HEADING, "The market watcher's events that got no message: not notable, or no Argus run left. Read before an alert so you don't repeat or miss one.", "");
    at = all.length - 3;
  }
  let end = all.findIndex((l, i) => i > at && /^## /.test(l));
  if (end < 0) end = all.length;
  const body = all.slice(at + 1, end);
  const kept = [...body.filter((l) => l.startsWith("- ")), ...lines].slice(-ALERT_LOG_KEPT);
  const intro = body.filter((l) => l.trim() && !l.startsWith("- "));
  return [...all.slice(0, at + 1), ...intro, "", ...kept, ...(end < all.length ? ["", ...all.slice(end)] : [""])].join("\n");
}

async function logToArgus(events: MarketEvent[], why: string, date: string): Promise<void> {
  if (!events.length) return;
  const file = path.join(config.vaultDir, config.agentsDir, "Argus", "Memory.md");
  const lines = events.map((e) => `- ${date} ${new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" }).format(e.at)}: ${e.line} (${why})`);
  try {
    await vault.pull();
    await vault.withGit(async () => {
      const md = await fs.readFile(file, "utf8").catch(() => "");
      if (!md) throw new Error("Argus has no Memory.md");
      await fs.writeFile(file, withAlertLog(md, lines));
    });
    await vault.commit(`Rook: market watch: log ${events.length} unsent alert(s) for Argus`);
  } catch (err) {
    log.warn("market watch: couldn't log to Argus's memory", (err as Error).message);
  }
}

async function flush(state: WatchState, notify: Notify, now = new Date()) {
  const { date, hour } = parts(now);
  if (!state.pending.length || hour < ALERT_FROM_HOUR || hour >= ALERT_TO_HOUR) return;
  const t = now.getTime();
  if (state.runsDate !== date) Object.assign(state, { runsDate: date, runs: 0 });
  const notable = state.pending.filter((e) => e.notable);

  if (!notable.length) {
    const quiet = state.pending;
    state.pending = [];
    await saveState(state);
    await logToArgus(quiet, "not notable", date);
    return;
  }
  const severe = notable.some((e) => e.severe);
  if (canRun(state, date, severe, t)) {
    const batch = state.pending;
    state.pending = [];
    state.runs += 1;
    state.lastRun = t;
    await saveState(state);
    log.info(`market watch: waking Argus for ${batch.length} event(s)`);
    try {
      const r = await runTask("market-alert", alertPrompt(batch.map((e) => e.line)), "haiku");
      if (r.isError) throw new Error(r.text);
      if (r.text && r.text !== "NOTHING_TO_SEND") await notify(r.text, r.files, "market-alert");
    } catch (err) {
      log.warn("market watch: Argus run failed", (err as Error).message);
      await logToArgus(batch, "Argus's run failed", date);
    }
  } else if (state.runs >= MAX_RUNS_PER_DAY) {
    const batch = state.pending;
    state.pending = [];
    await saveState(state);
    await logToArgus(batch, `no Argus run left today, ${MAX_RUNS_PER_DAY} used`, date);
  }
}

export function startMarketWatch(notify: Notify): void {
  let busy = false;
  cron.schedule(TICK, async () => {
    if (busy) return;
    busy = true;
    try {
      const state = await loadState();
      const found = await scan(state);
      state.pending.push(...found);
      await saveState(state);
      await flush(state, notify);
    } catch (err) {
      log.warn("market watch: tick failed", (err as Error).message);
    } finally {
      busy = false;
    }
  }, { timezone: config.timezone });
  log.info("market watch on");
}
