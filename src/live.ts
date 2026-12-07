import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { config } from "./config.ts";
import { appendExchange } from "./archive.ts";
import { fileAnswer } from "./answers.ts";
import { log } from "./log.ts";

/**
 * The live browser: Rook's own Chromium, which Playwright MCP drives over DevTools (CDP) and
 * The owner can watch and drive from the dashboard's /live page. It exists for the two things a
 * throwaway headless browser can't get past on its own: captchas, which want a human, and job
 * site accounts, which need logins that stick between runs (the profile is saved in
 * data/browser-profile).
 *
 * We don't try to beat captchas or bot checks. Hunter calls need_owner (src/jobs-mcp.mjs), which
 * writes data/jobs/handoff.json; the watcher here sends the owner the /live link; he taps through it
 * on his phone and presses Done, which the tool is polling for.
 *
 * Trade-off of the saved profile: a page Rook opens can act with whatever sessions it holds. So
 * it's for job sites only. Never sign into email or banking in it.
 */

const cdpBase = () => `http://127.0.0.1:${config.browserCdpPort}`;
const profileDir = () => path.join(config.dataDir, "browser-profile");
const handoffFile = () => path.join(config.dataDir, "jobs", "handoff.json");

// ---------- Chromium ----------

/** Newest Chromium Playwright downloaded, for when its own pinned build isn't installed. */
function cachedChromium(): string | undefined {
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === "darwin" ? path.join(os.homedir(), "Library", "Caches", "ms-playwright")
      : process.platform === "win32" ? path.join(os.homedir(), "AppData", "Local", "ms-playwright")
      : path.join(os.homedir(), ".cache", "ms-playwright"));
  const dirs = fsSync.existsSync(cache)
    ? fsSync.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
    : [];
  const inner = [
    ["chrome-linux64", "chrome"],
    ["chrome-linux", "chrome"],
    ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
    ["chrome-mac", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
    ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-win64", "chrome.exe"],
    ["chrome-win", "chrome.exe"],
  ];
  for (const d of dirs) for (const parts of inner) {
    const p = path.join(cache, d, ...parts);
    if (fsSync.existsSync(p)) return p;
  }
  return undefined;
}

export async function chromiumPath(): Promise<string> {
  if (config.browserExecutable) return config.browserExecutable;
  const pinned = await import("playwright-core").then((m) => m.chromium.executablePath(), () => "");
  const found = pinned && fsSync.existsSync(pinned) ? pinned : cachedChromium();
  if (!found) throw new Error("No Chromium for the live browser. Run `npx playwright install chromium` or set BROWSER_EXECUTABLE.");
  return found;
}

