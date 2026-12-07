import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MAX_OPEN, filmStore, hitsOf, resultChange, resultsDuring, stepId } from "./film.mjs";
import type { Post } from "./posts.mjs";

process.env.VAULT_DIR ||= "test";
const { countSignups } = await import("./results.ts");

const H = 3600_000, now = 1_800_000_000_000;
const post = (key: string, breakoutAt?: number): Post => ({ key, platform: key.split(":")[0] as Post["platform"], kind: "reel", at: now - 10 * H, caption: "rose", seenAt: now, breakoutAt });
const clip = { title: "a", make: "b", opening: "c", payoff: "d", tests: "e", platforms: ["tt" as const], day: "2026-11-27" };

test("one list per drop, with the platforms it's already on ticked off", () => {
  const posts = [post("tt:1", now - H), post("ig:1", now - 2 * H), post("tt:9", now - 100 * H)];
  const drops = new Map([["tt:1", ["tt:1", "ig:1"]], ["ig:1", ["tt:1", "ig:1"]]]);
  const hits = hitsOf(posts, drops, new Map(), now);
  assert.deepEqual(hits.map((h) => h.key), ["ig:1"]);
  assert.deepEqual(hits[0]!.steps.filter((s) => s.platform).map((s) => [s.platform, s.done]), [["tt", true], ["ig", true], ["yt", false], ["x", false]]);
  assert.equal(hits[0]!.waiting, true);
  // Herald files on the other post in the drop, and the owner's ticks and closing hold.
  const steps = [{ id: stepId("pin it"), do: "pin it" }, { id: stepId("shorts"), do: "shorts", platform: "yt" as const }];
  const planned = hitsOf(posts, drops, new Map([["tt:1", { key: "tt:1", at: 1, steps }], ["ig:1", { key: "ig:1", done: { [stepId("pin it")]: 5 } }]]), now)[0]!;
  assert.deepEqual([planned.byHerald, planned.left], [true, 1]);
  assert.equal(hitsOf(posts, drops, new Map([["ig:1", { key: "ig:1", closedAt: 5 }]]), now)[0]!.waiting, false);
});

test("The owner's side of a clip is his own file and wins", async () => {
  const s = filmStore(await fs.mkdtemp(path.join(os.tmpdir(), "film-")));
  const { id } = await s.create(clip);
  await s.setOwner(id, { day: "2026-11-29" });
  await s.update(id, { title: "new", day: "2026-11-28" });
  let f = (await s.get(id))!;
  assert.deepEqual([f.title, f.day, f.status], ["new", "2026-11-29", "open"]);
  await s.setOwner(id, { dropped: "too slow to make" });
  f = (await s.get(id))!;
  assert.deepEqual([f.status, f.droppedBy], ["dropped", "owner"]);
  for (let i = 0; i < MAX_OPEN; i++) await s.create(clip);
  await assert.rejects(s.create(clip), /open already/);
  await assert.rejects(s.get("../x"), /No clip/);
  await s.setHit("tt:1", [{ do: "pin it" }]);
  await s.tick("tt:1", stepId("pin it"), true);
  const plan = (await s.plans()).get("tt:1")!;
  assert.ok(plan.steps && plan.done?.[stepId("pin it")]);
});

test("a change needs a reading near the start of the window", () => {
  const rows = [{ at: now - 50 * H, discord: 100 }, { at: now - 24 * H, discord: 150 }, { at: now, discord: 190 }];
  assert.equal(resultChange(rows, "discord", now - 24 * H, now), 40);
  assert.equal(resultChange(rows, "discord", now - 40 * H, now), undefined);
  assert.equal(resultChange(rows, "stars", now - 24 * H, now), undefined);
  assert.deepEqual(resultsDuring(rows, now - 24 * H), { discord: 40 });
  assert.equal(resultsDuring(rows, now), undefined);
});

test("signups keep counting after old messages age out", () => {
  const guilds = [{ channels: [{ id: "7", name: "product-waitlist" }] }];
  const m = (id: string, bot = true, channel = "7") => ({ id, bot, channel });
  const first = countSignups({ guilds, messages: [m("10"), m("11"), m("12", false), m("13", true, "8")] }, undefined);
  assert.deepEqual(first, { waitlist: 2, waitlistSeen: "11" });
  assert.deepEqual(countSignups({ guilds, messages: [m("11"), m("20")] }, { at: 1, ...first }), { waitlist: 3, waitlistSeen: "20" });
  assert.deepEqual(countSignups({ guilds: [], messages: [] }, undefined), {});
});
