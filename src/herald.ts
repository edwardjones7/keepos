import fs from "node:fs/promises";
import path from "node:path";
import cron from "node-cron";
import { InlineKeyboard, InputFile, type Bot } from "grammy";
import { config } from "./config.ts";
import { contentStore, platformOf, staleAt, type Card, type LeadKind } from "./content.mjs";
import { captureStore } from "./captures.mjs";
import { startPulse } from "./pulse.ts";
import { latestSocials, refreshSocials, socialsHistory } from "./socials.ts";
import { Instagram, refreshToken } from "./instagram.ts";
import { log } from "./log.ts";
import { isVideoAsset, posterOf } from "./slides.mjs";
import { facebookLink, facebookStatus, musicInstagram, searchSongs } from "./ig-music.ts";
import type { Music } from "./content.mjs";
import { collectMetrics, openChecks, postNow, remindUnapproved, syncHistory, tick, vetoEligible, vetoStep, type PublishDeps } from "./publish.ts";
import { chat, ownerKey } from "./rook.ts";
import { zonedMs } from "./google.ts";
import { pushMessage } from "./push.ts";
import type { ContentBoard } from "./web-types.ts";

/**
 * Connects src/publish.ts to the real Instagram, Vercel Blob and Telegram, and holds the owner's side of
 * Herald: approving, revoking, pausing. Only the owner-gated Telegram commands and the dashboard call
 * these, and every approval messages the owner, because the dashboard has no login of its own.
 */
const store = contentStore(config.dataDir);
export const captures = captureStore(config.dataDir);
const stateFile = path.join(store.root, "state.json");
const tokenFile = path.join(store.root, "ig-token.json");
const REFRESH_EVERY_MS = 7 * 86400_000;
const WARN_BEFORE_MS = 7 * 86400_000;

type Notify = (text: string) => Promise<void>;
type SendFiles = (files: string[]) => Promise<void>;

let notify: Notify = async (t) => log.warn("herald: no notifier yet, dropped:", t);
let sendFiles: SendFiles = async () => {};

async function readJson<T>(file: string): Promise<T | undefined> {
  return fs.readFile(file, "utf8").then((s) => JSON.parse(s) as T, () => undefined);
}

interface HeraldState {
  paused?: boolean;
  /** The veto window (src/publish.ts vetoStep). On unless the owner turned it off. */
  veto?: boolean;
  /** Herald puts a trending song on every Reel that has none (autoPickMusic). On unless the owner turned it off. */
  autoMusic?: boolean;
}
const readState = async () => (await readJson<HeraldState>(stateFile)) ?? {};
async function writeState(patch: HeraldState): Promise<void> {
  await fs.mkdir(store.root, { recursive: true });
  await fs.writeFile(stateFile, JSON.stringify({ ...(await readState()), ...patch }));
}

export const isPaused = async () => (await readState()).paused === true;
export const setPaused = (paused: boolean) => writeState({ paused });
// Off unless the owner turns it on: nothing goes out without his tap.
export const vetoOn = async () => (await readState()).veto === true;
export const setVeto = (veto: boolean) => writeState({ veto });
export const autoMusicOn = async () => (await readState()).autoMusic !== false;
export async function setAutoMusic(on: boolean): Promise<void> {
  await writeState({ autoMusic: on });
  if (on) void autoPickMusic().catch((err) => log.warn("herald auto music failed", err.message));
}

/** How many recent posts' songs a new pick avoids, so the feed doesn't play one track over and over. */
const SONG_MEMORY = 12;

/**
 * Puts a trending song on every Reel waiting to go out that has none. Carousels are never touched.
 * Plain API calls, no model run. Skips posts the owner took a song off. Picked well before the post time
 * so he sees it on the card and can change it.
 */
let pickingMusic = false;
export async function autoPickMusic(): Promise<number> {
  if (pickingMusic || !(await autoMusicOn())) return 0;
  const link = await facebookLink(config.dataDir);
  if (!link || (link.expiresAt && link.expiresAt < Date.now())) return 0;
  pickingMusic = true;
  try {
    const cards = await store.list();
    const due = cards.filter((c) => c.format === "reel" && ["review", "ready"].includes(c.stage) && !c.music && !c.musicOff && c.assets.length && !c.publish?.claimedAt);
    if (!due.length) return 0;
    const used = new Set(
      cards.filter((c) => c.music).sort((a, b) => (b.publish?.postedAt ?? b.createdAt) - (a.publish?.postedAt ?? a.createdAt)).slice(0, SONG_MEMORY).map((c) => c.music!.id),
    );
    const trending = await searchSongs(link);
    let picked = 0;
    for (const card of due) {
      // Fresh songs first; once the trending list is used up, repeats beat no song at all.
      const song = trending.find((s) => !used.has(s.id)) ?? trending[picked % Math.max(trending.length, 1)];
      if (!song) break;
      used.add(song.id);
      const { preview: _preview, ...music } = song;
      await store.setMusic(card.id, { ...music, auto: true }).then(() => picked++, (err) => log.warn(`auto music ${card.id}: ${err.message}`));
    }
    if (picked) log.info(`herald: put a trending song on ${picked} post(s)`);
    return picked;
  } finally {
    pickingMusic = false;
  }
}

