import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { probeVideo, runTool } from "./slides.mjs";

/**
 * The capture inbox: the owner's screen recordings, screenshots and desk photos, which every post is cut
 * from (Agents/Maker/Dump Frame.md: no capture, no card). Shared by the Rook process (dashboard
 * upload, Telegram) and src/content-mcp.mjs (Herald and Maker), hence .mjs.
 *
 * Each capture is a folder: the original, untouched, plus what's made from it once:
 *  - preview.mp4  the auto-trim, 5 to 15 seconds around where the most happens, H.264 so any browser
 *                 plays it (an iPhone .mov is HEVC, which most can't)
 *  - poster.jpg   one still, for the dashboard grid
 *  - sheet.jpg    eight frames across the whole recording, so an agent can see it and pick its own cut
 * The original is kept because the trim is only a first guess; Maker can cut any window from it.
 */
export const TRIM_MIN = 5;
export const TRIM_MAX = 15;
/** The usual length of the auto-trim when a recording is longer than TRIM_MAX. */
const TRIM_TARGET = 12;
const SHEET_FRAMES = 8;
export const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp"];
export const VIDEO_EXT = [".mp4", ".mov", ".webm", ".m4v"];

const validId = (id) => typeof id === "string" && /^[0-9a-f]{8}$/.test(id);

/**
 * The window with the most change on screen: scene scores sampled twice a second, summed over a
 * sliding window. A screen recording is mostly still frames with bursts of action, and the burst is
 * the post. Recordings at or under TRIM_MAX keep their whole length.
 */
export function bestWindow(scores, duration, { target = TRIM_TARGET, step = 0.5 } = {}) {
  if (duration <= TRIM_MAX) return { start: 0, seconds: Math.max(0.1, Math.round(duration * 10) / 10) };
  const n = Math.round(target / step);
  const sums = [];
  let sum = 0;
  for (let i = 0; i < scores.length; i++) {
    sum += scores[i];
    if (i >= n) sum -= scores[i - n];
    if (i >= n - 1) sums.push(sum);
  }
  // Every window that holds the whole burst scores the same, so take the middle of that run:
  // the action lands centred, with a beat before and after it.
  const top = Math.max(0, ...sums);
  const first = sums.findIndex((v) => v >= top - 1e-9);
  let last = first;
  while (last + 1 < sums.length && sums[last + 1] >= top - 1e-9) last++;
  const best = first < 0 ? 0 : Math.round((first + last) / 2);
  const start = Math.max(0, Math.min(duration - target, best * step));
  return { start: Math.round(start * 10) / 10, seconds: target };
}

/** Scene-change score per half second, from ffmpeg's own detector on a small copy. */
async function motion(file) {
  const out = await runTool("ffmpeg", [
    "-hide_banner", "-nostats", "-i", file, "-an",
    "-vf", "fps=2,scale=320:-2,select='gte(scene,0)',metadata=print:key=lavfi.scene_score:file=-",
    "-f", "null", "-",
  ]);
  return [...out.matchAll(/lavfi\.scene_score=([\d.]+)/g)].map((m) => Number(m[1]) || 0);
}

