// The owner's habits: what they are (a vault note he can edit) and what he did (an append-only log).
// Plain JS, so both the Rook service (src/habits.ts) and Rook's own tools (src/rook-mcp.mjs, which
// runs under bare `node` from inside the vault) share one engine and can't drift apart.
//
// Ticking a habit off never costs a Claude run: Telegram buttons and the dashboard write the log
// directly. The log lives in the data folder, not the vault, because Rook's runs work in their own
// worktrees and two appends at the end of one note from different copies would clash on merge. The
// service mirrors it into the vault (Habits/Log/YYYY-MM.md) so Obsidian and the daily note see it.
import fs from "node:fs";
import path from "node:path";

export const HABITS_PATH = "Habits/Habits.md";
export const READING_PATH = "Habits/Reading.md";
export const LOG_DIR = "Habits/Log";
const LOG_FILE = "habits.jsonl";
const DAY_MS = 86400_000;
export const HISTORY_DAYS = 84;

const tz = () => process.env.TZ || "America/New_York";

/** YYYY-MM-DD in the owner's timezone. */
export function dayOf(ms = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}
/** HH:MM (24h) in the owner's timezone. */
export function hmOf(ms = Date.now()) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
}
export function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekday = (day) => new Date(`${day}T12:00:00Z`).getUTCDay();
/** The Monday a day's week starts on: weekly habits count Monday to Sunday. */
export const weekStart = (day) => addDays(day, -((weekday(day) + 6) % 7));
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const toMin = (hm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
export const fromMin = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/* ---------------- definitions: Habits/Habits.md ---------------- */

// A starting set for a vault with no Habits/Habits.md yet: two habits that share a word, so "stretch"
// has to pick the one still open. The owner replaces them from the Habits page; the times are a first guess.
export function defaultHabits(today = dayOf()) {
  return [
    { id: "read", name: "Read", icon: "📖", every: "day", goal: 10, unit: "pages", minimum: 2, by: "22:00", why: "", since: today, paused: false },
    { id: "stretch-am", name: "Morning stretch", icon: "🧘", every: "day", goal: 1, unit: "", minimum: 1, by: "12:00", why: "", since: today, paused: false },
    { id: "stretch-pm", name: "Night stretch", icon: "🧘", every: "day", goal: 1, unit: "", minimum: 1, by: "23:00", why: "", since: today, paused: false },
  ];
}

export const slug = (s) => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 40);

/** "10 pages" → {goal 10, unit "pages"}; "1" or "" → a plain check. */
function amount(v) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(.*)$/.exec(String(v ?? ""));
  return m ? { n: Number(m[1]), unit: m[2].trim() } : { n: 1, unit: "" };
}

