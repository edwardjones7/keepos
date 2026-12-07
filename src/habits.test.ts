import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addDays, alreadyLogged, bookFile, defaultHabits, findHabit, logHabit, mergeTakeaways, parseHabits, readEvents, renderHabits, renderMonth, setBook, statusText, summarize, undoHabit, weekText } from "./habits.mjs";

process.env.TZ = "America/New_York";
const at = (day: string, hm = "21:00") => new Date(`${day}T${hm}:00-05:00`).getTime();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "habits-"));
const habits = defaultHabits("2026-11-01");

test("the note round-trips, and a hand-edited one still parses", () => {
  assert.deepEqual(parseHabits(renderHabits(habits, "2026-11-01")), habits);
  const hand = parseHabits("# Habits\n\n## 💪 Pushups\n- goal: 50 reps\n- minimum: 10\n- by: 7pm\n\n## Journal\n- why: clears my head");
  assert.equal(hand[0]!.icon, "💪");
  assert.equal(hand[0]!.id, "pushups");
  assert.equal(hand[0]!.goal, 50);
  assert.equal(hand[0]!.unit, "reps");
  assert.equal(hand[0]!.minimum, 10);
  assert.equal(hand[0]!.by, "22:00", "an unreadable time falls back");
  assert.equal(hand[1]!.goal, 1);
  assert.equal(hand[1]!.why, "clears my head");
});

test("findHabit takes ids, names and loose words, preferring the open one", () => {
  assert.equal(findHabit(habits, "read")!.id, "read");
  assert.equal(findHabit(habits, "Night stretch")!.id, "stretch-pm");
  assert.equal(findHabit(habits, "stretch", ["stretch-pm"])!.id, "stretch-pm");
  assert.equal(findHabit(habits, "jog"), null);
});

test("streaks: the minimum keeps one, a miss breaks it, an open today doesn't", () => {
  const dir = tmp();
  for (const [d, n] of [["2026-11-10", 10], ["2026-11-11", 2], ["2026-11-12", 12]] as const) logHabit(dir, habits, { habit: "read", amount: n }, at(d));
  logHabit(dir, habits, { habit: "stretch-am" }, at("2026-11-12", "08:00"));
  const s = summarize(habits, readEvents(dir), at("2026-11-13", "09:00"));
  const read = s.habits.find((h) => h.id === "read")!;
  assert.equal(read.streak, 3);
  assert.equal(read.today.state, "open");
  assert.equal(read.week.at(-3)!.state, "min");
  const am = s.habits.find((h) => h.id === "stretch-am")!;
  assert.equal(am.streak, 1);
  const pm = s.habits.find((h) => h.id === "stretch-pm")!;
  assert.equal(pm.missRun, 12, "missed every day since it was set up");
  assert.equal(s.done, 0);
  assert.match(statusText(s), /0\/3/);
  assert.match(weekText(s), /Read: 3\/6 days kept/);
});

test("undo takes back the latest tick only", () => {
  const dir = tmp();
  logHabit(dir, habits, { habit: "read", amount: 4 }, at("2026-11-13", "10:00"));
  logHabit(dir, habits, { habit: "read", amount: 6 }, at("2026-11-13", "11:00"));
  const { summary } = undoHabit(dir, habits, { habit: "read" }, at("2026-11-13", "12:00"));
  assert.equal(summary.habits.find((h) => h.id === "read")!.today.done, 4);
  assert.throws(() => undoHabit(dir, habits, { habit: "stretch-am" }, at("2026-11-13")), /Nothing logged/);
});

