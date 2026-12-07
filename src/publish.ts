import fs from "node:fs/promises";
import path from "node:path";
import { platformOf, type Card, type ContentStore } from "./content.mjs";
import type { Published, RecentMedia } from "./instagram.ts";

/**
 * The only code that posts to Instagram. Plain code on purpose: the owner's approval is a file an agent
 * has no tool to write, and this reads it. Everything external arrives through PublishDeps, so the
 * rules here run against a fake Instagram in src/publish.test.ts. src/herald.ts wires up the real one.
 */
export interface PublishDeps {
  store: ContentStore;
  brands: string[];
  posting: boolean;
  dryRun: boolean;
  timezone: string;
  paused: () => Promise<boolean>;
  instagram: () => Promise<{
    publish(urls: string[], caption: string): Promise<Published>;
    recent(): Promise<RecentMedia[]>;
    history(): Promise<RecentMedia[]>;
    insights(mediaId: string): Promise<Record<string, number>>;
    comments(mediaId: string): Promise<{ id: string; text: string }[]>;
  }>;
  media: { put(cardId: string, file: string): Promise<string>; remove(urls: string[]): Promise<void> };
  /** The Facebook Login connection that can attach a song to a Reel. */
  music: {
    instagram(): Promise<{ publishReel(url: string, caption: string, audioId: string): Promise<Published> }>;
  };
  notify: (text: string) => Promise<void>;
  /** Hand the owner the post's files, for when he has to post it himself. */
  sendFiles: (files: string[]) => Promise<void>;
  now: () => number;
}

const MISSED_AFTER_MS = 2 * 3600_000;
/**
 * Longest a post can honestly take. A claim older than this means the process died mid-post.
 * Video gets longer: Instagram can spend five minutes on the videos and five more on the carousel.
 */
const stuckAfterMs = (c: Card) => (c.assets.some((f) => /\.mp4$/i.test(f)) ? 20 : 10) * 60_000;

const dayOf = (ms: number, tz: string) => new Date(ms).toLocaleDateString("en-CA", { timeZone: tz });
const title = (c: Card) => c.title ?? c.id;

/** Did this card reach Instagram even though we never heard back? */
async function findLive(deps: PublishDeps, card: Card): Promise<RecentMedia | undefined> {
  const ig = await deps.instagram();
  const since = (card.publish?.claimedAt ?? 0) - 60_000;
  return (await ig.recent()).find(
    (m) => m.caption?.trim() === card.caption.trim() && (!m.timestamp || Date.parse(m.timestamp) >= since),
  );
}

async function alertFailed(deps: PublishDeps, card: Card, error: string) {
  await deps.notify(`Couldn't post "${title(card)}": ${error}\n\nThe caption and files are below to post by hand. If you'd rather try again, send /post ${card.id}.\n\n${card.caption}`);
  await deps.sendFiles(card.assets.map((f) => path.join(deps.store.assetsDir(card.id), f)));
}

/** Post one card. Returns whether it went out. */
export async function publishCard(deps: PublishDeps, card: Card, { now = false } = {}): Promise<boolean> {
  if (!(await deps.store.canPublish(card, deps.brands))) {
    await deps.notify(`"${title(card)}" didn't post: it isn't approved in its current form. Check it in the dashboard.`);
    return false;
  }
  await deps.store.claim(card.id);

  if (deps.dryRun) {
    await deps.store.markPosted(card.id, { dryRun: true, now, postedAt: deps.now() });
    await deps.notify(`Dry run: "${title(card)}" would have posted now. Nothing went to Instagram.`);
    return true;
  }

  const urls: string[] = [];
  // Only a Reel carries a song. A carousel always goes out as a carousel, even with an old song on it.
  const song = card.format === "reel" ? card.music : undefined;
  try {
    for (const file of card.assets) {
      urls.push(await deps.media.put(card.id, path.join(deps.store.assetsDir(card.id), file)));
    }
    const result: Published = song
      ? await (await deps.music.instagram()).publishReel(urls[0], card.caption, song.id)
      : await (await deps.instagram()).publish(urls, card.caption);
    const { mediaId, permalink } = result;
    await deps.store.markPosted(card.id, { mediaId, permalink, now, postedAt: deps.now() });
    await deps.notify(`Posted "${title(card)}"${song ? ` with "${song.title}"` : ""}.${permalink ? `\n${permalink}` : ""}`);
    return true;
  } catch (err) {
    const message = (err as Error).message;
    await deps.store.fail(card.id, message);
    await alertFailed(deps, card, message);
    return false;
  } finally {
    await deps.media.remove(urls).catch(() => {});
  }
}

