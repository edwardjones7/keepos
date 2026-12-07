export const SET_ASIDE: number;
export const B_LIVE: string[];
export const CHECKPOINT_KINDS: string[];

export interface IncomeEntry {
  id: string;
  at: number;
  paidOn: string; // YYYY-MM-DD
  amount: number;
  source: string;
  hours?: number;
  posting?: string;
  note?: string;
  by: "hunter" | "owner";
}
export interface IncomeSource { source: string; total: number; payments: number; hours?: number; perHour?: number; first: string; last: string }
export interface IncomeSummary { total: number; month: number; setAside: number; setAsideRate: number; sources: IncomeSource[] }
export interface Checkpoint { id: string; date: string; text: string; kind: string; ifMissed?: string; met: boolean; auto: boolean; daysLeft: number }

export function incomeEntries(dataDir: string): Promise<IncomeEntry[]>;
export function addIncome(dataDir: string, who: "hunter" | "owner", a: Record<string, unknown>, today: string): Promise<IncomeEntry>;
export function removeIncome(dataDir: string, id: string): Promise<void>;
export function bridgeLive(postings: Record<string, { track?: string; stage?: string }>, entries: IncomeEntry[]): boolean;
export function incomeSummary(entries: IncomeEntry[], today: string): IncomeSummary;
export function checkpoints(dataDir: string, today: string, facts: { bLive: boolean; aInterview: boolean }): Promise<Checkpoint[]>;
export function setCheckpoint(dataDir: string, a: Record<string, unknown>): Promise<unknown>;
export function markCheckpoint(dataDir: string, id: string, done: boolean): Promise<void>;