test("reading: pages move the book along, a page number works out the amount, and it finishes itself", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Atomic Habits", total: 30, page: 5 }, at("2026-11-10", "08:00"));
  logHabit(dir, habits, { habit: "read", amount: 10 }, at("2026-11-10"));
  const { summary } = logHabit(dir, habits, { habit: "read", page: 25 }, at("2026-11-11"));
  assert.equal(summary.reading.book!.page, 25);
  assert.equal(summary.habits.find((h) => h.id === "read")!.today.done, 10, "25 - 15 = 10 pages today");
  assert.ok(summary.reading.finishOn);
  const done = logHabit(dir, habits, { habit: "read", amount: 8 }, at("2026-11-12")).summary;
  assert.equal(done.reading.book, null);
  assert.equal(done.reading.finished[0]!.title, "Atomic Habits");
  assert.match(renderMonth(habits, readEvents(dir), "2026-11"), /## 2026-11-12\n- 21:00 📖 Read 8 pages/);
});

test("bad input is refused in words", () => {
  const dir = tmp();
  assert.throws(() => logHabit(dir, habits, { habit: "meditate" }), /No habit called "meditate"/);
  assert.throws(() => logHabit(dir, habits, { habit: "read", amount: -3 }), /positive/);
  assert.throws(() => logHabit(dir, habits, { habit: "read", date: "2999-01-01" }), /hasn't happened/);
});

test("a shelf: two books at once, pages go where they're named, and a page number finds its book", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Dune", total: 600, page: 100 }, at("2026-11-10", "08:00"));
  setBook(dir, habits, { title: "Meditations", total: 250, page: 20 }, at("2026-11-10", "08:05"));
  logHabit(dir, habits, { habit: "read", book: "dune", amount: 6 }, at("2026-11-10"));
  const r1 = logHabit(dir, habits, { habit: "read", book: "Meditations", amount: 4 }, at("2026-11-10", "21:30"));
  const read = r1.summary.habits.find((h) => h.id === "read")!;
  assert.equal(read.today.done, 10, "both books count toward the one goal");
  assert.equal(read.today.state, "met");
  const by = (s: typeof r1.summary, t: string) => s.reading.books.find((b) => b.title === t)!;
  assert.equal(by(r1.summary, "Dune").page, 106);
  assert.equal(by(r1.summary, "Meditations").page, 24);
  assert.equal(by(r1.summary, "Dune").pagesToday, 6);
  // "page 112" is 6 past Dune and nowhere near Meditations' 24... but 88 past it too, so the closer one wins.
  const r2 = logHabit(dir, habits, { habit: "read", page: 112 }, at("2026-11-11"));
  assert.equal(r2.book, "Dune");
  assert.equal(r2.amount, 6);
  // Too close to call: both are a sitting away.
  setBook(dir, habits, { title: "Meditations", page: 105 }, at("2026-11-11", "21:10"));
  assert.throws(() => logHabit(dir, habits, { habit: "read", page: 118 }, at("2026-11-11", "21:20")), (err: Error & { choices?: unknown[] }) => /Which book\?/.test(err.message) && err.choices?.length === 2);
  assert.throws(() => logHabit(dir, habits, { habit: "read", book: "Ulysses", amount: 3 }), /No book called "Ulysses"/);
  assert.match(statusText(r2.summary), /📚 Dune p\.112\/600[^\n]*\n📚 Meditations/);
});

test("pausing a book keeps the streak, reading it picks it back up, and the lead takes unnamed ticks", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Dune", total: 600 }, at("2026-11-10", "08:00"));
  setBook(dir, habits, { title: "Meditations", total: 250 }, at("2026-11-10", "08:05"));
  setBook(dir, habits, { title: "Dune", lead: true }, at("2026-11-10", "08:06"));
  const r1 = logHabit(dir, habits, { habit: "read", amount: 10 }, at("2026-11-10"));
  assert.equal(r1.book, "Dune", "no book named: the lead");
  assert.equal(r1.summary.reading.books[0]!.lead, true);
  setBook(dir, habits, { title: "Meditations", status: "paused" }, at("2026-11-11", "08:00"));
  const s1 = logHabit(dir, habits, { habit: "read", amount: 10 }, at("2026-11-11")).summary;
  assert.deepEqual(s1.reading.books.map((b) => b.title), ["Dune"]);
  assert.equal(s1.reading.paused[0]!.title, "Meditations");
  assert.equal(s1.habits.find((h) => h.id === "read")!.streak, 2);
  const s2 = logHabit(dir, habits, { habit: "read", book: "meditations", amount: 3 }, at("2026-11-12")).summary;
  assert.equal(s2.reading.paused.length, 0, "reading a paused book resumes it");
  assert.equal(s2.reading.books.length, 2);
  const s3 = setBook(dir, habits, { title: "Dune", status: "dropped" }, at("2026-11-12", "22:00"));
  assert.equal(s3.reading.dropped[0]!.title, "Dune");
  assert.equal(s3.reading.book!.title, "Meditations", "the lead was dropped, so the other one takes unnamed ticks");
  assert.equal(s3.reading.books[0]!.lead, false, "one book left: no lead to show");
});

