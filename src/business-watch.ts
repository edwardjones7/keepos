import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";
import type { Notify } from "./jobs.ts";
import { fetchSite, type SiteSummary } from "./business-site.mjs";

/**
 * Watches example.com in plain code, so a quiet day costs no runs: every 5 minutes it reads the last 30
 * days and tells the owner about a call booked or canceled, a contact-form message, or a sale. Guide
 * downloads and newsletter signups only count (the page and the brief), they'd be too many pings.
 * The read also feeds the dashboard's business page and its dot, so the page never waits on the site.
 * Writes only data/business/seen.json.
 */
const EVERY = 5 * 60_000;
const WINDOW_DAYS = 30;
const file = () => path.join(config.dataDir, "business", "seen.json");

interface Seen {
  /** False until the first read, which only takes note: a fresh install shouldn't ping a month of bookings. */
  seeded: boolean;
  bookings: Record<string, string>; // id -> status
  contacts: number[];
  sales: number[];
  /** When the owner last opened the business page: anything newer gets the dot. */
  viewedAt: number;
}

let latest: { at: number; days: number; data: SiteSummary } | null = null;
let lastError = "";

async function loadSeen(): Promise<Seen> {
  const raw = await fs.readFile(file(), "utf8").then((s) => JSON.parse(s) as Partial<Seen>, () => ({}));
  return { seeded: false, bookings: {}, contacts: [], sales: [], viewedAt: Date.now(), ...raw };
}
async function saveSeen(s: Seen): Promise<void> {
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await fs.writeFile(file(), JSON.stringify({ ...s, contacts: s.contacts.slice(-500), sales: s.sales.slice(-500) }));
}

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: config.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// Strangers type these on a public form, and the message also lands in the chat log Rook reads back,
// so it's clipped and quoted as their words.
const quote = (t: string | null | undefined, n = 200) => {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s ? `"${s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s}"` : "";
};
const who = (name: string, company?: string | null) => `${name}${company ? ` (${company})` : ""}`;

/** What changed since the last read, as messages for the owner. Exported for the test. */
export function changes(seen: Seen, d: SiteSummary): string[] {
  const out: string[] = [];
  const byId = new Map([...d.bookings.booked, ...d.bookings.upcoming].map((b) => [b.id, b]));
  for (const b of byId.values()) {
    const was = seen.bookings[b.id];
    if (!was && b.status === "confirmed") {
      const full = d.bookings.upcoming.find((u) => u.id === b.id) ?? b;
      out.push([`New call booked on example.com: ${who(b.name, b.company)}, ${when(b.starts_at)}.`, full.email ? full.email : "", full.message ? `Their note: ${quote(full.message)}` : ""].filter(Boolean).join("\n"));
    } else if (was === "confirmed" && b.status !== "confirmed") out.push(`${who(b.name, b.company)} canceled their example.com call for ${when(b.starts_at)}.`);
    seen.bookings[b.id] = b.status;
  }
  for (const c of d.contacts) {
    if (seen.contacts.includes(c.id)) continue;
    seen.contacts.push(c.id);
    out.push([`New message on example.com from ${who(c.name, c.company)}, ${c.email}${c.project_type ? `, about ${c.project_type}` : ""}:`, quote(c.message, 400)].join("\n"));
  }
  for (const p of d.sales.list) {
    if (seen.sales.includes(p.id)) continue;
    seen.sales.push(p.id);
    if (p.status === "refunded") continue;
    const amount = p.amount_cents == null ? "" : ` for ${new Intl.NumberFormat("en-US", { style: "currency", currency: (p.currency || "usd").toUpperCase() }).format(p.amount_cents / 100)}`;
    out.push(`Sale on example.com: ${p.product}${amount}, ${p.name || p.email}.`);
  }
  return out;
}

async function check(notify: Notify): Promise<void> {
  const data = await fetchSite(WINDOW_DAYS);
  latest = { at: Date.now(), days: WINDOW_DAYS, data };
  lastError = "";
  const seen = await loadSeen();
  const msgs = changes(seen, data);
  const first = !seen.seeded;
  seen.seeded = true;
  await saveSeen(seen);
  if (first) return log.info(`business: watching example.com (${Object.keys(seen.bookings).length} bookings already there)`);
  for (const m of msgs) await notify(m, [], "business");
}

export function startBusinessWatch(notify: Notify): void {
  const run = () =>
    check(notify).catch((err) => {
      const msg = (err as Error).message;
      // Once per kind of failure, not every 5 minutes.
      if (msg !== lastError) log.warn(`business: ${msg}`);
      lastError = msg;
    });
  void run();
  setInterval(run, EVERY).unref();
}

/** The dashboard page: the watcher's last read when it covers the window, otherwise a fresh one (kept a minute). */
const pageCache = new Map<number, { at: number; data: SiteSummary }>();
export async function siteFor(days: number): Promise<SiteSummary> {
  if (latest && days === latest.days && Date.now() - latest.at < EVERY + 60_000) return latest.data;
  const hit = pageCache.get(days);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  const data = await fetchSite(days);
  pageCache.set(days, { at: Date.now(), data });
  return data;
}

/**
 * For the overview, from the last read only (no network): how many bookings, messages and sales came
 * in since the owner last opened the page (the dot), and a call starting within the hour or under way (the bar).
 */
export async function businessBar(): Promise<{ fresh: number; call?: { id: string; name: string; company?: string | null; startsAt: number; endsAt: number; meetUrl?: string | null } } | undefined> {
  if (!latest) return undefined;
  const { viewedAt } = await loadSeen();
  const d = latest.data, after = (iso: string) => Date.parse(iso) > viewedAt;
  const fresh = d.bookings.booked.filter((b) => after(b.created_at)).length + d.contacts.filter((c) => after(c.created_at)).length + d.sales.list.filter((s) => after(s.created_at)).length;
  const now = Date.now();
  const c = d.bookings.upcoming.find((b) => Date.parse(b.starts_at) - now < 3600_000 && Date.parse(b.ends_at ?? b.starts_at) > now);
  return { fresh, ...(c ? { call: { id: c.id, name: c.name, company: c.company, startsAt: Date.parse(c.starts_at), endsAt: Date.parse(c.ends_at ?? c.starts_at), meetUrl: c.meet_url } } : {}) };
}

export async function markBusinessViewed(): Promise<void> {
  const seen = await loadSeen();
  seen.viewedAt = Date.now();
  await saveSeen(seen);
}
