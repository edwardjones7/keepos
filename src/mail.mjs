// IMAP access to the owner's mailboxes that the Gmail connector doesn't cover: the business mailbox
// (you@example.com on any IMAP host) and the Gmail he applies to jobs from (a second Google
// account, reached with an app password rather than a second OAuth setup). Plain JS so both the
// Rook service (src/triggers.ts) and the MCP server Claude spawns (src/mail-mcp.mjs, run with bare
// `node`) can import it.
//
// Read-only except for drafts: nothing here can send mail. Drafts land in the mailbox's
// Drafts folder for the owner to review and send himself.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const env = process.env;

const addr = (a) => (a?.value ?? []).map((x) => (x.name ? `${x.name} <${x.address}>` : x.address)).join(", ");
const oneLine = (s, n) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);
const daysAgo = (d) => new Date(Date.now() - d * 86_400_000);
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`);

/**
 * One IMAP mailbox. name prefixes message ids (name:<uidValidity>:<uid>), which the email triggers
 * remember so they never alert twice, so don't rename an existing one.
 */
export function openMailbox({ name, user, pass, host, port }) {
  const mailConfig = { user: user || "", pass: pass || "", host, port: Number(port || 993) };
  const mailConfigured = () => Boolean(mailConfig.user && mailConfig.pass);
  const connect = async () => {
    const client = new ImapFlow({
      host: mailConfig.host,
      port: mailConfig.port,
      secure: mailConfig.port === 993,
      auth: { user: mailConfig.user, pass: mailConfig.pass },
      logger: false,
    });
    await client.connect();
    return client;
  };

  async function withInbox(fn, mailbox = "INBOX") {
    const client = await connect();
    try {
      const lock = await client.getMailboxLock(mailbox);
      try {
        return await fn(client);
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => {});
    }
  }

  /** Summaries of messages matching an IMAP search, newest first. Never marks anything read. */
  async function summaries(search, max) {
    return withInbox(async (client) => {
      const uids = (await client.search(search, { uid: true })) || [];
      const pick = uids.slice(-max).reverse();
      const out = [];
      const validity = String(client.mailbox.uidValidity);
      // Only the first 32 KB: enough for headers and a preview, cheap on big attachments.
      for await (const m of client.fetch(pick, { uid: true, flags: true, internalDate: true, source: { maxLength: 32_768 } }, { uid: true })) {
        const p = await simpleParser(m.source).catch(() => undefined);
        out.push({
          id: `${name}:${validity}:${m.uid}`,
          uid: m.uid,
          from: addr(p?.from),
          subject: p?.subject ?? "(no subject)",
          snippet: oneLine(p?.text, 200),
          date: new Date(m.internalDate ?? p?.date ?? Date.now()).getTime(),
          unread: !m.flags?.has("\\Seen"),
        });
      }
      return out.sort((a, b) => b.date - a.date);
    });
  }

  /** Unread inbox mail from the last `days` days. */
  const listUnread = ({ days = 2, max = 15 } = {}) => summaries({ seen: false, since: daysAgo(days) }, max);

  /** Everything in the inbox from the last `days` days, read or not (Hunter's reply and bounce check). */
  const listRecent = ({ days = 21, max = 200 } = {}) => summaries({ since: daysAgo(days) }, max);

  /** Inbox mail whose sender, subject or body contains `query`. */
  const searchMail = (query, { days = 30, max = 15 } = {}) =>
    summaries({ since: daysAgo(days), or: [{ from: query }, { subject: query }, { body: query }] }, max);

  /** One message in full (text body, capped). */
  async function readMail(uid) {
    return withInbox(async (client) => {
      const m = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!m) throw new Error(`No message with uid ${uid}.`);
      const p = await simpleParser(m.source);
      return {
        uid: m.uid,
        from: addr(p.from),
        replyTo: addr(p.replyTo),
        to: addr(p.to),
        cc: addr(p.cc),
        date: p.date?.toISOString() ?? "",
        subject: p.subject ?? "",
        messageId: p.messageId ?? "",
        references: [].concat(p.references ?? []),
        attachments: (p.attachments ?? []).map((a, index) => ({ index, name: a.filename || "(no name)", type: a.contentType, bytes: a.size })),
        text: (p.text || "").slice(0, 20_000),
      };
    });
  }

  /**
   * Save a draft in the mailbox's Drafts folder. With replyToUid it threads as a reply
   * (to the sender, or everyone with replyAll). It is never sent.
   */
  async function saveDraft({ to, cc, subject, body, replyToUid, replyAll = false }) {
    let inReplyTo = "";
    let references = [];
    if (replyToUid) {
      const orig = await readMail(replyToUid);
      to ||= orig.replyTo || orig.from;
      if (replyAll && !cc) {
        const me = mailConfig.user.toLowerCase();
        cc = [orig.to, orig.cc].filter(Boolean).join(", ").split(",").map((s) => s.trim()).filter((s) => s && !s.toLowerCase().includes(me)).join(", ");
      }
      subject ||= /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`;
      inReplyTo = orig.messageId;
      references = [...orig.references, orig.messageId].filter(Boolean);
    }
    if (!to) throw new Error("A draft needs a recipient (to) or replyToUid.");
    const headers = [
      `From: ${mailConfig.user}`,
      `To: ${to}`,
      cc ? `Cc: ${cc}` : "",
      `Subject: ${encodeHeader(subject || "")}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${randomUUID()}@${mailConfig.user.split("@")[1] || "localhost"}>`,
      inReplyTo ? `In-Reply-To: ${inReplyTo}` : "",
      references.length ? `References: ${references.join(" ")}` : "",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
    ].filter(Boolean);
    const b64 = Buffer.from(String(body ?? "").replace(/\r?\n/g, "\r\n")).toString("base64").replace(/.{76}/g, "$&\r\n");
    const raw = `${headers.join("\r\n")}\r\n\r\n${b64}\r\n`;

    const client = await connect();
    try {
      const boxes = await client.list();
      // Gmail's is "[Gmail]/Drafts", found by its special-use flag.
      const drafts = boxes.find((b) => b.specialUse === "\\Drafts") ?? boxes.find((b) => /^(inbox\.)?drafts$/i.test(b.path));
      if (!drafts) throw new Error("Couldn't find a Drafts folder in the mailbox.");
      await client.append(drafts.path, raw, ["\\Draft", "\\Seen"]);
      return `Draft saved in ${drafts.path} (to ${to}${cc ? `, cc ${cc}` : ""}). Not sent: the owner sends it himself.`;
    } finally {
      await client.logout().catch(() => {});
    }
  }

  /**
   * Write one attachment of a message (by its index in readMail's list) into dir, and return its path.
   * The name comes from the sender, so it's cut to safe characters and can't climb out of dir.
   */
  async function saveAttachment(uid, index, dir) {
    return withInbox(async (client) => {
      const m = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!m) throw new Error(`No message with uid ${uid}.`);
      const list = (await simpleParser(m.source)).attachments ?? [];
      const a = list[index];
      if (!a) throw new Error(`Message ${uid} has ${list.length} attachment${list.length === 1 ? "" : "s"}; there's no index ${index}.`);
      const safe = path.basename(a.filename || `attachment-${index}`).replace(/[^\w.() -]+/g, "_").replace(/^\.+/, "").slice(0, 120) || `attachment-${index}`;
      await fs.mkdir(dir, { recursive: true });
      const out = path.join(dir, `${uid}-${safe}`);
      await fs.writeFile(out, a.content);
      return out;
    });
  }

  return { name, mailConfig, mailConfigured, listUnread, listRecent, searchMail, readMail, saveDraft, saveAttachment };
}

export const business = openMailbox({
  name: "business",
  user: env.BUSINESS_MAIL_USER,
  pass: env.BUSINESS_MAIL_PASS,
  host: env.BUSINESS_MAIL_HOST || "mail.privateemail.com",
  port: env.BUSINESS_MAIL_PORT,
});

// Google shows app passwords in groups of four with spaces; IMAP wants them without.
export const jobMail = openMailbox({
  name: "jobs",
  user: env.JOB_MAIL_USER,
  pass: (env.JOB_MAIL_PASS || "").replace(/\s+/g, ""),
  host: env.JOB_MAIL_HOST || "imap.gmail.com",
  port: env.JOB_MAIL_PORT,
});

// The business mailbox under its original names, used by code from before there were two.
export const { mailConfig, mailConfigured, listUnread, searchMail, readMail, saveDraft } = business;
