import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Instagram, isVideoUrl } from "./instagram.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Call {
  method: string;
  path: string;
  params: Record<string, string>;
}

/** A fake Graph API: records every call, hands out container ids, and reports each container's status in turn. */
function fakeGraph(statuses: Record<string, string[]> = {}) {
  const calls: Call[] = [];
  let next = 1;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const params = Object.fromEntries(method === "GET" ? url.searchParams : new URLSearchParams(String(init?.body)));
    delete params.access_token;
    calls.push({ method, path: url.pathname, params });
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (method === "POST" && url.pathname.endsWith("/media")) return reply({ id: `c${next++}` });
    if (method === "POST" && url.pathname.endsWith("/media_publish")) return reply({ id: "m1" });
    if (params.fields?.startsWith("status_code")) {
      const id = url.pathname.slice(1);
      return reply({ status_code: statuses[id]?.shift() ?? "FINISHED" });
    }
    return reply({ permalink: "https://instagram.com/p/x" });
  }) as typeof fetch;
  return calls;
}

const created = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.path.endsWith("/media")).map((c) => c.params);

test("videos are told apart from images by their file extension", () => {
  assert.equal(isVideoUrl("https://x.public.blob.vercel-storage.com/herald/ab12cd/02-Xy9.mp4"), true);
  assert.equal(isVideoUrl("https://x.public.blob.vercel-storage.com/herald/ab12cd/01-Xy9.jpg"), false);
  assert.equal(isVideoUrl("https://x.test/a.mp4.jpg?v=1"), false);
});

test("a mixed carousel posts video children as VIDEO with video_url", async () => {
  const calls = fakeGraph();
  const ig = new Instagram("tok", "42", async () => {});
  const out = await ig.publish(["https://x.test/01.jpg", "https://x.test/02.mp4", "https://x.test/03.jpg"], "hello");
  assert.equal(out.mediaId, "m1");
  assert.deepEqual(created(calls), [
    { image_url: "https://x.test/01.jpg", is_carousel_item: "true" },
    { media_type: "VIDEO", video_url: "https://x.test/02.mp4", is_carousel_item: "true" },
    { image_url: "https://x.test/03.jpg", is_carousel_item: "true" },
    { media_type: "CAROUSEL", children: "c1,c2,c3", caption: "hello" },
  ]);
  const publish = calls.find((c) => c.path.endsWith("/media_publish"));
  assert.deepEqual(publish?.params, { creation_id: "c4" });
});

test("a single video goes out as a Reel", async () => {
  const calls = fakeGraph();
  await new Instagram("tok", "42", async () => {}).publish(["https://x.test/01.mp4"], "hi");
  assert.deepEqual(created(calls), [{ media_type: "REELS", video_url: "https://x.test/01.mp4", share_to_feed: "true", caption: "hi" }]);
});

test("a single image is still a plain image post", async () => {
  const calls = fakeGraph();
  await new Instagram("tok", "42", async () => {}).publish(["https://x.test/01.jpg"], "hi");
  assert.deepEqual(created(calls), [{ image_url: "https://x.test/01.jpg", caption: "hi" }]);
});

test("video gets minutes to process where an image gets seconds", async () => {
  // Twelve checks in progress would be far past an image's patience, but well inside a video's.
  const slow = Array(12).fill("IN_PROGRESS");
  fakeGraph({ c1: [...slow] });
  const waits: number[] = [];
  await new Instagram("tok", "42", async (ms) => void waits.push(ms)).publish(["https://x.test/01.mp4"], "hi");
  assert.equal(waits.length, 12);
  assert.ok(waits.reduce((a, b) => a + b, 0) >= 120_000);

  fakeGraph({ c1: [...slow] });
  await assert.rejects(new Instagram("tok", "42", async () => {}).publish(["https://x.test/01.jpg"], "hi"), /too long to process the image/);
});

test("a video Instagram can't process fails with its reason", async () => {
  fakeGraph({ c2: ["ERROR"] });
  const ig = new Instagram("tok", "42", async () => {});
  await assert.rejects(ig.publish(["https://x.test/01.jpg", "https://x.test/02.mp4"], "hi"), /couldn't process the video/);
});
