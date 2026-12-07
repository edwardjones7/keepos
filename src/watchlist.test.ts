import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { describeWatchlist, keywordOffer, parseWatchlist, shapePost, watchlistPosts } from "./watchlist.mjs";

const post = (handle: string, likes: number, comments: number, extra: Record<string, unknown> = {}) => ({
  ownerUsername: handle, likesCount: likes, commentsCount: comments, type: "Image", timestamp: "2026-11-01T12:00:00.000Z", shortCode: `${handle}${likes}`, caption: `Hook for ${likes}\nmore`, ...extra,
});

test("reads handles from the watchlist note", () => {
  assert.deepEqual(parseWatchlist("# Watchlist\n\nAccounts Scout tracks.\n\n- creator_one\n- @CreatorTwo\n- not a handle line here\n"), ["creator_one", "creatortwo"]);
});

test("spots a comment-keyword offer", () => {
  assert.equal(keywordOffer("Grok trading desks.\n\nComment DESK and I'll send you the setup guide"), "DESK");
  assert.equal(keywordOffer('Comment "AGENT" below'), "AGENT");
  assert.equal(keywordOffer("Comment “Founder” and I’ll send you access"), "FOUNDER");
  assert.equal(keywordOffer("Leave a comment if you agree"), undefined);
});

test("shapes reels, carousels with video, and hidden likes", () => {
  const reel = shapePost({ ownerUsername: "A", type: "Video", productType: "clips", videoPlayCount: 360000, likesCount: -1, commentsCount: 10, caption: "Claude just got its biggest update" });
  assert.deepEqual([reel.handle, reel.format, reel.views, reel.likes, reel.engagement], ["a", "reel", 360000, 0, 30]);
  const carousel = shapePost({ ownerUsername: "b", type: "Sidecar", childPosts: [{ type: "Image" }, { type: "Video" }, { type: "Image" }], likesCount: 5, commentsCount: 1 });
  assert.deepEqual([carousel.format, carousel.slides, carousel.videoSlides], ["carousel", 3, 1]);
});

test("ranks each post against its own account, and caches for a day", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "watch-"));
  let calls = 0;
  const fetchPosts = async () => {
    calls++;
    // big: usual ~1000, one post at 1200. small: usual ~20, one breakout at 200.
    return [post("big", 1000, 0), post("big", 900, 0), post("big", 1200, 0), post("small", 20, 0), post("small", 18, 0), post("small", 200, 0), post("collaborator", 5000, 0), { error: "private" }];
  };
  const r = await watchlistPosts(dir, ["Small", "big", "gone"], { fetchPosts, now: 1_000 });
  assert.equal(r.ranked[0].handle, "small");
  assert.equal(r.ranked[0].lift, 10);
  assert.deepEqual(r.missing, ["gone"]);
  assert.ok(!r.ranked.some((p) => p.handle === "collaborator"), "a collab partner's post doesn't count");
  assert.match(describeWatchlist(r), /10x @small[\s\S]*Hook: "Hook for 200"/);
  const again = await watchlistPosts(dir, ["big", "small", "gone"], { fetchPosts, now: 1_000 + 3600_000 });
  assert.equal(again.cached, true);
  assert.equal(calls, 1, "a second call within a day doesn't spend credit");
  await watchlistPosts(dir, ["big", "small", "gone"], { fetchPosts, now: 1_000 + 25 * 3600_000 });
  assert.equal(calls, 2);
});