test("each book gets its own finish date, a drifting one is flagged, and the year adds up", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Dune", total: 100 }, at("2026-11-01", "08:00"));
  setBook(dir, habits, { title: "Meditations", total: 100 }, at("2026-11-01", "08:01"));
  for (let i = 0; i < 14; i++) logHabit(dir, habits, { habit: "read", book: "Dune", amount: 5 }, at(addDays("2026-11-08", i)));
  const s = summarize(habits, readEvents(dir), at("2026-11-21", "22:00"));
  const dune = s.reading.books.find((b) => b.title === "Dune")!, med = s.reading.books.find((b) => b.title === "Meditations")!;
  assert.equal(dune.page, 70);
  assert.equal(dune.pace, 5);
  assert.equal(dune.finishOn, "2026-11-27");
  assert.equal(med.finishOn, null, "nothing read in it lately");
  assert.equal(med.idle, 20);
  assert.deepEqual(s.reading.stale.map((b) => b.title), ["Meditations"]);
  // "Still reading" counts as touching it.
  const s2 = setBook(dir, habits, { title: "Meditations", status: "reading" }, at("2026-11-21", "22:05"));
  assert.equal(s2.reading.stale.length, 0);
  const s3 = logHabit(dir, habits, { habit: "read", book: "Dune", amount: 30 }, at("2026-11-22")).summary;
  assert.equal(s3.reading.finished[0]!.title, "Dune");
  assert.deepEqual(s3.reading.year, { year: "2026", books: 1, pages: 100 });
});

test("renaming keeps the pages, a takeaway is kept and merged into the book's note once", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Art of War", total: 239, page: 155 }, at("2026-11-18", "08:00"));
  logHabit(dir, habits, { habit: "read", amount: 10 }, at("2026-11-18"));
  let s = setBook(dir, habits, { from: "Art of War", title: "The Art of War", author: "Sun Tzu" }, at("2026-11-19", "08:00"));
  assert.equal(s.reading.books.length, 1);
  assert.equal(s.reading.book!.title, "The Art of War");
  assert.equal(s.reading.book!.page, 165);
  s = setBook(dir, habits, { title: "The Art of War", finished: true }, at("2026-11-20", "08:00"));
  s = setBook(dir, habits, { title: "art of war", takeaway: "Win before the battle starts." }, at("2026-11-20", "08:10"));
  const b = s.reading.finished[0]!;
  assert.equal(b.status, "finished", "a takeaway doesn't reopen it");
  assert.equal(b.takeaways[0]!.text, "Win before the battle starts.");
  const fresh = mergeTakeaways(null, b)!;
  assert.match(fresh, /# The Art of War\n\n## Takeaways\n- 2026-11-20: Win before the battle starts\./);
  assert.equal(mergeTakeaways(fresh, b), null, "already there");
  const hand = mergeTakeaways("# The Art of War\n\nMy notes.\n\n## Takeaways\n- older one\n\n## Quotes\n- q", b)!;
  assert.match(hand, /- older one\n- 2026-11-20: Win before the battle starts\.\n\n## Quotes/);
  assert.equal(bookFile("Dune: Part 1/2?"), "Dune Part 12");
});

test("an old tick that names no book still lands on the book of the time", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "habits.jsonl"), [
    { at: at("2026-11-18", "08:00"), t: "book", date: "2026-11-18", title: "The Art of War", total: 239, page: 155, author: "Sun Tzu" },
    { at: at("2026-11-19"), t: "log", date: "2026-11-19", habit: "read", amount: 10 },
    { at: at("2026-11-19", "21:01"), t: "log", date: "2026-11-19", habit: "read", amount: 1, page: 166 },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const s = summarize(habits, readEvents(dir), at("2026-11-21"));
  assert.equal(s.reading.book!.page, 166);
  assert.equal(s.reading.books.length, 1);
});