interface Token {
  token: string;
  expiresAt?: number;
  refreshedAt?: number;
}

/** The refreshed token wins. INSTAGRAM_TOKEN is only the one the owner started with. */
async function currentToken(): Promise<Token | undefined> {
  const saved = await readJson<Token>(tokenFile);
  if (saved?.token) return saved;
  return process.env.INSTAGRAM_TOKEN ? { token: process.env.INSTAGRAM_TOKEN } : undefined;
}

async function instagram() {
  const t = await currentToken();
  if (!t || !process.env.INSTAGRAM_USER_ID) throw new Error("Instagram isn't connected: INSTAGRAM_TOKEN or INSTAGRAM_USER_ID is missing.");
  return new Instagram(t.token, process.env.INSTAGRAM_USER_ID);
}

const media: PublishDeps["media"] = {
  async put(cardId, file) {
    const { put } = await import("@vercel/blob");
    const body = await fs.readFile(file);
    // Instagram fetches by URL and checks the type it's served, so a video must not go up as a JPEG.
    const contentType = /\.mp4$/i.test(file) ? "video/mp4" : /\.png$/i.test(file) ? "image/png" : "image/jpeg";
    const { url } = await put(`herald/${cardId}/${path.basename(file)}`, body, { access: "public", contentType, addRandomSuffix: true });
    return url;
  },
  async remove(urls) {
    if (!urls.length) return;
    const { del } = await import("@vercel/blob");
    await del(urls);
  },
};

const music: PublishDeps["music"] = {
  async instagram() {
    const link = await facebookLink(config.dataDir);
    if (!link) throw new Error("This Reel has a song, and music needs the Facebook connection, which isn't set up. Connect it on Herald's page in the dashboard, or remove the song.");
    if (link.expiresAt && link.expiresAt < Date.now()) throw new Error("The Facebook connection for music has expired. Reconnect it on Herald's page in the dashboard.");
    return musicInstagram(link);
  },
};

const deps = (): PublishDeps => ({
  store,
  brands: config.contentBrands,
  posting: config.contentPosting,
  dryRun: config.contentDryRun,
  timezone: config.timezone,
  paused: isPaused,
  instagram,
  media,
  music,
  notify: (t) => notify(t),
  sendFiles: (f) => sendFiles(f),
  now: Date.now,
});

async function maintainToken(): Promise<void> {
  const t = await currentToken();
  if (!t) return;
  const due = !t.refreshedAt || Date.now() - t.refreshedAt > REFRESH_EVERY_MS;
  if (due) {
    try {
      const next = await refreshToken(t.token);
      await fs.mkdir(store.root, { recursive: true });
      await fs.writeFile(tokenFile, JSON.stringify({ ...next, refreshedAt: Date.now() }), { mode: 0o600 });
      return;
    } catch (err) {
      await notify(`Herald couldn't refresh the Instagram token: ${(err as Error).message}`);
    }
  }
  if (t.expiresAt && t.expiresAt - Date.now() < WARN_BEFORE_MS) {
    await notify("The Instagram token expires within a week. Posting stops if it does.");
  }
}

const metricsStatusFile = path.join(store.root, "metrics-status.json");
async function saveMetricsStatus(error: string | undefined): Promise<void> {
  await fs.mkdir(store.root, { recursive: true });
  await fs.writeFile(metricsStatusFile, JSON.stringify({ error, at: Date.now() }));
}

