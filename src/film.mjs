import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DAY, HOUR, validKey } from "./posts.mjs";

/**
 * What the owner films next, and what to do while a post is taking off. Shared by the dashboard's side
 * (src/pulse.ts) and Herald's tools (src/content-mcp.mjs), hence .mjs.
 *
 * Two processes write here, so each owns its files: Herald's tools write <id>.json, and the owner's taps
 * write <id>.owner.json. Neither can overwrite the other.
 */
export const FILM_PLATFORMS = ["tt", "ig", "yt", "x"];
/** More than a week's worth open at once and it's a backlog, not a plan. */
export const MAX_OPEN = 6;
/** How long a hit's list asks for attention, and how long it stays readable. */
export const HIT_ASKS = 2 * DAY;
export const HIT_SHOWS = 3 * DAY;
const NAMES = { tt: "TikTok", ig: "Instagram", yt: "YouTube Shorts", x: "X" };

export const validFilm = (id) => typeof id === "string" && /^f[0-9a-f]{6}$/.test(id);
export const validDay = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
export const stepId = (s) => createHash("sha1").update(String(s)).digest("hex").slice(0, 8);

/** What's worth doing on any post that's moving, until Herald writes something better. */
export function defaultSteps() {
  return [
    { do: "Answer the comments on it for the next hour." },
    { do: "Pin a comment saying what it is and where to get it." },
    ...FILM_PLATFORMS.map((p) => ({ do: `Put it on ${NAMES[p]}.`, platform: p })),
    { do: "Film the follow-up in the next two days." },
  ].map((s) => ({ ...s, id: stepId(s.do) }));
}

/**
 * Posts taking off, one entry per drop, newest first. The key is the post that moved first, so ticks
 * stay put when another platform overtakes it. A step for a platform is done once the drop is there.
 */
export function hitsOf(posts, drops, plans, now) {
  const seen = new Set(), out = [];
  for (const p of posts.filter((q) => q.breakoutAt && !q.goneAt).sort((a, b) => a.breakoutAt - b.breakoutAt)) {
    const keys = drops.get(p.key) ?? [p.key];
    if (keys.some((k) => seen.has(k))) continue;
    keys.forEach((k) => seen.add(k));
    if (now - p.breakoutAt > HIT_SHOWS) continue;
    const plan = keys.map((k) => plans.get(k)).filter((x) => x?.steps).sort((a, b) => b.at - a.at)[0];
    const ticked = (id) => keys.some((k) => plans.get(k)?.done?.[id]);
    const closed = keys.some((k) => plans.get(k)?.closedAt);
    const steps = (plan?.steps ?? defaultSteps()).map((s) => ({ ...s, done: ticked(s.id) || (!!s.platform && keys.some((k) => k.startsWith(`${s.platform}:`))) }));
    const left = steps.filter((s) => !s.done).length;
    out.push({ key: p.key, keys, at: p.breakoutAt, caption: p.caption, steps, byHerald: !!plan, left, closed, waiting: !closed && left > 0 && now - p.breakoutAt < HIT_ASKS });
  }
  return out.sort((a, b) => b.at - a.at);
}

