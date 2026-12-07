import assert from "node:assert/strict";
import test from "node:test";
import { DAY, HOUR, followsDuring, isBreakout, isSecondWind, snapEvery, standing, usualAt, valueAt, type Post, type Snap } from "./posts.mjs";

const post = (key: string, at: number, kind: Post["kind"] = "reel"): Post => ({ key, platform: "ig", kind, at, caption: "", seenAt: at });
const snap = (key: string, age: number, views: number): Snap => ({ key, at: 0, age, n: { views } });

test("a value between two readings is interpolated, and a late first reading says nothing about early life", () => {
  assert.equal(valueAt([snap("a", HOUR, 100), snap("a", 3 * HOUR, 300)], 2 * HOUR), 200);
  assert.equal(valueAt([snap("a", HOUR, 100)], HOUR / 2), 50);
  assert.equal(valueAt([snap("a", 20 * DAY, 900)], 3 * HOUR), undefined);
  assert.equal(valueAt([snap("a", HOUR, 100)], 5 * HOUR), undefined);
});

test("usual compares the same age when there are enough curves, else where settled posts ended", () => {
  const me = post("ig:me", 100 * DAY);
  const peers = [1, 2, 3, 4].map((i) => post(`ig:${i}`, i * DAY));
  const curves = (k: string) => [snap(k, HOUR, 10), snap(k, 2 * HOUR, 20)];
  assert.deepEqual(usualAt(me, [me, ...peers], curves, HOUR), { usual: 10, n: 4, basis: "age" });
  const settled = (k: string) => [snap(k, 20 * DAY, 500)];
  assert.deepEqual(usualAt(me, [me, ...peers], settled, HOUR), { usual: 500, n: 4, basis: "final" });
  assert.equal(usualAt(me, [me, ...peers.slice(0, 3)], settled, HOUR), undefined);
});

test("a later post is never part of what was usual before it", () => {
  const me = post("ig:me", 0);
  const later = [1, 2, 3, 4].map((i) => post(`ig:${i}`, i * DAY));
  assert.equal(usualAt(me, [me, ...later], (k) => [snap(k, HOUR, 10)], HOUR), undefined);
});

test("a breakout needs the multiple, a real audience and a live post", () => {
  const p = post("ig:a", 0);
  const s = { value: 900, age: 3 * HOUR, usual: 300, n: 5, basis: "age" as const, mult: 3 };
  assert.ok(isBreakout(p, s));
  assert.ok(!isBreakout(p, { ...s, mult: 1.6 }));
  assert.ok(isBreakout(p, { ...s, mult: 1.6, basis: "final" }));
  assert.ok(!isBreakout(p, { ...s, value: 40 }));
  assert.ok(!isBreakout(p, { ...s, age: 5 * DAY }));
  assert.ok(!isBreakout(p, { value: 900, age: 3 * HOUR }));
});

test("a second wind is a day far above the week's pace", () => {
  const p = post("ig:a", 0);
  const flat = Array.from({ length: 12 }, (_, i) => snap("ig:a", (i + 3) * DAY, 1000 + i * 10));
  assert.ok(!isSecondWind(p, flat));
  assert.ok(isSecondWind(p, [...flat, snap("ig:a", 15 * DAY, 1600)]));
});

test("follows during a post need a follower count from just before it", () => {
  const p = post("ig:a", 10 * HOUR);
  const row = (at: number, followers: number) => ({ at, platform: "ig" as const, followers });
  assert.equal(followsDuring(p, [row(9 * HOUR, 100), row(20 * HOUR, 112), row(90 * HOUR, 200)]), 12);
  assert.equal(followsDuring(p, [row(1 * HOUR, 100), row(20 * HOUR, 112)]), undefined);
});

test("measuring slows with age, and a post with no peers has no multiple", () => {
  assert.ok(snapEvery(HOUR) < snapEvery(2 * DAY) && snapEvery(200 * DAY) === Infinity);
  const me = post("ig:me", 100 * DAY);
  assert.deepEqual(standing(me, [me], () => [snap("ig:me", HOUR, 50)]), { value: 50, age: HOUR });
});