test("a book read before tracking goes straight on the shelf, dated when it was finished", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Dune", total: 300, page: 10 }, at("2026-11-10", "08:00"));
  const s = setBook(dir, habits, { title: "Meditations", author: "Marcus Aurelius", total: 254, finished: true, finishedOn: "2026-03-14" }, at("2026-11-21", "09:00"));
  const m = s.reading.finished.find((b) => b.title === "Meditations")!;
  assert.equal(m.finished, "2026-03-14");
  assert.equal(m.started, "2026-03-14");
  assert.equal(m.backfill, true);
  assert.equal(s.reading.book!.title, "Dune", "the book he's reading stays the one ticks go to");
  assert.deepEqual(s.reading.year, { year: "2026", books: 1, pages: 254 });
  assert.throws(() => setBook(dir, habits, { title: "Ulysses", finished: true, finishedOn: "2099-01-01" }, at("2026-11-21")), /hasn't happened/);
  // Finishing the one he's reading on an earlier day isn't a backfill: its pages were ticked.
  const d = setBook(dir, habits, { title: "Dune", finished: true, finishedOn: "2026-11-20" }, at("2026-11-21", "09:05")).reading.finished.find((b) => b.title === "Dune")!;
  assert.equal(d.finished, "2026-11-20");
  assert.equal(d.backfill, false);
});

test("an old entry can be corrected, undated, re-dated or taken off the shelf", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Meditations", total: 254, finished: true, finishedOn: "2026-03-14" }, at("2026-11-21", "09:00"));
  let s = setBook(dir, habits, { title: "Siddhartha", finished: true, undated: true }, at("2026-11-21", "09:01"));
  const sid = s.reading.finished.find((b) => b.title === "Siddhartha")!;
  assert.equal(sid.finished, "");
  assert.equal(sid.undated, true);
  assert.equal(s.reading.finished.at(-1)!.title, "Siddhartha", "a book with no date sorts oldest");
  assert.equal(s.reading.year.books, 1, "and counts toward no year");
  // Correct the title, pages and date of an old entry: it stays finished.
  s = setBook(dir, habits, { from: "meditations", title: "Meditations (Hays)", total: 304, edit: true, finished: true, finishedOn: "2025-12-30" }, at("2026-11-21", "09:02"));
  const m = s.reading.finished.find((b) => b.title === "Meditations (Hays)")!;
  assert.equal(m.finished, "2025-12-30");
  assert.equal(m.total, 304);
  assert.equal(s.reading.books.length, 0, "editing doesn't put it back on the go");
  assert.equal(s.reading.year.books, 0);
  // Remembered after all.
  s = setBook(dir, habits, { title: "siddhartha", finished: true, finishedOn: "2026-01-05" }, at("2026-11-21", "09:03"));
  assert.equal(s.reading.finished.find((b) => b.title === "Siddhartha")!.finished, "2026-01-05");
  s = setBook(dir, habits, { title: "siddhartha", remove: true }, at("2026-11-21", "09:04"));
  assert.equal(s.reading.finished.some((b) => b.title === "Siddhartha"), false);
  assert.throws(() => setBook(dir, habits, { title: "Ulysses", remove: true }), /isn't on the shelf/);
});

