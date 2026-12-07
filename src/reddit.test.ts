import assert from "node:assert/strict";
import { test } from "node:test";
import { checkReply, discloses, mentionsProduct, termsIn, threadFromPost, type RedditReply } from "./reddit.mjs";

const HOUR = 3600_000;
const now = Date.parse("2026-11-22T18:00:00Z");
const base = { threadId: "abc123", sub: "chess", threadAt: now - 3 * HOUR };
const posted = (over: Partial<RedditReply>): RedditReply => ({
  id: Math.random().toString(16).slice(2, 10), at: now - 2 * 24 * HOUR, status: "posted", by: "Virgil", threadId: "zzz999", sub: "chess",
  title: "t", url: "u", threadAt: now - 3 * 24 * HOUR, text: "x", why: "", mentions: false, postedAt: now - 2 * 24 * HOUR, ...over,
});
const opts = { now, cap: 5, url: "https://product-app.dev" };

test("a plain helpful reply passes", () => {
  assert.deepEqual(checkReply({ ...base, text: "Play fewer hands from early position and 3-bet your strong ones." }, [], opts), []);
});

test("naming the product needs saying it's ours", () => {
  assert.ok(checkReply({ ...base, text: "Try the product, it has drills for this." }, [], opts).some((p) => /without saying it's ours/.test(p)));
  assert.deepEqual(checkReply({ ...base, text: "I built a free trainer called the product that drills exactly this spot." }, [], opts), []);
  assert.deepEqual(checkReply({ ...base, text: "Full disclosure, the product is our app, but the bot ladder helps here." }, [], opts), []);
});

test("links other than the product's are refused", () => {
  assert.ok(checkReply({ ...base, text: "See https://example.com/guide" }, [], opts).some((p) => /No links except/.test(p)));
  assert.deepEqual(checkReply({ ...base, text: "I made the product for this: https://product-app.dev" }, [], opts), []);
  assert.ok(checkReply({ ...base, text: "Practice here https://product-app.dev" }, [], opts).some((p) => /without saying it's ours/.test(p)));
});

test("old threads, repeat threads and the daily cap", () => {
  assert.ok(checkReply({ ...base, threadAt: now - 60 * HOUR, text: "ok" }, [], opts).some((p) => /hours old/.test(p)));
  assert.ok(checkReply({ ...base, text: "ok" }, [posted({ threadId: "abc123" })], opts).some((p) => /One per thread/.test(p)));
  const today = Array.from({ length: 5 }, () => posted({ at: now - HOUR }));
  assert.ok(checkReply({ ...base, text: "ok" }, today, opts).some((p) => /cap/.test(p)));
});

test("mentions are rationed per sub, overall, and banned where the sub says so", () => {
  const text = "I built the product for exactly this.";
  assert.ok(checkReply({ ...base, text }, [posted({ mentions: true })], opts).some((p) => /this week/.test(p)));
  assert.deepEqual(checkReply({ ...base, text }, [posted({ mentions: true, sub: "checkers" })], opts), []);
  const three = [1, 2, 3].map((i) => posted({ mentions: true, sub: `s${i}`, postedAt: now - (8 + i) * 24 * HOUR }));
  assert.ok(checkReply({ ...base, text }, three, opts).some((p) => /last ten/.test(p)));
  assert.ok(checkReply({ ...base, text }, [], { ...opts, sub: { promo: "no", note: "", at: 0 } }).some((p) => /don't allow self-promotion/.test(p)));
  // Turned-down replies don't count against him.
  assert.deepEqual(checkReply({ ...base, text }, [posted({ mentions: true, status: "dropped" })], opts), []);
});

test("matching and mention helpers", () => {
  assert.deepEqual(termsIn("Any good chess app to practice heads up?", ["chess app", "heads up", "leak"]), ["chess app", "heads up"]);
  assert.deepEqual(termsIn("feeling bleak", ["leak"]), []);
  assert.ok(mentionsProduct("check out the product"));
  assert.ok(!mentionsProduct("products and productive things"));
  assert.ok(discloses("we made a trainer"));
  assert.ok(!discloses("The product is great"));
});

test("threadFromPost keeps fresh, open, SFW posts only", () => {
  const p = { id: "abc123", subreddit: "Chess", title: "How to plug leaks?", selftext: "help", author: "x", permalink: "/r/Chess/comments/abc123/x/", created_utc: (now - HOUR) / 1000, num_comments: 2, score: 3 };
  assert.equal(threadFromPost(p, now)?.sub, "chess");
  assert.equal(threadFromPost({ ...p, over_18: true }, now), undefined);
  assert.equal(threadFromPost({ ...p, locked: true }, now), undefined);
  assert.equal(threadFromPost({ ...p, created_utc: (now - 72 * HOUR) / 1000 }, now), undefined);
});
