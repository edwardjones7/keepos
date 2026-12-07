export interface WatchPost {
  handle: string;
  at: number;
  format: "carousel" | "reel" | "video" | "image";
  slides?: number;
  videoSlides?: number;
  likes: number;
  comments: number;
  views?: number;
  engagement: number;
  hook: string;
  keyword?: string;
  url: string;
  lift?: number;
}
export interface WatchResult {
  at: number;
  days: number;
  handles: string[];
  missing: string[];
  medians: Record<string, number>;
  ranked: (WatchPost & { lift: number })[];
  cached?: boolean;
}
export function parseWatchlist(markdown: string): string[];
export function keywordOffer(caption: string): string | undefined;
export function shapePost(p: Record<string, any>): WatchPost;
export function rank(posts: WatchPost[]): { medians: Record<string, number>; ranked: (WatchPost & { lift: number })[] };
export function watchlistPosts(dataDir: string, handles: string[], opts?: { days?: number; token?: string; now?: number; fetchPosts?: (handles: string[], days: number) => Promise<unknown[]> }): Promise<WatchResult>;
export function describeWatchlist(r: WatchResult, top?: number): string;
