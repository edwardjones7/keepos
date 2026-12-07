import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * Web push to the dashboard installed on the owner's phone, and "Rook calls you".
 *
 * Done with node:crypto instead of the web-push package to keep dependencies few: VAPID (RFC 8292)
 * signs each request, and the payload is encrypted for the phone with aes128gcm (RFC 8291).
 * Each phone that turns notifications on picks a mode: "all" mirrors every proactive message
 * (the same ones Telegram gets), "calls" only rings for the urgent ones Rook calls about.
 */

export type PushMode = "all" | "calls";
interface Sub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  mode: PushMode;
  addedAt: number;
}

const b64u = (b: Buffer) => b.toString("base64url");
const fromB64u = (s: string) => Buffer.from(s, "base64url");
const file = (name: string) => path.join(config.dataDir, name);

async function readJson<T>(name: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file(name), "utf8"));
  } catch {
    return fallback;
  }
}
async function writeJson(name: string, value: unknown, mode = 0o644) {
  await fs.mkdir(config.dataDir, { recursive: true });
  const tmp = `${file(name)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), { mode });
  await fs.rename(tmp, file(name));
}

// ---------- VAPID: who is sending ----------

let vapid: { publicKey: string; privateKey: crypto.KeyObject } | undefined;

/** The server's push identity, made once and kept: a new key would orphan every phone's subscription. */
async function vapidKeys() {
  if (vapid) return vapid;
  let saved = await readJson<{ publicKey: string; privateKeyPem: string } | null>("vapid.json", null);
  if (!saved) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = publicKey.export({ format: "jwk" });
    const raw = Buffer.concat([Buffer.from([4]), fromB64u(jwk.x!), fromB64u(jwk.y!)]);
    saved = { publicKey: b64u(raw), privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
    await writeJson("vapid.json", saved, 0o600);
  }
  return (vapid = { publicKey: saved.publicKey, privateKey: crypto.createPrivateKey(saved.privateKeyPem) });
}

export async function publicKey(): Promise<string> {
  return (await vapidKeys()).publicKey;
}

async function vapidHeader(endpoint: string): Promise<string> {
  const { publicKey, privateKey } = await vapidKeys();
  const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  // Apple rejects a subject that isn't a mailto: or https: URL; this one names no one.
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:rook@users.noreply.github.com" })));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${claims}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${publicKey}`;
}

// ---------- RFC 8291: encrypting for one phone ----------

