import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { framesOf, holdFor, isVideoSlide, posterOf, probeVideo, renderCarousel, slideHtml, slideSeconds, validateCarousel, validatePost, type Carousel } from "./slides.mjs";

const one = (slide: Carousel["slides"][number]): Carousel => ({ slides: [slide] });

test("a clean carousel has no problems", () => {
  assert.deepEqual(validateCarousel(one({ kind: "statement", label: "x", headline: "A *real* point" })), []);
});

test("more than one accent on a slide is rejected", () => {
  const problems = validateCarousel(one({ kind: "statement", label: "x", headline: "*one* and *two*" }));
  assert.match(problems[0], /one accent/);
});

test("a hot bar counts as the slide's accent", () => {
  const bars = [{ label: "a", value: 1, hot: true }];
  assert.match(validateCarousel(one({ kind: "bars", label: "x", headline: "*one*", bars }))[0], /one accent/);
});

test("carousels are limited to Instagram's 10 slides", () => {
  const slides = Array.from({ length: 11 }, () => ({ kind: "statement" as const, label: "x", headline: "y" }));
  assert.equal(validateCarousel({ slides }).length, 1);
});

test("image names can't leave the card's folder", () => {
  const problems = validateCarousel(one({ kind: "artifact", label: "x", image: "../../.env.png" }));
  assert.match(problems.join(), /bad image name/);
});

