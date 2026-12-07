import fs from "node:fs/promises";
import path from "node:path";

/**
 * Every post on the owner's accounts, whoever put it up: the catalog, its numbers over time, and what
 * Herald made of it. Shared by the watcher (src/pulse.ts) and src/content-mcp.mjs, hence .mjs.
 *
 * Two processes write here, so each owns its files: the watcher owns posts.json, snaps.jsonl and
 * followers.jsonl, and Herald's tools own notes/<key>.json. Neither can overwrite the other.
 */
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
/** Fewer posts than this to compare against and a multiple is noise, so there isn't one. */
export const MIN_PEERS = 4;
const PEERS = 20;
/** A post this old has done nearly all it will, so its count stands in for a full curve. */
const SETTLED = 7 * DAY;

export const validKey = (k) => typeof k === "string" && /^(ig|x|tt|yt):[\w-]{1,64}$/.test(k);
const fileKey = (k) => {
  if (!validKey(k)) throw new Error(`bad post key: ${k}`);
  return k.replace(":", "-");
};

/** How often a post this old is measured: closely while it's deciding, then less and less. */
export function snapEvery(age) {
  if (age < 6 * HOUR) return HOUR / 2;
  if (age < DAY) return HOUR;
  if (age < 3 * DAY) return 3 * HOUR;
  if (age < 7 * DAY) return 12 * HOUR;
  if (age < 30 * DAY) return DAY;
  if (age < 90 * DAY) return 7 * DAY;
  return Infinity;
}

export const median = (xs) => {
  const s = xs.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!s.length) return undefined;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The one number posts are compared by. */
export const mainOf = (n) => n?.views ?? n?.reach;

/**
 * The count at an age, between the readings either side of it. Undefined when there's no reading near
 * enough: a post first measured at three weeks old says nothing about its first evening.
 */
export function valueAt(snaps, age) {
  const pts = snaps.filter((s) => mainOf(s.n) !== undefined).map((s) => [s.age, mainOf(s.n)]);
  if (!pts.length) return undefined;
  // Every post starts at nothing, but that only anchors a curve that was measured from early on.
  if (pts[0][0] <= 2 * HOUR) pts.unshift([0, 0]);
  for (let i = 0; i < pts.length; i++) {
    if (pts[i][0] < age) continue;
    const [b, vb] = pts[i];
    if (b === age) return vb;
    if (!i) return undefined;
    const [a, va] = pts[i - 1];
    if (b - a > Math.max(6 * HOUR, age)) return undefined;
    return va + ((vb - va) * (age - a)) / (b - a);
  }
  return undefined;
}

/**
 * What this account's posts usually have by this age. Like for like (reels against reels) when there
 * are enough. `basis` says which comparison it is: "age" is the same point in other posts' lives;
 * "final" is where settled posts ended up, used until enough curves exist, and it reads low early on.
 */
export function usualAt(post, posts, snapsOf, age) {
  const peers = posts
    .filter((p) => p.key !== post.key && p.platform === post.platform && !p.goneAt && p.at < post.at)
    .sort((a, b) => b.at - a.at);
  const groups = [peers.filter((p) => (p.kind === "reel") === (post.kind === "reel")), peers];
  for (const group of groups) {
    const at = group.slice(0, PEERS).map((p) => valueAt(snapsOf(p.key), age)).filter((v) => v !== undefined);
    if (at.length >= MIN_PEERS) return { usual: median(at), n: at.length, basis: "age" };
  }
  for (const group of groups) {
    const ends = group.slice(0, PEERS)
      .map((p) => snapsOf(p.key).at(-1))
      .filter((s) => s && s.age >= SETTLED)
      .map((s) => mainOf(s.n))
      .filter((v) => v !== undefined);
    if (ends.length >= MIN_PEERS) return { usual: median(ends), n: ends.length, basis: "final" };
  }
  return undefined;
}

/** A post against its usual right now. No multiple when there's nothing to compare. */
export function standing(post, posts, snapsOf) {
  const last = snapsOf(post.key).at(-1);
  const value = last && mainOf(last.n);
  if (value === undefined) return undefined;
  const u = usualAt(post, posts, snapsOf, last.age);
  return { value, age: last.age, ...(u?.usual ? { ...u, mult: value / u.usual } : {}) };
}

/** Small accounts double on nothing, so a multiple also needs a real audience behind it. */
const BREAKOUT_MIN = { ig: 300, x: 500, tt: 500, yt: 500 };

/** Is it taking off? Beating where finished posts ended up is a stronger sign, so it needs less of a margin. */
export function isBreakout(post, s) {
  if (!s?.mult || s.age < HOUR || s.age > 3 * DAY || s.value < BREAKOUT_MIN[post.platform]) return false;
  return s.basis === "age" ? s.mult >= 2 : s.mult >= 1.5;
}

/** An old post moving again: a day that's far more than the daily pace of its week before. */
export function isSecondWind(post, snaps, usual) {
  const last = snaps.at(-1);
  if (!last || last.age < SETTLED + 2 * DAY || last.age > 30 * DAY) return false;
  const from = Math.max(3 * DAY, last.age - 7 * DAY);
  const dayAgo = valueAt(snaps, last.age - DAY);
  const weekAgo = valueAt(snaps, from);
  if (dayAgo === undefined || weekAgo === undefined) return false;
  const gained = mainOf(last.n) - dayAgo;
  const pace = (dayAgo - weekAgo) / ((last.age - DAY - from) / DAY);
  return gained >= Math.max(BREAKOUT_MIN[post.platform] / 2, (usual ?? 0) / 4) && gained >= 3 * pace;
}