/** Exported for the test against the reference implementation; salt and key are random in real use. */
export function encrypt(payload: Buffer, sub: Pick<Sub, "keys">, salt = crypto.randomBytes(16), ecdh?: crypto.ECDH): Buffer {
  if (!ecdh) {
    ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
  }
  const uaPublic = fromB64u(sub.keys.p256dh);
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, fromB64u(sub.keys.auth), Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  // One record, so the plaintext ends with the last-record delimiter (0x02) and no padding.
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

async function deliver(sub: Sub, message: object, urgent: boolean): Promise<"ok" | "gone" | "failed"> {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: await vapidHeader(sub.endpoint),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        // A call is pointless an hour late; a message can wait a day for the phone to come online.
        ttl: urgent ? "600" : "86400",
        urgency: urgent ? "high" : "normal",
      },
      body: new Uint8Array(encrypt(Buffer.from(JSON.stringify(message)), sub)),
    });
    if (res.status === 404 || res.status === 410) return "gone";
    if (!res.ok) {
      log.warn(`push: ${new URL(sub.endpoint).host} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return "failed";
    }
    return "ok";
  } catch (err) {
    log.warn("push: send failed", (err as Error).message);
    return "failed";
  }
}

// ---------- subscriptions ----------

const subs = () => readJson<Sub[]>("push-subs.json", []);

export async function subscribe(sub: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }, mode: PushMode) {
  const { endpoint, keys } = sub;
  if (typeof endpoint !== "string" || !/^https:\/\//.test(endpoint) || typeof keys?.p256dh !== "string" || typeof keys?.auth !== "string") {
    throw new Error("That isn't a push subscription.");
  }
  const all = (await subs()).filter((s) => s.endpoint !== endpoint);
  all.push({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, mode, addedAt: Date.now() });
  await writeJson("push-subs.json", all, 0o600);
}

export async function unsubscribe(endpoint: string) {
  await writeJson("push-subs.json", (await subs()).filter((s) => s.endpoint !== endpoint), 0o600);
}

export async function modeFor(endpoint: string): Promise<PushMode | null> {
  return (await subs()).find((s) => s.endpoint === endpoint)?.mode ?? null;
}

/** Send to every phone that wants it. Returns how many got it. Phones that uninstalled are dropped. */
async function broadcast(message: object, { urgent = false, onlyAll = false } = {}): Promise<number> {
  const list = (await subs()).filter((s) => !onlyAll || s.mode === "all");
  const results = await Promise.all(list.map((s) => deliver(s, message, urgent)));
  const gone = list.filter((_, i) => results[i] === "gone").map((s) => s.endpoint);
  if (gone.length) await writeJson("push-subs.json", (await subs()).filter((s) => !gone.includes(s.endpoint)), 0o600);
  return results.filter((r) => r === "ok").length;
}

const preview = (text: string, n = 180) => {
  const t = text.replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

/**
 * A proactive message, mirrored to phones set to "all". The tag lets a newer one from the same source replace
 * an older one. `url` is where tapping it lands: the page where he answers it, when that isn't the chat.
 */
export function pushMessage(text: string, source = "rook", url = "/#chat") {
  return broadcast({ title: "Rook", body: preview(text), url, tag: source }, { onlyAll: true }).catch(() => 0);
}

export function pushTest() {
  return broadcast({ title: "Rook", body: "Notifications are on. This is what they'll look like.", url: "/#chat", tag: "test" });
}

// ---------- Rook calls you ----------

// Asked for with the call_owner tool (src/rook-mcp.mjs), rung when the run that asked ends.
const REQUESTS = "call-requests.json";
const PENDING = "call-pending.json";
// Night calls wait as an ordinary message instead; a call more often than this is a sign of a loop.
const QUIET = { from: 23, to: 7 };
const MIN_GAP_MS = 30 * 60_000;
const ANSWER_WINDOW_MS = 15 * 60_000;

let fallback: ((text: string, source: string) => Promise<void>) | undefined;
/** Where a call goes when no phone has notifications on, or it's the middle of the night: an ordinary message. */
export function setCallFallback(fn: (text: string, source: string) => Promise<void>) {
  fallback = fn;
}

const localHour = () => Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date()));

/** Called as a run starts, so a crashed run's call can't ring at the end of the next one. */
export async function dropCallRequests(runDir = config.dataDir) {
  await fs.rm(path.join(runDir, REQUESTS), { force: true });
}

/** Ring for whatever the last run in runDir's lane asked to call about. Called after every run. */
export async function ringRequested(runDir = config.dataDir): Promise<void> {
  const requests = path.join(runDir, REQUESTS);
  const asked: { reason: string; at: number }[] = await fs.readFile(requests, "utf8").then((t) => JSON.parse(t)).catch(() => []);
  if (!asked.length) return;
  await fs.rm(requests, { force: true });
  // Several asks in one run are one call: the latest reason is the freshest.
  const reason = asked.at(-1)!.reason;
  const h = localHour();
  const night = QUIET.from > QUIET.to ? h >= QUIET.from || h < QUIET.to : h >= QUIET.from && h < QUIET.to;
  const last = await readJson<{ reason: string; at: number } | null>(PENDING, null);
  const tooSoon = last && Date.now() - last.at < MIN_GAP_MS;
  if (night || tooSoon) {
    log.info(`call: not ringing (${night ? "quiet hours" : "called recently"}), sending as a message`);
    await fallback?.(`📞 ${reason}`, "call");
    return;
  }
  await writeJson(PENDING, { reason, at: Date.now() });
  const rang = await broadcast({ title: "Rook is calling", body: preview(reason, 140), url: "/#call", tag: "call", call: true }, { urgent: true });
  log.info(`call: rang ${rang} phone(s)`);
  // Also in Telegram, so there's a record of what it was about even if he never answers.
  await fallback?.(`📞 ${rang ? "Called you about: " : ""}${reason}`, "call");
}

/** What the call he's answering is about, once: the phone asks when he taps the notification. */
export async function takePendingCall(): Promise<string | null> {
  const p = await readJson<{ reason: string; at: number; answered?: boolean } | null>(PENDING, null);
  if (!p || p.answered || Date.now() - p.at > ANSWER_WINDOW_MS) return null;
  await writeJson(PENDING, { ...p, answered: true });
  return p.reason;
}