export function filmStore(dataDir) {
  const root = path.join(dataDir, "content", "film");
  const read = (name) => fs.readFile(path.join(root, name), "utf8").then(JSON.parse, (e) => {
    if (e.code === "ENOENT") return undefined;
    throw e;
  });
  async function write(name, value) {
    await fs.mkdir(root, { recursive: true });
    const tmp = path.join(root, `${name}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(value, null, 1));
    await fs.rename(tmp, path.join(root, name));
    return value;
  }
  const own = (id) => {
    if (!validFilm(id)) throw new Error(`No clip idea ${id}.`);
    return id;
  };
  const hitName = (key) => {
    if (!validKey(key)) throw new Error(`No post ${key}.`);
    return `hit-${key.replace(":", "-")}`;
  };

  function join(h, e) {
    // His link and his day win over Herald's.
    const key = e?.key ?? h.key;
    const dropped = e?.dropped ?? h.dropped;
    return {
      ...h, day: e?.day ?? h.day, key, dropped,
      droppedBy: e?.dropped ? "owner" : h.dropped ? "herald" : undefined,
      status: key ? "posted" : dropped ? "dropped" : "open",
    };
  }
  async function get(id) {
    const h = await read(`${own(id)}.json`);
    return h && join(h, await read(`${id}.owner.json`));
  }
  async function list() {
    const names = (await fs.readdir(root).catch(() => [])).filter((n) => /^f[0-9a-f]{6}\.json$/.test(n));
    const all = await Promise.all(names.map((n) => get(n.slice(0, -5))));
    return all.filter(Boolean).sort((a, b) => String(a.day ?? "9").localeCompare(String(b.day ?? "9")) || a.at - b.at);
  }
  async function create(fields) {
    if ((await list()).filter((f) => f.status === "open").length >= MAX_OPEN) throw new Error(`There are ${MAX_OPEN} open already. Update or drop one first.`);
    const id = `f${randomBytes(3).toString("hex")}`;
    return write(`${id}.json`, { ...fields, id, at: Date.now() });
  }
  async function update(id, patch) {
    const old = await read(`${own(id)}.json`);
    if (!old) throw new Error(`No clip idea ${id}.`);
    return write(`${id}.json`, { ...old, ...patch, id, updatedAt: Date.now() });
  }
  /** The owner's side. */
  async function setOwner(id, patch) {
    if (!(await read(`${own(id)}.json`))) throw new Error(`No clip idea ${id}.`);
    return write(`${id}.owner.json`, { ...(await read(`${id}.owner.json`)), ...patch, at: Date.now() });
  }

  const setHit = (key, steps) => write(`${hitName(key)}.json`, { key, at: Date.now(), steps: steps.map((s) => ({ ...s, id: stepId(s.do) })) });
  async function tick(key, id, done) {
    const name = `${hitName(key)}.owner.json`, old = (await read(name)) ?? {};
    return write(name, { ...old, key, done: { ...old.done, [id]: done ? Date.now() : 0 } });
  }
  async function closeHit(key) {
    const name = `${hitName(key)}.owner.json`;
    return write(name, { ...(await read(name)), key, closedAt: Date.now() });
  }
  /** Both sides of every hit list, by post key. */
  async function plans() {
    const names = (await fs.readdir(root).catch(() => [])).filter((n) => /^hit-[\w-]+(\.owner)?\.json$/.test(n));
    const by = new Map();
    for (const n of names) {
      const v = await read(n);
      if (v?.key) by.set(v.key, { ...by.get(v.key), ...v });
    }
    return by;
  }
  return { root, get, list, create, update, setOwner, setHit, tick, closeHit, plans };
}

// ---------- what the posts lead to ----------

/** Counts outside the apps, read hourly by src/results.ts. Numbers only. */
export const RESULTS = { discord: "Discord members", stars: "Repo stars", waitlist: "Waitlist signups" };

export async function readResults(dataDir) {
  const raw = await fs.readFile(path.join(dataDir, "content", "results.jsonl"), "utf8").catch(() => "");
  return raw.split("\n").filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; } // a line cut off by a crash
  });
}

/** Change in one count across a window, or undefined when there's no reading near its start. */
export function resultChange(rows, field, from, to) {
  const mine = rows.filter((r) => Number.isFinite(r[field]));
  const start = mine.filter((r) => r.at <= from).at(-1), end = mine.filter((r) => r.at <= to).at(-1);
  if (!start || !end || from - start.at > 3 * HOUR || end.at <= from) return undefined;
  return end[field] - start[field];
}

/** The change while a post was in its first two days. Other posts count in it too, so it's only a hint. */
export function resultsDuring(rows, at, span = 2 * DAY) {
  const out = Object.fromEntries(Object.keys(RESULTS).map((k) => [k, resultChange(rows, k, at, at + span)]).filter(([, v]) => v !== undefined));
  return Object.keys(out).length ? out : undefined;
}
