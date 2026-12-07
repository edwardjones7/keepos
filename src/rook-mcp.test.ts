import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, before, test } from "node:test";

// config.ts refuses to load without this, and tests must not need real secrets.
process.env.VAULT_DIR ||= "test";
const { agentTools } = await import("./agents.ts");

const server = path.join(import.meta.dirname, "rook-mcp.mjs");
let child: ReturnType<typeof spawn>;
let dir: string, vault: string, data: string;
let nextId = 1;
const waiting = new Map<number, (v: any) => void>();

function send(args: unknown): Promise<any> {
  const id = nextId++;
  child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send_file", arguments: args } }) + "\n");
  return new Promise((resolve) => waiting.set(id, (m) => resolve(m.result)));
}
const outbox = async () => JSON.parse(await fs.readFile(path.join(data, "outbox.json"), "utf8"));

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "rook-mcp-"));
  vault = path.join(dir, "vault");
  data = path.join(dir, "data");
  await fs.mkdir(path.join(vault, ".git"), { recursive: true });
  await fs.mkdir(data);
  await fs.writeFile(path.join(vault, "note.png"), "vault-image");
  await fs.writeFile(path.join(vault, ".git", "x.png"), "nope");
  await fs.writeFile(path.join(dir, "my chart.png"), "chart-bytes");
  await fs.writeFile(path.join(dir, "notes.txt"), "text");
  child = spawn(process.execPath, [server], { env: { ...process.env, ROOK_DATA_DIR: data, VAULT_DIR: vault } });
  readline.createInterface({ input: child.stdout! }).on("line", (l) => {
    const msg = JSON.parse(l);
    waiting.get(msg.id)?.(msg);
  });
});
after(async () => {
  child.kill();
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test("a vault file is sent from where it is", async () => {
  assert.ok(!(await send({ path: "note.png" })).isError);
  assert.equal((await outbox()).at(-1).path, "note.png");
});

test("a picture from the temp folder is copied into the vault, once", async () => {
  const abs = path.join(dir, "my chart.png");
  assert.ok(!(await send({ path: abs, caption: "Today" })).isError);
  const item = (await outbox()).at(-1);
  assert.match(item.path, /^Meta\/Sent\/\d{4}-\d{2}\/[0-9a-f]{8}-my-chart\.png$/);
  assert.equal(item.name, "my chart.png");
  assert.equal(item.caption, "Today");
  assert.equal(await fs.readFile(path.join(vault, ...item.path.split("/")), "utf8"), "chart-bytes");
  await send({ path: abs });
  assert.equal((await outbox()).at(-1).path, item.path);
});

test("a video slide's frame sheet goes out as its poster", async () => {
  const slides = path.join(data, "content", "assets", "abc123");
  await fs.mkdir(slides, { recursive: true });
  await fs.writeFile(path.join(slides, "01.frames.jpg"), "four-frames");
  await fs.writeFile(path.join(slides, "01.poster.jpg"), "the-slide");
  assert.ok(!(await send({ path: path.join(slides, "01.frames.jpg") })).isError);
  const item = (await outbox()).at(-1);
  assert.equal(item.name, "01.poster.jpg");
  assert.equal(await fs.readFile(path.join(vault, ...item.path.split("/")), "utf8"), "the-slide");
});

test("any kind of file, but only from allowed places", async () => {
  // A downloaded attachment of any type, from the temp folder.
  assert.ok(!(await send({ path: path.join(dir, "notes.txt") })).isError);
  // The data folder holds the raw portfolio CSV, so only pictures and PDFs leave it.
  await fs.writeFile(path.join(data, "positions.csv"), "account,1234");
  assert.equal((await send({ path: path.join(data, "positions.csv") })).isError, true);
  await fs.writeFile(path.join(vault, "Note.md"), "# a note");
  assert.equal((await send({ path: "Note.md" })).isError, true);
  assert.equal((await send({ path: ".git/x.png" })).isError, true);
  assert.equal((await send({ path: path.join(import.meta.dirname, "dashboard", "icons", "icon-192.png") })).isError, true);
});

test("agents with a tools list keep send_file, isolated ones don't gain it", () => {
  assert.deepEqual(agentTools("Read, Glob", false), ["Read", "Glob", "mcp__rook__send_file"]);
  assert.deepEqual(agentTools("WebSearch", true), ["WebSearch"]);
  assert.deepEqual(agentTools("mcp__rook__send_file", false), ["mcp__rook__send_file"]);
});

function call(name: string, args: unknown): Promise<any> {
  const id = nextId++;
  child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  return new Promise((resolve) => waiting.set(id, (m) => resolve(m.result)));
}
const misses = () => fs.readFile(path.join(vault, "Meta", "Search Misses.md"), "utf8");

test("a recall that finds nothing is logged as a search miss, and the log isn't searched itself", async () => {
  await call("recall", { query: "zebra quokka" });
  const log = await misses();
  assert.match(log, /^# Search misses\n/);
  assert.match(log, /\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · recall found nothing for "zebra quokka"\n/);
  // The miss line holds those words now; recall must still come up empty rather than find its own log.
  assert.match((await call("recall", { query: "zebra quokka" })).content[0].text, /^No notes match/);
});

test("log_miss writes one line, linking where it turned up", async () => {
  await call("log_miss", { looking_for: "pricing for\nAcme", tried: 'recall "Acme pricing"', found: "Companies/Acme.md", why: "the note says rates" });
  assert.match(await misses(), /\n- [\d: -]+ · \*\*pricing for Acme\*\* · tried recall "Acme pricing" · found in \[\[Companies\/Acme\]\] · the note says rates\n/);
  assert.ok((await call("log_miss", { looking_for: "x" })).isError);
});
