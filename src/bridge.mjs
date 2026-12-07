// Track B money and the plan's checkpoints (the owner's two-track plan). Shared by the jobs
// MCP server (Hunter's `income` and `checkpoint` tools) and the service (dashboard), which are two
// processes, so each writes only its own file and every read merges both:
//   income.json / checkpoints.json             written by Hunter
//   income-owner.json / checkpoints-owner.json written by the dashboard
// Plain file reads: the dashboard never starts a Claude run to show these.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

/** 1099 work has no tax withheld, so this share of every payment is set aside (30% by default). */
export const SET_ASIDE = 0.3;
/** B stages that mean a source is paying, which flips the daily mix. */
export const B_LIVE = ["working", "paid"];
export const CHECKPOINT_KINDS = ["b-live", "a-interview", "manual"];

const dir = (dataDir) => path.join(dataDir, "jobs");
async function read(dataDir, f, fallback) {
  try {
    return JSON.parse(await fs.readFile(path.join(dir(dataDir), f), "utf8"));
  } catch {
    return fallback;
  }
}
async function write(dataDir, f, v) {
  await fs.mkdir(dir(dataDir), { recursive: true });
  const p = path.join(dir(dataDir), f);
  await fs.writeFile(`${p}.tmp`, JSON.stringify(v, null, 1));
  await fs.rename(`${p}.tmp`, p);
}
const newId = () => crypto.randomBytes(3).toString("hex");
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));

// ---------- income ----------

/** Every payment, both writers merged, minus the ones the owner removed. Newest paid first. */
export async function incomeEntries(dataDir) {
  const [h, e] = await Promise.all([read(dataDir, "income.json", { entries: [] }), read(dataDir, "income-owner.json", { entries: [], removed: [] })]);
  const removed = new Set(e.removed || []);
  return [...(h.entries || []).map((x) => ({ ...x, by: "hunter" })), ...(e.entries || []).map((x) => ({ ...x, by: "owner" }))]
    .filter((x) => !removed.has(x.id))
    .sort((a, b) => (b.paidOn || "").localeCompare(a.paidOn || "") || b.at - a.at);
}

/** Record one payment. who: "hunter" (the tool) or "owner" (the dashboard). */
export async function addIncome(dataDir, who, a, today) {
  const amount = Math.round(Number(a.amount) * 100) / 100;
  if (!(amount > 0) || amount > 100_000) throw new Error("amount is the dollars paid, more than 0.");
  const source = String(a.source || "").trim().slice(0, 80);
  if (!source) throw new Error("Say who paid (e.g. a client).");
  const hours = a.hours === undefined || a.hours === "" || a.hours === null ? undefined : Math.round(Number(a.hours) * 10) / 10;
  if (hours !== undefined && !(hours > 0 && hours < 1000)) throw new Error("hours, if given, is the hours that payment covers.");
  const paidOn = isDay(a.paidOn) ? a.paidOn : today;
  const posting = /^[0-9a-f]{6}$/i.test(String(a.posting || "")) ? String(a.posting).toLowerCase() : undefined;
  const entry = { id: newId(), at: Date.now(), paidOn, amount, source, ...(hours ? { hours } : {}), ...(posting ? { posting } : {}), ...(a.note ? { note: String(a.note).slice(0, 160) } : {}) };
  const f = who === "owner" ? "income-owner.json" : "income.json";
  const cur = await read(dataDir, f, { entries: [], removed: [] });
  cur.entries = [...(cur.entries || []), entry];
  await write(dataDir, f, cur);
  return entry;
}

/** The owner taking back a payment: his own entries go; Hunter's are hidden (Hunter's file isn't his to write). */
export async function removeIncome(dataDir, id) {
  const e = await read(dataDir, "income-owner.json", { entries: [], removed: [] });
  const own = (e.entries || []).some((x) => x.id === id);
  if (own) e.entries = e.entries.filter((x) => x.id !== id);
  else e.removed = [...new Set([...(e.removed || []), String(id)])];
  await write(dataDir, "income-owner.json", e);
}

/** Does Track B have live income: a source at working/paid, or any payment logged. */
export function bridgeLive(postings, entries) {
  return entries.length > 0 || Object.values(postings).some((p) => p.track === "B" && B_LIVE.includes(p.stage));
}

