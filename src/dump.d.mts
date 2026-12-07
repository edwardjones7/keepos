export const W: number;
export const H: number;
export interface DumpFrame { capture: string; start?: number; seconds?: number; focus?: [number, number]; zoom?: number; aspect?: "4:5" | "9:16" | "source"; caption?: string }
export function cropBox(w: number, h: number, opts?: { focus?: unknown; zoom?: number; aspect?: number }): { cw: number; ch: number; x: number; y: number };
export function validateDump(frames: unknown[]): string[];
export function renderDump(frames: DumpFrame[], opts: { captures: import("./captures.mjs").CaptureStore; outDir: string }): Promise<string[]>;