test("agent-written copy is escaped", () => {
  const html = slideHtml({ kind: "statement", label: "<b>", headline: "<script>x</script>" }, { index: 1, total: 1 });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("a number typed into the label isn't doubled in the kicker", () => {
  const html = slideHtml({ kind: "statement", label: "01 / push", headline: "y" }, { index: 1, total: 1 });
  assert.ok(html.includes("01 / push") && !html.includes("01 / 01"));
});

test("covers and editorial slides need a headline, and their copy is escaped", () => {
  assert.match(validateCarousel(one({ kind: "cover" }))[0], /headline/);
  assert.deepEqual(validateCarousel(one({ kind: "editorial", headline: "x" })), []);
  const html = slideHtml({ kind: "editorial", headline: "<b>", source: { lines: ["<i>==key=="] } }, { index: 2, total: 3 });
  assert.ok(!html.includes("<b>") && html.includes("<mark>key</mark>") && html.includes("&lt;i&gt;"));
});

test("logo names can't smuggle in a path", () => {
  const problems = validateCarousel(one({ kind: "cover", headline: "x", icons: ["../../etc"], logo: "a/b" }));
  assert.equal(problems.filter((p) => /bad logo name/.test(p)).length, 2);
});

test("posts must lead with a cover and can't use the old text slides", () => {
  const old = validatePost({ slides: [{ kind: "cover", headline: "x" }, { kind: "statement", label: "a", headline: "b" }] });
  assert.match(old.join(), /old look/);
  assert.match(validatePost({ slides: [{ kind: "editorial", headline: "x", stat: { value: "1" } }] }).join(), /must be a cover/);
});

test("every editorial slide needs something to look at", () => {
  const bare = validatePost({ slides: [{ kind: "cover", headline: "x" }, { kind: "editorial", headline: "words only", body: "more words" }] });
  assert.match(bare.join(), /something to look at/);
});

test("three of the same block in a row is refused, and a mixed post passes", () => {
  const w = { kind: "editorial" as const, headline: "x", window: { lines: ["a"] } };
  assert.match(validatePost({ slides: [{ kind: "cover", headline: "x" }, w, w, w] }).join(), /in a row/);
  const good = validatePost({ slides: [{ kind: "cover", headline: "x" }, w, { kind: "editorial", headline: "y", stat: { value: "3" } }, { kind: "cta", keyword: "FILES" }] });
  assert.deepEqual(good, []);
});

test("art slides can't run scripts or load anything", () => {
  const html = slideHtml({ kind: "art", html: `<script>x()</script><img src=x onerror=y()><p>hi</p>` }, { index: 1, total: 1 });
  assert.ok(!html.includes("<script>x") && !html.includes("onerror="));
  assert.match(html, /default-src 'none'/);
  assert.ok(html.includes("<p>hi</p>"));
});

test("art slides swap in real logos and refuse bad logo names", () => {
  const html = slideHtml({ kind: "art", html: `<img src="{{logo:claude}}">` }, { index: 1, total: 1, logos: { claude: "data:x" } });
  assert.ok(html.includes(`src="data:x"`));
  assert.match(validateCarousel(one({ kind: "art", html: "{{logo:../x}}" })).join(), /bad logo name/);
  assert.match(validateCarousel(one({ kind: "art" })).join(), /needs html/);
});

test("a post can open on an art slide", () => {
  assert.deepEqual(validatePost({ slides: [{ kind: "art", html: "<p>a</p>" }, { kind: "art", html: "<p>b</p>" }] }), []);
});

test("no banned styling reaches the page", () => {
  const html = slideHtml({ kind: "statement", label: "x", headline: "y" }, { index: 1, total: 1 });
  assert.ok(!/gradient|border-radius|Fraunces|Barlow/.test(html));
});

const art = (more: Partial<Carousel["slides"][number]> = {}): Carousel["slides"][number] => ({ kind: "art", html: "<p>a</p>", ...more });

test("only art slides can be video, and they say how long", () => {
  assert.deepEqual(validateCarousel(one(art({ video: { seconds: 6 } }))), []);
  assert.match(validateCarousel(one(art({ video: {} as { seconds: number } }))).join(), /needs seconds/);
  assert.match(validateCarousel(one({ kind: "cover", headline: "x", video: { seconds: 4 } })).join(), /only art slides can move/);
});

test("a clip slide names an mp4 inside the card, and nothing else can carry one", () => {
  assert.deepEqual(validateCarousel(one({ kind: "clip", clip: "clip-demo.mp4" })), []);
  assert.match(validateCarousel(one({ kind: "clip" })).join(), /needs clip/);
  assert.match(validateCarousel(one({ kind: "clip", clip: "../../.env.mp4" })).join(), /needs clip/);
  assert.match(validateCarousel(one({ kind: "clip", clip: "x.webm" })).join(), /needs clip/);
  assert.match(validateCarousel(one(art({ clip: "a.mp4" }))).join(), /needs clip/);
});

test("every slide may move, but a recording only leads when it's a lone reel", () => {
  const moving = art({ video: { seconds: 5 } });
  assert.deepEqual(validatePost({ slides: [moving, moving, moving, { kind: "clip", clip: "a.mp4" }] }), []);
  assert.match(validatePost({ slides: Array.from({ length: 10 }, () => moving).concat(art()) }).join(), /needs 1 to 10 slides|at most 10 video/);
  assert.match(validatePost({ slides: [{ kind: "clip", clip: "a.mp4" }, art()] }).join(), /slide 1 must be/);
  assert.deepEqual(validatePost({ slides: [{ kind: "clip", clip: "a.mp4" }] }), []);
  assert.ok(isVideoSlide(moving) && isVideoSlide({ kind: "clip", clip: "a.mp4" }) && !isVideoSlide(art()));
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("an animated art slide renders to an Instagram-ready MP4 beside its stills", { skip: !hasFfmpeg && "ffmpeg isn't installed", timeout: 120_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slides-video-"));
  try {
    const climbing = art({
      html: `<div class="n"></div>`,
      css: `@property --n{syntax:'<integer>';inherits:false;initial-value:0}
        .art{background:#000;color:#fff}.n{position:absolute;left:80px;top:400px;font:800 200px sans-serif;counter-reset:n var(--n);animation:up 2s forwards}
        .n::after{content:counter(n)}@keyframes up{to{--n:940}}`,
      video: { seconds: 3 },
    });
    const still = art({ html: `<p style="position:absolute;top:200px;left:80px;font-size:60px">still</p>` });
    const names = await renderCarousel({ slides: [still, climbing] }, dir);
    assert.deepEqual(names, ["01.jpg", "02.mp4"]);
    const file = path.join(dir, "02.mp4");
    const v = await probeVideo(file);
    assert.equal(v.codec, "h264");
    assert.equal(v.pixFmt, "yuv420p");
    assert.deepEqual([v.width, v.height, v.fps], [1080, 1350, 30]);
    // It asked for 3s, but the count lands at 2s and then holds 4s so it can be read before the loop.
    assert.ok(Math.abs(v.duration - 6) < 0.2, `duration ${v.duration}`);
    // Instagram wants the moov atom ahead of the media data.
    const bytes = (await fs.readFile(file)).toString("latin1");
    assert.ok(bytes.indexOf("moov") < bytes.indexOf("mdat"));
    for (const f of [posterOf(file), framesOf(file)]) assert.ok((await fs.stat(f)).size > 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a moving slide holds its finished state long enough to read before Instagram loops it", () => {
  assert.equal(holdFor(8), 4); // a short slide still holds 4 seconds
  assert.equal(holdFor(24), 6); // a quarter second a word
  assert.equal(holdFor(200), 9); // capped, so a wordy slide doesn't drag
  assert.equal(slideSeconds(4, 3200, 24), 9.2); // animation ends at 3.2s, then 6s to read
  assert.equal(slideSeconds(12, 1000, 8), 12); // a longer asked length still wins
  assert.equal(slideSeconds(4, 9000, 200), 15); // never past Instagram-safe 15s
});

/** A solid PNG of any size, so a test can feed the renderer a picture without fixtures. */
function png(w: number, h: number): Buffer {
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type: string, data: Buffer) => { const t = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(t)); return Buffer.concat([len, t, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x88)]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

test("a picture enlarged past its own pixels is refused as blurry, a big enough one renders", { timeout: 120_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slides-soft-"));
  try {
    await fs.writeFile(path.join(dir, "small.png"), png(450, 300));
    await fs.writeFile(path.join(dir, "big.png"), png(1800, 1200));
    const slide = (image: string): Carousel => one({ kind: "artifact", label: "x", image, imageHeight: 600 });
    await assert.rejects(renderCarousel(slide("small.png"), dir), /blurry/);
    assert.deepEqual(await renderCarousel(slide("big.png"), dir), ["01.jpg"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