/** Totals for the dashboard and Hunter: all time, this month, the tax set-aside, and per source with $/hr where hours are known. */
export function incomeSummary(entries, today) {
  const month = today.slice(0, 7);
  const sum = (xs) => Math.round(xs.reduce((n, x) => n + x.amount, 0) * 100) / 100;
  const by = new Map();
  for (const x of entries) {
    const k = x.source.toLowerCase();
    const s = by.get(k) || { source: x.source, total: 0, paidHours: 0, paidForHours: 0, payments: 0, first: x.paidOn, last: x.paidOn };
    s.total += x.amount;
    s.payments++;
    if (x.hours) { s.paidHours += x.hours; s.paidForHours += x.amount; }
    if (x.paidOn < s.first) s.first = x.paidOn;
    if (x.paidOn > s.last) s.last = x.paidOn;
    by.set(k, s);
  }
  const sources = [...by.values()]
    .map((s) => ({ source: s.source, total: Math.round(s.total * 100) / 100, payments: s.payments, hours: s.paidHours || undefined, perHour: s.paidHours ? Math.round((s.paidForHours / s.paidHours) * 100) / 100 : undefined, first: s.first, last: s.last }))
    .sort((a, b) => b.total - a.total);
  const total = sum(entries);
  return { total, month: sum(entries.filter((x) => x.paidOn.startsWith(month))), setAside: Math.round(total * SET_ASIDE * 100) / 100, setAsideRate: SET_ASIDE, sources };
}

// ---------- checkpoints ----------

/**
 * Dated goals from the plan, with days left. kind says what meets one on its own: b-live (a Track B
 * source paying), a-interview (any interview), or manual (Hunter or the owner marks it).
 */
export async function checkpoints(dataDir, today, facts) {
  const [h, e] = await Promise.all([read(dataDir, "checkpoints.json", { items: [] }), read(dataDir, "checkpoints-owner.json", { done: {} })]);
  const dayMs = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return (h.items || [])
    .map((c) => {
      const auto = (c.kind === "b-live" && facts.bLive) || (c.kind === "a-interview" && facts.aInterview);
      const mark = e.done?.[c.id];
      const met = mark ? mark.done : Boolean(auto || c.doneAt);
      return { id: c.id, date: c.date, text: c.text, kind: c.kind, ifMissed: c.ifMissed, met, auto: Boolean(auto) && !mark, daysLeft: Math.round((dayMs(c.date) - dayMs(today)) / 86_400_000) };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Hunter adding or changing one. Same date and text twice updates instead of duplicating. */
export async function setCheckpoint(dataDir, a) {
  const cur = await read(dataDir, "checkpoints.json", { items: [] });
  const items = cur.items || [];
  let c = a.id ? items.find((x) => x.id === a.id) : undefined;
  if (a.id && !c) throw new Error(`No checkpoint "${a.id}".`);
  if (a.remove) {
    cur.items = items.filter((x) => x !== c);
    await write(dataDir, "checkpoints.json", cur);
    return undefined;
  }
  const date = a.date ?? c?.date;
  const text = String(a.text ?? c?.text ?? "").trim().slice(0, 140);
  if (!isDay(date) || !text) throw new Error("A checkpoint needs date (YYYY-MM-DD) and text.");
  const kind = CHECKPOINT_KINDS.includes(a.kind) ? a.kind : c?.kind || "manual";
  c ||= items.find((x) => x.date === date && x.text === text);
  const next = { id: c?.id || newId(), date, text, kind, ...(a.ifMissed || c?.ifMissed ? { ifMissed: String(a.ifMissed ?? c.ifMissed).slice(0, 200) } : {}), ...(a.done ? { doneAt: c?.doneAt || Date.now() } : c?.doneAt && a.done !== false ? { doneAt: c.doneAt } : {}) };
  cur.items = c ? items.map((x) => (x === c ? next : x)) : [...items, next].slice(-20);
  await write(dataDir, "checkpoints.json", cur);
  return next;
}

/** The owner marking one met or not from the dashboard. */
export async function markCheckpoint(dataDir, id, done) {
  const e = await read(dataDir, "checkpoints-owner.json", { done: {} });
  e.done = { ...e.done, [String(id)]: { done: Boolean(done), at: Date.now() } };
  await write(dataDir, "checkpoints-owner.json", e);
}
