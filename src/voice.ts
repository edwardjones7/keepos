import http from "node:http";
import { config } from "./config.ts";
import { chat, ownerKey } from "./rook.ts";
import { LimitError, formatReset } from "./limits.ts";
import { log } from "./log.ts";
import { fireEvent, loadEvent } from "./events.ts";
import { recordEvent, STATE_ONLY } from "./presence.ts";
import { speak } from "./call.ts";
import type { Notify } from "./jobs.ts";

/**
 * "Hey Siri, ask Rook": an iPhone Shortcut dictates, POSTs here, and speaks the reply.
 * POST /event/<name>: an iPhone automation (alarm off, CarPlay, arriving home) runs
 * events/<name>.md and speaks the reply. See src/events.ts and docs/iphone-automations.md.
 *
 * Its own tiny server (not the dashboard's) so it can require a token: a Shortcut can
 * send a header but can't do the dashboard's browser flow, and this endpoint drives Rook.
 * Binds to the same Tailscale address as the dashboard, so it is only reachable from
 * The owner's tailnet, and every request must also carry `Authorization: Bearer $ASK_TOKEN`.
 *
 *   ASK_TOKEN   required; voice is off without it.
 *   VOICE_PORT  default 8788.
 */
const TOKEN = config.askToken;
const PORT = config.voicePort;
const MAX_BODY = 20_000;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d) => {
      body += d;
      if (body.length > MAX_BODY) reject(new Error("too large"));
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/**
 * ?voice=rook: answer with Rook's own voice as audio (the Shortcut plays it) instead of text for
 * Siri to read. Nothing to say is 204, so the Shortcut's "If has any value" skips it. If the voice
 * can't be made, the words go back as text: hearing Siri beats hearing nothing.
 */
async function answer(res: http.ServerResponse, url: string | undefined, text: string) {
  const voice = new URL(url ?? "/", "http://x").searchParams.get("voice");
  if (voice !== "rook") return reply(res, 200, text);
  if (!text.trim()) {
    res.writeHead(204);
    return res.end();
  }
  try {
    const { audio, type } = await speak(text);
    res.writeHead(200, { "content-type": type, "content-length": audio.length });
    return res.end(audio);
  } catch (err) {
    log.warn("voice: couldn't make Rook's voice, sending text", (err as Error).message);
    return reply(res, 200, text);
  }
}

function reply(res: http.ServerResponse, status: number, text: string) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

export function startVoice(notify?: Notify) {
  if (!TOKEN || !config.webHost) {
    log.info("voice: off (set ASK_TOKEN and WEB_HOST to enable)");
    return;
  }
  const server = http.createServer(async (req, res) => {
    const isEvent = req.url?.startsWith("/event/");
    if (req.method !== "POST" || !(req.url?.startsWith("/ask") || isEvent)) return reply(res, 404, "Not found");
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      log.warn("voice: rejected request with a bad token");
      return reply(res, 401, "Unauthorized");
    }
    if (isEvent) {
      // loadEvent only accepts [a-z0-9-] names, so no decoding is needed and nothing can escape events/.
      const name = req.url!.slice("/event/".length).split(/[?#/]/)[0].toLowerCase();
      const ev = await loadEvent(name);
      // 404 is fine here: a typo'd event URL should show up as an error while the owner builds the automation.
      if (!ev && !STATE_ONLY.has(name)) return reply(res, 404, `No event called ${name}`);
      // The body is optional context (which Focus turned on); a Shortcut often sends none. Health sends its numbers.
      const extra = (await readBody(req).catch(() => "")).trim().slice(0, name === "health" ? 5000 : 500);
      // Every event says where he is, whether or not it also runs Rook (src/presence.ts).
      await recordEvent(name, extra, ev?.place).catch((err) => log.warn(`presence: ${name} not recorded`, err));
      if (!ev) return reply(res, 200, "");
      return answer(res, req.url, await fireEvent(ev, notify, name === "health" ? "" : extra));
    }
    let text = "";
    let shape = "";
    try {
      const raw = (await readBody(req)).trim();
      shape = `${req.headers["content-type"] ?? "no content-type"}, ${raw.length} bytes`;
      // Accept whatever a hand-built Shortcut sends: JSON with "text" (any case), JSON with
      // some other single string field, or a plain-text body.
      try {
        const obj = JSON.parse(raw);
        if (typeof obj === "string") text = obj;
        else if (obj && typeof obj === "object") {
          const key = Object.keys(obj).find((k) => k.trim().toLowerCase() === "text");
          const firstString = Object.values(obj).find((v) => typeof v === "string" && v.trim());
          text = String((key ? obj[key] : firstString) ?? "");
          shape += `, keys: ${Object.keys(obj).join("|") || "none"}`;
        }
      } catch {
        text = raw;
      }
    } catch {
      return reply(res, 200, "That was too long.");
    }
    // 200, not 400: Shortcuts shows an error box for 4xx, and the point is to hear what went wrong.
    if (!text.trim()) {
      log.warn(`voice: empty question (${shape})`);
      return reply(res, 200, "I got your request but no words came through. In the shortcut, set the text field's value to Dictated Text.");
    }

    log.info(`voice: "${text.slice(0, 80)}"`);
    try {
      // Same conversation as Telegram, so Siri, voice notes and typing all pick up where the others left off.
      const r = await chat(ownerKey(), text, "voice");
      await answer(res, req.url, r.text || "Done.");
    } catch (err) {
      if (err instanceof LimitError) return reply(res, 200, err.resetsAt ? `I'm out of usage until ${formatReset(err.resetsAt)}.` : "I'm out of usage right now.");
      log.error("voice: chat failed", err);
      reply(res, 200, "Something broke on my end. Check Telegram.");
    }
  });
  // Rook can take a while to think; keep the connection open as long as a run may take.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  // Requests Node rejects before our handler runs (TLS sent to plain http, a newline pasted
  // into a header) otherwise vanish without a trace; log them so a broken Shortcut is debuggable.
  server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
    const tls = err.code === "HPE_INVALID_METHOD" ? " (looks like https:// was used; the URL must start with http://)" : "";
    log.warn(`voice: rejected malformed request: ${err.code ?? err.message}${tls}`);
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  server.on("error", (err: NodeJS.ErrnoException) => log.warn(`voice: can't bind ${config.webHost}:${PORT} (${err.code})`));
  server.listen(PORT, config.webHost, () => log.info(`voice: Siri endpoint on http://${config.webHost}:${PORT}/ask and /event/<name>`));
}