/** Followers gained from a post going up until `span` later. An estimate: other things bring follows too. */
export function followsDuring(post, followers, span = 2 * DAY) {
  const rows = followers.filter((r) => r.platform === post.platform);
  const before = rows.filter((r) => r.at <= post.at).at(-1);
  if (!before || post.at - before.at > 3 * HOUR) return undefined;
  const after = rows.filter((r) => r.at > post.at && r.at <= post.at + span).at(-1);
  return after ? after.followers - before.followers : undefined;
}

const DROP_SPAN = 14 * DAY;
const wordsOf = (caption) => {
  const line = caption.toLowerCase().replace(/https?:\S+/g, " ").replace(/[#@][\p{L}\p{N}_.]+/gu, " ");
  return new Set(line.match(/[\p{L}\p{N}]+/gu) ?? []);
};
/** Hashtags and links differ from app to app, so only the words count, and two words prove nothing. */
function sameWords(a, b) {
  const x = wordsOf(a), y = wordsOf(b);
  const [few, many] = x.size < y.size ? [x, y] : [y, x];
  if (few.size < 3) return false;
  return [...few].filter((w) => many.has(w)).length / few.size >= 0.8;
}

/**
 * The same idea put up on several platforms, as key -> every key in its drop (itself included).
 * Matched by words within two weeks, one post per platform; a link Herald filed (note.sameAs) wins.
 */
export function dropsOf(posts, notes) {
  const groups = [];
  const at = new Map();
  for (const p of [...posts].filter((q) => !q.goneAt).sort((a, b) => a.at - b.at)) {
    const same = notes.get(p.key)?.sameAs;
    const g = (same && at.get(same)) || groups.find((list) =>
      p.at - list[0].at <= DROP_SPAN && !list.some((q) => q.platform === p.platform) && list.some((q) => sameWords(q.caption, p.caption)));
    if (g) g.push(p);
    else groups.push([p]);
    at.set(p.key, g ?? groups.at(-1));
  }
  // A link to a post that came later, which the pass above hadn't reached yet.
  for (const n of notes.values()) {
    const a = at.get(n.key), b = at.get(n.sameAs);
    if (!a || !b || a === b) continue;
    for (const p of b) at.set(p.key, a);
    a.push(...b);
  }
  return new Map([...at].map(([key, list]) => [key, list.map((p) => p.key)]));
}

/** A post's 24 hour count against its usual at 24 hours. Undefined until it's a day old and comparable. */
export function dayMult(post, posts, snapsOf) {
  const v = valueAt(snapsOf(post.key), DAY);
  const u = v === undefined ? undefined : usualAt(post, posts, snapsOf, DAY);
  return u?.usual && u.basis === "age" ? v / u.usual : undefined;
}

/** How each tag does against usual at 24 hours, best first. */
export function tagTable(posts, snapsOf, notes) {
  const by = new Map();
  for (const p of posts) {
    if (p.goneAt) continue;
    const m = dayMult(p, posts, snapsOf);
    if (m === undefined) continue;
    for (const t of notes.get(p.key)?.tags ?? []) by.set(t, [...(by.get(t) ?? []), m]);
  }
  return [...by].map(([tag, m]) => ({ tag, n: m.length, mult: median(m) })).sort((a, b) => b.mult - a.mult);
}

const jsonl = (file) =>
  fs.readFile(file, "utf8").then(
    (s) => s.split("\n").filter(Boolean).flatMap((l) => {
      try { return [JSON.parse(l)]; } catch { return []; } // a line cut off by a crash
    }),
    () => [],
  );

export function postStore(dataDir) {
  const root = path.join(dataDir, "content", "pulse");
  const postsFile = path.join(root, "posts.json");
  const snapsFile = path.join(root, "snaps.jsonl");
  const followersFile = path.join(root, "followers.jsonl");
  const notesDir = path.join(root, "notes");

  async function writeJson(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 1));
    await fs.rename(tmp, file);
  }
  // A catalog that's there but unreadable must fail loudly: read as empty, the next poll would take
  // every post for a new one and write over it.
  async function all() {
    const raw = await fs.readFile(postsFile, "utf8").catch((e) => {
      if (e.code === "ENOENT") return "[]";
      throw e;
    });
    return JSON.parse(raw);
  }
  async function snaps() {
    const by = new Map();
    for (const s of await jsonl(snapsFile)) {
      if (!by.has(s.key)) by.set(s.key, []);
      by.get(s.key).push(s);
    }
    for (const list of by.values()) list.sort((a, b) => a.age - b.age);
    return (key) => by.get(key) ?? [];
  }
  async function append(file, row) {
    await fs.mkdir(root, { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(row)}\n`);
  }
  async function notes() {
    const names = await fs.readdir(notesDir).catch(() => []);
    const list = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => fs.readFile(path.join(notesDir, n), "utf8").then(JSON.parse, () => undefined)));
    return new Map(list.filter(Boolean).map((n) => [n.key, n]));
  }
  async function setNote(key, patch) {
    const file = path.join(notesDir, `${fileKey(key)}.json`);
    const old = await fs.readFile(file, "utf8").then(JSON.parse, () => ({}));
    const next = { ...old, ...patch, key };
    await writeJson(file, next);
    return next;
  }
  return {
    root,
    all,
    snaps,
    notes,
    setNote,
    save: (posts) => writeJson(postsFile, posts),
    addSnap: (row) => append(snapsFile, row),
    addFollowers: (row) => append(followersFile, row),
    followers: () => jsonl(followersFile),
    mediaDir: (key) => path.join(root, "media", fileKey(key)),
  };
}
