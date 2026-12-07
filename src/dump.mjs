import fs from "node:fs/promises";
import path from "node:path";
import { probeVideo, runTool, stills, VIDEO_MAX, VIDEO_MIN } from "./slides.mjs";

/**
 * The dump frame (Agents/Maker/Dump Frame.md): the owner's real capture, full-bleed, and nothing else.
 * No template, no header, no highlighter, no closer. The only thing that can go on top is one small
 * lowercase line. Every frame of a post gets the same treatment, so the grid reads as one account.
 *
 * Crops are planned, not guessed: a 16:9 screen recording on a 4:5 slide keeps about half its width,
 * so `focus` says where the action is and `zoom` tightens on it. Letterboxing is banned by the frame
 * (no black bars), so the crop is the only fit.
 */
export const W = 1080;
export const H = 1350;
/** X shows a picture or clip at its own shape, so an X card keeps the source's, up to this size. */
const SOURCE_MAX = 1920;
const FPS = 30;
const CAPTION_MAX = 60;

const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
/** Offsets can be zero; only sizes need the floor. */
const evenAt = (n) => Math.max(0, Math.floor(n / 2) * 2);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** The 4:5 window (or another aspect) inside a w x h source, centred on focus (0 to 1 each way) and tightened by zoom. */
export function cropBox(w, h, { focus = [0.5, 0.5], zoom = 1, aspect = W / H } = {}) {
  let cw = w / h > aspect ? h * aspect : w;
  let ch = cw / aspect;
  const z = clamp(Number(zoom) || 1, 1, 4);
  cw = even(cw / z);
  ch = even(ch / z);
  const [fx, fy] = Array.isArray(focus) ? focus.map((v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? clamp(Number(v), 0, 1) : 0.5)) : [0.5, 0.5];
  const x = evenAt(clamp(fx * w - cw / 2, 0, w - cw));
  const y = evenAt(clamp(fy * h - ch / 2, 0, h - ch));
  return { cw, ch, x, y };
}

/** What's wrong with a frame list, so the agent can fix it before anything is encoded. */
export function validateDump(frames) {
  const problems = [];
  if (!Array.isArray(frames) || !frames.length) return ["frames needs at least one capture"];
  if (frames.length > 10) problems.push("Instagram takes at most 10 frames in a post");
  const aspects = new Set(frames.map((f) => f.aspect ?? "4:5"));
  if (aspects.size > 1) problems.push("every frame in one post needs the same aspect");
  for (const [i, f] of frames.entries()) {
    const at = `frame ${i + 1}`;
    if (!/^[0-9a-f]{8}$/.test(String(f.capture ?? ""))) problems.push(`${at}: capture must be a capture id from the inbox`);
    if (f.aspect && !["4:5", "9:16", "source"].includes(f.aspect)) problems.push(`${at}: aspect is "4:5" (Instagram), "9:16" (TikTok and Shorts) or "source" (X)`);
    if (f.caption !== undefined && f.caption !== "") {
      const c = String(f.caption);
      if (c.length > CAPTION_MAX) problems.push(`${at}: the on-frame caption is one short line, ${CAPTION_MAX} characters at most. The words belong in the post caption`);
      if (/\n/.test(c)) problems.push(`${at}: the on-frame caption is one line`);
      if (c !== c.toLowerCase()) problems.push(`${at}: the on-frame caption is lowercase`);
      if (/—/.test(c)) problems.push(`${at}: no em dashes`);
    }
  }
  return problems;
}

/** One lowercase line, bottom left, as a transparent PNG the size of the frame. */
async function captionPng(text, width, height, out) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    const size = Math.round(width * 0.026);
    const esc = String(text).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    await page.setContent(`<!doctype html><html><head>
      <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400&display=block" rel="stylesheet">
      <style>html,body{margin:0;background:transparent;width:${width}px;height:${height}px}
      p{position:absolute;left:${Math.round(width * 0.05)}px;bottom:${Math.round(height * 0.045)}px;margin:0;font:400 ${size}px/1.3 "JetBrains Mono",monospace;color:#fff;
      text-shadow:0 1px 2px rgba(0,0,0,.55),0 0 18px rgba(0,0,0,.35);letter-spacing:.01em}</style></head><body><p>${esc}</p></body></html>`);
    await page.evaluate(() => document.fonts.ready);
    const ok = await page.evaluate(() => document.fonts.check('16px "JetBrains Mono"'));
    if (!ok) throw new Error("the caption font didn't load, so the caption wasn't drawn");
    await page.screenshot({ path: out, omitBackground: true });
  } finally {
    await browser.close();
  }
}

