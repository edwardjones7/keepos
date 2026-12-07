import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const data = await fs.mkdtemp(path.join(os.tmpdir(), "rook-shorts-"));
const google = path.join(data, "google");
Object.assign(process.env, { VAULT_DIR: data, DATA_DIR: data, GOOGLE_DIR: google, TELEGRAM_OWNER_ID: "1" });
await fs.mkdir(google, { recursive: true });
await fs.writeFile(path.join(google, "gcp-oauth.keys.json"), JSON.stringify({ installed: { client_id: "id", client_secret: "s" } }));
const { decideShort, connectYouTube, shortsBoard, wordsFor, youtubeSignInUrl } = await import("./shorts.ts");
const { postStore } = await import("./posts.mjs");

let calls: { url: string; method: string; body?: any }[] = [], privacy = "public";
globalThis.fetch = (async (url: string, o: any = {}) => {
  const u = String(url);
  calls.push({ url: u, method: o.method ?? "GET", body: typeof o.body === "string" ? JSON.parse(o.body.startsWith("{") ? o.body : "{}") : undefined });
  const ok = (j: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(j), { status: 200, headers });
  if (u.includes("oauth2.googleapis.com/token")) return ok({ access_token: "at", expires_in: 3600, refresh_token: "rt" });
  if (u.includes("/channels?")) return ok({ items: [{ id: "UC1", snippet: { title: "Your Name" } }] });
  if (u.includes("uploadType=resumable")) return ok({}, { location: "https://upload.example/put" });
  if (u === "https://upload.example/put") return ok({ id: "vid1", status: { privacyStatus: "public" } });
  if (u.includes("/videos?part=status")) return ok({ items: [{ status: { privacyStatus: privacy } }] });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

test("the title is the caption's first real line, without hashtags, and the description says #Shorts", () => {
  const w = wordsFor("#ai #agents\nI built an agent that files my email #claude\n\nmore words");
  assert.equal(w.title, "I built an agent that files my email");
  assert.match(w.description, /more words\n\n#Shorts$/);
  assert.equal(wordsFor("x".repeat(300)).title.length, 100);
  assert.equal(wordsFor("hi #Shorts").description, "hi #Shorts");
  assert.equal(wordsFor("caption", "Kit title").title, "Kit title");
});

test("connecting needs the address from this sign-in, and keeps the channel", async () => {
  await assert.rejects(connectYouTube("http://localhost/?code=abc&state=nope"), /stale/);
  const state = new URL(await youtubeSignInUrl()).searchParams.get("state");
  await connectYouTube(`http://localhost/?state=${state}&code=abc`);
  const b = await shortsBoard();
  assert.equal(b.connected, true);
  assert.equal(b.channel, "Your Name");
  assert.doesNotMatch(JSON.stringify(b), /rt|refresh/);
});

test("Post uploads once with his edits, and a private upload says so", async () => {
  const store = postStore(data);
  await fs.mkdir(store.mediaDir("ig:42"), { recursive: true });
  await fs.writeFile(path.join(store.mediaDir("ig:42"), "source.mp4"), "video");
  await fs.writeFile(path.join(data, "content", "shorts.json"), JSON.stringify({ auto: false, items: { "ig:42": { key: "ig:42", at: 1, status: "waiting", title: "T", description: "D" } } }));
  calls = [];
  privacy = "private";
  const both = await Promise.all([decideShort("ig:42", "post", { title: "Edited" }), decideShort("ig:42", "post")]);
  assert.deepEqual(both.map((r) => r.ok), [true, false]);
  assert.equal(calls.filter((c) => c.url === "https://upload.example/put").length, 1);
  assert.equal(calls.find((c) => c.url.includes("resumable"))!.body.snippet.title, "Edited");
  const s = (await shortsBoard()).items[0]!;
  assert.equal(s.status, "private");
  assert.equal(s.videoId, "vid1");
  assert.equal((await decideShort("ig:42", "post")).ok, false);
});

test("a song he adds goes in the library and lays over the video, under his sound or instead of it", async () => {
  const { addTrack, mixArgs, removeTrack, setShortMusic } = await import("./shorts.ts");
  const { runTool, probeVideo } = await import("./slides.mjs");
  const tone = path.join(data, "My_song.wav"), video = path.join(data, "v.mp4");
  await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", tone]);
  await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=320x568:d=3", "-f", "lavfi", "-i", "sine=frequency=880:duration=3", "-c:v", "libx264", "-c:a", "aac", "-shortest", video]);
  const t = await addTrack(tone, "My_song.wav");
  assert.equal(t.name, "My song");
  assert.equal(t.seconds, 5);
  await assert.rejects(fs.access(tone));
  assert.equal((await shortsBoard()).tracks.length, 1);

  for (const [keep, silent] of [[true, false], [false, true]] as const) {
    const out = path.join(data, `out-${keep}.mp4`);
    await runTool("ffmpeg", await mixArgs(video, { key: "ig:1", at: 0, status: "waiting", title: "", description: "", silent, music: { track: t.id, start: 1, keep } }, out));
    const v = await probeVideo(out);
    assert.ok(Math.abs(v.duration - 3) < 0.2, `duration ${v.duration}`);
    const a = JSON.parse(String(await runTool("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name", "-of", "json", out])));
    assert.equal(a.streams[0].codec_name, "aac");
  }

  await fs.writeFile(path.join(data, "content", "shorts.json"), JSON.stringify({ ...JSON.parse(await fs.readFile(path.join(data, "content", "shorts.json"), "utf8")), items: { "ig:7": { key: "ig:7", at: 1, status: "waiting", title: "T", description: "D" } } }));
  await assert.rejects(setShortMusic("ig:7", { track: t.id, start: 60 }), /between 0 and 3/);
  await setShortMusic("ig:7", { track: t.id, start: 2, keep: true });
  assert.deepEqual((await shortsBoard()).items[0]!.music, { track: t.id, start: 2, keep: true });
  await removeTrack(t.id);
  assert.equal((await shortsBoard()).items[0]!.music, undefined);
  assert.equal((await shortsBoard()).tracks.length, 0);
});