async function cdpUp(): Promise<boolean> {
  return fetch(`${cdpBase()}/json/version`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
}

let starting: Promise<void> | undefined;

/**
 * A virtual screen for Chromium on a server with no monitor (Xvfb, display :99). Headless Chrome
 * announces itself as "HeadlessChrome" in every request, and sites' captcha checks score that as a
 * bot no matter who solves the puzzle: Lever rejected three of the owner's hCaptcha solves that way. On
 * a display it's an ordinary Chrome. Undefined (so headless) when Xvfb isn't installed.
 */
/** Whether the X server that wrote this lock file (its pid inside) is still running. */
function xAlive(lock: string): boolean {
  try {
    const pid = Number(fsSync.readFileSync(lock, "utf8").trim());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it's running, as someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function virtualDisplay(): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  if (process.env.DISPLAY) return process.env.DISPLAY;
  const n = 99;
  const socket = `/tmp/.X11-unix/X${n}`;
  const lock = `/tmp/.X${n}-lock`;
  if (fsSync.existsSync(socket)) {
    if (xAlive(lock)) return `:${n}`;
    // Restarting the service kills Xvfb with it but leaves its socket and lock behind, and Chromium
    // pointed at a dead display never opens DevTools. Clear them and start a fresh one.
    for (const f of [socket, lock]) fsSync.rmSync(f, { force: true });
  }
  const xvfb = ["/usr/bin/Xvfb", "/usr/local/bin/Xvfb"].find((p) => fsSync.existsSync(p));
  if (!xvfb) return undefined;
  const child = spawn(xvfb, [`:${n}`, "-screen", "0", "1366x900x24", "-nolisten", "tcp"], { detached: true, stdio: "ignore" });
  child.on("error", (err) => log.error("Xvfb failed to start", err));
  child.unref();
  for (let i = 0; i < 20; i++) {
    if (fsSync.existsSync(socket)) return `:${n}`;
    await new Promise((r) => setTimeout(r, 150));
  }
  log.warn("Xvfb didn't come up, running the live browser headless");
  return undefined;
}

/**
 * Start the live browser unless it's already up. Detached, so it outlives `npm run ask` and keeps
 * a tab open while Hunter waits on the owner; one profile means one Chromium, so every run shares it.
 */
export function ensureLiveBrowser(): Promise<void> {
  starting ??= (async () => {
    if (await cdpUp()) return;
    await fs.mkdir(profileDir(), { recursive: true });
    const display = await virtualDisplay();
    const args = [
      `--remote-debugging-port=${config.browserCdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profileDir()}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,900",
      // A real window on a display (virtualDisplay above); new headless only when there's none.
      ...(process.platform === "linux" && !display ? ["--headless=new"] : []),
      // Ubuntu 23.10+ blocks the user namespaces Chromium's sandbox needs. Playwright launches
      // without it by default too, so this matches the headless browser it replaces.
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      "about:blank",
    ];
    const child = spawn(await chromiumPath(), args, { detached: true, stdio: "ignore", env: display ? { ...process.env, DISPLAY: display } : process.env });
    child.on("error", (err) => log.error("live browser failed to start", err));
    child.unref();
    for (let i = 0; i < 40; i++) {
      if (await cdpUp()) return log.info(`live browser up on ${cdpBase()}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`live browser didn't open DevTools on ${cdpBase()}`);
  })().finally(() => (starting = undefined));
  return starting;
}

export const liveCdpEndpoint = cdpBase;

// ---------- handoff ----------

export interface Handoff {
  id?: string; // posting id, if it's an application
  /** "question": Courier needs an answer, which the owner gives in chat. Otherwise he takes over the browser. */
  kind?: "browser" | "question";
  reason: string;
  at: number;
  until: number;
  status: "waiting" | "done" | "timeout";
  note?: string;
}

function readHandoffSync(): Handoff | undefined {
  try {
    return JSON.parse(fsSync.readFileSync(handoffFile(), "utf8")) as Handoff;
  } catch {
    return undefined;
  }
}

/**
 * How much longer the current run should be allowed while Hunter waits on the owner, so the run
 * timeout doesn't kill an application he's halfway through solving. 0 when nobody's waiting.
 */
export function handoffHoldMs(): number {
  const h = readHandoffSync();
  return h?.status === "waiting" && h.until > Date.now() ? h.until - Date.now() + 90_000 : 0;
}

function waiting(): Handoff | undefined {
  const h = readHandoffSync();
  return h?.status === "waiting" && h.until > Date.now() ? h : undefined;
}

/** A browser takeover waiting on the owner (what /live and the dashboard's bar are for). */
export async function currentHandoff(): Promise<Handoff | undefined> {
  const h = waiting();
  return h && h.kind !== "question" ? h : undefined;
}

/** The owner pressed Done on /live. need_owner is polling the file and returns to Hunter. */
export async function finishHandoff(note: string): Promise<boolean> {
  const h = waiting();
  if (!h || h.kind === "question") return false;
  await writeHandoff({ ...h, status: "done", note: note.slice(0, 300) });
  return true;
}

/**
 * The owner's chat message, if Courier is waiting on an answer from him. Taken here in code, before
 * Rook sees it, so the answer goes straight back to the form. False when nobody's asking.
 */
export async function answerQuestion(text: string, channel: "web" | "telegram"): Promise<boolean> {
  const h = waiting();
  if (h?.kind !== "question") return false;
  await writeHandoff({ ...h, status: "done", note: text.slice(0, 2000) });
  // Into the answer bank, so the next application doesn't ask again.
  void fileAnswer({ id: h.id, question: h.reason, answer: text });
  // Into the shared conversation log, so the other chat shows the answer too.
  // Under Courier's name, so the dashboard files it in his conversation, next to the question.
  void appendExchange({ channel, sessionId: `handoff-${h.at}`, message: text, reply: "Got it, I'll use that.", speaker: "Courier" }).catch(() => {});
  return true;
}

export const ANSWER_TAKEN = "Got it, passed to Courier.";

/** Courier's question waiting on the owner, for the dashboard chat to show as a card. */
export async function pendingQuestion(): Promise<{ text: string; until: number } | undefined> {
  const h = waiting();
  return h?.kind === "question" ? { text: h.reason, until: h.until } : undefined;
}

async function writeHandoff(h: Handoff): Promise<void> {
  const tmp = handoffFile() + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(h));
  await fs.rename(tmp, handoffFile());
}

/** Message the owner once per handoff. The MCP tool can't reach Telegram itself, so this polls the file. */
export function startHandoffWatcher(notify: (text: string) => Promise<void>, liveUrl: string | undefined): void {
  if (!config.browserLive || !config.jobHunt) return;
  let told = 0;
  setInterval(() => {
    const h = readHandoffSync();
    if (h?.status !== "waiting" || h.at === told || h.until < Date.now()) return;
    told = h.at;
    const mins = Math.max(1, Math.round((h.until - Date.now()) / 60_000));
    const link = liveUrl ? `\n${liveUrl}/live` : "\n(The dashboard is off, so there's no link. Set WEB_HOST.)";
    const text = h.kind === "question"
      ? `Courier has a question for the application:\n${h.reason}\n\nJust reply here: your next message goes straight to him. He'll wait ${mins} min.`
      : `Hunter needs you: ${h.reason}${link}\nTap through it and press Done. He'll wait ${mins} min, then park it.`;
    void notify(text).catch((err) => log.error("handoff notify failed", err));
    // The dashboard chat too, not just Telegram: the owner may be looking at either one.
    // A question goes in Courier's own conversation, in his words; a browser handoff stays in Rook's.
    const exchange = h.kind === "question"
      ? { message: "Question from Courier", reply: h.reason, speaker: "Courier" }
      : { message: "Browser handoff", reply: text, speaker: "Rook" };
    void appendExchange({ channel: "proactive", sessionId: `handoff-${h.at}`, ...exchange }).catch(() => {});
  }, 2000).unref();
}

// ---------- viewing and driving a tab over CDP ----------

export interface Tab {
  id: string;
  title: string;
  url: string;
}

interface Target extends Tab {
  type: string;
  webSocketDebuggerUrl?: string;
}

async function targets(): Promise<Target[]> {
  const r = await fetch(`${cdpBase()}/json/list`, { signal: AbortSignal.timeout(3000) });
  return ((await r.json()) as Target[]).filter((t) => t.type === "page" && !t.url.startsWith("devtools://") && t.webSocketDebuggerUrl);
}

/** Open tabs, the one most likely to be Hunter's first (Chrome lists the last active first). */
export async function liveTabs(): Promise<Tab[]> {
  if (!config.browserLive || !(await cdpUp())) return [];
  const ts = await targets();
  const real = ts.filter((t) => t.url !== "about:blank");
  return [...real, ...ts.filter((t) => t.url === "about:blank")].map(({ id, title, url }) => ({ id, title, url }));
}

/** One DevTools connection to one tab. A second client next to Playwright's is fine with Chrome. */
class TabSession {
  private ws: WebSocket;
  private seq = 0;
  private waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  private listeners = new Set<(method: string, params: any) => void>();
  readonly open: Promise<void>;
  closed = false;
  /** Size of the page in CSS pixels, from the last screencast frame, for mapping taps. */
  view = { w: 1280, h: 900 };
  /** The page's open file chooser, caught while someone is watching. */
  chooser?: { backendNodeId: number; multiple: boolean };

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.open = new Promise((ok, fail) => {
      this.ws.addEventListener("open", () => ok(), { once: true });
      this.ws.addEventListener("error", () => fail(new Error("couldn't connect to the tab")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== undefined) {
        const w = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        if (msg.error) w?.fail(new Error(msg.error.message));
        else w?.ok(msg.result);
      } else for (const l of this.listeners) l(msg.method, msg.params);
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const w of this.waiting.values()) w.fail(new Error("tab closed"));
      this.waiting.clear();
      for (const l of this.listeners) l("closed", {});
    });
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    await this.open;
    const id = ++this.seq;
    return new Promise((ok, fail) => {
      this.waiting.set(id, { ok, fail });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(l: (method: string, params: any) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  close() {
    this.ws.close();
  }
}

const sessions = new Map<string, TabSession>();

async function session(tabId: string): Promise<TabSession> {
  const have = sessions.get(tabId);
  if (have && !have.closed) return have;
  const t = (await targets()).find((x) => x.id === tabId);
  if (!t?.webSocketDebuggerUrl) throw new Error("That tab is gone.");
  const s = new TabSession(t.webSocketDebuggerUrl);
  sessions.set(tabId, s);
  await s.open;
  return s;
}

export interface Viewer {
  w: number; // CSS pixels of the area the frames are shown in
  h: number;
  dpr: number;
  mobile: boolean; // a touch screen: the page gets its phone layout
}

/** What a viewer sent in the query string, clamped so a bad value can't make Chromium render something silly. */
export function viewerFrom(q: URLSearchParams): Viewer | undefined {
  const w = Math.round(Number(q.get("w"))), h = Math.round(Number(q.get("h")));
  if (!(w >= 280 && w <= 2560 && h >= 300 && h <= 2560)) return undefined;
  return { w, h, dpr: Math.min(Math.max(Number(q.get("dpr")) || 1, 1), 3), mobile: q.get("mobile") === "1" };
}

/**
 * Stream a tab as Server-Sent Events of JPEG frames. Chrome only sends a frame when the page
 * changes, so an idle page costs nothing. Ends when the viewer leaves.
 *
 * With a viewer size, the tab renders at that size (a phone gets the page's phone layout) for as
 * long as the stream is open, so frames show 1:1 instead of a shrunken desktop page. The page's
 * file pickers are caught too, so the viewer can answer one with a file from their own device.
 */
export async function streamTab(tabId: string, req: http.IncomingMessage, res: http.ServerResponse, viewer?: Viewer): Promise<void> {
  const s = await session(tabId);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
  // The tab can close (the agent moves on) while frames and pings are still coming. A write after the
  // stream ended throws, and an unhandled stream error takes the whole service down, so every write
  // is guarded and stream errors are swallowed: a dead viewer must never cost a running job.
  res.on("error", () => {});
  const write = (chunk: string) => {
    if (!res.writableEnded && !res.destroyed) res.write(chunk);
  };
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    clearInterval(ping);
    off();
    s.chooser = undefined;
    // Hand the tab back the way the agent left it: desktop size, its own file pickers.
    void Promise.all([
      s.send("Page.stopScreencast"),
      s.send("Page.setInterceptFileChooserDialog", { enabled: false }),
      viewer ? s.send("Emulation.clearDeviceMetricsOverride") : undefined,
      viewer?.mobile ? s.send("Emulation.setTouchEmulationEnabled", { enabled: false }) : undefined,
    ]).catch(() => {});
    if (!res.writableEnded) res.end();
  };
  const off = s.on((method, params) => {
    if (method === "Page.screencastFrame") {
      s.view = { w: params.metadata.deviceWidth, h: params.metadata.deviceHeight };
      // Chrome holds the next frame until this one is acked. Acking only once the frame has gone out
      // paces Chrome to the connection: on a slow link frames get skipped instead of piling up in the
      // socket, so what he sees is the page now, not the page a few seconds ago.
      const ack = () => void s.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      if (res.writableEnded || res.destroyed) return ack();
      res.write(`data: ${JSON.stringify({ img: params.data, w: s.view.w, h: s.view.h })}\n\n`, ack);
    } else if (method === "Page.fileChooserOpened") {
      s.chooser = { backendNodeId: params.backendNodeId, multiple: params.mode === "selectMultiple" };
      write(`data: ${JSON.stringify({ chooser: { multiple: s.chooser.multiple } })}\n\n`);
    } else if (method === "closed") stop();
  });
  const ping = setInterval(() => write(": ping\n\n"), 15_000);
  req.on("close", stop);
  res.on("close", stop);
  await s.send("Page.enable").catch(() => {});
  await s.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
  // Rendered at most 2x. An iPhone asks for 3x, which is 2.25 times the pixels for Chromium to paint
  // in software (the server has no GPU), encode and send per frame, and the lag was worse than the
  // slight softness of 2x on a phone. Quality 55 looks the same on a small screen at about half the bytes.
  const scale = viewer ? Math.min(viewer.dpr, 2) : 1;
  if (viewer) {
    await s.send("Emulation.setDeviceMetricsOverride", { width: viewer.w, height: viewer.h, deviceScaleFactor: scale, mobile: viewer.mobile });
    if (viewer.mobile) await s.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }).catch(() => {});
  }
  const px = viewer ? { maxWidth: Math.round(viewer.w * scale), maxHeight: Math.round(viewer.h * scale) } : { maxWidth: 1280, maxHeight: 2000 };
  await s.send("Page.startScreencast", { format: "jpeg", quality: 55, ...px });
}

/** Files people drop on /live or pick for a page's file chooser. Kept a day, then cleared. */
const uploadsDir = () => path.join(config.dataDir, "live-uploads");
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

async function saveUpload(name: string, base64: string): Promise<string> {
  const data = Buffer.from(base64, "base64");
  if (!data.length) throw new Error("That file is empty.");
  if (data.length > MAX_UPLOAD_BYTES) throw new Error("That file is over 15 MB.");
  const dir = uploadsDir();
  await fs.mkdir(dir, { recursive: true });
  for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
    const st = await fs.stat(path.join(dir, f)).catch(() => undefined);
    if (st && Date.now() - st.mtimeMs > 86_400_000) await fs.rm(path.join(dir, f), { recursive: true, force: true });
  }
  // A folder per upload keeps the original file name (the site shows it) without collisions or traversal.
  const safe = path.basename(name).replace(/[^\w.\- ]+/g, "_").slice(-120) || "file";
  const sub = path.join(dir, randomBytes(6).toString("hex"));
  await fs.mkdir(sub);
  const file = path.join(sub, safe);
  await fs.writeFile(file, data);
  return file;
}