test("a wish list book waits off the shelf until he starts it, and starts the day he does", () => {
  const dir = tmp();
  setBook(dir, habits, { title: "Dune", total: 658, page: 40 }, at("2026-11-01", "09:00"));
  let s = setBook(dir, habits, { title: "Shoe Dog", author: "Phil Knight", wish: true, why: "a friend's pick" }, at("2026-11-02", "09:00"));
  s = setBook(dir, habits, { title: "Can't Hurt Me", wish: true }, at("2026-11-03", "09:00"));
  assert.deepEqual(s.reading.wish.map((b) => b.title), ["Can't Hurt Me", "Shoe Dog"], "newest wish first");
  assert.equal(s.reading.books.length, 1, "a wish isn't on the go");
  assert.equal(s.reading.book!.title, "Dune");
  // He buys one: it drops below the ones still to buy, and stays a wish.
  s = setBook(dir, habits, { title: "can't hurt", owned: true, edit: true }, at("2026-11-04", "09:00"));
  assert.deepEqual(s.reading.wish.map((b) => [b.title, b.owned]), [["Shoe Dog", false], ["Can't Hurt Me", true]]);
  assert.equal(s.reading.wish[0]!.why, "a friend's pick");
  assert.throws(() => setBook(dir, habits, { title: "Dune", wish: true }), /already on the shelf/);
  // Wishing again for one already listed only corrects it.
  s = setBook(dir, habits, { title: "Shoe Dog", wish: true, total: 400 }, at("2026-11-05", "09:00"));
  assert.equal(s.reading.wish.find((b) => b.title === "Shoe Dog")!.total, 400);
  // Starting it: reading from today, not from the day he wished for it.
  s = setBook(dir, habits, { title: "Shoe Dog", page: 0 }, at("2026-11-20", "09:00"));
  const sd = s.reading.books.find((b) => b.title === "Shoe Dog")!;
  assert.equal(sd.started, "2026-11-20");
  assert.equal(s.reading.wish.length, 1);
  // Logging pages to a wish starts it too.
  s = logHabit(dir, habits, { habit: "read", book: "can't hurt", amount: 12 }, at("2026-11-21", "09:00")).summary;
  assert.equal(s.reading.wish.length, 0);
  assert.equal(s.reading.books.find((b) => b.title === "Can't Hurt Me")!.page, 12);
});

test("'pages are done' after a dashboard tick doesn't count the same reading twice", () => {
  const dir = tmp();
  logHabit(dir, habits, { habit: "read", amount: 10, via: "dashboard" }, at("2026-11-29", "18:20"));
  const now = at("2026-11-29", "19:20");
  const held = alreadyLogged(habits, readEvents(dir), { habit: "read" }, now);
  assert.match(held!, /already done today, 10 pages of 10 \(last tick on the dashboard at 18:20\)/);
  assert.match(alreadyLogged(habits, readEvents(dir), { habit: "read", amount: 10 }, now)!, /Nothing logged/);
  // More on top, a page reached, another day, or a habit still open all go ahead.
  assert.equal(alreadyLogged(habits, readEvents(dir), { habit: "read", amount: 5, extra: true }, now), null);
  assert.equal(alreadyLogged(habits, readEvents(dir), { habit: "read", page: 215 }, now), null);
  assert.equal(alreadyLogged(habits, readEvents(dir), { habit: "read", date: "2026-11-28" }, now), null);
  assert.equal(alreadyLogged(habits, readEvents(dir), { habit: "stretch-pm" }, now), null);
});

