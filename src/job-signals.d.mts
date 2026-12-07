// Types for src/job-signals.mjs (plain JS so the jobs MCP server can run it with bare `node`).
export type SignalKind = "hn-job" | "funding" | "form-d" | "linkedin";
export interface Signal {
  id: string;
  kind: SignalKind;
  company: string;
  title: string;
  url: string;
  at: number;
  text?: string;
  likes?: number;
  amount?: number;
  location?: string;
  tags?: string[];
  people?: { name: string; role: string }[];
  author?: { name: string; headline: string; url: string };
  seenAt?: number;
}
export interface SignalSource {
  at?: number;
  found?: number;
  added?: number;
  total?: number;
  error?: string;
}
export const SIGNAL_LABELS: Record<string, string>;
export function signalId(kind: string, key: string): string;
export function isHot(s: Signal, now?: number): boolean;
export function hnJobFromHit(h: Record<string, unknown>): Signal | null;
export function amountIn(text: string): number | undefined;
export function fundingFromItem(item: string): Signal | null;
export function parseFormD(xml: string): {
  company: string; city: string; state: string; industry: string; amendment: boolean; young: boolean; pooledFund: boolean; amount: number;
  people: { name: string; role: string }[];
};
export function linkedinFromItem(x: Record<string, unknown>, now?: number): Signal | null;
export function readJson<T>(dataDir: string, f: string, fallback: T): Promise<T>;
export function writeJson(dataDir: string, f: string, v: unknown): Promise<void>;
export function refreshSignals(
  dataDir: string,
  opts?: { secContact?: string; apifyToken?: string; apifyBudget?: () => Promise<{ used: number; cap: number } | undefined>; now?: number; force?: boolean },
): Promise<Signal[]>;
export function companyIn(title: string): string;