/** `echo`: for messages already in Herald's thread because a turn there wrote them (src/pulse.ts). */
export function startPublisher(n: Notify, s: SendFiles, echo: Notify = n): void {
  notify = n;
  sendFiles = s;
  if (!config.content) return;
  const guard = (name: string, fn: () => Promise<unknown>) => () => void fn().catch((err) => log.error(`herald ${name} failed`, err));
  const opts = { timezone: config.timezone };
  cron.schedule("* * * * *", guard("tick", () => tick(deps())), opts);
  cron.schedule("0 18 * * 1", guard("reminder", () => remindUnapproved(deps())), opts);
  // Before Scout's 8am sweep and the 9am pitches, so neither works from ideas that have gone off.
  cron.schedule("50 7 * * *", guard("stale sweep", sweepStale), opts);
  // Plain code, no model run: the next post and fresh pitches, with buttons, before the noon slot.
  cron.schedule("0 9 * * *", guard("morning", morningPrompt), opts);
  cron.schedule("* * * * *", guard("veto", vetoTick), opts);
  // Often enough that a post made this afternoon has its song long before it goes out.
  cron.schedule("*/15 * * * *", guard("auto music", autoPickMusic), opts);
  cron.schedule("0 3 * * *", guard("nightly", async () => {
    await store.backup();
    await maintainToken();
    await syncHistory(deps()).catch((err) => log.warn("herald history sync failed", err.message));
    await saveMetricsStatus(await collectMetrics(deps()).catch((err) => (err as Error).message));
  }), opts);
  // The accounts read: numbers and how each profile looks, before the morning prompt.
  cron.schedule("15 7 * * *", guard("socials", readSocials), opts);
  startPulse(async () => ({ token: (await currentToken())?.token, userId: process.env.INSTAGRAM_USER_ID }), echo, n);
  // So the scoreboard has a real baseline from the first boot, not the first 3am.
  guard("history", async () => {
    await syncHistory(deps());
    await saveMetricsStatus(await collectMetrics(deps()).catch((err) => (err as Error).message));
  })();
  void latestSocials().then((s) => (s.ig || s.x ? undefined : readSocials())).catch((err) => log.warn("herald socials failed", err.message));
  log.info(`Herald publisher on. Posting: ${config.contentPosting}, dry run: ${config.contentDryRun}`);
}

const label = (c: Card) => c.title ?? c.id;

// What the owner does with a card is the best signal of his taste, so it's logged for Maker and Herald.
// Never at the cost of the action itself.
const remember = (row: Parameters<typeof store.addFeedback>[0]) => store.addFeedback(row).catch((err) => log.warn("couldn't record content feedback", err));

export async function approveCard(id: string, via: string): Promise<Card> {
  const card = await store.approve(id, via);
  await remember({ id, kind: "approved", via });
  await notify(platformOf(card) === "x"
    ? `Approved the X post "${label(card)}". Post it from the dashboard (Post on X), then mark it posted.`
    : `Approved "${label(card)}" from the ${via}. Send /revoke ${id} to stop it.`);
  return card;
}

/** The owner posted an approved card himself: every X post, or an Instagram one he put up by hand. */
export async function markPostedByHand(id: string, link?: string): Promise<Card> {
  const card = await store.markPostedByHand(id, link);
  await remember({ id, kind: "said", via: "dashboard", note: `Posted it himself${platformOf(card) === "x" ? " on X" : ""}${link ? `: ${link}` : ""}.` });
  return card;
}

// ---------- the capture inbox ----------

/**
 * A new capture: cut its trim and frames, then wake Herald once the drops stop for a minute, so ten
 * screenshots dropped together are one run, not ten. Herald turns them into an Instagram dump and an
 * X draft, both waiting on the owner (Agents/Herald/Herald.md, "When a capture lands").
 */
const CAPTURE_QUIET_MS = 60_000;
let captureTimer: NodeJS.Timeout | undefined;
let captureRunning = false;
const capturesQueued = new Set<string>();

export async function ingestCapture(src: string, opts: { name?: string; from: string; note?: string; move?: boolean }) {
  const cap = await captures.add(src, opts);
  void captures.prepare(cap.id).then((done) => {
    if (done.status !== "ready") return notify(`Couldn't read the capture ${done.name}: ${done.error}`);
    capturesQueued.add(cap.id);
    scheduleCaptureRun();
  }).catch((err) => log.error("capture prepare failed", err));
  return cap;
}

function scheduleCaptureRun(): void {
  clearTimeout(captureTimer);
  captureTimer = setTimeout(() => void runCaptures(), CAPTURE_QUIET_MS);
}

export const capturesWaiting = () => ({ queued: [...capturesQueued], running: captureRunning });

/** Hand Herald the new captures. Not exported to agents: only a real upload or Telegram drop starts it. */
async function runCaptures(): Promise<void> {
  if (captureRunning) return scheduleCaptureRun();
  const ids = [...capturesQueued];
  if (!ids.length || !config.content) return;
  capturesQueued.clear();
  captureRunning = true;
  const brief =
    `[the owner dropped ${ids.length === 1 ? "a capture" : `${ids.length} captures`} in the inbox: ${ids.join(", ")}.]
` +
    `Do what your instructions say under "When a capture lands": look at each one (captures tool, then Read its sheet), check it for private data, ` +
    `and turn it into an Instagram dump and an X draft, through maker and critic, to review. If a capture shows nothing worth posting or shows something private, ` +
    `skip it and say why in one line. Finish with two lines for the owner: what's waiting for him, or what stopped it.`;
  try {
    const r = await chat(ownerKey(), brief, "web", undefined, "herald", { timeoutMs: config.applyTimeoutMs });
    await notify(`— Herald, on your capture${ids.length === 1 ? "" : "s"}:
${r.text}`);
  } catch (err) {
    log.error("herald: capture run failed", err);
    await notify(`Herald couldn't work on the new capture${ids.length === 1 ? "" : "s"}: ${(err as Error).message}`);
  } finally {
    captureRunning = false;
    if (capturesQueued.size) scheduleCaptureRun();
  }
}