/** One `## Name` section per habit, then `- key: value` lines. Anything else is left for the owner. */
export function parseHabits(md) {
  const habits = [];
  let cur = null;
  for (const raw of String(md ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^##\s+(.+)$/.exec(line);
    if (h) {
      cur = { name: h[1].trim(), fields: {} };
      habits.push(cur);
      continue;
    }
    const f = /^[-*]\s*\**([\w ]+?)\**\s*:\s*(.*)$/.exec(line);
    if (cur && f) cur.fields[f[1].trim().toLowerCase()] = f[2].trim();
  }
  const seen = new Set();
  return habits.map(({ name, fields }) => {
    // A leading emoji in the heading is the icon, unless an icon line says otherwise.
    const em = /^(\p{Extended_Pictographic}️?)\s*(.+)$/u.exec(name);
    const title = em ? em[2] : name;
    const g = amount(fields.goal || "1");
    const min = amount(fields.minimum || fields.min || String(g.n));
    let id = slug(fields.id || title) || "habit";
    while (seen.has(id)) id += "-2";
    seen.add(id);
    return {
      id,
      name: title,
      icon: fields.icon || (em ? em[1] : "•"),
      every: /^week/i.test(fields.every || "") ? "week" : "day",
      goal: g.n > 0 ? g.n : 1,
      unit: g.unit,
      minimum: Math.min(min.n > 0 ? min.n : g.n, g.n > 0 ? g.n : 1),
      by: toMin(fields.by) !== null ? fromMin(toMin(fields.by)) : "22:00",
      why: fields.why || "",
      since: /^\d{4}-\d{2}-\d{2}$/.test(fields.since || "") ? fields.since : "",
      paused: /^(yes|true|paused)$/i.test(fields.paused || ""),
    };
  }).filter((h) => h.name);
}

export function renderHabits(habits, today = dayOf()) {
  const body = habits.map((h) => [
    `## ${h.icon && h.icon !== "•" ? `${h.icon} ` : ""}${h.name}`,
    `- id: ${h.id}`,
    ...(h.every === "week" ? ["- every: week"] : []),
    `- goal: ${h.goal}${h.unit ? ` ${h.unit}` : ""}`,
    `- minimum: ${h.minimum}${h.unit ? ` ${h.unit}` : ""}`,
    `- by: ${h.by}`,
    `- why: ${h.why || ""}`,
    `- since: ${h.since || today}`,
    ...(h.paused ? ["- paused: yes"] : []),
  ].join("\n"));
  return `---
type: habits
updated: ${today}
---

# Habits

The habits Rook keeps the owner on. Edit freely here, on the dashboard's Habits page, or by telling Rook.
One \`##\` section per habit:

- **every**: \`week\` for a weekly habit (Monday to Sunday); leave it out for daily.
- **goal**: a full day, or a full week for a weekly one. A number and a unit for amounts (\`10 pages\`), \`1\` for a plain check, \`3\` for three times.
- **minimum**: the smallest version that still keeps the streak on a bad day.
- **by**: when it should be done (24h). Nudges come before this, never after 23:00.
- **why**: why it matters, in the owner's words. Rook uses it when he slips.
- **paused**: \`yes\` to stop tracking it for now without losing its history.

Ticks go in [[Habits/Log]] through Telegram, the dashboard or Rook. Don't edit the log by hand.

${body.join("\n\n")}
`;
}

export function readHabits(vaultDir) {
  if (!vaultDir) return [];
  try {
    return parseHabits(fs.readFileSync(path.join(vaultDir, ...HABITS_PATH.split("/")), "utf8"));
  } catch {
    return [];
  }
}

/** Find a habit from what the owner or Rook called it: its id, its name, or a word of it ("stretch" → the one still open). */
export function findHabit(habits, ref, openIds = []) {
  const q = String(ref ?? "").toLowerCase().trim();
  if (!q) return null;
  const exact = habits.find((h) => h.id === q || h.name.toLowerCase() === q || slug(h.name) === slug(q));
  if (exact) return exact;
  const loose = habits.filter((h) => h.name.toLowerCase().includes(q) || h.id.includes(slug(q)) || q.includes(h.name.toLowerCase()));
  // "stretch" when two stretches exist: the one still open, soonest due first.
  if (loose.length > 1) return loose.find((h) => openIds.includes(h.id)) ?? loose[0];
  return loose[0] ?? null;
}

/* ---------------- the log: data/habits.jsonl ---------------- */

export function readEvents(dataDir) {
  try {
    return fs.readFileSync(path.join(dataDir, LOG_FILE), "utf8").split("\n").filter(Boolean).flatMap((l) => {
      try { return [JSON.parse(l)]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

export function appendEvent(dataDir, ev) {
  fs.mkdirSync(dataDir, { recursive: true });
  // One short line per append, so the service and Rook's tools writing at once can't interleave.
  fs.appendFileSync(path.join(dataDir, LOG_FILE), `${JSON.stringify({ at: Date.now(), ...ev })}\n`);
}

export const logPath = (dataDir) => path.join(dataDir, LOG_FILE);

/** Undos take back the latest tick of that habit that day; what's left is what happened. */
export function settledLogs(events) {
  const logs = [];
  for (const e of events) {
    if (e.t === "log") logs.push({ ...e });
    else if (e.t === "undo") {
      for (let i = logs.length - 1; i >= 0; i--) {
        if (logs[i].habit === e.habit && logs[i].date === e.date) { logs.splice(i, 1); break; }
      }
    }
  }
  return logs;
}

/* ---------------- reading: a shelf of books ---------------- */

/** The habit whose ticks are pages read. */
export const readingHabit = (habits) => habits.find((h) => /page/i.test(h.unit)) ?? null;

export const bookId = (title) => slug(title) || "book";
/** Untouched this many days and Rook asks whether he's still reading it. */
export const STALE_DAYS = 10;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY_MS);

/**
 * Every book he's tracked, folded from the log: reading (several at once is fine), paused, dropped,
 * finished, and the ones he wants to read (wish: to buy, or already on his pile). Pages go to the book a tick names; an older tick that names none goes to the lead book,
 * or the one he touched last. Pausing or dropping a book never touches the habit's streak: the
 * 10 pages a day count across every book.
 */
export function readingState(habits, events, today = dayOf()) {
  const rh = readingHabit(habits);
  const undone = new Set();
  const logs = settledLogs(events);
  const kept = new Set(logs.map((l) => l.at + l.habit));
  for (const e of events) if (e.t === "log" && !kept.has(e.at + e.habit)) undone.add(e.at + e.habit);
  const shelf = new Map();
  let leadId = null, seq = 0;
  const find = (title) => (title ? shelf.get(bookId(title)) ?? null : null);
  // Where a tick that names no book goes: the lead if he's reading it, else the one touched last.
  const primary = () => {
    const lead = leadId && shelf.get(leadId);
    if (lead?.status === "reading") return lead;
    return [...shelf.values()].filter((b) => b.status === "reading").sort((a, b) => b.seq - a.seq)[0] ?? null;
  };
  const touch = (b, date) => { if (date > b.touched) b.touched = date; b.seq = ++seq; };
  const setStatus = (b, status, date) => {
    if (b.status === status) return;
    // Off the wish list and into his hands: it starts today, not the day he wished for it.
    if (b.status === "wish") b.started = date;
    b.status = status;
    b.statusOn = date;
    b.finished = status === "finished" ? date : null;
  };
  const year = today.slice(0, 4);
  let yearPages = 0;
  for (const e of events) {
    if (e.t === "book") {
      const from = find(e.from);
      let b = from ?? find(e.title);
      if (from && bookId(e.title) !== from.id) {
        // A rename: the same book under a new key.
        shelf.delete(from.id);
        b = { ...from, id: bookId(e.title) };
        shelf.set(b.id, b);
        if (leadId === from.id) leadId = b.id;
      }
      if (!b) {
        b = { id: bookId(e.title), title: e.title, author: "", total: null, page: 0, started: e.date, status: e.wish ? "wish" : "reading", statusOn: e.date, finished: null, touched: e.date, seq: 0, lastRead: null, pagesRead: 0, pagesToday: 0, recent: 0, takeaways: [], backfill: Boolean(e.backfill), undated: false, owned: false, why: "", isbn: "" };
        shelf.set(b.id, b);
      }
      b.title = e.title;
      if (e.total) b.total = e.total;
      if (e.page !== undefined && e.page !== null) b.page = Math.max(0, e.page);
      if (e.author) b.author = e.author;
      if (e.owned !== undefined) b.owned = Boolean(e.owned);
      if (e.isbn) b.isbn = e.isbn;
      if (e.why !== undefined) b.why = e.why;
      // Naming a book he'd paused, dropped, finished or wished for means he's on it, unless it's only an edit.
      if (b.status !== "reading" && !e.edit && !e.wish) setStatus(b, "reading", e.date);
      touch(b, e.date);
    } else if (e.t === "shelf") {
      const b = find(e.title);
      if (!b || !["reading", "paused", "dropped"].includes(e.status)) continue;
      setStatus(b, e.status, e.date);
      // "Still reading" counts as a touch, so he isn't asked again tomorrow.
      touch(b, e.date);
    } else if (e.t === "lead") {
      const b = find(e.title);
      if (b) leadId = b.id;
    } else if (e.t === "finish") {
      const b = find(e.title) ?? primary();
      if (!b) continue;
      setStatus(b, "finished", e.date);
      // Finishing again corrects the date. Undated: he doesn't remember when, so it's "" (sorts oldest,
      // counts toward no year).
      b.finished = e.undated ? "" : e.date;
      b.undated = Boolean(e.undated);
      touch(b, e.date);
    } else if (e.t === "remove") {
      const b = find(e.title);
      if (b) { shelf.delete(b.id); if (leadId === b.id) leadId = null; }
    } else if (e.t === "takeaway") {
      const b = find(e.title);
      if (b && e.note) b.takeaways.push({ date: e.date, text: e.note });
    } else if (e.t === "log" && rh && e.habit === rh.id && !undone.has(e.at + e.habit)) {
      if (e.date.slice(0, 4) === year) yearPages += e.amount || 0;
      const b = find(e.book) ?? primary();
      if (!b) continue;
      // Reading a paused, dropped or wished-for book picks it up.
      if (b.status === "paused" || b.status === "dropped" || b.status === "wish") setStatus(b, "reading", e.date);
      b.page = e.page ? Math.max(e.page, 0) : b.page + (e.amount || 0);
      b.pagesRead += e.amount || 0;
      if (e.date === today) b.pagesToday += e.amount || 0;
      if (!b.lastRead || e.date > b.lastRead) b.lastRead = e.date;
      touch(b, e.date);
      if (b.total && b.page >= b.total) { b.page = b.total; if (b.status === "reading") setStatus(b, "finished", e.date); }
    }
  }
  let pace = null, span = 1;
  if (rh) {
    // Pages a day over the last 14 days, counting the days he didn't read, but not days before tracking began.
    const mine = logs.filter((l) => l.habit === rh.id && l.date <= today);
    const began = [rh.since, ...mine.map((l) => l.date)].filter(Boolean).sort()[0] || today;
    const from = [addDays(today, -13), began].sort()[1];
    span = daysBetween(from, today) + 1;
    const pages = mine.filter((l) => l.date >= from).reduce((s, l) => s + (l.amount || 0), 0);
    pace = Math.round((pages / span) * 10) / 10;
    // Each book's share of that, from the ticks that named it.
    for (const l of mine) {
      const b = l.date >= from && find(l.book);
      if (b) b.recent += l.amount || 0;
    }
  }
  const reading = [...shelf.values()].filter((b) => b.status === "reading");
  const named = reading.some((b) => b.recent > 0);
  const lead = primary();
  const out = (b) => {
    // A book's pace is its own recent pages; with no named ticks yet, an even split of the whole.
    let own = b.recent ? Math.round((b.recent / span) * 10) / 10 : 0;
    if (!own && b.status === "reading" && pace && !named) own = Math.round((pace / reading.length) * 10) / 10;
    const finishOn = b.status === "reading" && b.total && own > 0 ? addDays(today, Math.ceil(Math.max(0, b.total - b.page) / own)) : null;
    const { seq: _s, recent: _r, ...rest } = b;
    return { ...rest, lead: lead?.id === b.id && reading.length > 1, idle: daysBetween(b.touched, today), pace: own || null, finishOn };
  };
  const newest = (k) => (a, b) => (b[k] > a[k] ? 1 : b[k] < a[k] ? -1 : b.seq - a.seq);
  const books = reading.sort((a, b) => (lead?.id === a.id ? -1 : lead?.id === b.id ? 1 : b.seq - a.seq)).map(out);
  const all = [...shelf.values()];
  const finished = all.filter((b) => b.status === "finished").sort(newest("finished")).map(out);
  return {
    books,
    paused: all.filter((b) => b.status === "paused").sort(newest("statusOn")).map(out),
    dropped: all.filter((b) => b.status === "dropped").sort(newest("statusOn")).map(out),
    finished,
    // The ones he still has to buy first, newest wish first within each.
    wish: all.filter((b) => b.status === "wish").sort((a, b) => Number(a.owned) - Number(b.owned) || newest("statusOn")(a, b)).map(out),
    /** The lead book, or the only one: what a tick that names no book moves. */
    book: books[0] ?? null,
    pace,
    finishOn: books[0]?.finishOn ?? null,
    today: books.reduce((s, b) => s + b.pagesToday, 0),
    // Pages read are the ticks, plus the whole of any book added after he'd finished it (it never had ticks).
    year: { year, books: finished.filter((b) => b.finished.startsWith(year)).length, pages: Math.round(yearPages + finished.filter((b) => b.backfill && b.finished.startsWith(year)).reduce((n, b) => n + (b.total || 0), 0)) },
    stale: books.filter((b) => b.idle >= STALE_DAYS),
  };
}

const shelfBooks = (r) => [...r.books, ...r.paused, ...r.dropped, ...r.finished, ...(r.wish ?? [])];

/** A book from what the owner or Rook called it: its title, its id, or a word of it. Books he's reading win. */
export function findBook(reading, ref) {
  const q = String(ref ?? "").toLowerCase().trim();
  if (!q) return null;
  const pool = shelfBooks(reading);
  return pool.find((b) => b.id === q || b.title.toLowerCase() === q || b.id === bookId(q))
    ?? pool.find((b) => b.title.toLowerCase().includes(q) || q.includes(b.title.toLowerCase()))
    ?? null;
}

/**
 * Which book "page 142" is about: the one he's reading whose page sits just behind it. Throws in words
 * ("Page 142 could be Dune (p.130) or Meditations (p.135). Which book?") when it can't tell, with the
 * candidates on err.choices so Telegram and the dashboard can offer them as buttons.
 */
export function bookForPage(reading, page) {
  const books = reading.books;
  if (books.length <= 1) return books[0] ?? null;
  const gap = (b) => page - b.page;
  const fits = books.filter((b) => gap(b) > 0 && (!b.total || page <= b.total)).sort((a, b) => gap(a) - gap(b));
  if (fits.length === 1) return fits[0];
  // Clearly the closest: a normal sitting away, and far closer than the next one.
  if (fits.length > 1 && gap(fits[0]) <= 60 && gap(fits[1]) >= 3 * gap(fits[0])) return fits[0];
  const pick = fits.length ? fits : books;
  const list = pick.map((b) => `${b.title} (p.${b.page}${b.total ? ` of ${b.total}` : ""})`);
  const err = new Error(`Page ${page} could be ${list.slice(0, -1).join(", ")} or ${list.at(-1)}. Which book?`);
  err.choices = pick.map((b) => ({ id: b.id, title: b.title, page: b.page }));
  throw err;
}

/* ---------------- the summary everything shows ---------------- */

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
}

/**
 * Where each habit stands: today, the streak, the history grid, the slips. A day counts toward the
 * streak once the minimum is in, so a bad day done small still keeps it. Today never breaks a streak
 * while it's still open.
 */
export function summarize(habits, events, now = Date.now()) {
  const today = dayOf(now);
  const logs = settledLogs(events);
  const firstLog = Object.create(null);
  for (const l of logs) if (!firstLog[l.habit] || l.date < firstLog[l.habit]) firstLog[l.habit] = l.date;
  // One set to start on a later day isn't due yet: no nudge, no box to tick, not in today's count.
  // A tick before then starts it early.
  const upcoming = habits.filter((h) => !h.paused && h.since && h.since > today && !firstLog[h.id]);
  const out = habits.filter((h) => !h.paused && !upcoming.includes(h)).map((h) => {
    const mine = logs.filter((l) => l.habit === h.id);
    const byDay = new Map();
    for (const l of mine) byDay.set(l.date, (byDay.get(l.date) || 0) + (l.amount || 0));
    const start = [h.since, firstLog[h.id]].filter(Boolean).sort()[0] || today;
    if (h.every === "week") return weekly(h, mine, byDay, start, today);
    const state = (d) => {
      if (d < start || d > today) return "off";
      const n = byDay.get(d) || 0;
      if (n >= h.goal) return "met";
      if (n >= h.minimum) return "min";
      return d === today ? "open" : "miss";
    };
    const kept = (s) => s === "met" || s === "min";
    let streak = 0;
    for (let d = kept(state(today)) ? today : addDays(today, -1); kept(state(d)); d = addDays(d, -1)) streak++;
    let best = 0, run = 0;
    for (let d = start; d <= today; d = addDays(d, 1)) {
      run = kept(state(d)) ? run + 1 : 0;
      best = Math.max(best, run);
    }
    let missRun = 0;
    for (let d = addDays(today, -1); state(d) === "miss"; d = addDays(d, -1)) missRun++;
    const window = (n) => Array.from({ length: n }, (_, i) => addDays(today, -n + i)).filter((d) => state(d) !== "off");
    const last30 = window(30);
    const rate30 = last30.length ? Math.round((last30.filter((d) => kept(state(d))).length / last30.length) * 100) : null;
    // When he usually gets it in: the time of the tick that reached the minimum, last 30 days.
    const reachedAt = [];
    for (const d of window(30)) {
      let sum = 0;
      for (const l of mine.filter((x) => x.date === d).sort((a, b) => a.at - b.at)) {
        sum += l.amount || 0;
        if (sum >= h.minimum) { reachedAt.push(toMin(hmOf(l.at))); break; }
      }
    }
    const usual = reachedAt.length >= 4 ? fromMin(median(reachedAt)) : null;
    // Which weekday slips most, over the last 8 weeks.
    const byWd = Array.from({ length: 7 }, () => ({ n: 0, kept: 0 }));
    for (const d of window(56)) {
      byWd[weekday(d)].n++;
      if (kept(state(d))) byWd[weekday(d)].kept++;
    }
    const slips = byWd.map((w, i) => ({ day: WEEKDAYS[i], n: w.n, rate: w.n ? w.kept / w.n : 1 })).filter((w) => w.n >= 2).sort((a, b) => a.rate - b.rate);
    const worstDay = slips[0] && slips[0].rate < 0.75 ? slips[0].day : null;
    const done = byDay.get(today) || 0;
    const todayState = state(today);
    return {
      ...h,
      today: { done, state: todayState, met: todayState === "met", kept: kept(todayState), due: !kept(todayState), doneToday: done },
      streak,
      best,
      missRun,
      rate30,
      usual,
      worstDay,
      week: Array.from({ length: 7 }, (_, i) => { const d = addDays(today, i - 6); return { date: d, state: state(d), done: byDay.get(d) || 0 }; }),
      history: Array.from({ length: HISTORY_DAYS }, (_, i) => { const d = addDays(today, i - HISTORY_DAYS + 1); return { date: d, state: state(d), done: byDay.get(d) || 0 }; }),
      lastLog: mine.length ? mine.reduce((a, b) => (a.at > b.at ? a : b)) : null,
    };
  });
  // A weekly habit with plenty of week left isn't on today's list: no nudge, not in the count.
  const open = out.filter((h) => h.today.due);
  const counted = out.filter((h) => h.today.due || h.today.kept);
  return {
    date: today,
    now: hmOf(now),
    habits: out,
    open: open.map((h) => h.id),
    done: counted.length - open.length,
    total: counted.length,
    upcoming,
    reading: readingState(habits, events, today),
  };
}

/**
 * A weekly habit: its ticks add up Monday to Sunday, and the streak counts weeks. The week stays
 * open until Sunday ends, and it only becomes due (nudged, in today's count) once the days left are
 * just enough to still make it: Friday for three times a week with none done, Sunday for once.
 */
function weekly(h, mine, byDay, start, today) {
  const byWeek = new Map();
  for (const [d, n] of byDay) byWeek.set(weekStart(d), (byWeek.get(weekStart(d)) || 0) + n);
  const first = weekStart(start), now = weekStart(today);
  const wstate = (w) => {
    if (w < first || w > now) return "off";
    const n = byWeek.get(w) || 0;
    if (n >= h.goal) return "met";
    if (n >= h.minimum) return "min";
    return w === now ? "open" : "miss";
  };
  const kept = (st) => st === "met" || st === "min";
  let streak = 0;
  for (let w = kept(wstate(now)) ? now : addDays(now, -7); kept(wstate(w)); w = addDays(w, -7)) streak++;
  let best = 0, run = 0;
  for (let w = first; w <= now; w = addDays(w, 7)) {
    run = kept(wstate(w)) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  let missRun = 0;
  for (let w = addDays(now, -7); wstate(w) === "miss"; w = addDays(w, -7)) missRun++;
  // The last 8 finished weeks: a weekly rate over 30 days would be four data points.
  const past = Array.from({ length: 8 }, (_, i) => addDays(now, -7 * (i + 1))).filter((w) => wstate(w) !== "off");
  const rate = past.length ? Math.round((past.filter((w) => kept(wstate(w))).length / past.length) * 100) : null;
  const done = byWeek.get(now) || 0;
  const st = wstate(now);
  const daysLeft = 7 - ((weekday(today) + 6) % 7);
  // Amounts (50 km) can be done in one go, so only counts of times need the days to fit.
  const need = h.unit ? 1 : Math.max(0, h.minimum - done);
  const day = (d) => ({ date: d, state: d < start || d > today ? "off" : wstate(weekStart(d)), done: byDay.get(d) || 0 });
  return {
    ...h,
    today: { done, state: st, met: st === "met", kept: kept(st), due: !kept(st) && need >= daysLeft, doneToday: byDay.get(today) || 0, daysLeft },
    streak,
    best,
    missRun,
    rate30: rate,
    usual: null,
    worstDay: null,
    // This week, Monday to Sunday, so the row shows which days he did it.
    week: Array.from({ length: 7 }, (_, i) => day(addDays(now, i))),
    history: Array.from({ length: HISTORY_DAYS }, (_, i) => day(addDays(today, i - HISTORY_DAYS + 1))),
    lastLog: mine.length ? mine.reduce((a, b) => (a.at > b.at ? a : b)) : null,
  };
}

/* ---------------- writing ---------------- */

/**
 * Tick a habit. amount: how much (pages); omitted means the full goal ("min" means the minimum).
 * page: the page he's reached, for reading, from which the amount is worked out.
 */
export function logHabit(dataDir, habits, input, now = Date.now()) {
  const before = summarize(habits, readEvents(dataDir), now);
  const h = findHabit(habits.filter((x) => !x.paused), input.habit, before.open);
  if (!h) throw new Error(`No habit called "${input.habit}". Habits: ${habits.map((x) => `${x.name} (${x.id})`).join(", ") || "none yet"}.`);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(input.date || "") ? input.date : dayOf(now);
  if (date > dayOf(now)) throw new Error("Can't log a habit for a day that hasn't happened.");
  let n;
  const page = Number(input.page) > 0 ? Math.round(Number(input.page)) : undefined;
  // Reading: which book the pages go to. Named, or worked out from the page, or the lead book.
  let book = null;
  if (h === readingHabit(habits)) {
    const r = before.reading;
    if (input.book) {
      book = findBook(r, input.book);
      if (!book) throw new Error(`No book called "${input.book}" on the shelf.${r.books.length ? ` Reading: ${r.books.map((b) => b.title).join(", ")}.` : ""}`);
    } else if (page) book = bookForPage(r, page);
    else book = r.book;
  }
  if (input.amount === "min" || input.minimum === true) n = h.minimum;
  else if (input.amount !== undefined && input.amount !== null && input.amount !== "") n = Number(input.amount);
  else if (page && book) n = page > book.page ? page - book.page : h.goal;
  else n = h.unit ? h.goal : 1;
  if (!Number.isFinite(n) || n <= 0 || n > 5000) throw new Error("Amount has to be a positive number.");
  appendEvent(dataDir, { at: now,
    t: "log", date, habit: h.id, amount: Math.round(n * 10) / 10,
    ...(book ? { book: book.title } : {}),
    ...(page ? { page } : {}),
    ...(input.note ? { note: String(input.note).replace(/\s+/g, " ").trim().slice(0, 300) } : {}),
    via: input.via || "rook",
  });
  return { habit: h, book: book?.title ?? null, amount: Math.round(n * 10) / 10, summary: summarize(habits, readEvents(dataDir), now) };
}

/**
 * Rook hears "pages are done" after the owner already tapped it on the dashboard, and a second tick
 * would count the same reading twice. So when today is already met and nothing new is given (no
 * page reached), this says what's logged instead; extra: true is for when he really did more.
 * Returns null when the tick should go ahead.
 */
export function alreadyLogged(habits, events, input, now = Date.now()) {
  if (input.extra || Number(input.page) > 0) return null;
  if (input.date && input.date !== dayOf(now)) return null;
  const s = summarize(habits, events, now);
  const h = findHabit(habits.filter((x) => !x.paused), input.habit, s.open);
  const mine = h && s.habits.find((x) => x.id === h.id);
  if (!mine?.today.met) return null;
  // A weekly one: each time is its own tick, so only today's matter for a double count.
  if (mine.every === "week" && !mine.today.doneToday) return null;
  const last = mine.lastLog;
  const by = last ? ` (last tick ${last.via === "dashboard" ? "on the dashboard" : last.via === "telegram" ? "from Telegram" : "by you"} at ${hmOf(last.at)})` : "";
  return `Nothing logged: ${mine.name} is already done ${mine.every === "week" ? "this week" : "today"}, ${mine.today.done}${mine.unit ? ` ${mine.unit}` : ""} of ${mine.goal}${by}. If he's telling you it's done, it's already counted; say so. Only if he did more on top of that, call again with extra: true and the amount.`;
}

/** Take back the latest tick of a habit today (a mis-tap). */
export function undoHabit(dataDir, habits, input, now = Date.now()) {
  const h = findHabit(habits, input.habit);
  if (!h) throw new Error(`No habit called "${input.habit}".`);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(input.date || "") ? input.date : dayOf(now);
  if (!settledLogs(readEvents(dataDir)).some((l) => l.habit === h.id && l.date === date)) throw new Error(`Nothing logged for ${h.name} on ${date}.`);
  appendEvent(dataDir, { at: now, t: "undo", date, habit: h.id, via: input.via || "rook" });
  return { habit: h, summary: summarize(habits, readEvents(dataDir), now) };
}

const oneLine = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * Everything about a book but its pages: start one (or pick one back up), correct it, rename it
 * (from: its old title), make it the lead, pause or drop it (status), finish it, or keep a takeaway.
 * Several at once is fine: a new title with lead: true starts it as the lead. finished with finishedOn
 * puts a book he read before tracking straight on the shelf, dated when he finished it.
 */
export function setBook(dataDir, habits, input, now = Date.now()) {
  const date = dayOf(now);
  const via = input.via || "rook";
  const state = readingState(habits, readEvents(dataDir), date);
  const ref = oneLine(input.from || input.title, 160);
  let b = ref ? findBook(state, ref) : state.book;
  const total = Number(input.total) > 0 ? Math.round(Number(input.total)) : undefined;
  const page = input.page !== undefined && input.page !== null && input.page !== "" && Number(input.page) >= 0 ? Math.round(Number(input.page)) : undefined;
  const author = input.author ? oneLine(input.author, 120) : undefined;
  const owned = typeof input.owned === "boolean" ? input.owned : undefined;
  const why = input.why !== undefined && input.why !== null ? oneLine(input.why, 300) : undefined;
  const isbn = /^97[89]\d{10}$/.test(String(input.isbn ?? "")) ? String(input.isbn) : undefined;
  const title = oneLine(input.title, 160);
  const details = total !== undefined || page !== undefined || author !== undefined || owned !== undefined || why !== undefined || isbn !== undefined || input.from;
  if (input.wish && b && b.status !== "wish") throw new Error(`${b.title} is already on the shelf (${b.status === "finished" ? "finished" : b.status}).`);
  // A wish on the list already is only being corrected.
  const wish = input.wish && !b;
  const other = input.finished || input.status || input.lead || input.takeaway;
  // A book finished before he started tracking, or finished on an earlier day: dated then, not today.
  const on = input.undated ? null : /^\d{4}-\d{2}-\d{2}$/.test(input.finishedOn || "") ? input.finishedOn : null;
  if (on && on > date) throw new Error("That date hasn't happened yet.");
  const backfill = Boolean(input.finished && (on || input.undated) && !b);
  if (input.remove) {
    if (!b) throw new Error("That book isn't on the shelf.");
    appendEvent(dataDir, { at: now, t: "remove", date, title: b.title, via });
    return summarize(habits, readEvents(dataDir), now);
  }
  // Starting a book, or touching its details: anything with a title that isn't only a status change.
  if ((title && !b) || details || (title && !other)) {
    const name = title || b?.title;
    if (!name) throw new Error("Which book?");
    appendEvent(dataDir, { at: now, t: "book", date: backfill ? on : date, ...(backfill ? { backfill: true } : {}), title: b && !input.from ? b.title : name, ...(input.from && b ? { from: b.title } : {}),
      ...(total ? { total } : {}), ...(page !== undefined ? { page } : {}), ...(author ? { author } : {}),
      ...(owned !== undefined ? { owned } : {}), ...(why !== undefined ? { why } : {}), ...(isbn ? { isbn } : {}), ...(wish ? { wish: true } : {}),
      ...((input.edit || input.wish) && b ? { edit: true } : {}), via });
    b = findBook(readingState(habits, readEvents(dataDir), date), name);
  }
  if (other && !b) throw new Error(state.books.length ? `Which book? Reading: ${state.books.map((x) => x.title).join(", ")}.` : "No book in progress.");
  if (input.status) {
    if (!["reading", "paused", "dropped"].includes(input.status)) throw new Error("A book is reading, paused or dropped.");
    appendEvent(dataDir, { at: now, t: "shelf", date, title: b.title, status: input.status, via });
  }
  if (input.lead) appendEvent(dataDir, { at: now, t: "lead", date, title: b.title, via });
  if (input.finished) appendEvent(dataDir, { at: now, t: "finish", date: on || date, ...(input.undated ? { undated: true } : {}), title: b.title, via });
  if (input.takeaway) {
    const note = oneLine(input.takeaway, 400);
    if (note) appendEvent(dataDir, { at: now, t: "takeaway", date, title: b.title, note, via });
  }
  return summarize(habits, readEvents(dataDir), now);
}

/* ---------------- words ---------------- */

const amt = (h, n) => (h.unit ? `${n} ${n === 1 ? h.unit.replace(/s$/, "") : h.unit}` : "");
const prettyDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
export const shortDate = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** One line per habit, for Telegram, Rook and the vault. */
/** "2 of 3 times this week" / "30 of 50 km this week". */
export const weekProgress = (h) => (!h.unit && h.goal === 1 ? (h.today.done ? "done this week" : "once this week, not yet") : `${h.today.done} of ${h.unit ? amt(h, h.goal) : `${h.goal} times`} this week`);

export function habitLine(h) {
  if (h.every === "week") {
    const mark = h.today.met ? "✅" : h.today.kept ? "☑️" : "⬜";
    const left = h.today.kept ? "" : h.today.daysLeft === 1 ? " · last day" : ` · ${h.today.daysLeft} days left`;
    const slip = !h.today.kept && h.missRun ? ` · missed ${h.missRun === 1 ? "last week" : `${h.missRun} weeks`}` : "";
    return `${mark} ${h.icon} ${h.name}: ${weekProgress(h)}${left}${h.streak ? ` · 🔥 ${h.streak} wk` : ""}${slip}`;
  }
  const mark = h.today.met ? "✅" : h.today.kept ? "☑️" : "⬜";
  const progress = h.unit ? ` ${h.today.done}/${h.goal} ${h.unit}${h.today.state === "min" ? " (minimum)" : ""}` : "";
  const streak = h.streak ? ` · 🔥 ${h.streak}` : "";
  const due = h.today.kept ? "" : ` · by ${h.by}`;
  const slip = !h.today.kept && h.missRun ? ` · missed ${h.missRun === 1 ? "yesterday" : `${h.missRun} days`}` : "";
  return `${mark} ${h.icon} ${h.name}${progress}${due}${streak}${slip}`;
}

/** One line per book he's reading, the lead first. */
export function bookLine(reading) {
  return reading.books.map((b) => {
    const where = b.total ? `p.${b.page}/${b.total}` : `p.${b.page}`;
    const eta = b.finishOn ? ` · done ~${shortDate(b.finishOn)} at ${b.pace}/day` : "";
    const idle = b.idle >= STALE_DAYS ? ` · untouched ${b.idle} days` : "";
    return `📚 ${b.title} ${where}${b.lead ? " ★" : ""}${eta}${idle}`;
  }).join("\n");
}

export function statusText(s) {
  if (!s.total) return `No habits set up yet. They live in ${HABITS_PATH}.`;
  const head = s.done === s.total ? `Habits · ${prettyDay(s.date)} · all done` : `Habits · ${prettyDay(s.date)} · ${s.done}/${s.total}`;
  const later = (s.upcoming || []).map((h) => `${h.icon} ${h.name} starts ${prettyDay(h.since)}, not due yet`);
  return [head, ...s.habits.map(habitLine), ...later, bookLine(s.reading)].filter(Boolean).join("\n");
}

/** The week in numbers, for the weekly review and the daily note. */
export function weekText(s) {
  const lines = s.habits.map((h) => {
    if (h.every === "week") {
      const ticks = h.week.filter((d) => d.done > 0).map((d) => prettyDay(d.date).split(",")[0]).join(", ");
      return `${h.icon} ${h.name} (weekly): ${weekProgress(h)}${ticks ? ` (${ticks})` : ""} · ${[h.rate30 !== null ? `last 8 weeks ${h.rate30}%` : "", `streak ${h.streak} wk, best ${h.best}`].filter(Boolean).join(" · ")}`;
    }
    const days = h.week.filter((d) => d.state !== "off" && d.date !== s.date);
    const kept = days.filter((d) => d.state === "met" || d.state === "min").length;
    const full = days.filter((d) => d.state === "met").length;
    const grid = h.week.map((d) => (d.state === "met" ? "■" : d.state === "min" ? "▣" : d.state === "off" ? "·" : d.state === "open" ? "□" : "✗")).join("");
    const extra = [
      h.unit ? `${h.week.reduce((a, d) => a + d.done, 0)} ${h.unit} this week` : "",
      kept > full ? `${kept - full} at the minimum` : "",
      h.rate30 !== null ? `30-day ${h.rate30}%` : "",
      `streak ${h.streak}, best ${h.best}`,
      h.usual ? `usually done ~${h.usual}` : "",
      h.worstDay ? `slips most on ${h.worstDay}s` : "",
    ].filter(Boolean).join(" · ");
    return `${h.icon} ${h.name}: ${kept}/${days.length} days kept ${grid} · ${extra}`;
  });
  const r = s.reading;
  const books = [
    bookLine(r),
    r.paused.length ? `Paused: ${r.paused.map((b) => `${b.title} (since ${shortDate(b.statusOn)})`).join(", ")}` : "",
    r.finished.filter((b) => b.finished >= addDays(s.date, -7)).map((b) => `Finished this week: ${b.title}`).join("\n"),
    r.year.pages ? `${r.year.year} so far: ${r.year.books} ${r.year.books === 1 ? "book" : "books"} finished, ${r.year.pages} pages` : "",
  ].filter(Boolean);
  return [`Habits, last 7 days (■ full, ▣ minimum, ✗ missed, □ today, open):`, ...lines, ...books].join("\n");
}

/** The vault mirror of one month's log, readable in Obsidian. Rebuilt from the data log, so never hand-edited. */
export function renderMonth(habits, events, month) {
  const byId = new Map(habits.map((h) => [h.id, h]));
  const logs = settledLogs(events).filter((l) => l.date.startsWith(month)).sort((a, b) => a.at - b.at);
  const days = new Map();
  for (const l of logs) {
    if (!days.has(l.date)) days.set(l.date, []);
    days.get(l.date).push(l);
  }
  const body = [...days.keys()].sort().reverse().map((d) => {
    const lines = days.get(d).map((l) => {
      const h = byId.get(l.habit);
      const what = h ? `${h.icon} ${h.name}${h.unit ? ` ${amt(h, l.amount)}` : ""}` : l.habit;
      return `- ${hmOf(l.at)} ${what}${l.page ? ` (to p.${l.page})` : ""}${l.note ? `: ${l.note}` : ""}`;
    });
    return `## ${d}\n${lines.join("\n")}`;
  });
  return `---
type: log
domain: habits
month: ${month}
---

# Habit log ${month}

Written by Rook from every tick (Telegram, the dashboard, chat). Change habits in [[Habits/Habits]], not here.

${body.join("\n\n") || "Nothing logged yet."}
`;
}

export function renderReading(reading) {
  const by = (b) => `**${b.title}**${b.author ? ` by ${b.author}` : ""}`;
  const now = reading.books.map((b) => `- ${by(b)}${b.lead ? " (lead)" : ""}: page ${b.page}${b.total ? ` of ${b.total}` : ""}, started ${b.started}.${b.finishOn ? ` At ${b.pace} pages a day, done around ${b.finishOn}.` : ""}`);
  const paused = reading.paused.map((b) => `- ${by(b)}: paused ${b.statusOn} at page ${b.page}${b.total ? ` of ${b.total}` : ""}.`);
  const dropped = reading.dropped.map((b) => `- ${by(b)}: stopped ${b.statusOn} at page ${b.page}${b.total ? ` of ${b.total}` : ""}.`);
  const wish = (reading.wish ?? []).map((b) => `- ${by(b)}${b.total ? ` (${b.total} pages)` : ""}: ${b.owned ? "on the pile" : "to buy"}, added ${b.statusOn}.${b.why ? ` ${b.why}` : ""}`);
  const done = reading.finished.map((f) => `- ${f.finished || "date not remembered"} · ${by(f)}${f.total ? ` (${f.total} pages)` : ""} · [[Knowledge/Books/${bookFile(f.title)}|notes]]`);
  const y = reading.year;
  return `---
type: log
domain: reading
---

# Reading

Kept by Rook from the reading ticks; change it through Rook or the dashboard, not here. Takeaways for each book go in Knowledge/Books/.

${y.year}: ${y.books} ${y.books === 1 ? "book" : "books"} finished, ${y.pages} pages read.

## Reading now
${now.join("\n") || "Nothing in progress. Tell Rook what you're starting."}
${paused.length ? `\n## Paused\n${paused.join("\n")}\n` : ""}${dropped.length ? `\n## Didn't finish\n${dropped.join("\n")}\n` : ""}
## Finished
${done.join("\n") || "None logged yet."}
${wish.length ? `\n## Want to read\n${wish.join("\n")}\n` : ""}`;
}

/** The note name for a book's takeaways: its title, minus what a filename can't hold. */
export const bookFile = (title) => String(title).replace(/[\\/:*?"<>|#^[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 120) || "Untitled";

/**
 * Knowledge/Books/<Title>.md with every takeaway he's kept, added under a Takeaways heading. Leaves
 * whatever else is in the note alone, and never adds a line that's already there.
 */
export function mergeTakeaways(md, book) {
  const lines = book.takeaways.map((t) => `- ${t.date}: ${t.text}`).filter((l) => !String(md ?? "").includes(l.slice(14)));
  if (!lines.length) return null;
  if (!md) {
    return `---
type: book
title: "${book.title.replace(/"/g, "'")}"${book.author ? `\nauthor: "${book.author.replace(/"/g, "'")}"` : ""}
---

# ${book.title}

## Takeaways
${lines.join("\n")}
`;
  }
  const at = md.search(/^##\s+Takeaways\s*$/m);
  if (at < 0) return `${md.replace(/\s*$/, "")}\n\n## Takeaways\n${lines.join("\n")}\n`;
  const after = md.slice(at).search(/\n(?=##\s)/);
  const end = after < 0 ? md.length : at + after;
  return `${md.slice(0, end).replace(/\s*$/, "")}\n${lines.join("\n")}\n${md.slice(end)}`.replace(/\n{3,}/g, "\n\n");
}
