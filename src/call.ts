import { exec, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { roster } from "./agents.ts";

/**
 * Speech in and out for the dashboard's live call, all local so a call costs nothing extra.
 * With VOICE_WORKER set, one Python process keeps Whisper and Piper loaded between turns
 * (deploy/voice_worker.py), which takes a turn from ~3s each way to ~1.7s in and ~0.1s out.
 * Without it, it falls back to the per-turn commands Telegram voice notes use (TRANSCRIBE_CMD, SPEAK_CMD).
 */

const run = (cmd: string, stdin?: string, env?: Record<string, string>) =>
  new Promise<string>((resolve, reject) => {
    const child = exec(cmd, { timeout: 2 * 60_000, maxBuffer: 1024 * 1024, env: env && { ...process.env, ...env } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin?.end(stdin ?? "");
  });

const tmp = (ext: string) => path.join(os.tmpdir(), `rook-call-${randomUUID()}.${ext}`);

// What phones record: Safari gives mp4, Chrome and Android give webm.
const EXT: Record<string, string> = { "audio/mp4": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/wav": "wav" };

// ---------- the worker ----------

// Holding both models costs about 1 GB of RAM, so the worker goes away when calls stop.
const IDLE_MS = 15 * 60_000;
let worker: { child: ChildProcess; pending: Map<number, (r: any) => void> } | undefined;
let nextId = 1;
let idleTimer: NodeJS.Timeout | undefined;

function startWorker() {
  // Through a shell so "~/rook-voice/bin/python" in .env expands the way it does for TRANSCRIBE_CMD.
  const child = spawn(config.voiceWorker, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
  log.info("voice worker started");
  const pending = new Map<number, (r: any) => void>();
  const w = { child, pending };
  readline.createInterface({ input: child.stdout! }).on("line", (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // a library printing to stdout
    }
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  let err = "";
  child.stderr!.on("data", (d) => (err = (err + d).slice(-2000)));
  child.on("exit", (code) => {
    if (worker === w) worker = undefined;
    if (code) log.warn(`voice worker exited (${code}): ${err.trim().split("\n").pop() ?? ""}`);
    for (const done of pending.values()) done({ error: "voice worker stopped" });
  });
  return w;
}

function ask(req: Record<string, unknown>, timeoutMs = 60_000): Promise<any> {
  worker ??= startWorker();
  const w = worker;
  clearTimeout(idleTimer);
  // Closing its input rather than killing it: the shell in between may not pass a signal on, but
  // Python always exits when stdin ends.
  idleTimer = setTimeout(() => w.child.stdin!.end(), IDLE_MS);
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      w.pending.delete(id);
      reject(new Error("voice worker timed out"));
    }, timeoutMs);
    w.pending.set(id, (r) => {
      clearTimeout(timer);
      if (r.error) reject(new Error(r.error));
      else resolve(r);
    });
    w.child.stdin!.write(JSON.stringify({ id, ...req }) + "\n");
  });
}

/** Load the models as a call starts, so its first turn is as quick as the rest. */
export function warmUp() {
  if (config.voiceWorker) ask({ op: "warm" }, 120_000).catch((err) => log.warn("voice worker warm-up failed", err.message));
}

// ---------- speech in ----------

/** One spoken turn to text. Empty when nothing intelligible was said. */
export async function transcribe(audio: Buffer, type: string): Promise<string> {
  if (!config.voiceWorker && !config.transcribeCmd) throw new Error("Voice calls need VOICE_WORKER or TRANSCRIBE_CMD set up on the server.");
  const file = tmp(EXT[type.split(";")[0].trim()] ?? "webm");
  try {
    await fs.writeFile(file, audio);
    if (config.voiceWorker) {
      const t0 = Date.now();
      const text = String((await ask({ op: "stt", path: file })).text ?? "").trim();
      log.info(`call: heard ${text.split(/\s+/).filter(Boolean).length} words in ${Date.now() - t0}ms`);
      return text;
    }
    return (await run(config.transcribeCmd.replaceAll("{input}", file))).trim();
  } finally {
    fs.rm(file, { force: true }).catch(() => {});
  }
}

// ---------- speech out ----------

// Each specialist sounds like someone different, so a call makes it obvious who is talking. A `voice:` line
// in the agent's vault note wins (no deploy to change it); these cover the ones without one.
const AGENT_VOICES: Record<string, string> = {
  milo: "am_puck",
  hunter: "am_fenrir",
  kairo: "bm_daniel",
  herald: "af_heart",
  iris: "bf_emma",
  maker: "af_bella",
  critic: "am_onyx",
  scout: "af_kore",
  argus: "am_michael",
};
// A new agent with no voice yet still gets its own, the same one every time.
const SPARE_VOICES = ["bf_isabella", "af_aoede", "am_eric", "af_sarah", "bm_fable", "am_liam"];
// The voice ends up in a child's environment: ids, weights and "+" only.
const VOICE_SPEC = /^[a-z]{2}_[a-z]+(:[0-9.]+)?(\+[a-z]{2}_[a-z]+(:[0-9.]+)?)*$/;

/** The Kokoro voice an agent speaks with: Rook's from ROOK_VOICE, a specialist's from its note or the defaults above. */
export async function voiceFor(agent?: string): Promise<string> {
  const id = (agent || "rook").toLowerCase();
  let spec = config.rookVoice;
  if (id !== "rook") {
    const set = (await roster().catch(() => [])).find((a) => a.id === id)?.voice?.replace(/\s+/g, "");
    let h = 0;
    for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    spec = set || AGENT_VOICES[id] || SPARE_VOICES[h % SPARE_VOICES.length];
  }
  if (VOICE_SPEC.test(spec)) return spec;
  log.warn(`voice "${spec}" for ${id} isn't a Kokoro voice id or blend; using Rook's`);
  return VOICE_SPEC.test(config.rookVoice) ? config.rookVoice : "bm_george";
}

/** Markdown and links read aloud are noise, so a reply is flattened to plain sentences first. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, "$2")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_`#>|~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Streamed text in, whole sentences out as each one completes, so a call can voice the first while the rest
 * is still being written. A sentence ends at . ! ? followed by a space, or a line break; very short ones
 * ("Yeah.") ride along with the next, since each piece is its own trip to the voice. end() flushes the rest.
 */
export function sentenceStream(emit: (sentence: string) => void) {
  let buf = "";
  return {
    push(delta: string) {
      buf += delta;
      const end = /[.!?…]+["'”’)\]]*\s+|\n+/g;
      let from = 0;
      for (let m; (m = end.exec(buf)); ) {
        const cut = m.index + m[0].length;
        const piece = buf.slice(from, cut).trim();
        if (piece.length >= 12) {
          emit(piece);
          from = cut;
        }
      }
      buf = buf.slice(from);
    },
    end() {
      const rest = buf.trim();
      buf = "";
      if (rest) emit(rest);
    },
  };
}

/**
 * A reply (or one sentence of it) as audio every phone browser can play: WAV from the worker,
 * MP3 from the fallback (SPEAK_CMD makes OGG/Opus for Telegram, which Safari can't always play).
 */
export async function speak(text: string, agent?: string): Promise<{ audio: Buffer; type: string }> {
  if (!config.voiceWorker && !config.speakCmd) throw new Error("Voice replies need VOICE_WORKER or SPEAK_CMD set up on the server.");
  const words = speakable(text);
  if (!words) throw new Error("nothing to say");
  const voice = await voiceFor(agent);
  if (config.voiceWorker) {
    const wav = tmp("wav");
    try {
      await ask({ op: "tts", text: words, out: wav, voice, speed: config.callSpeechSpeed });
      return { audio: await fs.readFile(wav), type: "audio/wav" };
    } finally {
      fs.rm(wav, { force: true }).catch(() => {});
    }
  }
  const ogg = tmp("ogg");
  const mp3 = tmp("mp3");
  try {
    await run(config.speakCmd.replaceAll("{output}", ogg), words, { KOKORO_VOICE: voice, KOKORO_SPEED: String(config.callSpeechSpeed) });
    await run(`ffmpeg -loglevel error -y -i "${ogg}" -c:a libmp3lame -b:a 64k "${mp3}"`);
    return { audio: await fs.readFile(mp3), type: "audio/mpeg" };
  } finally {
    fs.rm(ogg, { force: true }).catch(() => {});
    fs.rm(mp3, { force: true }).catch(() => {});
  }
}
