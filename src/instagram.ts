// Instagram API with Instagram Login (graph.instagram.com).
// Publishing is two-phase: create a media container from a public JPEG or MP4 URL, wait until
// Instagram has fetched (and for video, transcoded) it, then publish the container.
// Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing

const GRAPH = "https://graph.instagram.com";
/** Instagram API with Facebook Login: the only route to Instagram's music library (src/ig-music.ts). */
export const FB_GRAPH = "https://graph.facebook.com/v23.0";

const METRICS = ["reach", "views", "saved", "shares", "likes", "comments", "follows", "profile_visits"];
/** What each kind of post has. Reels aren't given follows or profile visits, feed posts have no watch time. */
const METRICS_FOR = {
  feed: METRICS,
  reel: ["reach", "views", "saved", "shares", "likes", "comments", "ig_reels_avg_watch_time", "reels_skip_rate"],
};
/** Reel metrics this API version refused, so one refusal doesn't cost a call per metric every time. */
const refusedOnReels = new Set<string>();

export class InstagramError extends Error {}

/** Video by its file extension, which media.put keeps on every upload. */
export const isVideoUrl = (url: string): boolean => /\.(mp4|mov)$/i.test(new URL(url).pathname);

export interface Published {
  mediaId: string;
  permalink?: string;
}

export interface RecentMedia {
  id: string;
  caption?: string;
  media_type?: string;
  permalink?: string;
  timestamp?: string;
}

export class Instagram {
  constructor(
    private readonly token: string,
    private readonly userId: string,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly graph = GRAPH,
  ) {}

  /**
   * A Reel with a song from Instagram's library attached (the Audio API). Only works on the Facebook
   * Login graph. The slides have no sound of their own, so the song plays at full volume over them.
   */
  async publishReel(url: string, caption: string, audioId: string): Promise<Published> {
    const containerId = await this.createContainer({
      media_type: "REELS", video_url: url, share_to_feed: "true", caption,
      audio_configuration: JSON.stringify({ audio_id: audioId, audio_volume: 100, video_volume: 0 }),
    });
    await this.waitUntilReady(containerId, true);
    const { id: mediaId } = await this.call<{ id: string }>("POST", `/${this.userId}/media_publish`, { creation_id: containerId });
    const { permalink } = await this.call<{ permalink?: string }>("GET", `/${mediaId}`, { fields: "permalink" }).catch(() => ({ permalink: undefined }));
    return { mediaId, permalink };
  }

  /**
   * One URL = a single post, 2 to 10 = carousel. URLs must be public JPEGs or MP4s. A lone video goes
   * out as a Reel, since that's the only single-video post the API still makes.
   */
  async publish(urls: string[], caption: string): Promise<Published> {
    let containerId: string;
    const video = urls.some(isVideoUrl);
    if (urls.length === 1) {
      const [url] = urls;
      containerId = await this.createContainer(
        video ? { media_type: "REELS", video_url: url, share_to_feed: "true", caption } : { image_url: url, caption },
      );
    } else {
      const children: { id: string; video: boolean }[] = [];
      for (const url of urls) {
        const v = isVideoUrl(url);
        const params: Record<string, string> = v ? { media_type: "VIDEO", video_url: url, is_carousel_item: "true" } : { image_url: url, is_carousel_item: "true" };
        children.push({ id: await this.createContainer(params), video: v });
      }
      await Promise.all(children.map((c) => this.waitUntilReady(c.id, c.video)));
      containerId = await this.createContainer({ media_type: "CAROUSEL", children: children.map((c) => c.id).join(","), caption });
    }
    await this.waitUntilReady(containerId, video);

    const { id: mediaId } = await this.call<{ id: string }>("POST", `/${this.userId}/media_publish`, {
      creation_id: containerId,
    });
    const { permalink } = await this.call<{ permalink?: string }>("GET", `/${mediaId}`, { fields: "permalink" }).catch(
      () => ({ permalink: undefined }),
    );
    return { mediaId, permalink };
  }

  /** The latest posts, for telling "failed" apart from "posted but the reply was lost". */
  async recent(): Promise<RecentMedia[]> {
    const { data } = await this.call<{ data: RecentMedia[] }>("GET", `/${this.userId}/media`, {
      fields: "id,caption,permalink,timestamp",
      limit: "10",
    });
    return data;
  }