/** Answer the page's open file chooser with files from the viewer's device. */
/**
 * Put files from the viewer's device into the page's upload field: the one whose chooser the page
 * just opened, or else the first upload field on the page. The chooser's field can be gone by
 * the time the file arrives (Lever re-renders its form after a failed captcha check), so a stale
 * one falls back to finding the field again rather than failing.
 */
export async function chooseFiles(tabId: string, files: { name: string; data: string }[]): Promise<void> {
  const s = await session(tabId);
  const paths = [];
  for (const f of files.slice(0, s.chooser?.multiple ? 10 : 1)) paths.push(await saveUpload(f.name, f.data));
  const chooser = s.chooser;
  s.chooser = undefined;
  if (chooser) {
    // A re-rendered form leaves the old field alive but detached, where a file would vanish silently.
    const live = await s
      .send("DOM.resolveNode", { backendNodeId: chooser.backendNodeId })
      .then(({ object }) => s.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function () { return this.isConnected; }", returnByValue: true }))
      .then((r) => r.result?.value === true, () => false);
    if (live) return void (await s.send("DOM.setFileInputFiles", { files: paths, backendNodeId: chooser.backendNodeId }));
  }
  const { root } = await s.send("DOM.getDocument", { depth: -1 });
  const { nodeIds } = await s.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: 'input[type="file"]' });
  if (!nodeIds?.length) throw new Error("The page has no file upload field right now.");
  await s.send("DOM.setFileInputFiles", { files: paths, nodeId: nodeIds[0] });
}

