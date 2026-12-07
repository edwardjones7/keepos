import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { contentStore, type Card, type ContentStore } from "./content.mjs";
import { collectMetrics, postNow, publishCard, remindUnapproved, syncHistory, tick, vetoEligible, vetoStep, VETO_NOTICE_MS, type PublishDeps } from "./publish.ts";

const NOON = Date.parse("2026-11-09T17:00:00Z"); // Monday 12:00 in New York
const iso = (ms: number) => new Date(ms).toISOString();

let store: ContentStore;
let posted: { urls: string[]; caption: string }[];
let live: { id: string; caption: string; timestamp?: string; permalink?: string }[];
let told: string[];
let handed: string[][];
let removed: string[];
let igError: Error | undefined;
let paused: boolean;
let insightsError: Error | undefined;
let comments: { id: string; text: string }[];
let history: { id: string; caption?: string; timestamp?: string; media_type?: string }[];
let deps: PublishDeps;
let reels: { url: string; caption: string; audioId: string }[];
let musicError: Error | undefined;

async function approved(postAt?: string, fields: Partial<Card> = {}) {
  const card = await store.create({ brand: "personal", caption: `caption ${Math.random()}`, assets: ["01.jpg"], postAt, title: "t", ...fields });
  await fs.mkdir(store.assetsDir(card.id), { recursive: true });
  await fs.writeFile(path.join(store.assetsDir(card.id), "01.jpg"), "bytes");
  await store.setStage(card.id, "review");
  return store.approve(card.id, "test");
}

beforeEach(async () => {
  store = contentStore(await fs.mkdtemp(path.join(os.tmpdir(), "herald-pub-")), { now: () => NOON });
  posted = [];
  live = [];
  told = [];
  handed = [];
  removed = [];
  igError = undefined;
  paused = false;
  insightsError = undefined;
  comments = [];
  history = [];
  reels = [];
  musicError = undefined;
  deps = {
    store,
    brands: ["personal"],
    posting: true,
    dryRun: false,
    timezone: "America/New_York",
    paused: async () => paused,
    instagram: async () => ({
      publish: async (urls, caption) => {
        if (igError) throw igError;
        posted.push({ urls, caption });
        return { mediaId: "m1", permalink: "https://instagram.test/p/1" };
      },
      recent: async () => live,
      history: async () => history,
      insights: async () => {
        if (insightsError) throw insightsError;
        return { reach: 100, saved: 7 };
      },
      comments: async () => comments,
    }),
    media: {
      put: async (_id, file) => `https://blob.test/${path.basename(file)}`,
      remove: async (urls) => void removed.push(...urls),
    },
    music: {
      instagram: async () => {
        if (musicError) throw musicError;
        return { publishReel: async (url, caption, audioId) => (reels.push({ url, caption, audioId }), { mediaId: "r1", permalink: "https://instagram.test/reel/1" }) };
      },
    },
    notify: async (t) => void told.push(t),
    sendFiles: async (f) => void handed.push(f),
    now: () => NOON,
  };
});

test("a due approved card posts, and media is cleaned up after", async () => {
  const c = await approved(iso(NOON - 60_000));
  await tick(deps);
  assert.equal(posted.length, 1);
  assert.deepEqual(removed, ["https://blob.test/01.jpg"]);
  const after = (await store.get(c.id))!;
  assert.equal(after.stage, "posted");
  assert.equal(after.publish?.mediaId, "m1");
});

test("a card that isn't due yet waits", async () => {
  await approved(iso(NOON + 60_000));
  await tick(deps);
  assert.equal(posted.length, 0);
});

test("a card in review never posts, even when due", async () => {
  const c = await store.create({ brand: "personal", caption: "x", assets: ["01.jpg"], postAt: iso(NOON - 60_000) });
  await store.setStage(c.id, "review");
  await tick(deps);
  assert.equal(posted.length, 0);
});

test("nothing posts with posting off or paused", async () => {
  await approved(iso(NOON - 60_000));
  await tick({ ...deps, posting: false });
  paused = true;
  await tick(deps);
  assert.equal(posted.length, 0);
});

test("a second tick can't post the same card twice", async () => {
  await approved(iso(NOON - 60_000));
  await tick(deps);
  await tick(deps);
  assert.equal(posted.length, 1);
});

