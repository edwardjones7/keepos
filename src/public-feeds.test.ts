import assert from "node:assert/strict";
import test from "node:test";
import { parseTikTok, parseYouTube, tiktokTime } from "./public-feeds.ts";
import { dropsOf, type Post } from "./posts.mjs";

test("TikTok's embed page gives followers and views, and the id gives the date", () => {
  const state = { source: { data: { "/embed/@a": { userInfo: { followerCount: 1419 }, videoList: [{ id: "7444278797668454546", desc: "hi", playCount: 23700, coverUrl: "https://c" }, { id: "7444278799119748396", desc: "mine", playCount: 1, privateItem: true }] } } } };
  const feed = parseTikTok(`<script id="__FRONTITY_CONNECT_STATE__" type="application/json">${JSON.stringify(state)}</script>`, "a");
  assert.equal(feed.followers, 1419);
  assert.equal(feed.videos.length, 1);
  assert.equal(feed.videos[0]!.views, 23700);
  assert.equal(new Date(tiktokTime("7444278797668454546")).toISOString().slice(0, 10), "2024-12-03");
  assert.throws(() => parseTikTok("<html>verify</html>", "a"), /changed/);
});

test("YouTube's feed gives each video's views", () => {
  const xml = `<feed><title>owner</title><entry><yt:videoId>abc-1</yt:videoId><title>a &amp; b</title><link rel="alternate" href="https://www.youtube.com/shorts/abc-1"/><published>2026-10-05T22:48:29+00:00</published><media:thumbnail url="https://t"/><media:statistics views="121"/></entry></feed>`;
  assert.deepEqual(parseYouTube(xml), [{ id: "abc-1", at: Date.parse("2026-10-05T22:48:29Z"), views: 121, caption: "a & b", permalink: "https://www.youtube.com/shorts/abc-1", thumb: "https://t" }]);
});

test("the same idea on several platforms is one drop, and Herald's link beats the words", () => {
  const p = (key: string, at: number, caption: string): Post => ({ key, platform: key.split(":")[0] as Post["platform"], kind: "reel", at, caption, seenAt: at });
  const H = 3600_000;
  const posts = [p("ig:1", 0, "a short demo 🌸\n\n#ascii"), p("tt:2", H, "a short demo #fyp"), p("yt:3", 2 * H, "a demo clip"), p("ig:4", 3 * H, "something else entirely here"), p("tt:5", 900 * H, "a short demo")];
  const plain = dropsOf(posts, new Map());
  assert.deepEqual(plain.get("ig:1")!.sort(), ["ig:1", "tt:2"]);
  assert.equal(plain.get("tt:5")!.length, 1);
  const linked = dropsOf(posts, new Map([["yt:3", { key: "yt:3", sameAs: "ig:1" }]]));
  assert.deepEqual(linked.get("tt:2")!.sort(), ["ig:1", "tt:2", "yt:3"]);
});
