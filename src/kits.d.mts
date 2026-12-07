export interface Kit {
  ref: string;
  at: number;
  files: string[];
  tiktok?: string;
  /** `music` is the mood Herald wants its Short's song to have, as search words. */
  shorts?: { title: string; description?: string; music?: string };
  /** What kind of sound to add in the app, since the files are silent. */
  sound?: string;
}
export interface KitStore {
  root: string;
  dir(ref: string): string;
  get(ref: string): Promise<Kit | undefined>;
  list(): Promise<Kit[]>;
  file(ref: string, name: string): string | undefined;
}
export const TIKTOK_MAX: number;
export const SHORTS_TITLE_MAX: number;
export function validRef(r: unknown): r is string;
export function kitStore(dataDir: string): KitStore;
