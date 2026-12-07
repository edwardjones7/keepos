import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const data = await fs.mkdtemp(path.join(os.tmpdir(), "rook-desk-"));
Object.assign(process.env, { VAULT_DIR: data, DATA_DIR: data, TELEGRAM_OWNER_ID: "1", DISCORD_BOT_TOKEN: "test" });
const now = Date.now();
const msg = (id: string, text: string, channel = "10") => ({ id, guild: "1", channel, at: now - 1000, author: "99", name: "SECRETNAME", text });
await fs.writeFile(path.join(data, "discord.json"), JSON.stringify({
  guilds: [{ id: "1", name: "G", owner: "5", channels: [{ id: "10", name: "💬｜chat", open: true }, { id: "11", name: "SECRETTHREAD", parent: "10" }] }],
  cursors: {}, members: [], asks: [], messages: [msg("1001", "SECRETWORDS hire you"), msg("1002", "hi", "11"), { ...msg("1003", "MYPOST"), author: "5" }, { ...msg("1004", "MYTHREADPOST", "11"), author: "5" }],
}));
const { decideDesk, deskCards, deskWaiting } = await import("./discord-desk.ts");
const { relevant } = await import("./discord.ts");
const { discordCounts, findChannel } = await import("./discord-counts.mjs");

function rook(name: string, args: object) {
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n";
  return JSON.parse(execFileSync(process.execPath, [path.join(import.meta.dirname, "rook-mcp.mjs")], { input, env: { ...process.env, ROOK_DATA_DIR: data, ROOK_DISCORD_WAIT_MS: "1" } }).toString().split("\n")[0]!).result;
}
let posts: any[] = [], refuse = false;
globalThis.fetch = (async (url: string, o: any) => {
  posts.push({ url: String(url), body: JSON.parse(o.body) });
  return refuse ? new Response(JSON.stringify({ message: "Missing Permissions" }), { status: 403 }) : new Response("{}", { status: 200 });
}) as typeof fetch;

test("Rook gets numbers and his own posts, never members' words, names or thread titles", () => {
  const out = discordCounts(data);
  assert.match(out, /Last 7 days: 2 people talked/);
  assert.match(out, /All channels: #💬｜chat$/m);
  assert.doesNotMatch(out, /SECRET/);
  assert.match(out, /MYPOST/);
  assert.doesNotMatch(discordCounts(data, "chat"), /SECRET/);
  assert.equal(findChannel(data, "#chat").id, "10");
  assert.throws(() => findChannel(data, "SECRETTHREAD"), /No channel matches/);
});

test("a post waits for the owner, sends once, and pings nobody", async () => {
  assert.equal(rook("discord_post", { channel: "nope", text: "x" }).isError, true);
  assert.ok(!rook("discord_post", { channel: "chat", text: "hello @everyone" }).isError);
  assert.equal(await deskWaiting(), 1);
  assert.equal(posts.length, 0);
  const [c] = await deskCards();
  refuse = true;
  assert.equal((await decideDesk(c!.id, "send")).ok, false);
  assert.equal(await deskWaiting(), 1);
  refuse = false;
  posts = [];
  const both = await Promise.all([decideDesk(c!.id, "send", "edited"), decideDesk(c!.id, "send")]);
  assert.deepEqual(both.map((r) => r.ok), [true, false]);
  assert.equal((await decideDesk(c!.id, "send")).ok, false);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.content, "edited");
  assert.deepEqual(posts[0].body.allowed_mentions.parse, []);
});

test("a question becomes a card that can be closed but never sent", async () => {
  assert.ok(!rook("ask_discord", { question: "what's the lead?" }).isError);
  const c = (await deskCards()).find((x) => x.kind === "ask")!;
  assert.equal((await decideDesk(c.id, "send")).ok, false);
  assert.equal((await decideDesk(c.id, "drop")).ok, true);
  assert.equal((await deskCards()).length, 0);
});

test("asking for everything marks the card for a whole-server read", async () => {
  assert.ok(!rook("ask_discord", { question: "how do I grow it?", everything: true }).isError);
  const c = (await deskCards()).find((x) => x.kind === "ask")!;
  assert.equal(c.wide, true);
  await decideDesk(c.id, "drop");
});

test("an old message about the question is read along with the newest", () => {
  const list = Array.from({ length: 2000 }, (_, i) => ({ ...msg(String(9000 - i), i === 1900 ? "my webhook broke" : "x".repeat(200)), at: now - i }));
  const got = relevant(list, "Who had a webhook problem?");
  assert.ok(got.some((m) => m.text.includes("webhook")));
  assert.ok(!relevant(list, "How is it going?").some((m) => m.text.includes("webhook")));
  assert.ok(got.length < 400 && got[0]!.at >= got.at(-1)!.at);
});