test("only one scheduled post goes out per day", async () => {
  await approved(iso(NOON - 120_000));
  await approved(iso(NOON - 60_000));
  await tick(deps);
  await tick(deps);
  assert.equal(posted.length, 1);
});

test("/post doesn't use up the day's scheduled slot", async () => {
  const now = await approved();
  await postNow(deps, now.id);
  await approved(iso(NOON - 60_000));
  await tick(deps);
  assert.equal(posted.length, 2);
});

test("a late card is held and the owner is told once", async () => {
  const c = await approved(iso(NOON - 3 * 3600_000));
  await tick(deps);
  await tick(deps);
  assert.equal(posted.length, 0);
  assert.equal(told.filter((t) => t.includes("missed its slot")).length, 1);
  assert.equal((await store.get(c.id))!.stage, "ready");
});

test("giving a held card a new time puts it back on the schedule", async () => {
  const c = await approved(iso(NOON - 3 * 3600_000));
  await tick(deps);
  await store.update(c.id, { postAt: iso(NOON - 60_000) });
  await tick(deps);
  assert.equal(posted.length, 1);
});

test("a post that changed after approval doesn't go out", async () => {
  const c = await approved(iso(NOON - 60_000));
  await fs.writeFile(path.join(store.assetsDir(c.id), "01.jpg"), "swapped");
  await tick(deps);
  assert.equal(posted.length, 0);
  assert.match(told[0], /isn't approved in its current form/);
});

test("a brand that isn't enabled doesn't post", async () => {
  await approved(iso(NOON - 60_000), { brand: "business" });
  await tick(deps);
  assert.equal(posted.length, 0);
});

test("a failure alerts with the files, keeps the claim and isn't retried", async () => {
  const c = await approved(iso(NOON - 60_000));
  igError = new Error("boom");
  await tick(deps);
  igError = undefined;
  await tick(deps);
  assert.equal(posted.length, 0);
  assert.match(told[0], /Couldn't post/);
  assert.equal(handed.length, 1);
  assert.deepEqual(removed, ["https://blob.test/01.jpg"]);
  assert.equal((await store.get(c.id))!.publish?.error, "boom");
});

test("/post after a failure doesn't double-post if it actually went through", async () => {
  const c = await approved(iso(NOON - 60_000));
  igError = new Error("timeout");
  await tick(deps);
  igError = undefined;
  live = [{ id: "m9", caption: c.caption, timestamp: iso(NOON) }];
  const reply = await postNow(deps, c.id);
  assert.equal(posted.length, 0);
  assert.match(reply, /didn't post it again/);
  assert.equal((await store.get(c.id))!.stage, "posted");
});

test("/post after a real failure tries again", async () => {
  const c = await approved(iso(NOON - 60_000));
  igError = new Error("timeout");
  await tick(deps);
  igError = undefined;
  await postNow(deps, c.id);
  assert.equal(posted.length, 1);
});

test("a post interrupted by a crash isn't retried blindly", async () => {
  const c = await approved(iso(NOON - 60_000));
  await store.claim(c.id);
  await tick({ ...deps, now: () => NOON + 11 * 60_000 });
  assert.equal(posted.length, 0);
  assert.match((await store.get(c.id))!.publish!.error!, /stopped partway/);
});

test("a post with video gets longer before it counts as interrupted", async () => {
  const c = await store.create({ brand: "personal", caption: "video post", assets: ["01.mp4"], postAt: iso(NOON - 60_000), title: "t" });
  await fs.mkdir(store.assetsDir(c.id), { recursive: true });
  await fs.writeFile(path.join(store.assetsDir(c.id), "01.mp4"), "bytes");
  await store.setStage(c.id, "review");
  await store.approve(c.id, "test");
  await store.claim(c.id);
  await tick({ ...deps, now: () => NOON + 11 * 60_000 });
  assert.equal((await store.get(c.id))!.publish!.error, undefined);
  await tick({ ...deps, now: () => NOON + 21 * 60_000 });
  assert.match((await store.get(c.id))!.publish!.error!, /stopped partway/);
});

test("a post interrupted by a crash is recorded if it reached Instagram", async () => {
  const c = await approved(iso(NOON - 60_000));
  await store.claim(c.id);
  live = [{ id: "m7", caption: c.caption }];
  await tick({ ...deps, now: () => NOON + 11 * 60_000 });
  assert.equal((await store.get(c.id))!.stage, "posted");
});

test("a dry run goes through the flow without touching Instagram", async () => {
  const c = await approved(iso(NOON - 60_000));
  await tick({ ...deps, dryRun: true });
  assert.equal(posted.length, 0);
  const after = (await store.get(c.id))!;
  assert.equal(after.publish?.dryRun, true);
  assert.match(told[0], /Dry run/);
});

test("metrics and keyword comments land on the scoreboard, and a re-read adds nothing", async () => {
  const c = await approved(iso(NOON - 60_000), { keyword: "BUILD", bucket: "educational" });
  await tick(deps);
  comments = [{ id: "1", text: "build please" }, { id: "2", text: "rebuilding my site" }, { id: "3", text: "nice post" }];
  await collectMetrics(deps);
  await collectMetrics(deps);
  const s = await store.scoreboard(NOON + 1000);
  assert.equal(s.posts[0].id, c.id);
  assert.equal(s.posts[0].leads, 1);
  assert.equal(s.posts[0].metrics?.reach, 100);
  assert.equal(s.shippedByWeek[0], 1);
  assert.equal(s.buckets[0].hunch, true);
});

test("a metrics failure is reported, and comments still count", async () => {
  await approved(iso(NOON - 60_000), { keyword: "BUILD" });
  await tick(deps);
  insightsError = new Error("needs review");
  comments = [{ id: "1", text: "BUILD" }];
  assert.equal(await collectMetrics(deps), "needs review");
  assert.equal((await store.scoreboard(NOON + 1000)).leadsThisWeek, 1);
});

test("one deleted post isn't reported as Instagram being down", async () => {
  await approved(iso(NOON - 60_000));
  await tick(deps);
  insightsError = new Error("Unsupported get request. Object with ID '1' does not exist, cannot be loaded due to missing permissions (code 100)");
  assert.equal(await collectMetrics(deps), undefined);
});

test("posts made by hand count as shipped once the account is synced", async () => {
  history = [
    { id: "a", timestamp: iso(NOON - 86400_000), media_type: "VIDEO", caption: "by hand" },
    { id: "b", timestamp: iso(NOON - 9 * 86400_000), media_type: "IMAGE" },
  ];
  await syncHistory(deps);
  const s = await store.scoreboard(NOON);
  assert.deepEqual(s.shippedByWeek, [1, 1, 0, 0]);
  assert.equal(s.account?.total, 2);
  assert.equal(s.account?.lastPostAt, NOON - 86400_000);
  assert.equal(s.account?.recent[0].metrics?.reach, 100);
});

test("dry runs don't count as shipped", async () => {
  await approved(iso(NOON - 60_000));
  await tick({ ...deps, dryRun: true });
  assert.equal((await store.scoreboard(NOON + 1000)).shippedByWeek[0], 0);
});

test("a bad lead kind is refused", async () => {
  await assert.rejects(store.addLead({ kind: "vibes" as never }));
});

test("publishCard refuses an unapproved card", async () => {
  const c = await store.create({ brand: "personal", caption: "x", assets: [] });
  assert.equal(await publishCard(deps, c), false);
  assert.equal(posted.length, 0);
});

test("the Monday reminder fires only when something is waiting", async () => {
  await remindUnapproved(deps);
  assert.equal(told.length, 0);
  const c = await store.create({ brand: "personal", caption: "x", assets: ["01.jpg"] });
  await store.setStage(c.id, "review");
  await remindUnapproved(deps);
  assert.match(told[0], /1 post is/);
});

test("the veto window warns a day ahead, approves just before the slot, and leaves anything risky for the owner", () => {
  const H = 3600_000;
  const now = Date.parse("2026-11-16T09:00:00-05:00");
  const postAt = "2026-11-16T12:00:00-05:00";
  const card = { id: "aaaaaa", brand: "personal", stage: "review", format: "carousel", caption: "hi", assets: ["01.png"], sources: ["Projects/Rook.md"], flags: ["Hook A (rendered): x"], postAt, createdAt: 0, theme: "build" } as Card;
  assert.equal(vetoEligible(card), true);
  assert.equal(vetoStep(card, undefined, now), "warn");
  assert.equal(vetoStep(card, undefined, now - 2 * 24 * H), undefined); // too far out to warn yet
  // Warned at 9: too little notice by noon, so it waits for him.
  assert.equal(vetoStep(card, { at: now, postAt }, Date.parse(postAt) - 5 * 60_000), undefined);
  // Warned the evening before: approved in the last ten minutes.
  const evening = now - 15 * H;
  assert.equal(vetoStep(card, { at: evening, postAt }, Date.parse(postAt) - 5 * 60_000), "approve");
  assert.equal(vetoStep(card, { at: evening, postAt }, Date.parse(postAt) - 30 * 60_000), undefined);
  assert.ok(now - evening >= VETO_NOTICE_MS);
  // Moved to another time: he's told again.
  assert.equal(vetoStep({ ...card, postAt: "2026-11-16T15:00:00-05:00" }, { at: evening, postAt }, now), "warn");
  // Late, a check to settle, an outside link, or news: never on silence.
  assert.equal(vetoStep(card, { at: evening, postAt }, Date.parse(postAt) + 60_000), undefined);
  assert.equal(vetoEligible({ ...card, flags: ["Confirm the client said yes"] }), false);
  assert.equal(vetoEligible({ ...card, sources: ["https://openai.com/news"] }), false);
  assert.equal(vetoEligible({ ...card, theme: "news" }), false);
});

test("a Reel with a song goes out with the song attached", async () => {
  const c = await approved(iso(NOON - 60_000), { format: "reel" });
  // Picked after approving, as the owner does: the approval still holds.
  await store.setMusic(c.id, { id: "123456", title: "Song", artist: "Someone" });
  await tick(deps);
  assert.equal(posted.length, 0);
  assert.deepEqual(reels, [{ url: "https://blob.test/01.jpg", caption: c.caption, audioId: "123456" }]);
  assert.deepEqual(removed, ["https://blob.test/01.jpg"]);
  assert.equal((await store.get(c.id))!.stage, "posted");
  assert.match(told.at(-1)!, /with "Song"/);
});

test("a carousel can't take a song, and one with an old song still posts as a carousel", async () => {
  const c = await approved(iso(NOON - 60_000), { format: "carousel" });
  await assert.rejects(store.setMusic(c.id, { id: "1", title: "Song" }), /Only a Reel/);
  // A song picked before this rule: written straight to the file, as an old card would have it.
  const file = path.join(store.root, "cards", `${c.id}.json`);
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, JSON.stringify({ ...raw, music: { id: "1", title: "Old" } }));
  await tick(deps);
  assert.equal(reels.length, 0);
  assert.equal(posted.length, 1);
});

test("a song post without the Facebook connection fails loudly instead of posting without its song", async () => {
  const c = await approved(iso(NOON - 60_000), { format: "reel" });
  await store.setMusic(c.id, { id: "123456", title: "Song" });
  musicError = new Error("music needs the Facebook connection");
  await tick(deps);
  assert.equal(posted.length + reels.length, 0);
  assert.equal((await store.get(c.id))!.publish?.error, "music needs the Facebook connection");
});

test("only a real audio id is kept, and removing the song clears it", async () => {
  const c = await approved(undefined, { format: "reel" });
  await assert.rejects(store.setMusic(c.id, { id: "../x", title: "Song" }), /audio id/);
  await store.setMusic(c.id, { id: "42", title: "Song" });
  assert.equal((await store.get(c.id))!.music?.id, "42");
  await store.setMusic(c.id, null);
  assert.equal((await store.get(c.id))!.music, undefined);
});

test("a trending pick is marked, and removing a song keeps the auto-pick off that post until he picks one", async () => {
  const c = await approved(undefined, { format: "reel" });
  await store.setMusic(c.id, { id: "7", title: "Trending", auto: true });
  assert.equal((await store.get(c.id))!.music?.auto, true);
  await store.setMusic(c.id, null);
  assert.equal((await store.get(c.id))!.musicOff, true);
  await store.setMusic(c.id, { id: "8", title: "His pick" });
  const after = (await store.get(c.id))!;
  assert.equal(after.musicOff, undefined);
  assert.equal(after.music?.auto, undefined);
  assert.equal(after.stage, "ready");
});
