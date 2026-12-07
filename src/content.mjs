import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

/**
 * Herald's content cards, shared by the Rook process and src/content-mcp.mjs (which runs under
 * plain node, hence .mjs). One file per card, written by temp file and rename, because those two
 * processes write at the same time and a single board file would lose updates.
 *
 * An approval covers exact bytes: it stores a hash of the caption and every asset, and a card only
 * publishes while that hash still matches. So nothing can change after the owner signed off, whether
 * through these functions or by editing the files.
 */
export const STAGES = ["idea", "production", "review", "ready", "posted", "killed"];

/** What a post is about. The owner's board drifted to five posts about his own setup, so a week holds at most two of one. */
export const THEMES = ["my-setup", "news", "build", "lesson", "client-work", "other"];
export const MAX_PER_THEME = 2;

/**
 * Where a card goes. Only an Instagram card is ever posted by code (src/publish.ts). An X card is a
 * draft the owner posts himself: approving it means "good to post", and he marks it posted when he has.
 */
export const PLATFORMS = ["ig", "x"];
/** X's limit for a post without Premium. */
export const X_MAX = 280;
export const platformOf = (card) => (card?.platform === "x" ? "x" : "ig");

/** Stages an agent may move a card to. `ready` comes only from approve(), `posted` only from the publisher. */
export const AGENT_STAGES = ["idea", "production", "review", "killed"];

/** The only fields an agent or an edit may change. Stage, approval and publish state are not among them. */
const EDITABLE = ["format", "goal", "funnel", "bucket", "pillar", "caption", "assets", "script", "keyword", "sources", "flags", "postAt", "title", "spec", "formats", "look", "theme", "expiresAt", "platform", "captures"];

const BACKUP_DAYS = 14;

/** How long an idea stays on the board without its own date. News is old in days; an idea two Sunday plans passed over is dead. */
export const NEWS_IDEA_DAYS = 4;
export const IDEA_DAYS = 14;

/**
 * When a card stops being worth making, or undefined for never. Its own `expiresAt` (a deadline in the
 * story) wins. Only ideas get a default: a card Herald already made waits for the owner unless it carries a date.
 */
export function staleAt(card) {
  const own = card.expiresAt ? Date.parse(card.expiresAt) : NaN;
  if (Number.isFinite(own)) return own;
  if (card.stage !== "idea") return undefined;
  return card.createdAt + (card.theme === "news" ? NEWS_IDEA_DAYS : IDEA_DAYS) * 86_400_000;
}

/**
 * What makes copy read as machine-written. The owner's verdict on an early designed batch was "AI slop",
 * and the words, more than the look, were why. Hard rules block review outright: Brand Voice's
 * forbidden words, em dashes, and "we" on the founder account. The rhythm patterns are the tells
 * of generated copy, so two or more on one card block it too: one can be a choice, a pattern is a habit.
 */
