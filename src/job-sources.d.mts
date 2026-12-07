export interface SourcePosting {
  company: string;
  title: string;
  locations: string[];
  url: string;
  posted?: number;
  source: string;
  notes?: string;
  description?: string;
}

export function htmlText(html: string | undefined, n?: number): string;
export function experienceYears(text: string | undefined): number | null;
export function triage(p: { title?: string; notes?: string; description?: string }): string | null;
export function parseWorkday(url: string): { host: string; tenant: string; site: string } | null;
export function workdayPosted(text: string | undefined, now?: number): number | undefined;
export function workdayPostings(board: { host: string; tenant: string; site: string }, company: string): Promise<SourcePosting[]>;
export function workdayText(url: string): Promise<string>;
export function smartPostings(companyId: string): Promise<SourcePosting[]>;
export function smartText(url: string): Promise<string>;
export function hnFromThread(item: { children?: { id: number; author?: string; text?: string; created_at?: string; created_at_i?: number }[] }): SourcePosting[];
export function hnLatestThread(): Promise<unknown>;
export function hnText(url: string): Promise<string>;
