// The owner's brokerage holdings: the CSV parser, snapshots, Yahoo prices and the math. Shared by Argus's
// tools (src/portfolio-mcp.mjs) and the dashboard panel, so both always show the same numbers.
// Plain JS so bare `node` can run the MCP server that uses it. No dependencies.
import fs from "node:fs/promises";
import path from "node:path";
import { earnings, headlines } from "./market-news.mjs";
import { fetchActivity, fetchHoldings, fetchValueHistory, snaptradeConfigured } from "./snaptrade.mjs";

const TZ = process.env.TZ || "America/New_York";
export const BENCHMARK = "SPY";
const DAY = 86_400_000;
export const PERIODS = ["1m", "3m", "6m", "ytd", "1y"];

// ---------- the brokerage CSV ----------

/** RFC 4180 rows. brokerage quotes descriptions and ends the file with quoted disclaimer lines. */
function csvRows(raw) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (raw[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** "$1,234.56", "+$12.00", "-1.20%", "($5.00)", "--" and "n/a" to a number, or null. */
function num(s) {
  const t = String(s ?? "").trim();
  if (!t || t === "--" || /^n\/?a$/i.test(t)) return null;
  const n = Number(t.replace(/[$,%+()\s]/g, ""));
  if (!Number.isFinite(n)) return null;
  return t.startsWith("(") ? -Math.abs(n) : n;
}

const norm = (h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** brokerage has renamed columns over the years, so match on meaning and fail loudly if one is gone. */
function columns(header) {
  const names = header.map(norm);
  const find = (...want) => names.findIndex((n) => want.includes(n));
  const cols = {
    account: find("account number", "account"),
    accountName: find("account name"),
    symbol: find("symbol"),
    description: find("description"),
    quantity: find("quantity"),
    price: find("last price"),
    value: find("current value"),
    cost: find("cost basis total", "cost basis"),
    average: find("average cost basis", "cost basis per share"),
    type: find("type"),
  };
  const missing = ["symbol", "quantity", "value"].filter((k) => cols[k] < 0);
  if (missing.length) throw new Error(`This doesn't look like a brokerage positions export: no ${missing.join(", ")} column. Columns found: ${header.join(" | ").slice(0, 300)}. In brokerage: Accounts > Positions > Download.`);
  return cols;
}

/** Full account numbers never leave this function. Snapshots and tool output only see the last 4. */
const mask = (acct) => {
  const s = String(acct ?? "").trim();
  return s ? `…${s.slice(-4)}` : "";
};

export function parsePositions(raw) {
  const rows = csvRows(raw.replace(/^﻿/, ""));
  const at = rows.findIndex((r) => r.some((c) => norm(c) === "symbol"));
  if (at < 0) throw new Error("No header row with a Symbol column. In brokerage: Accounts > Positions > Download.");
  const c = columns(rows[at]);
  const positions = [];
  for (const r of rows.slice(at + 1)) {
    const rawSymbol = (r[c.symbol] ?? "").trim();
    const value = num(r[c.value]);
    // Disclaimer lines and the "Pending Activity" row have no symbol or quantity worth keeping.
    if (!rawSymbol || r.length < 4 || value === null || /pending/i.test(rawSymbol)) continue;
    const symbol = rawSymbol.replace(/\*+$/, "");
    const description = (r[c.description] ?? "").trim();
    const cash = rawSymbol.endsWith("**") || /money market|^cash$/i.test(description);
    positions.push({
      account: mask(r[c.account]),
      accountName: c.accountName >= 0 ? (r[c.accountName] ?? "").trim() : "",
      symbol,
      description,
      quantity: num(r[c.quantity]),
      price: c.price >= 0 ? num(r[c.price]) : null,
      value,
      cost: c.cost >= 0 ? num(r[c.cost]) : null,
      kind: cash ? "cash" : symbol.startsWith("-") ? "option" : "security",
    });
  }
  if (!positions.length) throw new Error("Found the header but no positions under it.");
  const stamp = /date downloaded\s+([^"\n\r]+)/i.exec(raw)?.[1]?.trim();
  return { positions, downloaded: stamp };
}

// ---------- snapshots ----------

export const inboxDir = (dataDir) => path.join(dataDir, "portfolio", "inbox");
export const snapshotDir = (dataDir) => path.join(dataDir, "portfolio", "snapshots");

export async function snapshotFiles(dataDir) {
  const names = await fs.readdir(snapshotDir(dataDir)).catch(() => []);
  return names.filter((n) => n.endsWith(".json")).sort();
}

export const readSnapshot = async (dataDir, name) => JSON.parse(await fs.readFile(path.join(snapshotDir(dataDir), name), "utf8"));

export async function latest(dataDir) {
  const names = await snapshotFiles(dataDir);
  if (!names.length) throw new Error("No portfolio on file yet. Ask the owner to send his brokerage positions CSV in Telegram (Accounts > Positions > Download), then run import.");
  return readSnapshot(dataDir, names.at(-1));
}

/** Long enough that a page poll or a few tool calls in one run don't each hit SnapTrade. Memory only. */
const LIVE_TTL_MS = 5 * 60_000;
let live;

/** Holdings from SnapTrade when it's set up, with the last CSV as the fallback if SnapTrade is down. */
export async function currentHoldings(dataDir) {
  if (!snaptradeConfigured()) return latest(dataDir);
  if (live && Date.now() - live.at < LIVE_TTL_MS) return live.snap;
  let why;
  try {
    const snap = await fetchHoldings();
    if (snap.positions.length || !snap.failures.length) {
      live = { at: Date.now(), snap };
      return snap;
    }
    why = snap.failures[0].reason;
  } catch (err) {
    why = err.message;
  }
  if (!(await snapshotFiles(dataDir)).length) throw new Error(why);
  const old = await latest(dataDir);
  return { ...old, warnings: [`${why} Showing your last CSV instead.`] };
}

const clock = (iso) => new Date(iso).toLocaleString("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Anything that makes these numbers incomplete. Tools and the panel must both show it. */
export const notices = (s) => [...(s.failures ?? []).map((f) => `Missing ${f.account}: ${f.reason}`), ...(s.warnings ?? [])];

export const ageDays = (s) => Math.floor((Date.now() - Date.parse(s.importedAt)) / DAY);
export const stale = (s) => s.source === "snaptrade" ? `Live from brokerage via SnapTrade, retrieved ${clock(s.importedAt)}${s.syncedAt ? `, SnapTrade last synced holdings ${clock(s.syncedAt)}` : ""}.` : `Holdings as of ${s.downloaded || s.importedAt.slice(0, 10)} (imported ${ageDays(s)} day(s) ago). Trades since then aren't reflected.`;

// ---------- prices ----------

/** brokerage writes BRK.B where Yahoo wants BRK-B. Options and cash have no chart. */
const yahooSymbol = (s) => s.replace(/\./g, "-");
export const validSymbol = (s) => /^[A-Z0-9][A-Z0-9.\-^=]{0,11}$/.test(s);

async function chart(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?range=2y&interval=1d&includeAdjustedClose=true`;
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; RookPortfolio/1.0)" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Yahoo ${res.status}`);
  const r = (await res.json()).chart?.result?.[0];
  const times = r?.timestamp ?? [];
  const adj = r?.indicators?.adjclose?.[0]?.adjclose ?? [];
  const close = r?.indicators?.quote?.[0]?.close ?? [];
  // Adjusted closes fold in dividends and splits, so returns are total returns.
  const bars = times.map((t, i) => ({ at: t * 1000, adj: adj[i], close: close[i] })).filter((b) => b.adj != null && b.close != null);
  if (!bars.length) throw new Error("no price history");
  const price = r.meta.regularMarketPrice ?? bars.at(-1).close;
  const year = bars.filter((b) => b.at >= Date.now() - 365 * DAY);
  return {
    symbol,
    name: r.meta.shortName || r.meta.longName || "",
    price,
    bars,
    high: Math.max(...year.map((b) => b.close)),
    low: Math.min(...year.map((b) => b.close)),
  };
}

/** Five at a time: a portfolio is tens of symbols and Yahoo throttles bursts. */
export async function charts(symbols) {
  const out = new Map();
  const queue = [...new Set(symbols)];
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      try {
        out.set(s, await chart(s));
      } catch (err) {
        out.set(s, { symbol: s, error: err.message || String(err) });
      }
    }
  }));
  return out;
}

function periodStart(period) {
  const now = new Date();
  if (period === "ytd") return Date.UTC(now.getUTCFullYear(), 0, 1);
  const d = new Date(now);
  if (period === "1y") d.setUTCFullYear(d.getUTCFullYear() - 1);
  else d.setUTCMonth(d.getUTCMonth() - Number(period[0]));
  return d.getTime();
}

/** Total return from the last close before the period began to the latest close, or null if too young. */
export function periodReturn(c, period) {
  const start = periodStart(period);
  if (c.bars[0].at > start) return null;
  let base = c.bars[0];
  for (const b of c.bars) {
    if (b.at >= start) break;
    base = b;
  }
  return c.bars.at(-1).adj / base.adj - 1;
}

export function dayReturn(c) {
  return c.bars.length > 1 ? c.bars.at(-1).adj / c.bars.at(-2).adj - 1 : null;
}

export const money = (n) => (n == null ? "?" : `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`);
export const pct = (n, signed = true) => (n == null ? "n/a" : `${signed && n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`);
const etDate = (t) => new Date(t).toLocaleDateString("en-US", { timeZone: TZ, month: "numeric", day: "numeric" });

/** Mutual funds price after the close, so during the day their last move is yesterday's. Say so, or it reads as today's. */
export const dayMove = (c) => {
  const last = c.bars.at(-1).at;
  return `${pct(dayReturn(c))}${etDate(last) === etDate(Date.now()) ? "" : ` (as of ${etDate(last)})`}`;
};

// ---------- holdings ----------

/** One line per symbol across accounts, valued at live prices where there is one. */
export function holdings(snapshot, prices) {
  const by = new Map();
  for (const p of snapshot.positions) {
    const h = by.get(p.symbol) ?? { ...p, quantity: 0, value: 0, cost: 0, costKnown: true, accounts: new Set(), live: false };
    const c = prices.get(p.symbol);
    const liveValue = p.kind === "security" && c?.price != null && p.quantity != null ? p.quantity * c.price : null;
    h.quantity += p.quantity ?? 0;
    h.value += liveValue ?? p.value;
    h.live ||= liveValue != null;
    if (p.cost == null) h.costKnown = false;
    h.cost += p.cost ?? 0;
    if (p.accountName || p.account) h.accounts.add(p.accountName || p.account);
    by.set(p.symbol, h);
  }
  return [...by.values()].sort((a, b) => b.value - a.value);
}

export const priced = (snapshot) => [...new Set(snapshot.positions.filter((p) => p.kind === "security").map((p) => p.symbol))].filter(validSymbol);

// ---------- the market watcher ----------

/** Today's move per symbol, from a small 5-day chart. `today` is false for a fund with no price yet, or a market holiday. */
export async function liveMoves(symbols) {
  const out = new Map();
  const queue = [...new Set(symbols)];
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(s))}?range=5d&interval=1d`;
        const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; RookPortfolio/1.0)" }, signal: AbortSignal.timeout(15_000) });
        if (!res.ok) continue;
        const r = (await res.json()).chart?.result?.[0];
        const closes = (r?.timestamp ?? []).map((t, i) => ({ t: t * 1000, c: r.indicators?.quote?.[0]?.close?.[i] })).filter((b) => b.c != null);
        const price = r?.meta?.regularMarketPrice;
        const last = closes.at(-1);
        if (!last || price == null) continue;
        const today = etDay(last.t) === etDay();
        const prev = today ? closes.at(-2)?.c : last.c;
        out.set(s, { price, dayPct: prev ? price / prev - 1 : null, today });
      } catch {
        // One symbol failing shouldn't stop the watch. It's looked at again on the next tick.
      }
    }
  }));
  return out;
}

/** Holdings with weights and today's moves, light enough to run every few minutes. */
export async function watchSnapshot(dataDir) {
  const snap = await currentHoldings(dataDir);
  const moves = await liveMoves(priced(snap));
  const list = holdings(snap, new Map([...moves].map(([k, m]) => [k, { price: m.price }])));
  const total = list.reduce((s, h) => s + h.value, 0);
  const inToday = list.filter((h) => moves.get(h.symbol)?.today);
  const change = inToday.reduce((s, h) => { const p = moves.get(h.symbol).dayPct ?? 0; return s + h.value - h.value / (1 + p); }, 0);
  return {
    dayPct: inToday.length ? change / (total - change) : null,
    holdings: list.filter((h) => h.kind === "security").map((h) => ({ symbol: h.symbol, weight: h.value / total, dayPct: moves.get(h.symbol)?.today ? moves.get(h.symbol).dayPct : null })),
  };
}

// ---------- value over time ----------

const historyFile = (dataDir) => path.join(dataDir, "portfolio", "history.jsonl");
const etDay = (t = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);

async function savedValues(dataDir) {
  const raw = await fs.readFile(historyFile(dataDir), "utf8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * Saves today's total, one number per day and nothing about the holdings. A total missing an account
 * would read as a crash in the chart forever, so an incomplete day isn't saved at all.
 */
export async function recordDailyValue(dataDir) {
  const snap = await fetchHoldings();
  if (snap.failures.length) throw new Error(`not saving a partial total: ${snap.failures[0].reason}`);
  const prices = await charts(priced(snap));
  const value = round(holdings(snap, prices).reduce((s, h) => s + h.value, 0));
  const date = etDay();
  const rows = (await savedValues(dataDir)).filter((r) => r.date !== date);
  rows.push({ date, value });
  await fs.mkdir(path.dirname(historyFile(dataDir)), { recursive: true });
  await fs.writeFile(historyFile(dataDir), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  return { date, value };
}

/** Saved days beat SnapTrade's estimates, and today's live total beats both. Exported for tests. */
export function mergeHistory(estimates, saved, today) {
  const byDay = new Map(estimates.map((e) => [e.date, { date: e.date, value: e.value, exact: false }]));
  for (const s of saved) byDay.set(s.date, { date: s.date, value: s.value, exact: true });
  if (today) byDay.set(today.date, { date: today.date, value: today.value, exact: true });
  return [...byDay.values()].sort((x, y) => x.date.localeCompare(y.date));
}

/** A day's estimate doesn't change, so this needn't follow the page's polling. */
const ESTIMATE_TTL_MS = 3600_000;
let estimates;
async function valueHistory(dataDir, total) {
  if (!estimates || Date.now() - estimates.at > ESTIMATE_TTL_MS) {
    const rows = await fetchValueHistory().catch(() => []);
    if (rows.length) estimates = { at: Date.now(), rows };
  }
  return mergeHistory(estimates?.rows ?? [], await savedValues(dataDir), { date: etDay(), value: total });
}

// ---------- the dashboard panel ----------

const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
const round = (n, d = 2) => (n == null ? null : Number(n.toFixed(d)));

/** Everything the panel draws. Cached because the page polls and each build is one Yahoo call per holding. */
const BOARD_TTL_MS = 2 * 60_000;
const ACTIVITY_DAYS = 90;
let cached;

export async function portfolioBoard(dataDir) {
  if (!snaptradeConfigured() && !(await snapshotFiles(dataDir)).length) return { empty: true };
  if (cached && Date.now() - cached.at < BOARD_TTL_MS) return cached.board;
  const board = await buildBoard(await currentHoldings(dataDir), dataDir);
  cached = { at: Date.now(), board };
  return board;
}

async function buildBoard(snap, dataDir) {
  const prices = await charts([...priced(snap), BENCHMARK]);
  const list = holdings(snap, prices);
  const total = list.reduce((s, h) => s + h.value, 0);
  const good = (h) => { const c = prices.get(h.symbol); return c && !c.error ? c : undefined; };

  // A fund's last bar lags during the day, so only holdings that traded in the latest session count toward its move.
  const session = Math.max(...[...prices.values()].filter((c) => !c.error).map((c) => c.bars.at(-1).at), 0);
  const inSession = (c) => c && utcDay(c.bars.at(-1).at) === utcDay(session);
  const dayChange = list.reduce((s, h) => {
    const c = good(h), r = c && inSession(c) ? dayReturn(c) : null;
    return r == null ? s : s + h.value - h.value / (1 + r);
  }, 0);

  const bench = prices.get(BENCHMARK);
  const invested = list.filter((h) => h.kind !== "cash");
  const costed = invested.filter((h) => h.costKnown && h.cost > 0);
  const cost = costed.reduce((s, h) => s + h.cost, 0);
  const gain = costed.reduce((s, h) => s + h.value, 0) - cost;
  const starts = Object.fromEntries(PERIODS.map((p) => [p, periodStart(p)]));

  const recent = snap.source === "snaptrade" ? await fetchActivity(ACTIVITY_DAYS).catch(() => null) : null;
  const held = priced(snap);
  const [feed, upcoming] = await Promise.all([panelNews(held), earnings(held).catch(() => null)]);

  return {
    source: snap.source === "snaptrade" ? "snaptrade" : "csv",
    retrievedAt: Date.parse(snap.importedAt),
    syncedAt: snap.syncedAt ? Date.parse(snap.syncedAt) : null,
    notices: notices(snap),
    activity: recent ? recent.items.slice(0, 8) : null,
    news: feed,
    earnings: upcoming ? upcoming.items : null,
    valueHistory: snap.source === "snaptrade" && !snap.failures.length ? await valueHistory(dataDir, round(total)) : [],
    asOf: snap.downloaded || snap.importedAt.slice(0, 10),
    ageDays: ageDays(snap),
    session,
    total: round(total),
    dayChange: round(dayChange),
    dayPct: round(dayChange / (total - dayChange || 1), 5),
    cash: round(list.filter((h) => h.kind === "cash").reduce((s, h) => s + h.value, 0)),
    top5: round(invested.slice(0, 5).reduce((s, h) => s + h.value, 0)),
    positions: invested.length,
    accounts: new Set(snap.positions.map((p) => p.accountName || p.account)).size,
    cost: round(cost),
    gain: round(gain),
    benchmark: { symbol: BENCHMARK, returns: bench && !bench.error ? returnsOf(bench) : {} },
    starts,
    holdings: list.map((h) => {
      const c = good(h);
      const hasCost = h.costKnown && h.cost > 0;
      return {
        symbol: h.symbol,
        name: c?.name || h.description,
        kind: h.kind,
        price: round(c?.price ?? null),
        value: round(h.value),
        weight: round(h.value / total, 5),
        cost: hasCost ? round(h.cost) : null,
        gain: hasCost ? round(h.value - h.cost) : null,
        gainPct: hasCost ? round(h.value / h.cost - 1, 5) : null,
        dayPct: c ? round(dayReturn(c), 5) : null,
        dayLagged: c ? !inSession(c) : false,
        returns: c ? returnsOf(c) : {},
        spark: c ? spark(c) : [],
      };
    }),
    series: valueSeries(list, prices, bench, Math.min(starts["1y"], starts.ytd)),
    noPrice: list.filter((h) => h.kind === "security" && !h.live).map((h) => h.symbol),
  };
}

/** A slower clock than the board's: headlines don't change by the minute, and this is two fetches per holding. */
const NEWS_TTL_MS = 15 * 60_000;
let newsCache;
async function panelNews(symbols) {
  if (newsCache && Date.now() - newsCache.at < NEWS_TTL_MS) return newsCache.items;
  const { items } = await headlines(symbols).catch(() => ({ items: [] }));
  // Two per holding, so one stock in the news can't push out everything else.
  const per = new Map();
  const picked = items.filter((i) => {
    per.set(i.symbol, (per.get(i.symbol) ?? 0) + 1);
    return per.get(i.symbol) <= 2;
  }).slice(0, 10).map(({ symbol, title, source, url, at }) => ({ symbol, title, source, url, at }));
  if (picked.length) newsCache = { at: Date.now(), items: picked };
  return picked;
}

const returnsOf = (c) => Object.fromEntries(PERIODS.map((p) => [p, round(periodReturn(c, p), 5)]));

/** The last three months in at most 32 points, enough for a sparkline. */
function spark(c) {
  const bars = c.bars.filter((b) => b.at >= Date.now() - 92 * DAY);
  const step = Math.max(1, Math.ceil(bars.length / 32));
  return bars.filter((_, i) => i % step === 0 || i === bars.length - 1).map((b) => round(b.close));
}

/**
 * What today's shares would have been worth each day, next to SPY. Adjusted closes count dividends.
 * The owner's real trades aren't in the CSV, so this judges what he owns, not when he bought it. A
 * holding younger than the range stays flat until it starts, and options have no history, so they sit out.
 */
function valueSeries(list, prices, bench, from) {
  if (!bench || bench.error) return { dates: [], portfolio: [], benchmark: [] };
  // One bar before the range starts, so the first return in the chart has a base.
  const first = Math.max(0, bench.bars.findIndex((b) => b.at >= from) - 1);
  const days = bench.bars.slice(first);
  const cash = list.filter((h) => h.kind === "cash").reduce((s, h) => s + h.value, 0);
  const lines = list.filter((h) => h.kind === "security" && prices.get(h.symbol) && !prices.get(h.symbol).error).map((h) => {
    const c = prices.get(h.symbol);
    return { shares: h.quantity, byDay: new Map(c.bars.map((b) => [utcDay(b.at), b.adj])), last: c.bars[0].adj };
  });
  const portfolio = days.map((d) => {
    const day = utcDay(d.at);
    return round(lines.reduce((s, l) => {
      l.last = l.byDay.get(day) ?? l.last; // carry a price over days it has no bar, like a fund before its NAV posts
      return s + l.shares * l.last;
    }, cash));
  });
  return { dates: days.map((d) => d.at), portfolio, benchmark: days.map((d) => round(d.adj)) };
}
