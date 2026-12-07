// Types for src/linkedin-alerts.mjs.
export interface AlertJob { id: string; title: string; company: string; locations: string[]; url: string }
export interface AlertState {
  /** Mail keys already read ("<uidValidity>:<uid>"). */
  mails: string[];
  jobs: Record<string, AlertJob & { posted: number; alert: string }>;
  lastMailAt?: number;
}
export const ALERT_SENDERS: string[];
export function jobsFromAlert(text: string): AlertJob[];
export function alertName(subject: string): string;
export function readAlerts(dataDir: string): Promise<AlertState>;
export function addAlert(state: AlertState, mail: { key: string; date: number; subject: string }, jobs: AlertJob[], now?: number): number;
export function writeAlerts(dataDir: string, state: AlertState): Promise<void>;
export function alertPostings(dataDir: string): Promise<{ company: string; title: string; locations: string[]; url: string; posted: number; source: "linkedin"; notes: string }[]>;
