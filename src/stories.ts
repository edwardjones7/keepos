import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { graphCall } from "./instagram.ts";

/**
 * Instagram Stories. Both the story and its numbers are gone after a day, so each is read while it's up
 * and the last reading is kept. Separate from posts (src/posts.mjs): a story has no usual to beat.
 */
export interface Story { id: string; at: number; kind: "image" | "video"; permalink?: string; thumb?: boolean; n?: Record<string, number>; readAt?: number }
export interface StoryFile { at?: number; error?: string; stories: Story[] }

const file = path.join(config.dataDir, "content", "pulse", "stories.json");
export async function readStories(): Promise<StoryFile> {
  const raw = await fs.readFile(file, "utf8").catch((e) => {
    if (e.code === "ENOENT") return '{"stories":[]}';
    throw e;
  });
  return JSON.parse(raw) as StoryFile;
}

const METRICS = ["views", "reach", "replies", "shares", "follows", "profile_visits"];
type Insight = { data: { name: string; values?: { value: number }[]; total_value?: { value?: number; breakdowns?: { results?: { dimension_values: string[]; value: number }[] }[] } }[] };

/** Instagram refuses the lot over one metric it won't give, so each is asked for on its own. */
async function numbers(id: string, token: string): Promise<Record<string, number>> {
  const n: Record<string, number> = {};
  const ask = (extra: Record<string, string>) => graphCall<Insight>("GET", `/${id}/insights`, { ...extra, access_token: token }).catch(() => undefined);
  await Promise.all(METRICS.map(async (metric) => {
    const r = await ask({ metric });
    const v = r?.data[0]?.total_value?.value ?? r?.data[0]?.values?.[0]?.value;
    if (v !== undefined) n[metric] = v;
  }));
  const nav = await ask({ metric: "navigation", breakdown: "story_navigation_action_type" });
  for (const r of nav?.data[0]?.total_value?.breakdowns?.[0]?.results ?? []) n[r.dimension_values[0]!.toLowerCase()] = r.value;
  return n;
}

interface IgStory { id: string; media_type?: string; media_url?: string; thumbnail_url?: string; permalink?: string; timestamp?: string }
/** `saveThumb` writes the picture where the posts keep theirs. Only the one poll calls this, so nothing else writes the file. */
export async function pollStories(token: string, userId: string, saveThumb: (id: string, url: string) => Promise<void>): Promise<void> {
  const f = await readStories();
  try {
    const { data } = await graphCall<{ data: IgStory[] }>("GET", `/${userId}/stories`, { fields: "id,media_type,media_url,thumbnail_url,permalink,timestamp", access_token: token });
    for (const s of data) {
      if (!s.timestamp) continue;
      let mine = f.stories.find((x) => x.id === s.id);
      if (!mine) f.stories.unshift((mine = { id: s.id, at: Date.parse(s.timestamp), kind: s.media_type === "VIDEO" ? "video" : "image", permalink: s.permalink }));
      const pic = s.thumbnail_url ?? (s.media_type === "VIDEO" ? undefined : s.media_url);
      if (!mine.thumb && pic) mine.thumb = await saveThumb(s.id, pic).then(() => true, () => false);
      const n = await numbers(s.id, token);
      // A failed reading near the end mustn't replace the last good one.
      if (Object.keys(n).length) Object.assign(mine, { n: { ...mine.n, ...n }, readAt: Date.now() });
    }
    f.stories = f.stories.sort((a, b) => b.at - a.at).slice(0, 300);
    f.at = Date.now();
    delete f.error;
  } catch (err) {
    f.error = (err as Error).message.slice(0, 200);
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.tmp`, JSON.stringify(f, null, 1));
  await fs.rename(`${file}.tmp`, file);
}
