export interface RedditThread {
  id: string;
  sub: string;
  title: string;
  body: string;
  author: string;
  url: string;
  at: number;
  comments: number;
  score: number;
  matched?: string[];
}

export interface RedditReply {
  id: string;
  at: number;
  status: "new" | "asked" | "posting" | "posted" | "dropped" | "expired" | "failed";
  by: string;
  threadId: string;
  sub: string;
  title: string;
  url: string;
  threadAt: number;
  text: string;
  why: string;
  mentions: boolean;
  /** Set when the owner changed it first: what Virgil wrote, so he can learn from the edit. */
  draft?: string;
  reason?: string;
  messageId?: number;
  postedAt?: number;
  /** Posted by hand from the dashboard (no API login yet), not by the service. */
  manual?: boolean;
  commentId?: string;
  permalink?: string;
  score?: number;
  removed?: boolean;
  result?: string;
  decidedAt?: number;
}

export interface SubNote {
  promo: "ok" | "no" | "unknown";
  note: string;
  at: number;
}

export const DEFAULT_SUBS: string[];
export const DEFAULT_TERMS: string[];
export const MAX_THREAD_AGE_H: number;
export const MENTION_GAP_DAYS: number;
export const MAX_MENTIONS_IN_TEN: number;
export const MAX_REPLY: number;
export const EXPIRES_H: number;
export function subsFromEnv(v?: string): string[];
export function termsFromEnv(v?: string): string[];
export function dailyCap(): number;
export function productUrl(): string;
export function redditDir(dataDir: string): string;
export function readJson<T>(dataDir: string, f: string, fallback: T): Promise<T>;
export function writeJson(dataDir: string, f: string, v: unknown): Promise<void>;
export function replyId(): string;
export function loadReply(dataDir: string, id: string): Promise<RedditReply | undefined>;
export function saveReply(dataDir: string, r: RedditReply): Promise<void>;
export function allReplies(dataDir: string): Promise<RedditReply[]>;
export function isWaiting(r: RedditReply, now?: number): boolean;
export function termsIn(text: string, terms?: string[]): string[];
export function threadFromPost(p: any, now?: number): RedditThread | undefined;
export function mentionsProduct(text: string): boolean;
export function discloses(text: string): boolean;
export function checkReply(
  r: Pick<RedditReply, "text" | "threadAt" | "threadId" | "sub"> & Partial<RedditReply>,
  others: RedditReply[],
  opts?: { now?: number; cap?: number; sub?: SubNote; url?: string; posting?: boolean },
): string[];
export function canPost(): boolean;
export function canRead(): boolean;
export function redditGet(p: string): Promise<any>;
export function newPosts(sub: string, limit?: number): Promise<any[]>;
export function threadText(id: string): Promise<{ post: any; comments: string[] }>;
export function subRules(sub: string): Promise<string[]>;
export function postComment(threadId: string, text: string): Promise<{ commentId: string; permalink: string }>;
export function commentStats(ids: string[]): Promise<Record<string, { score: number; removed: boolean }>>;
export function stats(replies: RedditReply[], now?: number): { posted: number; week: number; mentions: number; points: number; removed: number; skipped: number; edited: number };
