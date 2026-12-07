import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// A scratch vault with its own "GitHub": a bare repo it pushes to, like ~/brain and you/brain.
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rook-lanes-"));
const remote = path.join(tmp, "remote.git");
const vault = path.join(tmp, "brain");
const data = path.join(tmp, "data");
const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
g(tmp, "init", "--quiet", "--bare", "-b", "main", remote);
g(tmp, "clone", "--quiet", remote, vault);
for (const [k, v] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) g(vault, "config", k, v);
await fs.mkdir(path.join(vault, "Daily"), { recursive: true });
await fs.writeFile(path.join(vault, "Daily", "2026-11-12.md"), "# Today\n\n- start\n");
await fs.writeFile(path.join(vault, "Projects.md"), "# Projects\n\nKeepOS: live\n");
g(vault, "add", "-A");
g(vault, "commit", "--quiet", "-m", "seed");
g(vault, "push", "--quiet", "-u", "origin", "main");

Object.assign(process.env, { VAULT_DIR: vault, DATA_DIR: data, TELEGRAM_BOT_TOKEN: "test", TELEGRAM_OWNER_ID: "1", GIT_SYNC: "true", MAX_PARALLEL_RUNS: "3" });
const vaultMod = await import("./vault.ts");
const { enqueue, enqueueLane } = await import("./queue.ts");

const read = (rel: string) => fs.readFile(path.join(vault, rel), "utf8");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("lanes live beside the vault, not under the rook repo", () => {
  assert.equal(path.dirname(vaultMod.lanesDir()), path.dirname(vault));
});

test("two lanes write different notes at once and both land on main and the remote", async () => {
  const [a, b] = await Promise.all([vaultMod.prepareLane("chat-a"), vaultMod.prepareLane("chat-b")]);
  assert.notEqual(a, b);
  await fs.writeFile(path.join(a, "A.md"), "from a\n");
  await fs.writeFile(path.join(b, "B.md"), "from b\n");
  const [sa, sb] = await Promise.all([vaultMod.saveLane("chat-a", "a"), vaultMod.saveLane("chat-b", "b")]);
  assert.deepEqual([sa.files, sb.files, sa.parked, sb.parked], [["A.md"], ["B.md"], undefined, undefined]);
  assert.equal(await read("A.md"), "from a\n");
  assert.equal(await read("B.md"), "from b\n");
  assert.equal(g(vault, "status", "--porcelain"), "");
  assert.equal(g(vault, "rev-parse", "HEAD"), g(remote, "rev-parse", "main"));
});

test("both lanes appending to the same daily note keep both lines", async () => {
  const [a, b] = await Promise.all([vaultMod.prepareLane("chat-a"), vaultMod.prepareLane("chat-b")]);
  await fs.appendFile(path.join(a, "Daily", "2026-11-12.md"), "- from a\n");
  await fs.appendFile(path.join(b, "Daily", "2026-11-12.md"), "- from b\n");
  const [sa, sb] = await Promise.all([vaultMod.saveLane("chat-a", "a"), vaultMod.saveLane("chat-b", "b")]);
  assert.equal(sa.parked ?? sb.parked, undefined);
  const daily = await read("Daily/2026-11-12.md");
  assert.match(daily, /- from a/);
  assert.match(daily, /- from b/);
});

test("a real clash is parked on a branch instead of overwriting", async () => {
  const [a, b] = await Promise.all([vaultMod.prepareLane("chat-a"), vaultMod.prepareLane("chat-b")]);
  await fs.writeFile(path.join(a, "Projects.md"), "# Projects\n\nKeepOS: paused\n");
  await fs.writeFile(path.join(b, "Projects.md"), "# Projects\n\nKeepOS: shipped\n");
  const sa = await vaultMod.saveLane("chat-a", "a");
  const sb = await vaultMod.saveLane("chat-b", "b");
  assert.equal(sa.parked, undefined);
  assert.match(sb.parked ?? "", /^rook\/parked\//);
  assert.match(await read("Projects.md"), /paused/);
  assert.match(g(vault, "show", `${sb.parked}:Projects.md`), /shipped/);
  assert.match(g(remote, "branch", "--list", "rook/parked/*"), /rook\/parked/);
  // The lane is usable again afterwards.
  const again = await vaultMod.prepareLane("chat-b");
  assert.match(await fs.readFile(path.join(again, "Projects.md"), "utf8"), /paused/);
});

test("a lane sees what was waiting in the vault itself, like a photo just sent", async () => {
  await fs.mkdir(path.join(vault, "Inbox"), { recursive: true });
  await fs.writeFile(path.join(vault, "Inbox", "photo.png"), "png");
  const root = await vaultMod.prepareLane("chat-a");
  assert.equal(await fs.readFile(path.join(root, "Inbox", "photo.png"), "utf8"), "png");
});

test("a lane run that changed nothing makes no commit", async () => {
  const before = g(vault, "rev-parse", "HEAD");
  await vaultMod.prepareLane("chat-a");
  assert.deepEqual(await vaultMod.saveLane("chat-a", "nothing"), { files: [] });
  assert.equal(g(vault, "rev-parse", "HEAD"), before);
});

test("scheduler: lanes overlap, a lane keeps its order, exclusive runs alone", async () => {
  const log: string[] = [];
  const job = (name: string, ms: number) => async () => {
    log.push(`${name}+`);
    await wait(ms);
    log.push(`${name}-`);
  };
  await Promise.all([
    enqueueLane("x", job("x1", 40)),
    enqueueLane("y", job("y1", 10)),
    enqueueLane("x", job("x2", 10)),
    enqueue(job("ex", 10)),
    enqueueLane("y", job("y2", 10)),
  ]);
  const at = (e: string) => log.indexOf(e);
  assert.ok(at("y1+") < at("x1-"), "different lanes overlap");
  assert.ok(at("x1-") < at("x2+"), "a lane runs in order");
  assert.ok(at("x2-") < at("ex+") && at("y1-") < at("ex+"), "exclusive waits for what's running");
  assert.ok(at("ex-") < at("y2+"), "nothing queued after an exclusive task jumps it");
});

test.after(async () => {
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  await fs.rm(vaultMod.lanesDir(), { recursive: true, force: true }).catch(() => {});
});
