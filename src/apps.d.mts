export const PROJECTS_DIR: string;
export const STAGES: string[];
export interface TrackedApp {
  name: string;
  note: string;
  repo: string;
  stage: string;
  summary: string;
  synced: string;
  state: string;
}
export interface AppWithPush extends TrackedApp {
  url: string;
  private?: boolean;
  homepage?: string;
  pushedAt?: string;
  behind?: boolean;
  error?: string;
}
export function parseRepo(input: string): string;
export function repoMeta(repo: string): Promise<{ repo: string; url: string; description: string; homepage: string; private: boolean; pushedAt: string }>;
export function trackedApps(vaultDir: string): TrackedApp[];
export function findApp(vaultDir: string, q: string): TrackedApp | undefined;
export function appsWithPushes(vaultDir: string): Promise<AppWithPush[]>;
export function repoDigest(input: string, opts?: { since?: string; full?: boolean }): Promise<{ meta: Record<string, unknown>; text: string }>;
export function recentCommits(input: string, sinceIso: string): Promise<{ date: string; sha: string; message: string }[]>;