/** /post <id>: send it now. After a failure, checks Instagram first so a retry can't double-post. */
export async function postNow(deps: PublishDeps, id: string): Promise<string> {
  if (!deps.posting) return "Posting is off (CONTENT_POSTING).";
  if (await deps.paused()) return "Posting is paused. Send /resume first.";
  let card = await deps.store.get(id);
  if (!card) return `No card ${id}.`;
  if (card.stage === "posted") return `"${title(card)}" is already posted.`;
  if (platformOf(card) === "x") return `"${title(card)}" is an X post. Those go out by hand: copy it from the dashboard and mark it posted.`;
  if (card.publish?.claimedAt) {
    const live = await findLive(deps, card);
    if (live) {
      await deps.store.markPosted(id, { mediaId: live.id, permalink: live.permalink, now: true, postedAt: deps.now() });
      return `"${title(card)}" did make it to Instagram, so I didn't post it again.${live.permalink ? `\n${live.permalink}` : ""}`;
    }
    card = await deps.store.release(id);
  }
  return (await publishCard(deps, card, { now: true })) ? `Done: "${title(card)}".` : `"${title(card)}" didn't post. Details above.`;
}

/** Settle a post the process died in the middle of. Never retried automatically. */
async function recoverStuck(deps: PublishDeps, cards: Card[]) {
  for (const card of cards) {
    const p = card.publish;
    if (card.stage !== "ready" || !p?.claimedAt || p.error || deps.now() - p.claimedAt < stuckAfterMs(card)) continue;
    const live = await findLive(deps, card).catch(() => undefined);
    if (live) {
      await deps.store.markPosted(card.id, { mediaId: live.id, permalink: live.permalink, postedAt: deps.now() });
    } else {
      const error = "Rook stopped partway through posting, and I can't see the post on Instagram.";
      await deps.store.fail(card.id, error);
      await alertFailed(deps, card, error);
    }
  }
}

/** Runs once a minute. Posts at most one scheduled card per day and never posts late. */
export async function tick(deps: PublishDeps): Promise<void> {
  if (!deps.posting || (await deps.paused())) return;
  const cards = await deps.store.list();
  await recoverStuck(deps, cards);

  const now = deps.now();
  const today = dayOf(now, deps.timezone);
  const sentToday = cards.some((c) => c.publish?.postedAt && !c.publish.now && dayOf(c.publish.postedAt, deps.timezone) === today);
  const due = cards.filter((c) => {
    const at = c.postAt ? Date.parse(c.postAt) : NaN;
    // An X card is the owner's to post by hand, so the schedule never touches it.
    return c.stage === "ready" && platformOf(c) === "ig" && !c.publish?.claimedAt && !c.publish?.missedAt && at <= now;
  });

  let sent = sentToday;
  for (const card of due) {
    if (now - Date.parse(card.postAt!) > MISSED_AFTER_MS) {
      await deps.store.noteMissed(card.id);
      await deps.notify(`"${title(card)}" missed its slot, so I held it instead of posting late. Send /post ${card.id} to post it now, or give it a new time in the dashboard.`);
    } else if (!sent) {
      sent = await publishCard(deps, card);
    }
  }
}

const TRACK_FOR_MS = 30 * 86400_000;

/**
 * Nightly: what's really on the account, including posts the owner made by hand. The vault's notes once
 * claimed nothing had posted for weeks when it had, so the account is the source of truth for output.
 */
export async function syncHistory(deps: PublishDeps): Promise<void> {
  const ig = await deps.instagram();
  const posts = [];
  for (const m of await ig.history()) {
    const recent = deps.now() - Date.parse(m.timestamp ?? "") < 90 * 86400_000;
    const metrics = recent ? await ig.insights(m.id).catch(() => undefined) : undefined;
    posts.push({ id: m.id, type: m.media_type, at: m.timestamp ? Date.parse(m.timestamp) : 0, caption: m.caption?.slice(0, 200), permalink: m.permalink, metrics });
  }
  await deps.store.saveHistory(posts);
}

