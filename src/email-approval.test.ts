import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// A fake Gmail MCP server that records what it was asked to send, so nothing real goes out.
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rook-email-"));
const data = path.join(dir, "data"), vault = path.join(dir, "vault"), sentLog = path.join(dir, "sent.jsonl");
await fs.mkdir(vault, { recursive: true });
await fs.mkdir(data, { recursive: true });
const fake = path.join(dir, "fake-gmail.mjs");
await fs.writeFile(fake, `import fs from "node:fs";
import readline from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  if (m.method === "tools/call") { fs.appendFileSync(${JSON.stringify(sentLog)}, JSON.stringify(m.params) + "\\n"); out({ id: m.id, result: { content: [{ type: "text", text: "Email sent successfully with ID: abc" }] } }); }
});`);
const mcp = path.join(dir, "mcp.json");
await fs.writeFile(mcp, JSON.stringify({ mcpServers: { gmail: { command: process.execPath, args: [fake] } } }));
Object.assign(process.env, { VAULT_DIR: vault, DATA_DIR: data, MCP_CONFIG: mcp, TELEGRAM_BOT_TOKEN: "test", TELEGRAM_OWNER_ID: "1" });
const { decide, startEmailApprovals, waitingEmails } = await import("./email-approval.ts");

/** Calls request_email_send on the real rook-mcp server, the way Rook would. */
function request(args: object) {
  const msg = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_email_send", arguments: args } });
  const out = execFileSync(process.execPath, [path.join(import.meta.dirname, "rook-mcp.mjs")], { input: msg + "\n", env: { ...process.env, ROOK_DATA_DIR: data } }).toString();
  return JSON.parse(out.split("\n")[0]).result;
}
const sent = async () => (await fs.readFile(sentLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));

function fakeBot() {
  const messages: { text: string; markup: any }[] = [];
  const edits: string[] = [];
  const bot: any = {
    handler: undefined as any,
    pattern: undefined as any,
    callbackQuery(re: RegExp, h: any) { this.pattern = re; this.handler = h; },
    api: {
      sendMessage: async (_: number, text: string, o: any) => { messages.push({ text, markup: o.reply_markup }); return { message_id: messages.length }; },
      editMessageText: async (_: number, __: number, text: string) => { edits.push(text); },
    },
  };
  /** A tap on one of the message's buttons. */
  const tap = async (data: string) => {
    await bot.handler({ match: bot.pattern.exec(data), answerCallbackQuery: async () => {}, reply: async () => {} });
    return edits;
  };
  return { bot, messages, edits, tap };
}

test("request_email_send refuses bad input and never the data folder", () => {
  assert.equal(request({ to: ["not an address"], subject: "s", body: "b" }).isError, true);
  assert.equal(request({ to: ["a@b.co"], subject: "", body: "b" }).isError, true);
  return fs.writeFile(path.join(data, "positions.csv"), "acct").then(() => {
    assert.equal(request({ to: ["a@b.co"], subject: "s", body: "b", attachments: [path.join(data, "positions.csv")] }).isError, true);
  });
});

test("nothing is sent until the owner taps Send, and a double tap sends once", async () => {
  await fs.writeFile(path.join(vault, "Resume.pdf"), "%PDF-1.7");
  const r = request({ to: ["recruiter@acme.com"], cc: "boss@acme.com", subject: "Following up", body: "Hi,\n\nAttached.", attachments: ["Resume.pdf"] });
  assert.ok(!r.isError, r.content?.[0]?.text);
  assert.match(r.content[0].text, /Not sent yet/);

  const { bot, messages, tap } = fakeBot();
  const tick = startEmailApprovals(bot);
  await tick();
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /To: recruiter@acme\.com\nCc: boss@acme\.com\nSubject: Following up\nAttached: Resume\.pdf/);
  assert.equal((await sent()).length, 0, "nothing goes out just for asking");
  await tick();
  assert.equal(messages.length, 1, "asked once, not on every check");

  const [send] = messages[0].markup.inline_keyboard[0];
  const edits = await tap(send.callback_data);
  assert.match(edits.at(-1)!, /Sent\.$/);
  const calls = await sent();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "send_email");
  assert.deepEqual(calls[0].arguments.to, ["recruiter@acme.com"]);
  assert.deepEqual(calls[0].arguments.attachments, [await fs.realpath(path.join(vault, "Resume.pdf"))]);

  await tap(send.callback_data);
  assert.equal((await sent()).length, 1, "a second tap doesn't send again");
});

test("answering on the dashboard sends once and updates the Telegram message", async () => {
  const before = (await sent()).length;
  request({ to: ["client@acme.com"], subject: "Proposal", body: "Here it is." });
  const { bot, messages, edits, tap } = fakeBot();
  await startEmailApprovals(bot)();
  const waiting = await waitingEmails();
  const mine = waiting.find((e) => e.subject === "Proposal")!;
  assert.deepEqual([mine.to, mine.body, mine.attachments], [["client@acme.com"], "Here it is.", []]);

  const [r1, r2] = await Promise.all([decide(mine.id, "send", "dashboard"), decide(mine.id, "send", "dashboard")]);
  assert.deepEqual([r1.ok, r2.ok].sort(), [false, true], "two answers at once send once");
  assert.equal((await sent()).length, before + 1);
  assert.match(edits.at(-1)!, /Sent \(from the dashboard\)\.$/);
  assert.ok(!(await waitingEmails()).some((e) => e.id === mine.id), "no longer waiting");

  await tap(messages[0].markup.inline_keyboard[0][0].callback_data);
  assert.equal((await sent()).length, before + 1, "a late tap in Telegram doesn't send again");
});

test("Don't send sends nothing", async () => {
  const before = (await sent()).length;
  request({ to: ["x@y.co"], subject: "Nope", body: "b" });
  const { bot, messages, tap } = fakeBot();
  await startEmailApprovals(bot)();
  const [, drop] = messages[0].markup.inline_keyboard[0];
  const edits = await tap(drop.callback_data);
  assert.match(edits.at(-1)!, /Not sent\.$/);
  assert.equal((await sent()).length, before);
});
