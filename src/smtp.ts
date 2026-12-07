import { randomUUID } from "node:crypto";
import tls from "node:tls";

/**
 * Sends one plain-text email over SMTP with implicit TLS (Gmail: smtp.gmail.com:465, with the same
 * app password the job inbox's IMAP uses). Imported only by src/email-approval.ts, after the owner taps
 * Send: no MCP server an agent can reach imports this file, so no agent can send on its own.
 * Gmail files a copy in Sent by itself.
 */
export interface SmtpMail {
  host: string;
  port: number;
  user: string;
  pass: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string[];
}

const header = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`);
const bare = (a: string) => /^[^\s@<>]+@[^\s@<>]+$/.test(a);

/** The message as it goes on the wire, with its Message-ID. Exported for tests. */
export function buildMessage(m: Omit<SmtpMail, "host" | "port" | "pass">, now = new Date()): { raw: string; messageId: string } {
  const messageId = `<${randomUUID()}@${m.user.split("@")[1] || "localhost"}>`;
  const lines = [
    `From: ${m.user}`,
    `To: ${m.to.join(", ")}`,
    m.cc?.length ? `Cc: ${m.cc.join(", ")}` : "",
    `Subject: ${header(m.subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: ${messageId}`,
    m.inReplyTo ? `In-Reply-To: ${m.inReplyTo}` : "",
    m.references?.length || m.inReplyTo ? `References: ${[...(m.references ?? []), ...(m.inReplyTo ? [m.inReplyTo] : [])].join(" ")}` : "",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ].filter(Boolean);
  const b64 = Buffer.from(m.body.replace(/\r?\n/g, "\r\n")).toString("base64").replace(/.{76}/g, "$&\r\n");
  return { raw: `${lines.join("\r\n")}\r\n\r\n${b64}\r\n`, messageId };
}

export async function smtpSend(m: SmtpMail): Promise<{ messageId: string }> {
  const rcpt = [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])];
  if (!rcpt.length || !rcpt.every(bare) || !bare(m.user)) throw new Error("Bad address.");
  const { raw, messageId } = buildMessage(m);
  const sock = tls.connect({ host: m.host, port: m.port, servername: m.host });
  sock.setTimeout(60_000);
  let buf = "";
  const waiters: ((line: string) => void)[] = [];
  const replies: string[] = [];
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 2);
      // "250-..." continues a reply, "250 ..." ends it.
      if (/^\d{3}-/.test(line)) continue;
      const w = waiters.shift();
      if (w) w(line);
      else replies.push(line);
    }
  });
  const failed = new Promise<never>((_, reject) => {
    sock.on("error", reject);
    sock.on("timeout", () => reject(new Error("The mail server stopped answering.")));
    sock.on("close", () => reject(new Error("The mail server closed the connection.")));
  });
  const reply = () => Promise.race([new Promise<string>((res) => (replies.length ? res(replies.shift()!) : waiters.push(res))), failed]);
  const expect = async (code: string, what: string) => {
    const line = await reply();
    if (!line.startsWith(code)) throw new Error(`${what}: ${line.slice(0, 200)}`);
  };
  const cmd = async (line: string, code: string, what: string) => {
    sock.write(`${line}\r\n`);
    await expect(code, what);
  };
  try {
    await expect("220", "Connecting");
    await cmd("EHLO rook", "250", "Greeting");
    await cmd(`AUTH PLAIN ${Buffer.from(`\0${m.user}\0${m.pass}`).toString("base64")}`, "235", "Signing in (check JOB_MAIL_PASS is an app password)");
    await cmd(`MAIL FROM:<${m.user}>`, "250", "Sender refused");
    for (const r of rcpt) await cmd(`RCPT TO:<${r}>`, "25", `Recipient ${r} refused`);
    await cmd("DATA", "354", "Starting the message");
    // A line that starts with "." would end the message early, so it's doubled (RFC 5321 4.5.2).
    await cmd(`${raw.replace(/^\./gm, "..")}\r\n.`, "250", "Message refused");
    sock.write("QUIT\r\n");
    return { messageId };
  } finally {
    failed.catch(() => {});
    sock.end();
  }
}