/** Drop files from the viewer's device onto the page at x, y (fractions of the frame), as if dragged in. */
export async function dropFiles(tabId: string, x: number, y: number, files: { name: string; data: string }[]): Promise<void> {
  const s = await session(tabId);
  const paths = [];
  for (const f of files.slice(0, 10)) paths.push(await saveUpload(f.name, f.data));
  const at = { x: x * s.view.w, y: y * s.view.h };
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  for (const type of ["dragEnter", "dragOver", "drop"]) await s.send("Input.dispatchDragEvent", { type, ...at, data });
}

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
};

const MAX_PAGE_TEXT = 200_000;

/**
 * What's on the tab as text, so the owner can copy from it. The live view is a stream of pictures, so
 * nothing on his side is selectable. The selection covers text fields too, which getSelection misses.
 */
export async function readTab(tabId: string): Promise<{ url: string; title: string; selection: string; text: string }> {
  const s = await session(tabId);
  const expression = `(() => {
    const el = document.activeElement;
    const inField = el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|search|url|email|tel|number|)$/i.test(el.type)));
    const picked = inField && typeof el.selectionStart === "number" ? el.value.slice(el.selectionStart, el.selectionEnd) : "";
    return { url: location.href, title: document.title, selection: picked || String(getSelection() || ""), text: document.body ? document.body.innerText : "" };
  })()`;
  const r = await s.send("Runtime.evaluate", { expression, returnByValue: true });
  const v = (r as { result?: { value?: Record<string, unknown> } }).result?.value ?? {};
  const str = (x: unknown, max: number) => String(x ?? "").slice(0, max);
  return { url: str(v.url, 4000), title: str(v.title, 500), selection: str(v.selection, MAX_PAGE_TEXT), text: str(v.text, MAX_PAGE_TEXT) };
}