export function captureStore(dataDir) {
  const root = path.join(dataDir, "content", "captures");
  const dir = (id) => {
    if (!validId(id)) throw new Error(`bad capture id: ${id}`);
    return path.join(root, id);
  };
  const metaFile = (id) => path.join(dir(id), "meta.json");

  async function write(meta) {
    const tmp = `${metaFile(meta.id)}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(meta, null, 2));
    await fs.rename(tmp, metaFile(meta.id));
    return meta;
  }

  async function get(id) {
    try {
      return JSON.parse(await fs.readFile(metaFile(id), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT" || /bad capture id/.test(e.message)) return undefined;
      throw e;
    }
  }

  async function list() {
    const names = await fs.readdir(root).catch(() => []);
    const all = await Promise.all(names.filter(validId).map(get));
    return all.filter(Boolean).sort((a, b) => b.at - a.at);
  }

  /** A file inside a capture's folder, by bare name only, so no request can reach anything else. */
  function file(id, name) {
    if (typeof name !== "string" || !/^[\w.-]+$/.test(name) || name.startsWith(".")) throw new Error(`bad file name: ${name}`);
    return path.join(dir(id), name);
  }

  /**
   * Take in a file already on disk (an upload's temp file, a Telegram download). It's moved, not
   * copied, when `move` is set. Returns at once with status "processing"; prepare() does the slow part.
   */
  async function add(src, { name = "", from = "dashboard", note = "", move = false } = {}) {
    const ext = (path.extname(name || src) || "").toLowerCase();
    const video = VIDEO_EXT.includes(ext);
    if (!video && !IMAGE_EXT.includes(ext)) {
      throw new Error(`${name || path.basename(src)} isn't a screen recording or a picture I can use (${[...VIDEO_EXT, ...IMAGE_EXT].join(", ")}).${ext === ".heic" ? " On an iPhone, Settings > Camera > Formats > Most Compatible saves JPEGs." : ""}`);
    }
    let id;
    do id = crypto.randomBytes(4).toString("hex");
    while (await get(id));
    await fs.mkdir(dir(id), { recursive: true });
    const original = `original${ext === ".jpeg" ? ".jpg" : ext}`;
    if (move) await fs.rename(src, file(id, original)).catch(async () => { await fs.copyFile(src, file(id, original)); await fs.rm(src, { force: true }); });
    else await fs.copyFile(src, file(id, original));
    const { size } = await fs.stat(file(id, original));
    return write({
      id, kind: video ? "video" : "image", original, name: path.basename(name || src).slice(0, 120), size,
      from, note: String(note ?? "").slice(0, 500), at: Date.now(), status: "processing", usedBy: [],
    });
  }

  /** Probe, trim, poster and frame sheet. Safe to run again: it rebuilds everything from the original. */
  async function prepare(id) {
    const meta = await get(id);
    if (!meta) throw new Error(`No capture ${id}.`);
    const src = file(id, meta.original);
    try {
      if (meta.kind === "video") {
        const info = await probeVideo(src);
        if (!info.duration) throw new Error("that recording has no length ffmpeg can read");
        const scores = await motion(src).catch(() => []);
        const trim = bestWindow(scores, info.duration);
        // Long enough for Instagram (3s minimum) only if the recording is; the dashboard says when it's short.
        await runTool("ffmpeg", [
          "-hide_banner", "-loglevel", "error", "-y", "-ss", String(trim.start), "-t", String(trim.seconds), "-i", src, "-an",
          "-vf", "scale='min(720,iw)':-2,fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-movflags", "+faststart",
          file(id, "preview.mp4"),
        ]);
        await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(trim.start + Math.min(1, trim.seconds / 3)), "-i", src, "-frames:v", "1", "-vf", "scale='min(720,iw)':-2", "-q:v", "4", file(id, "poster.jpg")]);
        await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vf", `fps=${SHEET_FRAMES}/${info.duration},scale=480:-2,tile=4x2`, "-frames:v", "1", "-q:v", "4", file(id, "sheet.jpg")]);
        return write({ ...meta, status: "ready", width: info.width, height: info.height, duration: Math.round(info.duration * 10) / 10, trim, error: undefined });
      }
      // A picture: a JPEG still for the grid, and its size so a crop can be planned.
      const dims = await probeVideo(src);
      await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-frames:v", "1", "-vf", "scale='min(720,iw)':-2", "-q:v", "4", file(id, "poster.jpg")]);
      return write({ ...meta, status: "ready", width: dims.width, height: dims.height, error: undefined });
    } catch (err) {
      return write({ ...meta, status: "error", error: String(err.message || err).slice(0, 300) });
    }
  }

  /** Record that a card was cut from this capture, so the inbox shows what's still unused. */
  async function use(id, cardId) {
    const meta = await get(id);
    if (!meta) throw new Error(`No capture ${id}.`);
    if (!meta.usedBy.includes(cardId)) meta.usedBy.push(cardId);
    return write(meta);
  }

  async function update(id, patch) {
    const meta = await get(id);
    if (!meta) throw new Error(`No capture ${id}.`);
    if (patch.note !== undefined) meta.note = String(patch.note).slice(0, 500);
    if (patch.skip !== undefined) meta.skip = patch.skip === true;
    return write(meta);
  }

  async function remove(id) {
    if (!(await get(id))) throw new Error(`No capture ${id}.`);
    await fs.rm(dir(id), { recursive: true, force: true });
  }

  return { root, dir, file, get, list, add, prepare, use, update, remove };
}
