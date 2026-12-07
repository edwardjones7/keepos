import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * The dashboard PIN (DASHBOARD_PIN; off when empty). A signed cookie, not a server-side session,
 * so a restart or deploy doesn't sign the owner out, and changing the PIN signs out every device.
 *
 * A short PIN is only as strong as its attempt limit, so failures lock everyone out for a while, the
 * lock doubles each time, and all of it is saved to disk so restarting doesn't buy more guesses.
 * No `Secure` flag: the dashboard is plain http on the tailnet, and Tailscale encrypts the connection.
 */
const COOKIE = "rook_session";
const SESSION_MS = 30 * 86_400_000;
const TRIES = 5;
const LOCK_MS = 15 * 60_000;
const MAX_LOCK_MS = 24 * 3600_000;

interface AuthState {
  secret: string;
  failures: number;
  lockouts: number; // in a row, without a correct PIN between them
  lockedUntil: number;
}

const stateFile = () => path.join(config.dataDir, "web-auth.json");
let state: AuthState | undefined;

async function load(): Promise<AuthState> {
  if (state) return state;
  const saved = await fs.readFile(stateFile(), "utf8").then((raw) => JSON.parse(raw) as AuthState, () => undefined);
  state = saved ?? { secret: randomBytes(32).toString("hex"), failures: 0, lockouts: 0, lockedUntil: 0 };
  if (!saved) await save();
  return state;
}

async function save(): Promise<void> {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(stateFile(), JSON.stringify(state), { mode: 0o600 });
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const sign = (s: AuthState, expires: number) => createHmac("sha256", s.secret).update(`${expires}:${config.dashboardPin}`).digest("hex");

export async function isAuthed(req: http.IncomingMessage): Promise<boolean> {
  if (!config.dashboardPin) return true;
  const cookie = (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [expires, sig] = (cookie ?? "").split(".");
  if (!sig || !(Number(expires) > Date.now())) return false;
  return same(sig, sign(await load(), Number(expires)));
}

/**
 * A short-lived session for scripts on this machine (npm run shots), signed with the same secret
 * the dashboard checks. No PIN typed, so no attempts used and nothing to lock out. Anyone who can
 * run this can already read the secret and the PIN from disk, so it grants nothing new.
 */
export async function scriptSession(ttlMs = 15 * 60_000): Promise<{ name: string; value: string }> {
  const expires = Date.now() + ttlMs;
  return { name: COOKIE, value: `${expires}.${sign(await load(), expires)}` };
}

export type LoginResult =
  | { ok: true; cookie: string }
  | { ok: false; left: number } // wrong PIN, with this many tries before the lock
  | { ok: false; retryAfterMs: number; lockedNow: boolean };

export async function login(pin: string): Promise<LoginResult> {
  const s = await load();
  const now = Date.now();
  if (s.lockedUntil > now) return { ok: false, retryAfterMs: s.lockedUntil - now, lockedNow: false };
  if (same(pin, config.dashboardPin)) {
    Object.assign(s, { failures: 0, lockouts: 0, lockedUntil: 0 });
    await save();
    const expires = now + SESSION_MS;
    return { ok: true, cookie: `${COOKIE}=${expires}.${sign(s, expires)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` };
  }
  s.failures += 1;
  if (s.failures < TRIES) {
    await save();
    return { ok: false, left: TRIES - s.failures };
  }
  const lock = Math.min(LOCK_MS * 2 ** s.lockouts, MAX_LOCK_MS);
  Object.assign(s, { failures: 0, lockouts: s.lockouts + 1, lockedUntil: now + lock });
  await save();
  log.warn(`dashboard locked for ${Math.round(lock / 60_000)} minutes after ${TRIES} wrong PINs`);
  return { ok: false, retryAfterMs: lock, lockedNow: true };
}
