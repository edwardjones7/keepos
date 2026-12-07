import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, before, test } from "node:test";
import { contentStore } from "./content.mjs";
import { probeVideo } from "./slides.mjs";

const server = path.join(import.meta.dirname, "content-mcp.mjs");
let child: ReturnType<typeof spawn>;
let dir: string;
let nextId = 1;
const waiting = new Map<number, (v: any) => void>();

function rpc(method: string, params?: unknown): Promise<any> {
  const id = nextId++;
  child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve) => waiting.set(id, resolve));
}
const tool = async (name: string, args: unknown) => (await rpc("tools/call", { name, arguments: args })).result;
const text = (r: any): string => r.content[0].text;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "herald-mcp-"));
  child = spawn(process.execPath, [server], { env: { ...process.env, ROOK_DATA_DIR: dir, VAULT_DIR: dir } });
  readline.createInterface({ input: child.stdout! }).on("line", (l) => {
    const msg = JSON.parse(l);
    waiting.get(msg.id)?.(msg);
  });
});
after(() => {
  child.kill();
});

test("agents get no tool that approves or publishes", async () => {
  const names: string[] = (await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name);
  assert.ok(names.length > 0);
  for (const n of names) assert.doesNotMatch(n, /approve|publish|post|revoke/i);
});

test("an agent can't move a card to ready", async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  const r = await tool("set_stage", { id, stage: "ready" });
  assert.equal(r.isError, true);
});

test("an agent can't set assets or approval through update", async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  await tool("update", { id, assets: ["../../.env"], approval: { hash: "x" }, caption: "ok" });
  const card = await contentStore(dir).get(id);
  assert.deepEqual(card!.assets, []);
  assert.equal(card!.approval, undefined);
  assert.equal(card!.caption, "ok");
});

test("review needs a caption and assets", async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  assert.equal((await tool("set_stage", { id, stage: "review" })).isError, true);
});

test("a kill needs a reason, and lands in the feedback Maker reads, marked by whose call it was", async () => {
  const mine = text(await tool("create", { title: "Org chart" })).match(/[0-9a-f]{6}/)![0];
  const herald = text(await tool("create", { title: "Stale news" })).match(/[0-9a-f]{6}/)![0];
  assert.equal((await tool("set_stage", { id: mine, stage: "killed" })).isError, true);
  assert.equal((await contentStore(dir).get(mine))!.stage, "idea");
  await tool("set_stage", { id: mine, stage: "killed", reason: "dates too fast", owner: true });
  await tool("set_stage", { id: herald, stage: "killed", reason: "the news is a week old" });
  const fb = text(await tool("feedback", {}));
  assert.match(fb, /KILLED \S+ "Org chart" via chat\. Why: dates too fast/);
  assert.match(fb, /KILLED \S+ "Stale news" by Herald, not the owner\. Why: the news is a week old/);
});

test("review needs a theme, and a week takes at most two of one", async () => {
  const s = contentStore(dir);
  const ready = async (theme: string | undefined, postAt: string) => {
    const c = await s.create({ brand: "personal", title: `${theme} ${postAt}`, caption: "a caption", captures: ["0000000a"], ...(theme ? { theme } : {}), postAt } as any);
    await fs.mkdir(s.assetsDir(c.id), { recursive: true });
    await fs.writeFile(path.join(s.assetsDir(c.id), "01.png"), "x");
    await s.update(c.id, { assets: ["01.png"] });
    return c.id;
  };
  const r = (id: string) => tool("set_stage", { id, stage: "review" });
  assert.match(text(await r(await ready(undefined, "2026-11-16T12:00:00-05:00"))), /theme/);
  assert.equal((await r(await ready("my-setup", "2026-11-16T12:00:00-05:00"))).isError, undefined);
  assert.equal((await r(await ready("my-setup", "2026-11-18T12:00:00-05:00"))).isError, undefined);
  const third = await r(await ready("my-setup", "2026-11-20T12:00:00-05:00"));
  assert.equal(third.isError, true);
  assert.match(text(third), /already has 2 my-setup posts/);
  // The next week, or another theme, is fine.
  assert.equal((await r(await ready("my-setup", "2026-11-23T12:00:00-05:00"))).isError, undefined);
  assert.equal((await r(await ready("build", "2026-11-20T12:00:00-05:00"))).isError, undefined);
});

test("no capture, no card: Instagram needs a capture, X a capture or a source, and X stays under 280", async () => {
  const s = contentStore(dir);
  const made = async (fields: Record<string, unknown>) => {
    const c = await s.create({ brand: "personal", caption: "the desk, lamps and all", theme: "build", ...fields } as any);
    if (fields.platform !== "x") {
      await fs.mkdir(s.assetsDir(c.id), { recursive: true });
      await fs.writeFile(path.join(s.assetsDir(c.id), "dump-01.jpg"), "x");
      await s.update(c.id, { assets: ["dump-01.jpg"] });
    }
    return c.id;
  };
  const r = (id: string) => tool("set_stage", { id, stage: "review" });
  assert.match(text(await r(await made({}))), /real capture/);
  assert.equal((await r(await made({ captures: ["0000000b"] }))).isError, undefined);
  assert.match(text(await r(await made({ platform: "x" }))), /capture or a source/);
  // An X post can be words alone when they come from something real, and needs no theme.
  assert.equal((await r(await made({ platform: "x", theme: undefined, sources: ["The product commit 3f2a1c"] }))).isError, undefined);
  assert.match(text(await r(await made({ platform: "x", sources: ["a note"], caption: "y".repeat(281) }))), /280/);
  assert.match(text(await tool("create", { title: "t", platform: "tiktok" })), /platform/);
});