/** A tap, typing, a key or a scroll from the /live page. x and y are fractions of the frame. */
export async function driveTab(tabId: string, a: Record<string, unknown>): Promise<void> {
  const s = await session(tabId);
  const frac = (v: unknown) => Math.min(Math.max(Number(v) || 0, 0), 1);
  const x = frac(a.x) * s.view.w;
  const y = frac(a.y) * s.view.h;
  if (a.type === "tap") {
    await s.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await s.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await s.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  } else if (a.type === "down" || a.type === "move" || a.type === "up") {
    // A held mouse button, for dragging: sliders, slide-to-verify checks, reordering, text selection.
    const type = { down: "mousePressed", move: "mouseMoved", up: "mouseReleased" }[a.type];
    await s.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: a.type === "up" ? 0 : 1, clickCount: a.type === "move" ? 0 : 1 });
  } else if (a.type === "scroll") {
    const clamp = (v: unknown) => Math.min(Math.max(Number(v) || 0, -3000), 3000);
    await s.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: clamp(a.dx), deltaY: clamp(a.dy) });
  } else if (a.type === "text") {
    await s.send("Input.insertText", { text: String(a.text ?? "").slice(0, 2000) });
  } else if (a.type === "key") {
    const key = String(a.key);
    const k = KEYS[key];
    if (!k) throw new Error(`Unsupported key ${key}`);
    await s.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: k.code, windowsVirtualKeyCode: k.vk, ...(k.text ? { text: k.text } : {}) });
    await s.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: k.code, windowsVirtualKeyCode: k.vk });
  } else if (a.type === "back") {
    await s.send("Runtime.evaluate", { expression: "history.back()" });
  } else if (a.type === "goto") {
    // So the owner can sign in to a job site ahead of time. https only: no file:// or Rook's own dashboard.
    const url = new URL(String(a.url ?? ""));
    if (url.protocol !== "https:") throw new Error("Only https links.");
    await s.send("Page.navigate", { url: url.href });
  } else throw new Error("Unknown input");
}
