import assert from "node:assert/strict";
import { test } from "node:test";
import type { NeedsYouItem, Sources } from "./today.ts";

// config.ts refuses to load without these, and tests must not need real secrets.
process.env.VAULT_DIR ||= "test";
const { collect, parseWorthKnowing } = await import("./today.ts");

const NOW = Date.parse("2026-11-09T17:00:00Z"); // Monday 12:00 in New York
const item = (text: string, urgent = false): NeedsYouItem => ({ text, urgent }) as NeedsYouItem;
const sources = (over: Partial<Sources> = {}): Sources =>
  ({
    events: async () => [],
    openLoops: async () => [],
    hunter: async () => [item("hunter")],
    kairo: async () => [item("exam today", true)],
    heartbeat: async () => [item("heartbeat")],
    worthKnowing: async () => [],
    portfolio: async () => null,
    ...over,
  }) as Sources;
const boom = async () => {
  throw new Error("down");
};

test("urgent items sort first and nothing is reported missing", async () => {
  const t = await collect(sources());
  assert.equal(t.needsYou?.[0].text, "exam today");
  assert.deepEqual(t.needsYouMissing, []);
});

test("one failed source keeps the others and is named", async () => {
  const t = await collect(sources({ hunter: boom }));
  assert.deepEqual(t.needsYou?.map((n) => n.text), ["exam today", "heartbeat"]);
  assert.deepEqual(t.needsYouMissing, ["Hunter"]);
});

test("an empty list with a failed source can't pass for nothing needing you", async () => {
  const t = await collect(sources({ kairo: async () => [], heartbeat: async () => [], hunter: boom }));
  assert.deepEqual(t.needsYou, []);
  assert.deepEqual(t.needsYouMissing, ["Hunter"]);
});

test("needsYou is null only when every source failed", async () => {
  const t = await collect(sources({ hunter: boom, kairo: boom, heartbeat: boom }));
  assert.equal(t.needsYou, null);
  assert.equal(t.needsYouMissing.length, 3);
});

test("a failed section nulls only itself", async () => {
  const t = await collect(sources({ events: boom }));
  assert.equal(t.events, null);
  assert.deepEqual(t.openLoops, []);
});

test("a hung source can't hold up the response", async () => {
  const t = await collect(sources({ events: () => new Promise(() => {}) }), 20);
  assert.equal(t.events, null);
  assert.equal(t.needsYou?.length, 3);
});

test("worth knowing keeps fresh items, newest first, and drops the rest", () => {
  const md = [
    "- 2026-11-09 08:00 · Older today · https://a.example/1",
    "- 2026-11-09 11:00 · Newest · https://a.example/2",
    "- 2026-11-07 08:00 · Two days old · https://a.example/3",
    "not an item",
  ].join("\n");
  assert.deepEqual(parseWorthKnowing(md, NOW).map((i) => i.text), ["Newest", "Older today"]);
});

test("worth knowing never passes a non-web link", () => {
  const [i] = parseWorthKnowing("- 2026-11-09 11:00 · Headline · javascript:alert(1)", NOW);
  assert.equal(i.text, "Headline");
  assert.equal(i.url, undefined);
});

test("worth knowing shows at most four items", () => {
  const md = [1, 2, 3, 4, 5, 6].map((n) => `- 2026-11-09 0${n}:00 · Item ${n}`).join("\n");
  assert.equal(parseWorthKnowing(md, NOW).length, 4);
});