// ---------- the accounts read ----------

let readingSocials: Promise<unknown> | undefined;
export function readSocials() {
  readingSocials ??= refreshSocials(async () => ({ token: (await currentToken())?.token, userId: process.env.INSTAGRAM_USER_ID }))
    .finally(() => (readingSocials = undefined));
  return readingSocials;
}
export const socialsReading = () => !!readingSocials;
export async function socialsBoard() {
  return { ...(await latestSocials()), history: await socialsHistory(90), reading: socialsReading() };
}

export async function approveWeek(via: string): Promise<number> {
  const waiting = (await store.list()).filter((c) => c.stage === "review");
  const done: Card[] = [];
  for (const c of waiting) {
    // One bad card shouldn't hold up the rest of the week.
    await store.approve(c.id, via).then((a) => done.push(a), (err) => log.warn(`approve ${c.id}: ${err.message}`));
    if (done.at(-1)?.id === c.id) await remember({ id: c.id, kind: "approved", via: `${via}, whole week` });
  }
  if (done.length) await notify(`Approved ${done.length} posts from the ${via}:\n${done.map((c) => `${label(c)} (/revoke ${c.id})`).join("\n")}`);
  return done.length;
}

/**
 * The owner moving a finished card Herald held back (the weekly theme cap) into Waiting on you. Skips the cap,
 * since it's his call, but not the store's own checks.
 */
export async function sendToReview(id: string): Promise<Card> {
  const card = await store.get(id);
  if (!card) throw new Error(`No card ${id}.`);
  if (card.stage !== "production") throw new Error(`"${label(card)}" is ${card.stage}, not in production.`);
  if (!card.caption || !card.assets?.length) throw new Error(`"${label(card)}" isn't made yet: it needs a caption and slides.`);
  const moved = await store.setStage(id, "review");
  await remember({ id, kind: "said", via: "dashboard", reason: "Moved to Waiting on you past Herald's hold" });
  return moved;
}

export async function revokeCard(id: string): Promise<Card> {
  const card = await store.revoke(id);
  await remember({ id, kind: "pulled back" });
  return card;
}
export const postCardNow = (id: string) => postNow(deps(), id);

/** postNow's replies when publishCard already messaged the owner about the outcome. */
const alreadyTold = (reply: string) => /^Done:|didn't post\. Details above/.test(reply);

/**
 * The owner's "Post now": approves a post still in review, then sends it straight away instead of at its
 * time. Checks posting is on first, so a refusal never leaves behind an approval he didn't mean as one.
 */
export async function approveAndPostNow(id: string, via: string): Promise<string> {
  if (!config.contentPosting) return "Posting is off on the server, so nothing can go out now.";
  if (await isPaused()) return "Posting is paused. Resume it first.";
  const card = await store.get(id);
  if (!card) return `No card ${id}.`;
  if (card.stage === "review" || card.stage === "production") {
    await store.approve(id, via);
    await remember({ id, kind: "approved", via: `${via}, posted now` });
  } else if (card.stage !== "ready") return `"${label(card)}" is ${card.stage}, so there's nothing to post.`;
  return postCardNow(id);
}

/** For the dashboard, which can't hold a request open for minutes of video: starts it, and the outcome comes as a message. */
export function startPostNow(id: string, via: string): void {
  void approveAndPostNow(id, via)
    .then((reply) => (alreadyTold(reply) ? undefined : notify(reply)))
    .catch((err) => notify(`Couldn't post now: ${(err as Error).message}`));
}

/**
 * The owner kills a card. With `replace`, Herald fills the slot it leaves with the best idea he hasn't
 * killed, so a kill doesn't shrink the week (Analyst's rule: no kill without a replacement).
 */
export async function killCard(id: string, reason?: string, { replace = false, via = "dashboard" } = {}): Promise<{ filling: boolean }> {
  const card = await store.get(id);
  if (!card) throw new Error(`No card ${id}.`);
  if (card.stage === "posted") throw new Error(`"${label(card)}" is already posted.`);
  if (card.stage === "ready") await store.revoke(id);
  await store.setStage(id, "killed");
  const why = reason?.trim().slice(0, 1000);
  await remember({ id, kind: "killed", via, ...(why ? { reason: why } : {}) });
  // Only a slot worth filling: far enough off for Herald to make something properly.
  const slot = card.postAt && Date.parse(card.postAt) - Date.now() > 3 * 3600_000 ? card.postAt : undefined;
  if (!replace || !slot || !["review", "ready", "production"].includes(card.stage)) return { filling: false };
  fillSlot(card, slot, why);
  return { filling: true };
}