  /** Everything on the account, newest first, up to `max`. Includes posts made outside Herald. */
  async history(max = 100): Promise<RecentMedia[]> {
    const { data } = await this.call<{ data: RecentMedia[] }>("GET", `/${this.userId}/media`, {
      fields: "id,caption,media_type,permalink,timestamp",
      limit: String(max),
    });
    return data;
  }

  /**
   * A post's numbers. Instagram rejects the whole request if one metric doesn't apply to that media
   * type, so after a refusal this asks one at a time and keeps whatever it's given.
   */
  async insights(mediaId: string, kind: "feed" | "reel" = "feed"): Promise<Record<string, number>> {
    const wanted = METRICS_FOR[kind].filter((m) => kind !== "reel" || !refusedOnReels.has(m));
    const read = async (metric: string) => {
      const { data } = await this.call<{ data: { name: string; values?: { value: number }[]; total_value?: { value: number } }[] }>("GET", `/${mediaId}/insights`, { metric });
      return Object.fromEntries(data.map((d) => [d.name, d.total_value?.value ?? d.values?.[0]?.value ?? 0]));
    };
    try {
      return await read(wanted.join(","));
    } catch (err) {
      const no: string[] = [];
      const parts = await Promise.all(wanted.map((m) => read(m).catch((e) => {
        if (/metric|\(code 100\)/i.test((e as Error).message)) no.push(m);
        return {};
      })));
      const merged = Object.assign({}, ...parts) as Record<string, number>;
      if (!Object.keys(merged).length) throw err;
      // The default kind is also asked about Reels (src/publish.ts), so what it's refused varies by post.
      if (kind === "reel") for (const m of no) refusedOnReels.add(m);
      return merged;
    }
  }

  /** Comment text only. No usernames: the ledger counts signals, it doesn't track people. */
  async comments(mediaId: string): Promise<{ id: string; text: string }[]> {
    const { data } = await this.call<{ data: { id: string; text: string }[] }>("GET", `/${mediaId}/comments`, { fields: "id,text", limit: "50" });
    return data;
  }

  private async createContainer(params: Record<string, string>): Promise<string> {
    const { id } = await this.call<{ id: string }>("POST", `/${this.userId}/media`, params);
    return id;
  }

  /**
   * Images are usually FINISHED at once, so they're polled briefly. Instagram transcodes video itself,
   * which takes minutes; Meta says to poll about once a minute for up to five, so video waits that long
   * at a gentler pace that stays well inside the API's hourly call limit.
   */
  private async waitUntilReady(containerId: string, video = false): Promise<void> {
    const [attempts, every] = video ? [20, 15_000] : [10, 1500];
    const kind = video ? "video" : "image";
    for (let attempt = 0; attempt < attempts; attempt++) {
      const { status_code, status } = await this.call<{ status_code: string; status?: string }>("GET", `/${containerId}`, {
        fields: "status_code,status",
      });
      if (status_code === "FINISHED") return;
      if (status_code === "ERROR" || status_code === "EXPIRED") {
        throw new InstagramError(`Instagram couldn't process the ${kind} (container ${status_code}${status ? `: ${status}` : ""})`);
      }
      await this.sleep(every);
    }
    throw new InstagramError(`Instagram took too long to process the ${kind}`);
  }

  private async call<T>(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<T> {
    return graphCall<T>(method, path, { ...params, access_token: this.token }, this.graph);
  }
}

/** Exchanges a long-lived token (at least 24h old) for a fresh one valid 60 days. */
export async function refreshToken(token: string): Promise<{ token: string; expiresAt: number }> {
  const res = await graphCall<{ access_token: string; expires_in: number }>("GET", "/refresh_access_token", {
    grant_type: "ig_refresh_token",
    access_token: token,
  });
  return { token: res.access_token, expiresAt: Date.now() + res.expires_in * 1000 };
}

export async function graphCall<T>(method: "GET" | "POST", path: string, params: Record<string, string>, base = GRAPH): Promise<T> {
  const query = new URLSearchParams(params);
  const res =
    method === "GET"
      ? await fetch(`${base}${path}?${query}`, { signal: AbortSignal.timeout(60_000) })
      : await fetch(`${base}${path}`, { method: "POST", body: query, signal: AbortSignal.timeout(60_000) });
  const body = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; code?: number } };
  if (!res.ok || body.error) {
    const e = body.error;
    throw new InstagramError(e?.message ? `${e.message}${e.code ? ` (code ${e.code})` : ""}` : `HTTP ${res.status}`);
  }
  return body;
}