const FORBIDDEN = [
  "synergy", "holistic", "best-in-class", "world-class", "innovative", "cutting-edge", "next-gen", "disruption", "passionate",
  "delighted", "game-changer", "game changer", "seamless", "seamlessly", "unleash", "supercharge", "10x", "unlock", "pivot",
  "ideate", "circle back", "at the end of the day", "digital transformation", "best practices", "trust me",
  // Not in Brand Voice, but the same family: words generated copy reaches for.
  "delve", "leverage", "elevate", "empower", "revolutionize", "harness", "a testament to", "let that sink in", "here's the thing",
  "buckle up", "in today's", "ever-evolving", "landscape", "unlock the power",
];
const HARD = [
  [new RegExp(`\\b(${FORBIDDEN.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i"), (m) => `forbidden word "${m[1]}"`],
  [/\u2014/, () => "an em dash (use a full stop or a comma)"],
  [/\b(we|we're|we've|our|ours)\b/i, (m) => `"${m[1]}" on the founder account (the owner says I)`],
];
const RHYTHM = [
  [/,\s+not\s+(?:a |an |the )?[^.,!?\n]{1,40}[.!]/i, "the \"X, not Y\" tagline"],
  [/(?:^|[.!?]\s+)Not (?:a |an |the )?[^.!?\n]{1,25}[.!]/, "a \"Not X.\" fragment"],
  [/\b(?:isn't|is not|it's not|not just)\b[^.!?\n]{0,50}[.!?]\s+(?:It's|It is|It)\b/i, "the \"It isn't X. It's Y\" turn"],
  [/\bThe [\w ]{1,25}? is \w+\.\s+The [\w ]{1,25}? is(?:n't| not)\b/i, "a mirrored \"The X is cheap. The Y is not.\" pair"],
];

/** "One line. One signer. Me.": three or more sentences of three words or fewer in a row, across lines. */
function clippedRuns(lines) {
  const hits = [];
  let run = [];
  for (const s of lines.join(" ").split(/(?<=[.!?])\s+/)) {
    const t = s.trim();
    if (/[.!?]$/.test(t) && t.split(/\s+/).length <= 3) run.push(t);
    else {
      if (run.length >= 3) hits.push(run.join(" "));
      run = [];
    }
  }
  if (run.length >= 3) hits.push(run.join(" "));
  return hits.map((h) => `three clipped fragments in a row: "${h.slice(0, 120)}"`);
}

/** Every piece of text a card puts in front of people: caption, slides, and the other formats. */
export function cardText(card) {
  const out = [];
  const walk = (v, key = "") => {
    if (typeof v === "string") {
      if (/^(css|style|image|clip|kind|bg|background|palette|font|fonts|logo)$/i.test(key)) return;
      const text = key === "html" ? v.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&") : v;
      for (const line of text.split(/\n+/)) if (line.trim()) out.push(line.replace(/\s+/g, " ").trim());
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk({ title: card.title, caption: card.caption, spec: card.spec, formats: card.formats });
  return out;
}

/** The slop check. Returns what's wrong, each with the line it's on; `blocking` says whether review is off. */
export function slopCheck(card) {
  const lines = cardText(card);
  const hard = [], rhythm = [];
  for (const line of lines) {
    for (const [re, why] of HARD) {
      const m = line.match(re);
      if (m) hard.push(`${why(m)}: "${line.slice(0, 120)}"`);
    }
    for (const [re, why] of RHYTHM) if (re.test(line)) rhythm.push(`${why}: "${line.slice(0, 120)}"`);
  }
  rhythm.push(...clippedRuns(lines));
  return { hard, rhythm, blocking: hard.length > 0 || rhythm.length >= 2 };
}

const validId = (id) => typeof id === "string" && /^[0-9a-f]{6}$/.test(id);

function assetName(name) {
  // Asset names come from agents and end up in a file path.
  if (typeof name !== "string" || !/^[\w.-]+$/.test(name) || name.startsWith(".")) {
    throw new Error(`bad asset name: ${name}`);
  }
  return name;
}

/** From first touch to money, in order. Comments come from Instagram; the rest are logged by hand for now. */
export const LEAD_KINDS = ["comment", "dm", "want-help", "call", "sales-call", "close"];

/** Under this many posts in a bucket, a pattern is a hunch and gets labelled as one. */
const MIN_POSTS = 4;

/**
 * The scoreboard: output first, then leads, then content signals, in the order they matter. Shared
 * by Analyst's tool and the dashboard so both show the same numbers. Dry runs don't count as shipped.
 */
export function score(cards, metrics, ledger, now, history) {
  const WEEK = 7 * 86400_000;
  const shipped = cards.filter((c) => c.stage === "posted" && !c.publish?.dryRun && c.publish?.postedAt);
  const inWeek = (at, n) => at > now - (n + 1) * WEEK && at <= now - n * WEEK;
  const latest = new Map();
  for (const m of metrics) if (m.source === "instagram" && m.at >= (latest.get(m.cardId)?.at ?? 0)) latest.set(m.cardId, m);
  const leadsFor = (id) => ledger.filter((l) => l.cardId === id).length;

  const posts = shipped
    .map((c) => ({ id: c.id, title: c.title, bucket: c.bucket ?? "unsorted", postedAt: c.publish.postedAt, leads: leadsFor(c.id), metrics: latest.get(c.id) }))
    .sort((a, b) => b.postedAt - a.postedAt);

  const buckets = [...new Set(posts.map((p) => p.bucket))].map((bucket) => {
    const mine = posts.filter((p) => p.bucket === bucket);
    const sum = (k) => mine.reduce((s, p) => s + (p.metrics?.[k] ?? 0), 0);
    return {
      bucket,
      posts: mine.length,
      leads: mine.reduce((s, p) => s + p.leads, 0),
      reach: sum("reach"),
      saved: sum("saved"),
      shares: sum("shares"),
      follows: sum("follows"),
      hunch: mine.length < MIN_POSTS,
    };
  });

  return {
    // Instagram dumps a week. X is daily and counted on the Accounts page.
    target: 4,
    // The account beats the board once it's synced: it also sees what the owner posted by hand.
    shippedByWeek: [0, 1, 2, 3].map((n) => (history ? history.filter((p) => inWeek(p.at, n)) : shipped.filter((c) => inWeek(c.publish.postedAt, n))).length),
    account: history && { total: history.length, lastPostAt: history[0]?.at, recent: history.slice(0, 15) },
    leadsThisWeek: ledger.filter((l) => inWeek(l.at, 0)).length,
    leadsByKind: Object.fromEntries(LEAD_KINDS.map((k) => [k, ledger.filter((l) => l.kind === k).length])),
    buckets,
    posts: posts.slice(0, 20),
    tiktok: metrics.filter((m) => m.source === "tiktok").slice(-10),
  };
}

/** Whether a card may go out now, given its current hash. Pure, so the rule can be tested directly. */
export function isPublishable(card, hash, enabledBrands) {
  return (
    card.stage === "ready" &&
    platformOf(card) === "ig" &&
    !!card.approval &&
    card.approval.hash === hash &&
    enabledBrands.includes(card.brand) &&
    !card.publish?.claimedAt
  );
}

/** `now` is for tests that pin the clock; it has to be the same clock the publish loop is given. */
export function contentStore(dataDir, { now = Date.now } = {}) {
  const root = path.join(dataDir, "content");
  const cardsDir = path.join(root, "cards");
  const cardFile = (id) => {
    if (!validId(id)) throw new Error(`bad card id: ${id}`);
    return path.join(cardsDir, `${id}.json`);
  };
  const assetsDir = (id) => {
    if (!validId(id)) throw new Error(`bad card id: ${id}`);
    return path.join(root, "assets", id);
  };

  function checkFields(card) {
    card.assets.forEach(assetName);
    if (!PLATFORMS.includes(card.platform ?? "ig")) throw new Error(`platform is one of ${PLATFORMS.join(", ")}`);
    if (card.captures !== undefined && (!Array.isArray(card.captures) || card.captures.some((c) => !/^[0-9a-f]{8}$/.test(String(c))))) throw new Error("captures is a list of capture ids from the inbox");
  }

  async function write(card) {
    await fs.mkdir(cardsDir, { recursive: true });
    const file = cardFile(card.id);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(card, null, 2));
    await fs.rename(tmp, file);
    return card;
  }

  async function get(id) {
    try {
      return JSON.parse(await fs.readFile(cardFile(id), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return undefined;
      throw e;
    }
  }

  async function must(id) {
    const card = await get(id);
    if (!card) throw new Error(`no card ${id}`);
    return card;
  }

  async function list() {
    const names = await fs.readdir(cardsDir).catch(() => []);
    const cards = await Promise.all(
      names.filter((n) => /^[0-9a-f]{6}\.json$/.test(n)).map((n) => get(n.slice(0, 6))),
    );
    return cards.filter(Boolean).sort((a, b) => (a.postAt ?? "￿").localeCompare(b.postAt ?? "￿") || a.createdAt - b.createdAt);
  }

  async function create(fields) {
    if (!fields.brand) throw new Error("a card needs a brand");
    const card = { format: "carousel", caption: "", assets: [], sources: [], flags: [], platform: "ig", captures: [] };
    for (const k of EDITABLE) if (fields[k] !== undefined) card[k] = fields[k];
    checkFields(card);
    card.assets.forEach(assetName);
    let id;
    do id = crypto.randomBytes(3).toString("hex");
    while (await get(id));
    return write({ ...card, id, brand: fields.brand, stage: "idea", createdAt: now(), orbitId: fields.orbitId });
  }

  /**
   * Kills every idea, and every made card not yet approved, whose staleAt has passed. Approved posts are
   * The owner's call, so they're left alone. Logged as Herald's own kill, so it never reads as his taste.
   */
  async function sweepStale(at = now()) {
    const gone = [];
    for (const card of await list()) {
      const t = staleAt(card);
      if (!["idea", "production", "review"].includes(card.stage) || t === undefined || t > at) continue;
      const days = Math.round((at - card.createdAt) / 86_400_000);
      const why = card.expiresAt ? `its date (${card.expiresAt.slice(0, 10)}) passed` : card.theme === "news" ? `news from ${days} days ago` : `nobody picked it in ${days} days`;
      card.stage = "killed";
      card.stale = why;
      await write(card);
      await addFeedback({ id: card.id, kind: "killed", reason: `Stale: ${why}`, via: "Herald, not the owner" });
      gone.push({ ...card });
    }
    return gone;
  }

  /** Change a card's content. Editing an approved card sends it back for review. */
  async function update(id, patch) {
    const card = await must(id);
    if (card.stage === "posted") throw new Error(`card ${id} is already posted`);
    if (card.publish?.claimedAt) throw new Error(`card ${id} is being published`);
    const before = JSON.stringify([card.caption, card.assets]);
    for (const k of EDITABLE) if (patch[k] !== undefined) card[k] = patch[k];
    checkFields(card);
    if (patch.postAt !== undefined && card.publish?.missedAt) delete card.publish.missedAt;
    // Compared, not just checked for presence: the dashboard saves the caption along with a new time.
    const contentChanged = JSON.stringify([card.caption, card.assets]) !== before;
    if (card.stage === "ready" && contentChanged) {
      card.stage = "review";
      delete card.approval;
    }
    return write(card);
  }

  /**
   * The song a post goes out with, or null for none. Only the dashboard calls this: it's the owner's pick,
   * and it isn't in EDITABLE so no agent tool can reach it. Outside the approval hash on purpose: the
   * slides and caption he approved are unchanged, and he usually picks the song after approving.
   */
  async function setMusic(id, music) {
    const card = await must(id);
    if (card.stage === "posted" || card.stage === "killed") throw new Error(`card ${id} is ${card.stage}`);
    if (card.publish?.claimedAt) throw new Error(`card ${id} is being published`);
    if (music) {
      // Carousels stay carousels: Instagram only lets an app put its music on a Reel.
      if (card.format !== "reel") throw new Error("Only a Reel can carry a song. Carousels post without one.");
      const { id: audioId, title, artist, cover, durationMs, auto } = music;
      if (!/^\d+$/.test(String(audioId ?? ""))) throw new Error("music needs Instagram's audio id");
      card.music = { id: String(audioId), title: String(title ?? "").slice(0, 200), ...(artist ? { artist: String(artist).slice(0, 200) } : {}), ...(cover ? { cover: String(cover) } : {}), ...(durationMs ? { durationMs: Number(durationMs) } : {}), ...(auto === true ? { auto: true } : {}) };
      delete card.musicOff;
    } else {
      delete card.music;
      // He took the song off, so the trending auto-pick leaves this post alone from now on.
      card.musicOff = true;
    }
    return write(card);
  }

  /** The agent-side stage change. Never reaches `ready` or `posted`. */
  async function setStage(id, stage) {
    if (!AGENT_STAGES.includes(stage)) throw new Error(`agents can't move a card to ${stage}`);
    const card = await must(id);
    if (card.stage === "posted" || card.stage === "ready") throw new Error(`card ${id} is ${card.stage}`);
    if (stage === "review") {
      if (platformOf(card) === "x" && [...(card.caption ?? "")].length > X_MAX) throw new Error(`card ${id} is ${[...card.caption].length} characters; an X post is ${X_MAX} at most.`);
      const s = slopCheck(card);
      if (s.blocking) throw new Error(`card ${id} reads as machine-written, so it can't go to review yet. Rewrite these lines (see Agents/Maker/Writing.md):\n- ${[...s.hard, ...s.rhythm].join("\n- ")}`);
    }
    card.stage = stage;
    return write(card);
  }

  /** SHA-256 over the caption and every asset's bytes, each length-prefixed so boundaries can't shift. */
  async function hash(card) {
    const h = crypto.createHash("sha256");
    const part = (buf) => {
      h.update(`${buf.length}:`);
      h.update(buf);
    };
    part(Buffer.from(card.caption ?? "", "utf8"));
    for (const name of card.assets ?? []) {
      part(await fs.readFile(path.join(assetsDir(card.id), assetName(name))));
    }
    return h.digest("hex");
  }

  /**
   * Only the owner-gated Telegram handlers and the dashboard's approve route call this. A finished card
   * still in production is approvable too: Herald's rules (the weekly theme cap) can hold a card back
   * from review, but the owner's approval is his call to override them.
   */
  async function approve(id, via) {
    const card = await must(id);
    if (card.stage !== "review" && card.stage !== "production") throw new Error(`card ${id} is ${card.stage}, not in review`);
    // An X post can be words alone; an Instagram post can't.
    if (!card.caption || (platformOf(card) === "ig" && !card.assets?.length)) throw new Error(`card ${id} has no caption or no assets`);
    card.approval = { hash: await hash(card), at: now(), via };
    card.stage = "ready";
    return write(card);
  }

  async function revoke(id) {
    const card = await must(id);
    if (card.stage !== "ready") throw new Error(`card ${id} is ${card.stage}, not approved`);
    if (card.publish?.claimedAt) throw new Error(`card ${id} is being published`);
    delete card.approval;
    card.stage = "review";
    return write(card);
  }

  /** Record the attempt before the API call, so a crash mid-post can never lead to a blind retry. */
  async function claim(id) {
    const card = await must(id);
    if (card.publish?.claimedAt) throw new Error(`card ${id} is already claimed`);
    card.publish = { ...card.publish, claimedAt: now() };
    return write(card);
  }

  async function markPosted(id, result) {
    const card = await must(id);
    card.stage = "posted";
    card.publish = { ...card.publish, postedAt: now(), ...result };
    delete card.publish.error;
    return write(card);
  }

  /** The claim stays on purpose: only a check against Instagram may clear it, see release(). */
  async function fail(id, error) {
    const card = await must(id);
    card.publish = { ...card.publish, error };
    return write(card);
  }

  /**
   * The owner posted it himself (every X card, or an Instagram post he put up by hand). Only from an
   * approved card, so "posted" still means he signed off on exactly this.
   */
  async function markPostedByHand(id, link) {
    const card = await must(id);
    if (card.stage !== "ready") throw new Error(`card ${id} is ${card.stage}; approve it first`);
    const url = typeof link === "string" && /^https:\/\//.test(link) ? link.slice(0, 300) : undefined;
    card.stage = "posted";
    card.publish = { ...card.publish, postedAt: now(), byHand: true, ...(url ? { permalink: url } : {}) };
    return write(card);
  }

  async function release(id) {
    const card = await must(id);
    delete card.publish;
    return write(card);
  }

  async function noteMissed(id) {
    const card = await must(id);
    card.publish = { ...card.publish, missedAt: now() };
    return write(card);
  }

  async function canPublish(card, enabledBrands) {
    try {
      return isPublishable(card, await hash(card), enabledBrands);
    } catch {
      return false; // A missing asset means the approved bytes are gone.
    }
  }

  /** Copy the board off to one gzipped file a day. Assets are left out: cards can rebuild them. */
  async function backup(now = new Date()) {
    const dir = path.join(root, "backups");
    await fs.mkdir(dir, { recursive: true });
    const text = (f) => fs.readFile(path.join(root, f), "utf8").catch(() => "");
    const body = { cards: await list(), metrics: await text("metrics.jsonl"), ledger: await text("ledger.jsonl") };
    const file = path.join(dir, `${now.toISOString().slice(0, 10)}.json.gz`);
    await fs.writeFile(file, zlib.gzipSync(JSON.stringify(body)));
    const names = (await fs.readdir(dir)).filter((n) => n.endsWith(".json.gz")).sort();
    await Promise.all(names.slice(0, -BACKUP_DAYS).map((n) => fs.rm(path.join(dir, n), { force: true })));
    return file;
  }

  const metricsFile = path.join(root, "metrics.jsonl");
  const ledgerFile = path.join(root, "ledger.jsonl");
  const rows = (file) =>
    fs.readFile(file, "utf8").then(
      (s) => s.split("\n").filter(Boolean).map((l) => JSON.parse(l)),
      () => [],
    );
  async function append(file, row) {
    await fs.mkdir(root, { recursive: true });
    await fs.appendFile(file, JSON.stringify(row) + "\n");
  }

  /** One snapshot of a post's numbers. Snapshots pile up, and the newest per card is what counts. */
  const addMetrics = (row) => append(metricsFile, { at: now(), source: "instagram", ...row });

  /** One lead signal. `ref` identifies its origin, so re-reading the same comment adds nothing. */
  async function addLead(row) {
    if (!LEAD_KINDS.includes(row.kind)) throw new Error(`lead kind must be one of ${LEAD_KINDS.join(", ")}`);
    if (row.ref && (await rows(ledgerFile)).some((l) => l.ref === row.ref)) return false;
    await append(ledgerFile, { at: now(), ...row });
    return true;
  }

  /**
   * What the owner did with a card and why: approved, killed, edited, pulled back, or something he said
   * about it. Maker and Herald read it before they make the next one, so his taste compounds.
   */
  const feedbackFile = path.join(root, "feedback.jsonl");
  async function addFeedback(row) {
    const card = row.id ? await get(row.id) : undefined;
    await append(feedbackFile, { at: now(), ...(card ? { title: card.title, look: card.look } : {}), ...row });
  }
  async function feedback(days = 30) {
    const since = now() - days * 86_400_000;
    return (await rows(feedbackFile)).filter((r) => r.at >= since);
  }

  const historyFile = path.join(root, "history.json");
  async function saveHistory(posts) {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(historyFile, JSON.stringify(posts));
  }

  async function scoreboard(at = now()) {
    const history = await fs.readFile(historyFile, "utf8").then(JSON.parse, () => undefined);
    return score(await list(), await rows(metricsFile), await rows(ledgerFile), at, history);
  }

  /**
   * Bring in Orbit's board. Safe to re-run: cards are matched on orbitId. Anything unposted lands as
   * an idea, because Orbit's renders use the business look and approvals never carry over.
   */
  async function importOrbit(doc) {
    const known = new Set((await list()).map((c) => c.orbitId).filter(Boolean));
    const built = new Set((doc.pieces ?? []).map((p) => p.ideaId).filter(Boolean));
    const rows = [
      ...(doc.pieces ?? []).map((p) => ({
        orbitId: p.id,
        brand: p.brand,
        title: p.title,
        goal: p.goal,
        funnel: p.funnel,
        caption: p.mediums?.caption?.text,
        script: p.concept,
        posted: /^(posted|published)$/.test(p.status ?? ""),
        postAt: p.postedAt ?? p.postAt,
      })),
      ...(doc.ideas ?? [])
        .filter((i) => !built.has(i.id))
        .map((i) => ({ orbitId: i.id, brand: i.brand, title: i.title, goal: i.goal, funnel: i.funnel, script: i.script })),
    ];
    let added = 0;
    for (const { posted, postAt, orbitId, brand, ...fields } of rows) {
      if (!orbitId || known.has(orbitId)) continue;
      // A card with no brand tag stays "unsorted", which is never an enabled brand.
      const card = await create({ ...fields, brand: brand || "unsorted", orbitId });
      if (posted) await write({ ...card, stage: "posted", postAt });
      added++;
    }
    return { added, skipped: rows.length - added };
  }

  return { root, assetsDir, get, list, create, update, setMusic, setStage, sweepStale, hash, approve, revoke, canPublish, backup, importOrbit, claim, markPosted, markPostedByHand, fail, release, noteMissed, addMetrics, addLead, scoreboard, saveHistory, addFeedback, feedback };
}
