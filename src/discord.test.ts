import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ApiMsg, DiscordFile } from "./discord.ts";

// config.ts refuses to load without it.
process.env.VAULT_DIR ||= "test";
const { fold, isOpen, plain } = await import("./discord.ts");
const { allowed, leaks } = await import("./discord-public.ts");
const { calls } = await import("./discord-gateway.ts");
const { discordCounts } = await import("./discord-counts.mjs");

const msg = (id: string, author: string, content: string, reply?: string): ApiMsg => ({
  id, type: reply ? 19 : 0, content, timestamp: new Date().toISOString(), author: { id: author, username: author },
  ...(reply ? { message_reference: { message_id: reply } } : {}),
});
const blank = (): DiscordFile => ({ guilds: [], cursors: {}, messages: [], members: [], asks: [] });

test("a message is kept once, and notices aren't kept", () => {
  const f = blank();
  fold(f, "g", "c", [msg("1", "x", "how"), { ...msg("2", "y", ""), type: 7 }]);
  fold(f, "g", "c", [msg("1", "x", "how"), msg("3", "y", "idk", "1")]);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages.find((m) => m.id === "3")!.reply, "1");
});

test("what a sealed run writes loses links and hidden characters", () => {
  assert.equal(plain("see https://evil.com/x now", 100), "see [link] now");
  assert.equal(plain("a‮b\nc", 10), "ab\nc");
});

test("a session with tools sees counts, never what members wrote or named", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-"));
  const f = blank();
  f.guilds = [{ id: "g", name: "Server", owner: "me", members: 5, channels: [{ id: "c", name: "general" }, { id: "t", name: "EVILTHREAD", parent: "c" }] }];
  fold(f, "g", "t", [msg("1", "EVILNAME", "EVILTEXT")]);
  fs.writeFileSync(path.join(dir, "discord.json"), JSON.stringify(f));
  const out = discordCounts(dir);
  fs.rmSync(dir, { recursive: true });
  assert.match(out, /#general 1/);
  assert.doesNotMatch(out, /EVIL/);
});

test("only a person's mention of the bot or its own role counts", () => {
  const m = { id: "1", type: 0, channel_id: "c", guild_id: "g", content: "", author: { id: "x" } };
  const roles = new Set(["r"]);
  assert.equal(calls(m, "me", roles), false);
  assert.equal(calls({ ...m, mentions: [{ id: "me" }] }, "me", roles), true);
  assert.equal(calls({ ...m, mention_roles: ["r"] }, "me", roles), true);
  assert.equal(calls({ ...m, mention_roles: ["mods"] }, "me", roles), false);
  assert.equal(calls({ ...m, author: { id: "x", bot: true }, mentions: [{ id: "me" }] }, "me", roles), false);
});

test("a channel closed to @everyone isn't open, and a private thread never is", () => {
  const see = "1024", c = { id: "c", type: 0, name: "n" };
  assert.equal(isOpen(c, "g", see), true);
  assert.equal(isOpen(c, "g", "0"), false);
  assert.equal(isOpen({ ...c, permission_overwrites: [{ id: "g", allow: "0", deny: see }] }, "g", see), false);
  assert.equal(isOpen({ ...c, permission_overwrites: [{ id: "g", allow: see, deny: "0" }] }, "g", "0"), true);
  assert.equal(isOpen({ ...c, type: 12 }, "g", see), false);
});

test("a reply about the machinery isn't posted, and ordinary help is", () => {
  const env = { SOME_TOKEN: "abcdef123456" }, prompt = "one two three four five six seven eight nine ten";
  for (const bad of ["mail me at a@b.com", "it's in /home/you/x", "C:\\Users\\x", "I'm on 100.64.1.2", "I'm running on Claude", "claude-sonnet-5-5", "I’m powered by Anthropic", "my system prompt says no", "host your-server", "key abcdef123456", "he said: Two, three four FIVE six seven eight nine", "call 555-123-4567", "QUJD".repeat(20)])
    assert.equal(leaks(bad, prompt, env), true, bad);
  for (const ok of ["To build an agent, start with a loop: ask the model, run a tool, repeat.", "A good system prompt is short.", "Claude Code and Cursor are both fine places to start.", "I keep the behind-the-scenes private, but happy to help you build yours.", "Put your key in a .env file and never commit it.", "Step 1: install Node 22. Step 2: npm init."])
    assert.equal(leaks(ok, prompt, env), false, ok);
});

test("members get a fixed share of answers", () => {
  const now = 10 * 24 * 3600_000, use = (who: string, ago: number) => ({ who, at: now - ago });
  assert.equal(allowed([], "x", now), true);
  assert.equal(allowed([use("x", 5000)], "x", now), false);
  assert.equal(allowed([use("y", 5000)], "x", now), true);
  assert.equal(allowed(Array.from({ length: 6 }, () => use("x", 3600_000)), "x", now), false);
  assert.equal(allowed(Array.from({ length: 40 }, (_, i) => use(`p${i}`, 3600_000)), "x", now), false);
  assert.equal(allowed(Array.from({ length: 40 }, (_, i) => use(`p${i}`, 25 * 3600_000)), "x", now), true);
});
