import type { Post } from "./posts.mjs";
export type FilmPlatform = "tt" | "ig" | "yt" | "x";
export interface Film {
  id: string;
  at: number;
  updatedAt?: number;
  title: string;
  /** What to code or make. */
  make: string;
  opening: string;
  payoff: string;
  /** What posting it would tell us. */
  tests: string;
  words?: Partial<Record<FilmPlatform, string>>;
  platforms: FilmPlatform[];
  sequelTo?: string;
  day?: string;
  /** The post it became. */
  key?: string | null;
  dropped?: string | null;
  droppedBy?: "owner" | "herald";
  status: "open" | "posted" | "dropped";
}
export interface HitStep { id: string; do: string; words?: string; platform?: FilmPlatform }
export interface HitPlan { key: string; at?: number; steps?: HitStep[]; done?: Record<string, number>; closedAt?: number }
export interface Hit { key: string; keys: string[]; at: number; caption: string; steps: (HitStep & { done: boolean })[]; byHerald: boolean; left: number; closed: boolean; waiting: boolean }
export interface ResultRow { at: number; discord?: number; stars?: number; waitlist?: number; waitlistSeen?: string }
export type ResultField = "discord" | "stars" | "waitlist";
export const FILM_PLATFORMS: FilmPlatform[];
export const MAX_OPEN: number;
export const HIT_ASKS: number;
export const HIT_SHOWS: number;
export const RESULTS: Record<ResultField, string>;
export function validFilm(id: unknown): id is string;
export function validDay(d: unknown): d is string;
export function stepId(s: string): string;
export function defaultSteps(): HitStep[];
export function hitsOf(posts: Post[], drops: Map<string, string[]>, plans: Map<string, HitPlan>, now: number): Hit[];
export function readResults(dataDir: string): Promise<ResultRow[]>;
export function resultChange(rows: ResultRow[], field: ResultField, from: number, to: number): number | undefined;
export function resultsDuring(rows: ResultRow[], at: number, span?: number): Partial<Record<ResultField, number>> | undefined;
export function filmStore(dataDir: string): {
  root: string;
  get(id: string): Promise<Film | undefined>;
  list(): Promise<Film[]>;
  create(fields: Omit<Film, "id" | "at" | "status">): Promise<{ id: string }>;
  update(id: string, patch: Partial<Film>): Promise<unknown>;
  setOwner(id: string, patch: { key?: string; day?: string; dropped?: string }): Promise<unknown>;
  setHit(key: string, steps: Omit<HitStep, "id">[]): Promise<unknown>;
  tick(key: string, id: string, done: boolean): Promise<unknown>;
  closeHit(key: string): Promise<unknown>;
  plans(): Promise<Map<string, HitPlan>>;
};