/** Killed cards whose slot Herald is filling right now, so the board can say so. */
const filling = new Map<string, number>();

function fillSlot(card: Card, slot: string, why: string | undefined): void {
  filling.set(card.id, Date.now());
  const brief =
    `[the owner killed card ${card.id}: "${label(card)}"${why ? `, because: ${why}` : ""}. Its slot, ${slot}, is empty now.]
` +
    `Fill it. Pick the best idea card he hasn't killed, and not one like the post he just killed. Set its postAt to ${slot} and make it ` +
    `all the way to review, the way your instructions say for a card the owner said to make: maker, critic (two rounds at most), check, the claims check, set_stage review. ` +
    `If no idea is good enough to show him, leave the slot empty and say so. Finish with one or two lines for the owner.`;
  void chat(ownerKey(), brief, "web", undefined, "herald", { timeoutMs: config.applyTimeoutMs })
    .then((r) => notify(`— Herald, filling the slot "${label(card)}" left:
${r.text}`))
    .catch((err) => notify(`Herald couldn't fill the slot "${label(card)}" left: ${(err as Error).message}`))
    .finally(() => filling.delete(card.id));
}

/**
 * The owner approved an idea: Herald makes it now, the whole way to review, in Herald's own thread so the
 * dashboard chat shows it happening. The go-ahead is recorded here, outside the model, like /apply.
 * Ids being made right now, so the board can say so and a second tap doesn't start a second run.
 */
const making = new Map<string, number>();
export const makingIds = () => [...making.keys()];

export function makeBrief(card: Card): string {
  return (
    `[the owner approved making idea card ${card.id}: "${label(card)}".]
` +
    `Make it now, all the way to review, the way your instructions say for a card the owner said to make. ` +
    `Hand it to the maker agent with the card id, the angle from its script, the source notes and the true facts it may use. ` +
    `It follows Agents/Maker/Dump Frame.md: a real capture from the inbox, full-bleed, no template. If there's no capture for it, don't invent one: leave it in production with a flag asking the owner for the clip. ` +
    `Then send it to the critic agent (two rounds at most), run check and the claims check, and set_stage review. ` +
    `If it can't be made honestly (a claim you can't source, something only the owner can do), stop, leave it in production with a flag saying why, and tell him. ` +
    `Finish with two lines for the owner: that it's waiting for him, or exactly what stopped it.`
  );
}

export async function makeCard(id: string, via: string): Promise<Card> {
  const card = await store.get(id);
  if (!card) throw new Error(`No card ${id}.`);
  if (making.has(id)) throw new Error(`"${label(card)}" is already being made.`);
  if (card.stage !== "idea") throw new Error(`"${label(card)}" is ${card.stage}, not an idea.`);
  await store.setStage(id, "production");
  making.set(id, Date.now());
  await remember({ id, kind: "made", via });
  void chat(ownerKey(), makeBrief(card), "web", undefined, "herald", { timeoutMs: config.applyTimeoutMs })
    .then((r) => notify(`— Herald, on "${label(card)}":
${r.text}`))
    .catch(async (err) => {
      log.error(`herald: making ${id} failed`, err);
      // Back to an idea, so the button is there to try again, unless it got as far as slides.
      const now = await store.get(id).catch(() => undefined);
      if (now?.stage === "production" && !now.assets?.length) await store.setStage(id, "idea").catch(() => {});
      await notify(`Couldn't make "${label(card)}": ${(err as Error).message}`);
    })
    .finally(() => making.delete(id));
  return store.get(id) as Promise<Card>;
}

export async function editCard(id: string, patch: { caption?: string; postAt?: string }): Promise<Card> {
  const before = (await store.get(id))?.caption ?? "";
  const card = await store.update(id, patch);
  // His rewrite of Maker's caption is the clearest lesson there is. A new time alone isn't feedback.
  if (patch.caption !== undefined && patch.caption !== before) await remember({ id, kind: "edited", before: before.slice(0, 3000), after: patch.caption.slice(0, 3000) });
  return card;
}

/** The owner's pick from the music browser, or null to take the song off. */
export async function setCardMusic(id: string, music: Music | null): Promise<Card> {
  // His own pick, so the auto-pick's mark never rides along from the page.
  const card = await store.setMusic(id, music && { ...music, auto: false });
  if (music) await remember({ id, kind: "said", note: `Picked "${music.title}"${music.artist ? ` by ${music.artist}` : ""} as the Reel's song.` });
  return card;
}

