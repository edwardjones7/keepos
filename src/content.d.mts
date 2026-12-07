export type Platform = "ig" | "x";
export const PLATFORMS: Platform[];
export const X_MAX: number;
export function platformOf(card: Partial<Card> | undefined): Platform;
export type Theme = "my-setup" | "news" | "build" | "lesson" | "client-work" | "other";
export const THEMES: Theme[];
export const MAX_PER_THEME: number;
export type Stage = "idea" | "production" | "review" | "ready" | "posted" | "killed";

export interface Card {
  id: string;
  brand: string;
  stage: Stage;
  format: "carousel" | "image" | "reel";
  /** Instagram (posted by src/publish.ts once approved) or X (a draft the owner posts himself). Missing means ig. */
  platform?: Platform;
  /** The inbox captures (src/captures.mjs) this post was cut from. No capture, no card. */
  captures?: string[];
  title?: string;
  goal?: string;
  funnel?: string;
  bucket?: string;
  pillar?: string;
  /** What the post is about, for the topic cap: at most two of one theme in a week. */
  theme?: Theme;
  caption: string;
  /** File names inside the card's assets folder, in posting order. */
  assets: string[];
  script?: string;
  /** The same idea for other platforms. Drafts the owner posts by hand, so they're outside the approval hash. */
  formats?: Partial<Record<"xthread" | "linkedin" | "video" | "youtube" | "blog", string>>;
  /** The art direction in a few words, so the next post can go somewhere else. */
  look?: string;
  /** The carousel spec the assets were rendered from (src/slides.mjs). */
  spec?: unknown;
  keyword?: string;
  /** A song from Instagram's library, picked by the owner or auto-picked from trending. A post with one goes out as a Reel with it attached. */
  music?: Music;
  /** The owner took the song off, so the trending auto-pick skips this post. */
  musicOff?: boolean;
  sources: string[];
  flags: string[];
  postAt?: string;
  /** When the idea stops being worth posting (ISO date): the story's own deadline, or a few days after news broke. */
  expiresAt?: string;
  /** Why the stale sweep removed it, when it did. */
  stale?: string;
  createdAt: number;
  orbitId?: string;
  approval?: { hash: string; at: number; via: string };
  publish?: {
    claimedAt?: number;
    mediaId?: string;
    permalink?: string;
    postedAt?: number;
    error?: string;
    missedAt?: number;
    /** Sent by /post rather than the schedule, so it doesn't count toward the daily cap. */
    now?: boolean;
    dryRun?: boolean;
    /** The owner posted it himself and marked it posted. */
    byHand?: boolean;
  };
}

export interface Music {
  /** Instagram's audio id (GET /ig_audio). */
  id: string;
  title: string;
  artist?: string;
  cover?: string;
  durationMs?: number;
  /** Herald picked it from what's trending, not the owner. */
  auto?: boolean;
}

export type CardFields = Partial<Omit<Card, "id" | "stage" | "createdAt" | "approval" | "publish" | "music" | "musicOff" | "stale">>;

export type LeadKind = "comment" | "dm" | "want-help" | "call" | "sales-call" | "close";

export interface Lead {
  cardId?: string;
  keyword?: string;
  channel?: string;
  kind: LeadKind;
  /** Where it came from, so the same comment is never counted twice. */
  ref?: string;
  at?: number;
}

export interface Scoreboard {
  target: number;
  /** Newest week first: this week, then the three before it. */
  shippedByWeek: number[];
  leadsThisWeek: number;
  leadsByKind: Record<LeadKind, number>;
  buckets: { bucket: string; posts: number; leads: number; reach: number; saved: number; shares: number; follows: number; hunch: boolean }[];
  posts: { id: string; title?: string; bucket: string; postedAt: number; leads: number; metrics?: Record<string, number> }[];
  tiktok: Record<string, unknown>[];
  /** What's really on Instagram, hand-made posts included. Absent until the first sync. */
  account?: { total: number; lastPostAt?: number; recent: AccountPost[] };
}

export interface AccountPost {
  id: string;
  type?: string;
  at: number;
  caption?: string;
  permalink?: string;
  metrics?: Record<string, number>;
}

export const LEAD_KINDS: LeadKind[];
export function score(cards: Card[], metrics: Record<string, any>[], ledger: Lead[], now: number, history?: AccountPost[]): Scoreboard;
export const STAGES: Stage[];
export const AGENT_STAGES: Stage[];
export function isPublishable(card: Card, hash: string, enabledBrands: string[]): boolean;

export interface ContentStore {
  root: string;
  assetsDir(id: string): string;
  get(id: string): Promise<Card | undefined>;
  list(): Promise<Card[]>;
  create(fields: CardFields & { brand: string }): Promise<Card>;
  update(id: string, patch: CardFields): Promise<Card>;
  setMusic(id: string, music: Music | null): Promise<Card>;
  setStage(id: string, stage: Stage): Promise<Card>;
  /** Kills ideas and unapproved cards past staleAt; returns what it removed. */
  sweepStale(at?: number): Promise<Card[]>;
  hash(card: Card): Promise<string>;
  approve(id: string, via: string): Promise<Card>;
  revoke(id: string): Promise<Card>;
  canPublish(card: Card, enabledBrands: string[]): Promise<boolean>;
  backup(now?: Date): Promise<string>;
  importOrbit(doc: { ideas?: unknown[]; pieces?: unknown[] }): Promise<{ added: number; skipped: number }>;
  claim(id: string): Promise<Card>;
  markPosted(id: string, result: NonNullable<Card["publish"]>): Promise<Card>;
  markPostedByHand(id: string, link?: string): Promise<Card>;
  fail(id: string, error: string): Promise<Card>;
  release(id: string): Promise<Card>;
  noteMissed(id: string): Promise<Card>;
  addMetrics(row: { cardId: string; source?: string; [metric: string]: unknown }): Promise<void>;
  /** False when `ref` was already recorded. */
  addLead(row: Lead): Promise<boolean>;
  scoreboard(now?: number): Promise<Scoreboard>;
  saveHistory(posts: AccountPost[]): Promise<void>;
  addFeedback(row: Omit<Feedback, "at" | "title" | "look">): Promise<void>;
  feedback(days?: number): Promise<Feedback[]>;
}

/** `now` pins the clock in tests; it must match the clock the publish loop gets. */
export function contentStore(dataDir: string, options?: { now?: () => number }): ContentStore;

export interface Feedback {
  at: number;
  id?: string;
  title?: string;
  look?: string;
  kind: "approved" | "killed" | "edited" | "pulled back" | "said" | "made";
  via?: string;
  reason?: string;
  before?: string;
  after?: string;
  note?: string;
}
export function cardText(card: Partial<Card>): string[];
export function slopCheck(card: Partial<Card>): { hard: string[]; rhythm: string[]; blocking: boolean };

export const NEWS_IDEA_DAYS: number;
export const IDEA_DAYS: number;
/** When a card stops being worth making (ms), or undefined for never. */
export function staleAt(card: Pick<Card, "stage" | "createdAt" | "theme" | "expiresAt">): number | undefined;
