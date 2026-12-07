// Types for src/outreach.mjs (plain JS so the jobs MCP server can run it with bare `node`).
export type TargetStatus = "researching" | "ready" | "contacted" | "replied" | "interviewing" | "passed" | "dead";
export type EmailState = "waiting" | "sent" | "replied" | "bounced" | "dropped" | "expired" | "failed" | "sending" | "gone";
export interface OutreachPerson {
  name: string;
  role?: string;
  kind?: "founder" | "engineer" | "recruiter" | "other";
  linkedin?: string;
  email?: string;
  emailConfidence?: "verified" | "found" | "pattern" | "guess";
  why?: string;
}
export interface OutreachEmail {
  request: string;
  to: string;
  person?: string;
  role?: string;
  subject: string;
  at: number;
  followupOf?: string;
  inReplyTo?: boolean;
  status: EmailState;
  sentAt?: number;
  reply?: { at: number; uid: number; subject: string };
  messageId?: string;
  body?: string;
  brief?: string;
  edited?: boolean;
}
export interface OutreachTarget {
  id: string;
  company: string;
  domain?: string;
  why?: string;
  about?: string;
  score?: number;
  note?: string;
  source?: { kind: string; url?: string; signal?: string; posting?: string };
  people: OutreachPerson[];
  emails: OutreachEmail[];
  status: TargetStatus;
  passedByOwner: boolean;
  createdAt?: number;
  updatedAt?: number;
}
export interface ReplyRate { key: string; sent: number; replied: number; rate: number }
export const BUMP_AFTER_DAYS: number;
export const SIGNATURE: string;
export function signOff(body: string): string;
export const PEOPLE_PER_COMPANY: number;
export const MAX_BODY: number;
export const STATUSES: TargetStatus[];
export function targetId(key: string): string;
export function domainOf(s: string): string;
export function personKind(role?: string): "founder" | "engineer" | "recruiter" | "other";
export function nameParts(name: string): { first: string; last: string };
export function patternOf(email: string, name: string): string | undefined;
export function candidates(a: { name: string; domain: string; known?: string[]; seen?: string[] }): { email: string; confidence: string; why: string }[];
export function outreachView(dataDir: string, now?: number): Promise<{ targets: OutreachTarget[]; now: number }>;
export function filedToday(targets: OutreachTarget[], now?: number, tz?: string): number;
export function bumpsDue(targets: OutreachTarget[], now?: number): { target: OutreachTarget; email: OutreachEmail; days: number }[];
export const SENDABLE: string[];
export function readProof(dataDir: string): Promise<Record<string, { confidence: string; why: string; at: number }>>;
export function saveProof(dataDir: string, list: { email: string; confidence: string; why: string }[]): Promise<void>;
/** proof: the address's confidence from find_email's record; a cold email needs one of SENDABLE. */
export function checkSend(a: {
  targets: OutreachTarget[]; target: OutreachTarget; to: string; followupOf?: string; inReplyTo?: string; body: string; subject: string; cap: number; proof?: string; now?: number; tz?: string;
}): string | null;
export function outreachStats(targets: OutreachTarget[]): { sent: number; replied: number; bounced: number; bySource: ReplyRate[]; byPerson: ReplyRate[] };
