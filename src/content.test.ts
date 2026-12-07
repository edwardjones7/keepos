import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { contentStore, type ContentStore } from "./content.mjs";

const BRANDS = ["personal"];
let store: ContentStore;

async function reviewCard(brand = "personal") {
  const card = await store.create({ brand, caption: "hello", assets: ["01.jpg"] });
  await fs.mkdir(store.assetsDir(card.id), { recursive: true });
  await fs.writeFile(path.join(store.assetsDir(card.id), "01.jpg"), "image-bytes");
  return store.setStage(card.id, "review");
}

beforeEach(async () => {
  store = contentStore(await fs.mkdtemp(path.join(os.tmpdir(), "herald-")));
});

test("an unapproved card can't publish", async () => {
  const card = await reviewCard();
  assert.equal(await store.canPublish(card, BRANDS), false);
});

test("The owner can approve a finished card Herald held in production, but not an unfinished one", async () => {
  const held = await store.setStage((await reviewCard()).id, "production");
  const card = await store.approve(held.id, "dashboard");
  assert.equal(card.stage, "ready");
  assert.equal(await store.canPublish(card, BRANDS), true);
  const bare = await store.create({ brand: "personal" });
  await store.setStage(bare.id, "production");
  await assert.rejects(store.approve(bare.id, "dashboard"), /no caption or no assets/);
});

test("an approved card can publish", async () => {
  const card = await store.approve((await reviewCard()).id, "dashboard");
  assert.equal(card.stage, "ready");
  assert.equal(await store.canPublish(card, BRANDS), true);
});

test("a brand that isn't enabled can't publish", async () => {
  const card = await store.approve((await reviewCard("business")).id, "dashboard");
  assert.equal(await store.canPublish(card, BRANDS), false);
});

test("editing the caption voids approval and returns the card to review", async () => {
  const { id } = await store.approve((await reviewCard()).id, "dashboard");
  const edited = await store.update(id, { caption: "changed" });
  assert.equal(edited.stage, "review");
  assert.equal(edited.approval, undefined);
});

test("moving an approved post keeps it approved, even if the same caption is sent along", async () => {
  const c = await store.approve((await reviewCard()).id, "dashboard");
  const out = await store.update(c.id, { caption: c.caption, postAt: "2026-12-01T17:00:00Z" });
  assert.equal(out.stage, "ready");
  assert.equal(await store.canPublish(out, BRANDS), true);
});

test("adding other formats leaves an approved post approved", async () => {
  const { id } = await store.approve((await reviewCard()).id, "dashboard");
  const out = await store.update(id, { formats: { linkedin: "draft" } });
  assert.equal(out.stage, "ready");
  assert.equal(await store.canPublish(out, BRANDS), true);
  assert.equal(out.formats?.linkedin, "draft");
});

test("changing an asset's bytes on disk blocks publishing", async () => {
  const card = await store.approve((await reviewCard()).id, "dashboard");
  await fs.writeFile(path.join(store.assetsDir(card.id), "01.jpg"), "other-bytes");
  assert.equal(await store.canPublish(card, BRANDS), false);
});

test("an approval covers a video slide's bytes too, but not its preview stills", async () => {
  const card = await store.create({ brand: "personal", caption: "hello", assets: ["01.jpg", "02.mp4"] });
  const at = (f: string) => path.join(store.assetsDir(card.id), f);
  await fs.mkdir(store.assetsDir(card.id), { recursive: true });
  await fs.writeFile(at("01.jpg"), "image-bytes");
  await fs.writeFile(at("02.mp4"), "video-bytes");
  await store.setStage(card.id, "review");
  const ok = await store.approve(card.id, "dashboard");
  await fs.writeFile(at("02.poster.jpg"), "preview");
  assert.equal(await store.canPublish(ok, BRANDS), true);
  await fs.writeFile(at("02.mp4"), "other-video");
  assert.equal(await store.canPublish(ok, BRANDS), false);
});

test("editing a card file by hand blocks publishing", async () => {
  const card = await store.approve((await reviewCard()).id, "dashboard");
  assert.equal(await store.canPublish({ ...card, caption: "tampered" }, BRANDS), false);
});

test("a missing asset blocks publishing", async () => {
  const card = await store.approve((await reviewCard()).id, "dashboard");
  await fs.rm(path.join(store.assetsDir(card.id), "01.jpg"));
  assert.equal(await store.canPublish(card, BRANDS), false);
});

test("a claimed card can't publish twice", async () => {
  const card = await store.approve((await reviewCard()).id, "dashboard");
  assert.equal(await store.canPublish({ ...card, publish: { claimedAt: 1 } }, BRANDS), false);
});

test("agents can't move a card to ready or posted", async () => {
  const card = await reviewCard();
  await assert.rejects(store.setStage(card.id, "ready"));
  await assert.rejects(store.setStage(card.id, "posted"));
});

test("update ignores stage, approval and publish fields", async () => {
  const card = await reviewCard();
  const patch = { stage: "ready", approval: { hash: "x" }, publish: { mediaId: "1" }, title: "ok" };
  const out = await store.update(card.id, patch as never);
  assert.equal(out.stage, "review");
  assert.equal(out.approval, undefined);
  assert.equal(out.publish, undefined);
  assert.equal(out.title, "ok");
});

test("approve needs a card in review with a caption and assets", async () => {
  const idea = await store.create({ brand: "personal" });
  await assert.rejects(store.approve(idea.id, "dashboard"));
  await store.setStage(idea.id, "review");
  await assert.rejects(store.approve(idea.id, "dashboard"));
});