export async function contentBoard(): Promise<ContentBoard> {
  const cards = await store.list();
  const veto = await vetoOn();
  return {
    posting: config.contentPosting,
    dryRun: config.contentDryRun,
    paused: await isPaused(),
    cards: cards.map(({ spec: _spec, ...c }) => ({ ...c, staleAt: staleAt(c) })),
    score: await store.scoreboard(),
    metricsError: (await readJson<{ error?: string }>(metricsStatusFile))?.error,
    making: makingIds(),
    filling: [...filling.keys()],
    veto: veto,
    autoMusic: await autoMusicOn(),
    vetoAt: veto ? Object.fromEntries(cards.filter(vetoEligible).map((c) => [c.id, c.postAt!])) : {},
    // So the owner can see a kill or a rewrite registered: these are the rows Maker and Critic read.
    calls: (await store.feedback(30)).filter((r) => r.kind !== "made").slice(-12).reverse(),
    music: await facebookStatus(config.dataDir),
    captures: (await captures.list()).slice(0, 60),
    capturesWaiting: capturesWaiting(),
  };
}

export async function logLead(id: string, kind: LeadKind): Promise<void> {
  await store.addLead({ cardId: id, kind, channel: "dashboard" });
}

/** A card's slide for <img> or <video>. Undefined unless the card lists it, or it's the poster of a video the card lists. */
export async function assetFile(id: string, name: string): Promise<string | undefined> {
  const card = await store.get(id).catch(() => undefined);
  const listed = card?.assets.includes(name) || !!card?.assets.some((f) => isVideoAsset(f) && posterOf(f) === name);
  return listed ? path.join(store.assetsDir(id), name) : undefined;
}

// ---------- the owner's answers from his phone: the next post, new pitches, and the veto window ----------

/** The usual reasons for a kill, one tap each. The dashboard has the same list. */
export const KILL_WHYS = ["Boring hook", "Dates too fast", "Too much about my setup", "Can't back it up", "Doesn't look right", "Not how I talk"];

const promptsFile = path.join(store.root, "prompts.json");
interface Prompts {
  /** Idea cards already put to the owner as pitches, so each is asked about once. */
  pitched: Record<string, number>;
  /** When he was told a post goes out on silence, and for which time. */
  warned: Record<string, { at: number; postAt: string }>;
}
async function readPrompts(): Promise<Prompts> {
  const p = await readJson<Partial<Prompts>>(promptsFile);
  return { pitched: p?.pitched ?? {}, warned: p?.warned ?? {} };
}
async function savePrompts(p: Prompts): Promise<void> {
  // Forget cards that are gone or done, so the file doesn't grow forever.
  const live = new Set((await store.list()).filter((c) => ["idea", "production", "review"].includes(c.stage)).map((c) => c.id));
  const keep = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).filter(([id]) => live.has(id)));
  await fs.mkdir(store.root, { recursive: true });
  await fs.writeFile(promptsFile, JSON.stringify({ pitched: keep(p.pitched), warned: keep(p.warned) }));
}

let tg: Bot["api"] | undefined;
const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: config.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dayOf = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: config.timezone });

/** The next noon at least an hour off with no other post that day. */
async function nextSlot(except: string): Promise<string> {
  const taken = new Set((await store.list()).filter((c) => c.id !== except && ["review", "ready"].includes(c.stage) && c.postAt).map((c) => dayOf(Date.parse(c.postAt!))));
  for (let d = 0; d < 30; d++) {
    const ms = zonedMs(dayOf(Date.now() + d * 86400_000), "12:00");
    if (ms - Date.now() > 3600_000 && !taken.has(dayOf(ms))) return new Date(ms).toISOString();
  }
  return new Date(zonedMs(dayOf(Date.now() + 86400_000), "12:00")).toISOString();
}

const postButtons = (id: string) => new InlineKeyboard().text("Approve", `hd:ok:${id}`).text("Post now", `hd:now:${id}`).row().text("Tomorrow", `hd:tmr:${id}`).text("Kill", `hd:kill:${id}`);
const nowButtons = (id: string) => new InlineKeyboard().text("Yes, post it now", `hd:go:${id}`).text("Back", `hd:back:${id}`);
const pitchButtons = (id: string) => new InlineKeyboard().text("Make it", `hd:make:${id}`).text("Kill", `hd:kill:${id}`);
function whyButtons(id: string): InlineKeyboard {
  const k = new InlineKeyboard();
  KILL_WHYS.forEach((w, i) => {
    k.text(w, `hd:why:${id}:${i}`);
    if (i % 2) k.row();
  });
  return k.text("Back", `hd:back:${id}`);
}

