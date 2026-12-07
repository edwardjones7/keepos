export type PostPlatform = "ig" | "x" | "tt" | "yt";
export interface Post {
  /** "ig:<media id>", "tt:" and "yt:<video id>", or "x:<hash of the text>" since X's logged-out page shows no ids. */
  key: string;
  platform: PostPlatform;
  kind: "reel" | "carousel" | "image" | "text";
  at: number;
  caption: string;
  permalink?: string;
  /** The Herald card it came from. Without one, the owner put it up himself. */
  cardId?: string;
  captures?: string[];
  seenAt: number;
  /** Deleted or archived. */
  goneAt?: number;
  thumb?: string;
  watched?: Watched;
  reactedAt?: number;
  reactTries?: number;
  breakoutAt?: number;
  secondWindAt?: number;
}
/** What was made from the post so Herald can look at it: file names inside its media folder. */
export interface Watched {
  files: string[];
  duration?: number;
  /** What speech-to-text heard. Song lyrics come out here too. */
  heard?: string;
  /** Where the video came from, when it wasn't this post on its own platform. */
  via?: string;
  /** A looked-for video that wasn't there yet, and when. */
  tries?: number;
  triedAt?: number;
  /** Why there's only a cover to look at. */
  missing?: string;
}
export interface Snap { key: string; at: number; age: number; n: Record<string, number> }
export interface FollowerRow { at: number; platform: PostPlatform; followers: number }
/** Herald's side, written by its pulse_note tool. */
export interface PostNote {
  key: string;
  read?: string;
  readAt?: number;
  tags?: string[];
  /** His guess at the 24 hour multiple of usual, made when he first saw it. */
  guess?: number;
  guessAt?: number;
  verdict?: string;
  verdictAt?: number;
  /** The same idea on another platform, when the words don't match. */
  sameAs?: string;
}
export interface Usual { usual?: number; n: number; basis: "age" | "final" }
export interface Standing { value: number; age: number; usual?: number; n?: number; basis?: "age" | "final"; mult?: number }
export type SnapsOf = (key: string) => Snap[];

export const HOUR: number;
export const DAY: number;
export const MIN_PEERS: number;
export function validKey(k: unknown): k is string;
export function snapEvery(age: number): number;
export function median(xs: number[]): number | undefined;
export function mainOf(n: Record<string, number> | undefined): number | undefined;
export function valueAt(snaps: Snap[], age: number): number | undefined;
export function usualAt(post: Post, posts: Post[], snapsOf: SnapsOf, age: number): Usual | undefined;
export function standing(post: Post, posts: Post[], snapsOf: SnapsOf): Standing | undefined;
export function isBreakout(post: Post, s: Standing | undefined): boolean;
export function isSecondWind(post: Post, snaps: Snap[], usual?: number): boolean;
export function followsDuring(post: Post, followers: FollowerRow[], span?: number): number | undefined;
export function dropsOf(posts: Post[], notes: Map<string, PostNote>): Map<string, string[]>;
export function dayMult(post: Post, posts: Post[], snapsOf: SnapsOf): number | undefined;
export function tagTable(posts: Post[], snapsOf: SnapsOf, notes: Map<string, PostNote>): { tag: string; n: number; mult: number }[];

export interface PostStore {
  root: string;
  all(): Promise<Post[]>;
  save(posts: Post[]): Promise<void>;
  snaps(): Promise<SnapsOf>;
  addSnap(row: Snap): Promise<void>;
  followers(): Promise<FollowerRow[]>;
  addFollowers(row: FollowerRow): Promise<void>;
  notes(): Promise<Map<string, PostNote>>;
  setNote(key: string, patch: Partial<PostNote>): Promise<PostNote>;
  mediaDir(key: string): string;
}
export function postStore(dataDir: string): PostStore;