test("revoke returns an approved card to review", async () => {
  const { id } = await store.approve((await reviewCard()).id, "telegram");
  const out = await store.revoke(id);
  assert.equal(out.stage, "review");
  assert.equal(await store.canPublish(out, BRANDS), false);
});

test("bad ids and asset names can't reach outside the store", async () => {
  await assert.rejects(store.get("../../x"));
  await assert.rejects(store.create({ brand: "personal", assets: ["../secret"] }));
});

test("Orbit import keeps posted history, re-runs safely and never carries approval", async () => {
  const doc = {
    ideas: [{ id: "i1", title: "built" }, { id: "i2", title: "loose idea" }],
    pieces: [
      { id: "p1", ideaId: "i1", brand: "personal", status: "posted", title: "shipped", postedAt: "2026-09-01" },
      { id: "p2", brand: "business", status: "ready", title: "ready", mediums: { caption: { text: "cap" } } },
    ],
  };
  assert.deepEqual(await store.importOrbit(doc), { added: 3, skipped: 0 });
  assert.deepEqual(await store.importOrbit(doc), { added: 0, skipped: 3 });
  const cards = await store.list();
  assert.equal(cards.find((c) => c.orbitId === "p1")!.stage, "posted");
  const ready = cards.find((c) => c.orbitId === "p2")!;
  assert.equal(ready.stage, "idea");
  assert.equal(ready.caption, "cap");
  assert.equal(cards.find((c) => c.orbitId === "i2")!.brand, "unsorted");
  assert.ok(!cards.some((c) => c.orbitId === "i1"));
});

test("backups keep the newest 14 days", async () => {
  await reviewCard();
  for (let d = 1; d <= 16; d++) await store.backup(new Date(Date.UTC(2026, 10, d)));
  const names = (await fs.readdir(path.join(store.root, "backups"))).sort();
  assert.equal(names.length, 14);
  assert.equal(names[0], "2026-11-03.json.gz");
});

test("copy that reads as machine-written can't go to review", async () => {
  const card = await store.create({ brand: "personal", caption: "The draft is cheap. The public record is not.\nOne line. One signer. Me.", assets: ["01.jpg"] });
  await assert.rejects(store.setStage(card.id, "review"), /machine-written[\s\S]*mirrored[\s\S]*clipped/);
  // A single forbidden word is enough, wherever it is on the card, slides included.
  await store.update(card.id, { caption: "I rebuilt my lead tracker in Claude Sheets in 20 minutes.", spec: { slides: [{ kind: "art", html: "<h1>Unlock your <b>pipeline</b></h1><style>.x{}</style>" }] } });
  await assert.rejects(store.setStage(card.id, "review"), /forbidden word "Unlock"/);
  await store.update(card.id, { spec: { slides: [{ kind: "art", html: "<h1>Here is the prompt, and where it broke</h1>" }] } });
  assert.equal((await store.setStage(card.id, "review")).stage, "review");
});

test("one rhythm tell is reported but doesn't block; two do", async () => {
  const { slopCheck } = await import("./content.mjs");
  assert.deepEqual([slopCheck({ caption: "Standards, not a personality." }).blocking, slopCheck({ caption: "Standards, not a personality." }).rhythm.length], [false, 1]);
  assert.equal(slopCheck({ caption: "Standards, not a personality.\nSmall sample. Not a rule." }).blocking, true);
  assert.equal(slopCheck({ caption: "Claude just shipped Sheets.\nFIG. 1\n@yourhandle\n01 / 07\nComment SHEETS for the template." }).blocking, false);
});

test("The owner's feedback is kept with the card's title and look", async () => {
  const card = await store.create({ brand: "personal", title: "Approval slip", look: "red stamp", caption: "x" });
  await store.addFeedback({ id: card.id, kind: "killed", reason: "reads like AI" });
  await store.addFeedback({ kind: "said", note: "more live news with real logos" });
  const rows = await store.feedback();
  assert.deepEqual(rows.map((r) => [r.kind, r.title ?? null, r.look ?? null, r.reason ?? r.note]), [["killed", "Approval slip", "red stamp", "reads like AI"], ["said", null, null, "more live news with real logos"]]);
});

test("stale sweep: news goes in days, other ideas in two weeks, a card's own date wins, approved posts stay", async () => {
  const day = 86_400_000;
  let t = Date.parse("2026-11-01T12:00:00Z");
  const s = contentStore(await fs.mkdtemp(path.join(os.tmpdir(), "herald-stale-")), { now: () => t });
  const news = await s.create({ brand: "personal", title: "news", theme: "news" });
  const idea = await s.create({ brand: "personal", title: "evergreen", theme: "lesson" });
  const dated = await s.create({ brand: "personal", title: "deadline", theme: "news", expiresAt: "2026-11-20" });
  const made = await s.create({ brand: "personal", title: "made" });
  await s.setStage(made.id, "production");

  t += 5 * day;
  assert.deepEqual((await s.sweepStale()).map((c) => c.title), ["news"]);
  assert.equal((await s.get(news.id))?.stale, "news from 5 days ago");
  t += 10 * day;
  assert.deepEqual((await s.sweepStale()).map((c) => c.title), ["evergreen"]);
  t += 10 * day;
  assert.deepEqual((await s.sweepStale()).map((c) => c.title), ["deadline"]);
  // A made card with no date of its own is waiting on the owner, not going stale.
  assert.equal((await s.get(made.id))?.stage, "production");
  assert.equal((await s.get(idea.id))?.stage, "killed");
  assert.equal((await s.get(dated.id))?.stage, "killed");
  // Logged as Herald's own call, so it never reads as the owner's taste.
  assert.ok((await s.feedback(60)).every((r) => r.via === "Herald, not the owner" && /^Stale: /.test(r.reason ?? "")));
});
