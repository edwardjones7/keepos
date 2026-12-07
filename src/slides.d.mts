export interface Slide {
  kind: "hook" | "statement" | "payoff" | "artifact" | "bars" | "sheet" | "cover" | "editorial" | "cta" | "art" | "clip";
  /** art: a slide Maker designs itself. {{logo:slug}}, {{wordmark:slug}} and {{image}} become data URIs. */
  html?: string;
  css?: string;
  /** art: render the slide's CSS animations to an MP4 of this many seconds (clamped to 3 to 15) instead of a still. */
  video?: { seconds: number };
  /** clip: a recording add_artifact already cut to the slide size, by its file name. */
  clip?: string;
  /** cta: the comment keyword. */
  keyword?: string;
  /** editorial blocks, one per slide. Lines take ==highlights==. */
  window?: { name?: string; lines?: string[] };
  list?: { title: string; text?: string; logo?: string }[];
  stat?: { value: string; label?: string };
  compare?: { before: { title: string; items?: string[] }; after: { title: string; items?: string[] } };
  label?: string;
  /** cover: the brand's real wordmark by slug (`logo`), or plain text (`wordmark`), the highlighted bar, and up to two logo slugs. */
  logo?: string;
  wordmark?: string;
  bar?: string;
  icons?: string[];
  /** editorial: a row of real logos, like the stack a thing is built on. */
  logos?: string[];
  logosLabel?: string;
  /** editorial: mono line above the headline, a source excerpt (==text== highlights), and label/value chips. */
  kicker?: string;
  source?: { title?: string; meta?: string; lines?: string[] };
  chips?: [string, string][];
  headline?: string;
  body?: string[] | string;
  closing?: string;
  spec?: string[];
  image?: string;
  imageHeight?: number;
  caption?: string;
  bars?: { label: string; value: number; display?: string; hot?: boolean }[];
  rows?: [string, string][];
}

export interface Carousel {
  footer?: string;
  slides: Slide[];
}

export function validateCarousel(spec: Carousel): string[];
export function validatePost(spec: Carousel): string[];
export function slideHtml(
  slide: Slide,
  opts: { index: number; total: number; footer?: string; media?: string; logos?: Record<string, string> },
): string;
export function renderCarousel(spec: Carousel, dir: string): Promise<string[]>;

export interface VideoInfo {
  codec?: string;
  width?: number;
  height?: number;
  pixFmt?: string;
  fps: number;
  duration: number;
}
export const VIDEO_MIN: number;
export const VIDEO_MAX: number;
/** Seconds a moving slide holds its finished state: a quarter second a word, 4 to 9. */
export function holdFor(words: number): number;
/** A moving slide's length: what it asked for, or its last animation plus the hold, within 3 to 15 seconds. */
export function slideSeconds(asked: number | undefined, lastAnimationMs: number, words: number): number;
export function isVideoSlide(slide: Slide): boolean;
export function isVideoAsset(name: string): boolean;
export function posterOf(name: string): string;
export function framesOf(name: string): string;
/** The slides as one silent 1080x1920 video, for a Reel that carries a song. */
export function renderReel(dir: string, assets: string[], out: string): Promise<{ seconds: number }>;
export function probeVideo(file: string): Promise<VideoInfo>;
/** Runs ffmpeg or ffprobe and resolves with its stdout. */
export function runTool(tool: string, args: string[]): Promise<string>;
export function transcodeClip(src: string, out: string, opts?: { start?: number; seconds?: number; fit?: "cover" | "contain" }): Promise<VideoInfo>;