/** What the owner reads about one post in review. `veto`: it goes out unless he kills it. */
function postText(card: Card, veto: boolean, more: number): string {
  const late = card.postAt && Date.parse(card.postAt) < Date.now();
  const checks = openChecks(card);
  const time = !card.postAt
    ? "No time set yet. Approve puts it in the next open slot."
    : late
      ? `Its time (${when(card.postAt)}) has passed. Approve puts it in the next open slot.`
      : veto
        ? `Goes out ${when(card.postAt)} unless you kill it.`
        : `Planned for ${when(card.postAt)}. Nothing goes out until you approve it.`;
  return [
    `Next post: "${label(card)}"`,
    time,
    card.music && card.format === "reel" ? `♪ ${card.music.title}${card.music.artist ? ` by ${card.music.artist}` : ""}${card.music.auto ? " (trending pick)" : ""}` : "",
    checks.length ? `To check first:\n${checks.map((c) => `- ${c}`).join("\n")}` : "",
    card.caption ? `\n${card.caption.slice(0, 600)}${card.caption.length > 600 ? "…" : ""}` : "",
    more ? `\n${more} more waiting in the dashboard.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Sends one post with its first slide and the buttons. Records the warning when it said "unless you kill it". */
async function sendPost(card: Card, more = 0): Promise<void> {
  if (!tg) return;
  const veto = (await vetoOn()) && vetoEligible(card);
  const text = postText(card, veto, more);
  const first = card.assets[0];
  const image = first && (isVideoAsset(first) ? posterOf(first) : first);
  const file = image ? path.join(store.assetsDir(card.id), image) : undefined;
  const hasFile = file ? await fs.access(file).then(() => true, () => false) : false;
  // Written down before sending, so a slow send can't be repeated by the next minute's check, and
  // taken back if the send fails: a post only goes out on silence after he was really told.
  const p = await readPrompts();
  if (veto) {
    p.warned[card.id] = { at: Date.now(), postAt: card.postAt! };
    await savePrompts(p);
  }
  try {
    // A photo caption holds 1024 characters; anything longer goes as text under it.
    if (hasFile && text.length <= 1024) await tg.sendPhoto(config.ownerId, new InputFile(file!), { caption: text, reply_markup: postButtons(card.id) });
    else {
      if (hasFile) await tg.sendPhoto(config.ownerId, new InputFile(file!));
      await tg.sendMessage(config.ownerId, text, { reply_markup: postButtons(card.id) });
    }
  } catch (err) {
    if (veto) {
      delete p.warned[card.id];
      await savePrompts(p);
    }
    throw err;
  }
  void pushMessage(veto ? `"${label(card)}" goes out ${when(card.postAt!)} unless you kill it.` : `"${label(card)}" is waiting on you.`, "herald", `/#agents/herald/${card.id}`);
}

/** Ideas whose news went old or that nobody picked, off the board, with one message saying which. */
export async function sweepStale(): Promise<Card[]> {
  const gone = await store.sweepStale();
  if (gone.length) await notify(`Cleared ${gone.length === 1 ? "a stale idea" : `${gone.length} stale ideas`} off the content board:\n${gone.map((c) => `- "${label(c)}" (${c.stale})`).join("\n")}`);
  return gone;
}

/** Morning: the next post waiting on the owner, and the pitches he hasn't seen. Plain code, no model run. */
export async function morningPrompt(): Promise<void> {
  if (!tg) return;
  const cards = await store.list();
  const soonest = (c: Card) => (c.postAt ? Date.parse(c.postAt) : Infinity);
  const review = cards.filter((c) => c.stage === "review").sort((a, b) => soonest(a) - soonest(b));
  if (review[0]) await sendPost(review[0], review.length - 1);

  const p = await readPrompts();
  const fresh = cards.filter((c) => c.stage === "idea" && !p.pitched[c.id]).sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
  for (const c of fresh) {
    const angle = (c.script ?? "").replace(/^Angle:\s*/i, "").split("\n").find((l) => l.trim())?.slice(0, 300) ?? "";
    await tg.sendMessage(config.ownerId, `Pitch: "${label(c)}" (added ${new Date(c.createdAt).toLocaleDateString("en-US", { timeZone: config.timezone, month: "short", day: "numeric" })})${angle ? `\n${angle}` : ""}\n\nMake it now, kill it, or leave it and Herald may use it on Sunday.`, { reply_markup: pitchButtons(c.id) });
    p.pitched[c.id] = Date.now();
  }
  if (fresh.length) {
    await savePrompts(p);
    void pushMessage(fresh.length === 1 ? `Herald pitched a post: "${label(fresh[0]!)}"` : `Herald pitched ${fresh.length} posts: ${fresh.map((c) => `"${label(c)}"`).join(", ")}`, "herald-pitch", "/#agents/herald");
  }
}

/** Every minute: tell the owner a day ahead, then approve on his silence. Only while the veto window is on. */
let vetoBusy = false;
async function vetoTick(): Promise<void> {
  if (vetoBusy || !tg || !(await vetoOn()) || (await isPaused())) return;
  vetoBusy = true;
  try {
    const p = await readPrompts();
    for (const card of (await store.list()).filter((c) => c.stage === "review")) {
      const step = vetoStep(card, p.warned[card.id], Date.now());
      if (step === "warn") await sendPost(card);
      if (step === "approve") await approveCard(card.id, "veto window (you didn't kill it)");
    }
  } finally {
    vetoBusy = false;
  }
}

/** Buttons on Herald's Telegram messages. Call once, after createBot, so only the owner's taps get here. */
export function startHeraldTelegram(bot: Bot): void {
  tg = bot.api;
  // A video sent to the bot is a screen recording for the capture inbox. Photos still go to Rook,
  // who hands them to Herald when the owner says they're for posting (add_capture).
  if (config.content) bot.on(["message:video", "message:animation"], async (ctx) => {
    const v = ctx.message.video ?? ctx.message.animation;
    if (!v) return;
    if ((v.file_size ?? 0) > 20 * 1024 * 1024) return void ctx.reply("That recording is over the 20 MB Telegram lets me download. Drop it on the Content page in the dashboard instead, which takes any size.");
    try {
      const file = await ctx.getFile();
      const res = await fetch(`https://api.telegram.org/file/bot${config.telegramToken}/${file.file_path}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const tmp = path.join(config.dataDir, "content", `tg-${Date.now()}${path.extname(file.file_path ?? "") || ".mp4"}`);
      await fs.mkdir(path.dirname(tmp), { recursive: true });
      await fs.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
      const cap = await ingestCapture(tmp, { name: ("file_name" in v && v.file_name) || path.basename(tmp), from: "telegram", note: ctx.message.caption ?? "", move: true });
      await ctx.reply(`Got it, in the capture inbox (${cap.id}). Herald will turn it into an IG dump and an X draft for you to approve.`);
    } catch (err) {
      log.error("telegram capture failed", err);
      await ctx.reply(`Couldn't take that recording: ${(err as Error).message}`);
    }
  });
  bot.callbackQuery(/^hd:(ok|now|go|tmr|kill|why|back|make):([0-9a-f]{6})(?::(\d+))?$/, async (ctx) => {
    const [, action, id, n] = ctx.match;
    const done = async (line: string) => {
      await ctx.answerCallbackQuery({ text: line.slice(0, 190) }).catch(() => {});
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      await ctx.reply(line);
    };
    try {
      const card = await store.get(id);
      if (!card) return await done("That post is gone.");
      if (action === "kill") {
        await ctx.editMessageReplyMarkup({ reply_markup: whyButtons(id) });
        return await ctx.answerCallbackQuery({ text: "Why? Maker learns from it." });
      }
      // Posting is the one step that can't be taken back, so it asks once more.
      if (action === "now") {
        await ctx.editMessageReplyMarkup({ reply_markup: nowButtons(id) });
        return await ctx.answerCallbackQuery({ text: "Post it to Instagram right now?" });
      }
      if (action === "back") {
        await ctx.editMessageReplyMarkup({ reply_markup: card.stage === "idea" ? pitchButtons(id) : postButtons(id) });
        return await ctx.answerCallbackQuery();
      }
      if (action === "why") {
        const why = KILL_WHYS[Number(n)] ?? "no reason given";
        const { filling: f } = await killCard(id, why, { replace: true, via: "Telegram" });
        return await done(`Killed "${label(card)}" (${why.toLowerCase()}).${f ? " Herald is filling its slot with the next best idea." : ""}`);
      }
      if (action === "make") {
        await makeCard(id, "Telegram");
        return await done(`Herald is making "${label(card)}" now. It comes back here when it's ready for you.`);
      }
      if (action === "go") {
        await ctx.answerCallbackQuery({ text: "Posting…" }).catch(() => {});
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
        const reply = await approveAndPostNow(id, "Telegram");
        if (!alreadyTold(reply)) await ctx.reply(reply);
        return;
      }
      if (card.stage !== "review") return await done(`"${label(card)}" is ${card.stage} now, so there's nothing to do here.`);
      if (action === "tmr") {
        const from = card.postAt && Date.parse(card.postAt) > Date.now() ? Date.parse(card.postAt) : Date.parse(await nextSlot(id)) - 86400_000;
        const postAt = new Date(from + 86400_000).toISOString();
        await editCard(id, { postAt });
        return await done(`Moved "${label(card)}" to ${when(postAt)}. It's still waiting on your approval.`);
      }
      // Approve. A post whose time has passed, or never had one, takes the next open slot rather than posting late.
      if (!card.postAt || Date.parse(card.postAt) < Date.now() + 5 * 60_000) await editCard(id, { postAt: await nextSlot(id) });
      const approved = await approveCard(id, "Telegram");
      return await done(
        `Approved. "${label(approved)}" goes out ${when(approved.postAt!)}.${config.contentPosting ? "" : " Posting is off on the server, so it won't actually go out until that's on."}`,
      );
    } catch (err) {
      await done(`Couldn't do that: ${(err as Error).message}`);
    }
  });
}
