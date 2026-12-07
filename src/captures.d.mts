export interface Capture {
  id: string;
  kind: "video" | "image";
  /** The file as it came in, inside the capture's folder. */
  original: string;
  /** Its name when it was dropped. */
  name: string;
  size: number;
  from: string;
  note: string;
  at: number;
  status: "processing" | "ready" | "error";
  error?: string;
  /** Cards cut from it. */
  usedBy: string[];
  /** Herald looked and passed on it (nothing to post, or private data). */
  skip?: boolean;
  width?: number;
  height?: number;
  duration?: number;
  /** The auto-trim: where preview.mp4 starts in the original, and how long it runs. */
  trim?: { start: number; seconds: number };
}

export const TRIM_MIN: number;
export const TRIM_MAX: number;
export const IMAGE_EXT: string[];
export const VIDEO_EXT: string[];
export function bestWindow(scores: number[], duration: number, opts?: { target?: number; step?: number }): { start: number; seconds: number };

export interface CaptureStore {
  root: string;
  dir(id: string): string;
  file(id: string, name: string): string;
  get(id: string): Promise<Capture | undefined>;
  list(): Promise<Capture[]>;
  add(src: string, opts?: { name?: string; from?: string; note?: string; move?: boolean }): Promise<Capture>;
  prepare(id: string): Promise<Capture>;
  use(id: string, cardId: string): Promise<Capture>;
  update(id: string, patch: { note?: string; skip?: boolean }): Promise<Capture>;
  remove(id: string): Promise<void>;
}

export function captureStore(dataDir: string): CaptureStore;