/** The filter that turns a source of w x h into the frame: crop to 4:5 or 9:16, or keep its shape. */
function frameFilter(w, h, f) {
  if ((f.aspect ?? "4:5") === "source") {
    const s = Math.min(1, SOURCE_MAX / Math.max(w, h));
    return { filter: `scale=${even(w * s)}:${even(h * s)}`, width: even(w * s), height: even(h * s) };
  }
  if (f.aspect === "9:16") {
    const { cw, ch, x, y } = cropBox(w, h, { focus: f.focus, zoom: f.zoom, aspect: 9 / 16 });
    // A tall cut of a wide recording is narrow. 720 is still sharp on a phone, below that it's soft.
    const width = cw * 1.6 >= 1080 ? 1080 : 720;
    if (width / cw > 1.6) throw new Error(`that crop enlarges the capture ${(width / cw).toFixed(1)}x and it would look soft. Use a lower zoom, or a bigger capture`);
    const height = (width * 16) / 9;
    return { filter: `crop=${cw}:${ch}:${x}:${y},scale=${width}:${height}:flags=lanczos`, width, height };
  }
  const { cw, ch, x, y } = cropBox(w, h, { focus: f.focus, zoom: f.zoom });
  // Enlarging past the source's pixels makes a soft slide, so say so rather than ship it.
  if (W / cw > 1.6) throw new Error(`that crop enlarges the capture ${(W / cw).toFixed(1)}x and it would look soft. Use a lower zoom`);
  return { filter: `crop=${cw}:${ch}:${x}:${y},scale=${W}:${H}:flags=lanczos`, width: W, height: H };
}

/**
 * Render frames into outDir. Returns the asset names in order. `captures` is a capture store
 * (src/captures.mjs). Pictures become JPEGs; recordings become silent H.264 MP4s that Instagram takes.
 */
export async function renderDump(frames, { captures, outDir }) {
  const problems = validateDump(frames);
  if (problems.length) throw new Error(problems.join("; "));
  await fs.mkdir(outDir, { recursive: true });
  // Clear the previous render, so a re-cut never leaves a stale frame in the post.
  for (const name of await fs.readdir(outDir)) if (/^dump-\d+/.test(name)) await fs.rm(path.join(outDir, name), { force: true });
  const out = [];
  for (const [i, f] of frames.entries()) {
    const cap = await captures.get(f.capture);
    if (!cap) throw new Error(`No capture ${f.capture} in the inbox.`);
    if (cap.status !== "ready") throw new Error(`Capture ${f.capture} is ${cap.status}${cap.error ? `: ${cap.error}` : ""}.`);
    const src = captures.file(cap.id, cap.original);
    const { width: sw, height: sh } = cap.width ? cap : await probeVideo(src);
    const { filter, width, height } = frameFilter(sw, sh, f);
    const n = String(i + 1).padStart(2, "0");
    const caption = f.caption ? path.join(outDir, `dump-${n}.caption.png`) : null;
    if (caption) await captionPng(f.caption, width, height, caption);
    const graph = caption ? `[0:v]${filter}[b];[b][1:v]overlay=0:0` : `[0:v]${filter}`;
    try {
      if (cap.kind === "image") {
        const name = `dump-${n}.jpg`;
        await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, ...(caption ? ["-i", caption] : []), "-filter_complex", `${graph},format=yuvj444p`, "-frames:v", "1", "-q:v", "2", path.join(outDir, name)]);
        out.push(name);
        continue;
      }
      const start = Math.max(0, Number(f.start ?? cap.trim?.start ?? 0) || 0);
      const seconds = clamp(Number(f.seconds ?? cap.trim?.seconds ?? VIDEO_MAX) || VIDEO_MAX, VIDEO_MIN, VIDEO_MAX);
      const name = `dump-${n}.mp4`;
      const file = path.join(outDir, name);
      const audio = caption ? 2 : 1;
      await runTool("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y", "-ss", String(start), "-t", String(seconds), "-i", src,
        ...(caption ? ["-i", caption] : []),
        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-filter_complex", `${graph},setsar=1,fps=${FPS},scale=out_range=tv,format=yuv420p[v]`,
        // A silent track: Instagram has been known to reject a video with no audio stream at all.
        "-map", "[v]", "-map", `${audio}:a:0`, "-color_range", "tv", "-t", String(seconds), "-shortest",
        "-c:v", "libx264", "-preset", "medium", "-profile:v", "high", "-crf", "20", "-maxrate", "8M", "-bufsize", "16M", "-g", String(FPS * 2),
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", file,
      ]);
      const info = await probeVideo(file);
      if (info.duration < VIDEO_MIN - 0.05) throw new Error(`capture ${cap.id} is only ${info.duration.toFixed(1)}s from ${start}s. Instagram needs ${VIDEO_MIN}s at least`);
      await stills(file);
      out.push(name);
    } finally {
      if (caption) await fs.rm(caption, { force: true });
    }
  }
  return out;
}