test("a habit set to start tomorrow isn't due, nudged or counted today", () => {
  const dir = tmp();
  const withJobs = [...habits, { id: "job-inputs", name: "Job inputs", icon: "📨", every: "day" as const, goal: 3, unit: "inputs", minimum: 1, by: "12:00", why: "", since: "2026-11-30", paused: false }];
  const s = summarize(withJobs, readEvents(dir), at("2026-11-29", "15:50"));
  assert.ok(!s.habits.some((h) => h.id === "job-inputs"));
  assert.ok(!s.open.includes("job-inputs"));
  assert.equal(s.total, habits.length);
  assert.deepEqual(s.upcoming.map((h) => h.id), ["job-inputs"]);
  assert.match(statusText(s), /Job inputs starts .*not due yet/);
  const next = summarize(withJobs, readEvents(dir), at("2026-11-30", "09:00"));
  assert.ok(next.open.includes("job-inputs"));
  assert.equal(next.upcoming.length, 0);
});

test("a weekly habit adds up Monday to Sunday, is due only when the days left just fit, and streaks in weeks", () => {
  const dir = tmp();
  const gym = { id: "gym", name: "Gym", icon: "🏋️", every: "week" as const, goal: 3, unit: "", minimum: 3, by: "20:00", why: "", since: "2026-11-23", paused: false };
  const call = { id: "water-plants", name: "Water the plants", icon: "📞", every: "week" as const, goal: 1, unit: "", minimum: 1, by: "20:00", why: "", since: "2026-11-23", paused: false };
  const defs = [...habits, gym, call];
  // The note round-trips the field; daily habits don't grow one.
  const parsed = parseHabits(renderHabits(defs, "2026-11-23"));
  assert.equal(parsed.find((h) => h.id === "gym")!.every, "week");
  assert.equal(parsed.find((h) => h.id === "read")!.every, "day");
  assert.ok(!/every: day/.test(renderHabits(defs, "2026-11-23")));
  // Last week (Mon 11-23 to Sun 11-29): gym three times, so the week is kept.
  for (const d of ["2026-11-23", "2026-11-25", "2026-11-28"]) logHabit(dir, defs, { habit: "gym", date: d, via: "dashboard" }, at("2026-11-29"));
  // This week, Monday 11-30: nothing yet, plenty of week left, so not on today's list.
  let s = summarize(defs, readEvents(dir), at("2026-11-30", "21:00"));
  let g = s.habits.find((h) => h.id === "gym")!;
  assert.equal(g.streak, 1);
  assert.equal(g.today.done, 0);
  assert.ok(!g.today.due && !s.open.includes("gym") && !s.open.includes("water-plants"));
  assert.equal(s.total, habits.length);
  assert.match(statusText(s), /Gym: 0 of 3 times this week · 7 days left · 🔥 1 wk/);
  // Friday with none done: three days for three times, so it's due.
  s = summarize(defs, readEvents(dir), at("2026-12-04", "21:00"));
  assert.ok(s.open.includes("gym") && !s.open.includes("water-plants"));
  // Sunday: the once-a-week call is due too. Ticking it takes it off the list and keeps its week.
  logHabit(dir, defs, { habit: "gym", date: "2026-12-05", via: "dashboard" }, at("2026-12-05"));
  s = summarize(defs, readEvents(dir), at("2026-12-06", "12:00"));
  assert.ok(s.open.includes("water-plants"));
  logHabit(dir, defs, { habit: "water-plants", via: "dashboard" }, at("2026-12-06", "12:00"));
  s = summarize(defs, readEvents(dir), at("2026-12-06", "12:30"));
  assert.ok(!s.open.includes("water-plants") && s.habits.find((h) => h.id === "water-plants")!.today.kept);
  g = s.habits.find((h) => h.id === "gym")!;
  assert.equal(g.today.done, 1);
  assert.equal(g.week.filter((d) => d.done).length, 1);
  // The week ends short: next Monday the streak is gone and last week shows as missed.
  s = summarize(defs, readEvents(dir), at("2026-12-07", "09:00"));
  g = s.habits.find((h) => h.id === "gym")!;
  assert.equal(g.streak, 0);
  assert.equal(g.missRun, 1);
  assert.equal(g.best, 1);
  assert.match(weekText(s), /Gym \(weekly\): 0 of 3 times this week/);
});
