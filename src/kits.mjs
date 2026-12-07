import fs from "node:fs/promises";
import path from "node:path";
import { renderDump } from "./dump.mjs";
import { runTool, stills } from "./slides.mjs";

/**
 * A kit: one post made ready for TikTok and YouTube Shorts, for the owner to upload himself. Files plus the
 * words for each, kept under the post (ig:...) or card (3fa9c2) it came from. Nothing here uploads:
 * both platforms keep posts from unreviewed apps private, so an upload by hand is the one that's seen.
 *
 * Cut from the original capture, or for a post with none, the clean clip Rook watched it from, which
 * carries no app's watermark.
 * Silent, because a song licensed on one app isn't licensed on the next; the owner adds the sound there.
 */
export const TIKTOK_MAX = 2200;
export const SHORTS_TITLE_MAX = 100;
export const validRef = (r) => typeof r === "string" && (/^[0-9a-f]{6}$/.test(r) || /^(ig|x|tt|yt):[\w-]{1,64}$/.test(r));

export function kitStore(dataDir) {
  const root = path.join(dataDir, "content", "kits");
  const dir = (ref) => {
    if (!validRef(ref)) throw new Error(`bad kit: ${ref}`);
    return path.join(root, ref.replace(":", "-"));
  };
  const get = (ref) => fs.readFile(path.join(dir(ref), "kit.json"), "utf8").then(JSON.parse, () => undefined);

  async function list() {
    const names = await fs.readdir(root).catch(() => []);
    const all = await Promise.all(names.map((n) => fs.readFile(path.join(root, n, "kit.json"), "utf8").then(JSON.parse, () => undefined)));
    return all.filter(Boolean).sort((a, b) => b.at - a.at);
  }

  /** `frames` are cut 9:16 from captures; `pictures` are finished files copied in as a TikTok photo post; `clip` is a finished tall video, used whole. */
  async function make(ref, { tiktok, shorts, sound, frames = [], pictures = [], clip, captures }) {
    const old = await get(ref);
    await fs.mkdir(dir(ref), { recursive: true });
    let files = old?.files ?? [];
    if (frames.length) {
      files = await renderDump(frames.map((f) => ({ ...f, aspect: "9:16" })), { captures, outDir: dir(ref) });
    } else if (clip) {
      const out = path.join(dir(ref), "clip.mp4");
      await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", clip, "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-shortest", "-movflags", "+faststart", out]);
      await stills(out);
      files = ["clip.mp4"];
    } else if (pictures.length) {
      files = [];
      for (const [i, src] of pictures.entries()) {
        const name = `slide-${String(i + 1).padStart(2, "0")}${path.extname(src).toLowerCase()}`;
        await fs.copyFile(src, path.join(dir(ref), name));
        files.push(name);
      }
    }
    const kit = { ...old, ref, at: Date.now(), files, ...(tiktok ? { tiktok } : {}), ...(shorts ? { shorts } : {}), ...(sound ? { sound } : {}) };
    const tmp = path.join(dir(ref), `kit.${process.pid}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(kit, null, 1));
    await fs.rename(tmp, path.join(dir(ref), "kit.json"));
    return kit;
  }

  /** A kit's file by bare name, so no request can reach anything else. */
  function file(ref, name) {
    return validRef(ref) && /^[\w-]+\.(?:poster\.|frames\.)?(?:mp4|jpg|png)$/.test(name) ? path.join(dir(ref), name) : undefined;
  }
  return { root, dir, get, list, make, file };
}