/**
 * Nightly: snapshot each recent post's numbers and count keyword comments as leads. Plain code, not
 * an agent, so comment text (written by strangers) never reaches a model. Returns the first error,
 * which is how the dashboard knows metrics aren't connected.
 */
export async function collectMetrics(deps: PublishDeps): Promise<string | undefined> {
  const recent = (await deps.store.list()).filter(
    (c) => c.stage === "posted" && c.publish?.mediaId && !c.publish.dryRun && deps.now() - (c.publish.postedAt ?? 0) < TRACK_FOR_MS,
  );
  if (!recent.length) return undefined;
  const ig = await deps.instagram();
  let problem: string | undefined;
  for (const card of recent) {
    const mediaId = card.publish!.mediaId!;
    await ig.insights(mediaId).then(
      (numbers) => deps.store.addMetrics({ cardId: card.id, mediaId, ...numbers }),
      (err) => {
        // A post the owner deleted or archived has no numbers to read, and nothing is wrong. A lost connection
        // still shows: the Posts page reads the account itself every 10 minutes (src/pulse.ts).
        if (!/does not exist/i.test((err as Error).message)) problem ??= (err as Error).message;
      },
    );
    if (!card.keyword) continue;
    const word = new RegExp(`\\b${card.keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    const comments = await ig.comments(mediaId).catch((err) => {
      if (!/does not exist/i.test((err as Error).message)) problem ??= (err as Error).message;
      return [];
    });
    for (const c of comments) {
      if (word.test(c.text)) await deps.store.addLead({ cardId: card.id, keyword: card.keyword, channel: "instagram", kind: "comment", ref: `ig:${c.id}` });
    }
  }
  return problem;
}

/** Monday evening: one nudge if the week's posts are still waiting on the owner. */
export async function remindUnapproved(deps: PublishDeps): Promise<void> {
  const weekOut = deps.now() + 7 * 86400_000;
  const waiting = (await deps.store.list()).filter((c) => c.stage === "review" && (!c.postAt || Date.parse(c.postAt) <= weekOut));
  if (waiting.length) {
    await deps.notify(`${waiting.length === 1 ? "1 post is" : `${waiting.length} posts are`} still waiting on your approval, so nothing goes out until you've looked. Review them in the dashboard.`);
  }
}

// ---------- The veto window: a safe post goes out on the owner's silence, if he turned that on ----------

const HOOK_FLAG = /^Hook [A-Z]\b/;
/** Flags that need the owner to settle something. The hook options Maker lists are choices, not checks. */
export const openChecks = (c: Card) => (c.flags ?? []).filter((f) => !HOOK_FLAG.test(f));

/**
 * Whether a card may go out without a tap. Only a finished post with nothing for the owner to settle: no
 * claims-check flags, and no outside links, because news and claims about others are where a wrong
 * post costs the most, so those always wait for him.
 */
export function vetoEligible(c: Card): boolean {
  return (
    c.stage === "review" && platformOf(c) === "ig" && !!c.postAt && !!c.caption.trim() && c.assets.length > 0 && openChecks(c).length === 0 &&
    c.theme !== "news" && c.theme !== "client-work" && !(c.sources ?? []).some((s) => /^https?:\/\//i.test(s))
  );
}

/** He's told this far ahead, and never with less than VETO_NOTICE_MS to answer. */
export const VETO_WARN_MS = 24 * 3600_000;
export const VETO_NOTICE_MS = 6 * 3600_000;
/** Approved just before its slot, so the regular publisher posts it at the time he was told. */
export const VETO_APPROVE_MS = 10 * 60_000;

/**
 * What the veto window does with a card now. `warned` is when the owner was told, and for which time: moving
 * the post means telling him again. A post that's already late, or that he was told about too late
 * to answer, waits for a real tap.
 */
export function vetoStep(c: Card, warned: { at: number; postAt: string } | undefined, now: number): "warn" | "approve" | undefined {
  if (!vetoEligible(c)) return undefined;
  const at = Date.parse(c.postAt!);
  if (!(at > now)) return undefined;
  if (!warned || warned.postAt !== c.postAt) return at - now <= VETO_WARN_MS ? "warn" : undefined;
  return at - now <= VETO_APPROVE_MS && now - warned.at >= VETO_NOTICE_MS ? "approve" : undefined;
}
