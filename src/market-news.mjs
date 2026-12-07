// News around the owner's holdings for Argus: headlines (Yahoo and Google News RSS), the earnings calendar
// (Nasdaq), retail chatter (StockTwits) and SEC filings. Plain fetches, so watching costs no Claude usage.
// All of it is outside text. It's cleaned and clipped here, and the tools label it as untrusted.
// No dependencies.

const UA = "Mozilla/5.0 (compatible; RookPortfolio/1.0)";
const DAY = 86_400_000;
const EARNINGS_TTL_MS = 6 * 3600_000;

async function fetchText(url, headers = {}) {
  const res = await fetch(url, { headers: { "user-agent": UA, ...headers }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} ${res.status}`);
  return res.text();
}

async function pool(items, size, fn) {
  const out = [], queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => {
    for (let x = queue.shift(); x !== undefined; x = queue.shift()) out.push(await fn(x));
  }));
  return out;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** Plain one-line text, with markup and control characters gone. Exported for tests. */
export const clean = (s, max = 200) => String(s ?? "")
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => e[0] !== "#" ? ENTITIES[e.toLowerCase()] ?? m : String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))))
  .replace(/<[^>]*>/g, " ")
  .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠-⁤]+/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const httpsOnly = (u) => (/^https:\/\//i.test(u ?? "") ? u : undefined);

/** Items from an RSS feed. Exported for tests. */
export function parseRss(xml) {
  return [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => {
    const tag = (t) => new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`).exec(item)?.[1];
    const title = clean(tag("title"));
    const named = clean(tag("source"), 60);
    const url = httpsOnly(clean(tag("link"), 600));
    return { title, source: named || (url ? new URL(url).hostname.replace(/^www\./, "") : ""), url, at: Date.parse(clean(tag("pubDate"), 40)) || 0 };
  }).filter((i) => i.title);
}

/** Near-identical wire stories appear on many sites, so the outlet suffix and punctuation don't count. Exported for tests. */
export function dedupe(items) {
  const seen = new Set();
  return items.filter((i) => {
    const key = i.title.replace(/\s[-|]\s[^-|]+$/, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 70);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Recent headlines per symbol, newest first. A feed that fails is counted, not fatal. */
export async function headlines(symbols, days = 2) {
  let failed = 0;
  const since = Date.now() - days * DAY;
  const lists = await pool(symbols, 5, async (symbol) => {
    const settled = await Promise.allSettled([
      fetchText(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`),
      fetchText(`https://news.google.com/rss/search?q=${encodeURIComponent(`"${symbol}" stock when:${days}d`)}&hl=en-US&gl=US&ceid=US:en`),
    ]);
    failed += settled.filter((r) => r.status === "rejected").length;
    const items = settled.flatMap((r) => (r.status === "fulfilled" ? parseRss(r.value) : []));
    return dedupe(items.filter((i) => i.at >= since).sort((a, b) => b.at - a.at)).slice(0, 12).map((i) => ({ ...i, symbol }));
  });
  return { items: lists.flat().sort((a, b) => b.at - a.at), failed };
}

const WHEN = { "time-pre-market": "before the open", "time-after-hours": "after the close" };
const day = (t) => new Date(t).toISOString().slice(0, 10);
const calendar = new Map();

/** One weekday's reports. Past days aren't asked for, and each day is kept a few hours. */
async function earningsOn(date) {
  const hit = calendar.get(date);
  if (hit && Date.now() - hit.at < EARNINGS_TTL_MS) return hit.rows;
  const raw = await fetchText(`https://api.nasdaq.com/api/calendar/earnings?date=${date}`, { accept: "application/json" });
  const rows = JSON.parse(raw).data?.rows ?? [];
  calendar.set(date, { at: Date.now(), rows });
  return rows;
}

/** Upcoming earnings for these symbols, soonest first. BRK.B reports under BRK.A, so share classes match. */
export async function earnings(symbols, days = 21) {
  const base = (s) => s.split(/[.-]/)[0];
  const wanted = new Map(symbols.map((s) => [base(s), s]));
  const dates = [];
  for (let i = 0; i <= days; i++) {
    const t = Date.now() + i * DAY, wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) dates.push(day(t));
  }
  let failed = 0;
  const found = await pool(dates, 4, async (date) => {
    try {
      return (await earningsOn(date)).filter((r) => wanted.has(base(r.symbol))).map((r) => ({ symbol: wanted.get(base(r.symbol)), date, when: WHEN[r.time] ?? "", estimate: clean(r.epsForecast, 12) }));
    } catch {
      failed += 1;
      return [];
    }
  });
  const unique = new Map(found.flat().map((e) => [`${e.symbol}:${e.date}`, e]));
  return { items: [...unique.values()].sort((a, b) => a.date.localeCompare(b.date)), failed };
}

/** What retail traders are saying. Sentiment is self-tagged by a noisy crowd, so it's a mood, not a signal. */
export async function chatter(symbol) {
  const j = JSON.parse(await fetchText(`https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json`));
  const messages = j.messages ?? [];
  const tag = (m) => m.entities?.sentiment?.basic;
  const times = messages.map((m) => Date.parse(m.created_at)).filter(Boolean);
  return {
    bullish: messages.filter((m) => tag(m) === "Bullish").length,
    bearish: messages.filter((m) => tag(m) === "Bearish").length,
    total: messages.length,
    hours: times.length ? Math.max(1, Math.round((Date.now() - Math.min(...times)) / 3600_000)) : 0,
    posts: messages.slice(0, 8).map((m) => ({ text: clean(m.body, 160), tag: tag(m) ?? "" })),
  };
}

const FORMS = new Set(["8-K", "10-Q", "10-K", "6-K", "20-F", "SC 13D", "SC 13G"]);
let tickers;

/** SEC requires a contact in the user agent, so this stays off without SEC_CONTACT. */
const sec = (url) => {
  if (!process.env.SEC_CONTACT) throw new Error("SEC_CONTACT isn't set");
  return fetchText(url, { "user-agent": `RookPortfolio ${process.env.SEC_CONTACT}`, accept: "application/json" });
};

/** Recent material filings, newest first. Funds and ETFs aren't in the company list, so they're skipped. */
export async function filings(symbols, days = 30) {
  tickers ??= new Map(Object.values(JSON.parse(await sec("https://www.sec.gov/files/company_tickers.json"))).map((t) => [t.ticker, t.cik_str]));
  const since = day(Date.now() - days * DAY);
  let failed = 0;
  const lists = await pool(symbols, 4, async (symbol) => {
    const cik = tickers.get(symbol.replace(".", "-")) ?? tickers.get(symbol);
    if (!cik) return [];
    try {
      const r = JSON.parse(await sec(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, "0")}.json`)).filings.recent;
      return r.form.flatMap((form, i) => (FORMS.has(form) && r.filingDate[i] >= since
        ? [{ symbol, form, date: r.filingDate[i], items: clean(r.items?.[i], 40), url: `https://www.sec.gov/Archives/edgar/data/${cik}/${r.accessionNumber[i].replaceAll("-", "")}/${r.primaryDocument[i]}` }]
        : []));
    } catch {
      failed += 1;
      return [];
    }
  });
  return { items: lists.flat().sort((a, b) => b.date.localeCompare(a.date)), failed };
}
