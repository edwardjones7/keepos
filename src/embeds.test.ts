import assert from "node:assert/strict";
import { test } from "node:test";

// config.ts refuses to load without these, and tests must not need real secrets.
process.env.VAULT_DIR ||= "test";
delete process.env.WEB_HOST;
const { embedsAsLinks, EMBED_NOTE } = await import("./embeds.ts");

test("Telegram gets a mention of the panel, never the raw token", async () => {
  const out = await embedsAsLinks("Two are waiting on you.\n\n{{ui:jobs}}\n\nAcme first.");
  assert.equal(out, "Two are waiting on you.\n\n(Job tracker is on the dashboard)\n\nAcme first.");
});

test("only a token on its own line counts, and text without one is untouched", async () => {
  const inline = "Say {{ui:jobs}} to see it";
  assert.equal(await embedsAsLinks(inline), inline);
  assert.equal(await embedsAsLinks("plain"), "plain");
});

test("Rook is told every panel there is", () => {
  for (const k of ["jobs", "leads", "portfolio", "content", "school"]) assert.match(EMBED_NOTE, new RegExp(`\\{\\{ui:${k}\\}\\}`));
});

test("one post's token becomes a mention of that post, not the board", async () => {
  assert.equal(await embedsAsLinks("Shortened the hook.\n\n{{ui:content:a1b2c3}}"), "Shortened the hook.\n\n(That post is on the dashboard)");
});

test("Rook is told to show one post, not the board, after changing it", () => {
  assert.match(EMBED_NOTE, /\{\{ui:content:<card id>\}\}/);
});