test("an approved X card is never posted by the publisher, and the owner marks it posted himself", async () => {
  const s = contentStore(dir);
  const c = await s.create({ brand: "personal", caption: "ten builds and counting", platform: "x", sources: ["photo"] } as any);
  await s.setStage(c.id, "review");
  const approved = await s.approve(c.id, "test");
  assert.equal(approved.stage, "ready");
  const { isPublishable } = await import("./content.mjs");
  assert.equal(isPublishable(approved, approved.approval!.hash, ["personal"]), false);
  const posted = await s.markPostedByHand(c.id, "https://x.com/yourchannel/status/1");
  assert.equal(posted.stage, "posted");
  assert.equal(posted.publish?.byHand, true);
  assert.equal(posted.publish?.permalink, "https://x.com/yourchannel/status/1");
});

test("artifacts can't come from outside the vault", async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  const r = await tool("add_artifact", { id, vaultPath: "../../secret.png" });
  assert.equal(r.isError, true);
  assert.match(text(r), /outside the vault/);
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
/** A short test-pattern recording, the shape a browser video arrives in (wide, webm). */
async function recording(file: string, seconds: number) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=1280x720:rate=25:duration=${seconds}`, "-c:v", "libvpx", "-b:v", "1M", file]);
  assert.equal(r.status, 0, String(r.stderr));
}

test("recordings follow the same path rules as images", async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "herald-outside-"));
  await fs.writeFile(path.join(outside, "secret.mp4"), "not a video");
  const viaVault = await tool("add_artifact", { id, vaultPath: path.join(outside, "secret.mp4") });
  assert.equal(viaVault.isError, true);
  assert.match(text(viaVault), /outside the vault/);
  // A browser recording is found by its name in the browser's folder, so a path elsewhere finds nothing.
  for (const screenshot of [path.join(outside, "secret.mp4"), "../../secret.mp4"]) {
    const r = await tool("add_artifact", { id, screenshot });
    assert.equal(r.isError, true);
    assert.match(text(r), /No file at/);
  }
  assert.match(text(await tool("add_artifact", { id, vaultPath: "notes/demo.gif" })), /Only \.png/);
  await fs.rm(outside, { recursive: true, force: true });
});

test("a browser recording becomes a slide-sized clip, and a lone clip renders as a reel", { skip: !hasFfmpeg && "ffmpeg isn't installed", timeout: 120_000 }, async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  await recording(path.join(dir, "browser", "video-2026-11-11T10-00-00-000Z.webm"), 5);
  const added = await tool("add_artifact", { id, screenshot: "video-2026-11-11T10-00-00-000Z.webm", seconds: 4 });
  assert.equal(added.isError, undefined, text(added));
  const clip = text(added).match(/"clip": "([^"]+)"/)![1];
  assert.equal(clip, "clip-video-2026-11-11T10-00-00-000Z.mp4");
  const store = contentStore(dir);
  const v = await probeVideo(path.join(store.assetsDir(id), clip));
  assert.deepEqual([v.codec, v.width, v.height, v.fps], ["h264", 1080, 1350, 30]);
  assert.ok(Math.abs(v.duration - 4) < 0.2, `duration ${v.duration}`);

  const rendered = await tool("render", { id, carousel: { slides: [{ kind: "clip", clip }] } });
  assert.equal(rendered.isError, undefined, text(rendered));
  const card = (await store.get(id))!;
  assert.deepEqual([card.assets, card.format], [["01.mp4"], "reel"]);
  assert.match(text(rendered), /01\.frames\.jpg/);
});

test("a recording too short for Instagram is refused", { skip: !hasFfmpeg && "ffmpeg isn't installed", timeout: 60_000 }, async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  await recording(path.join(dir, "browser", "blink.webm"), 1);
  const r = await tool("add_artifact", { id, screenshot: "blink.webm" });
  assert.equal(r.isError, true);
  assert.match(text(r), /at least 3s/);
});

test("a carousel that breaks the rules isn't rendered", async () => {
  const id = text(await tool("create", { title: "x" })).match(/[0-9a-f]{6}/)![0];
  const r = await tool("render", { id, carousel: { slides: [{ kind: "statement", label: "x", headline: "*a* and *b*" }] } });
  assert.equal(r.isError, true);
  assert.match(text(r), /one accent/);
});

test("capture_page only opens pages on the public internet", async () => {
  const id = /Created (\w+)/.exec(text(await tool("create", { title: "capture" })))![1];
  for (const url of ["https://localhost/", "http://example.com/", "https://user:pw@example.com/"]) {
    const r = await tool("capture_page", { id, url });
    assert.ok(r.isError, url);
  }
});
