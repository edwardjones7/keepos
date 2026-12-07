// Types for src/mail.mjs (plain JS so bare `node` can run the MCP server that uses it).
export interface MailSummary {
  /** Stable across restarts: <mailbox name>:<uidValidity>:<uid>. */
  id: string;
  uid: number;
  from: string;
  subject: string;
  snippet: string;
  date: number;
  unread: boolean;
}

export interface Mailbox {
  name: string;
  mailConfig: { user: string; pass: string; host: string; port: number };
  mailConfigured(): boolean;
  listUnread(opts?: { days?: number; max?: number }): Promise<MailSummary[]>;
  listRecent(opts?: { days?: number; max?: number }): Promise<MailSummary[]>;
  searchMail(query: string, opts?: { days?: number; max?: number }): Promise<MailSummary[]>;
  readMail(uid: number | string): Promise<Record<string, unknown>>;
  saveDraft(opts: { to?: string; cc?: string; subject?: string; body: string; replyToUid?: number; replyAll?: boolean }): Promise<string>;
}

export function openMailbox(opts: { name: string; user?: string; pass?: string; host: string; port?: string | number }): Mailbox;
export const business: Mailbox;
/** The Gmail the owner applies to jobs from, over IMAP with an app password. */
export const jobMail: Mailbox;

export const mailConfig: Mailbox["mailConfig"];
export const mailConfigured: Mailbox["mailConfigured"];
export const listUnread: Mailbox["listUnread"];
export const searchMail: Mailbox["searchMail"];
export const readMail: Mailbox["readMail"];
export const saveDraft: Mailbox["saveDraft"];
