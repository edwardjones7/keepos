import http from "node:http";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { config } from "./config.ts";
import { log, recentLogs } from "./log.ts";
import { parallelRuns, queueDepth } from "./queue.ts";
import { currentRun, currentRuns, firingsSince } from "./activity.ts";
import { entriesSince, lastRateLimit, type UsageEntry } from "./usage.ts";
import { deleteJob, loadJobs, jobSchedule, lastJobRuns, runJob, type Notify } from "./jobs.ts";
import { agentKey, chat, logInstantReply, ownerKey, runningThreads, resetSession, sessionsSnapshot, stopChat } from "./rook.ts";
import { LimitError } from "./limits.ts";
import { StoppedError } from "./claude.ts";
import { sentenceStream, speak, transcribe, warmUp } from "./call.ts";
import { modeFor, publicKey as pushKey, pushTest, subscribe, takePendingCall, unsubscribe } from "./push.ts";
import { decide, editEmail, waitingEmails } from "./email-approval.ts";
import { decideReply, editReply, virgilBoard, waitingReplies } from "./virgil.ts";
import { decodeImage, imagePrompt, inboxImage, saveInboxImage, splitImagePrompt } from "./inbox.ts";
import * as vault from "./vault.ts";
import { dateKey } from "./time.ts";
import { dashboardThreads, parseLog, readLog } from "./archive.ts";
import { attachmentPath, brainIndex, brainNote, brainSearch, refreshBrainIndex } from "./brain.ts";
import { pdfPage, pdfPreview, withFileEmbeds } from "./outbox.ts";
import { killProcess, stopService, systemInfo } from "./system.ts";
import { agentRuns, roster, rookAvatarFile } from "./agents.ts";
import { activeDelegations } from "./activity.ts";
import { addIncome, markCheckpoint, removeIncome } from "./bridge.mjs";
import { applyBrief, applyIntent, approve, jobBoard, logInput, setOutreachPass, setPostingPass, tickToday, unlogInput } from "./hunt.ts";
import { deleteWord, readDictionary, saveWord } from "./dictionary.ts";
import { readCoverPhoto } from "./cover-photo.ts";
import { ANSWER_TAKEN, answerQuestion, chooseFiles, currentHandoff, driveTab, dropFiles, finishHandoff, liveTabs, MAX_UPLOAD_BYTES, pendingQuestion, readTab, streamTab, viewerFrom } from "./live.ts";
import { approveCard, approveWeek, assetFile, captures, contentBoard, editCard, ingestCapture, killCard, logLead, makeCard, markPostedByHand, readSocials, revokeCard, sendToReview, socialsBoard, startPostNow, setAutoMusic, autoPickMusic, setCardMusic, setVeto } from "./herald.ts";
import { decideDesk, deskCards, deskWaiting } from "./discord-desk.ts";
import { skipComment, waitingComments } from "./comments.ts";
import { askAbout, askForKit, checkPosts, filmAction, hitAction, kits, logInbound, planWeek, postFile, pulseBoard, replyTo } from "./pulse.ts";
import { socialsFile } from "./socials.ts";
import { findSongs, MOODS, previewStream } from "./free-music.ts";
import { addTrack, connectYouTube, decideShort, disconnectYouTube, MAX_TRACK_BYTES, offerShort, pickSong, removeTrack, setShortMusic, setShortsAuto, shortsBoard, shortsWaiting, trackFile, youtubeSignInUrl } from "./shorts.ts";
import { connectFacebook, disconnectFacebook, facebookLink, facebookStatus, searchSongs } from "./ig-music.ts";
import { portfolioBoard } from "./portfolio.mjs";
import { leadsBoard, setStatus as setLeadStatus } from "./leads.mjs";
import { appsWithPushes, trackedApps, type AppWithPush } from "./apps.mjs";
import { editApp, trackApp, untrackApp } from "./apps-edit.ts";
import { isAuthed, login } from "./web-auth.ts";
import { devBusy, devDiff, devEnabled, devNewSession, devRequest, devSnapshot, devTokenOk, devUnlock, discard, ship, stopDev } from "./dev.ts";
import { today } from "./today.ts";
import { calendarBoard } from "./calendar-view.ts";
import { book as habitBook, bookCover, bookGuide, scanBook, shelvedAs, deleteHabitDef, habitsBar, habitsBoard, saveHabitDef, tick as habitTick, untick as habitUntick } from "./habits.ts";
import { coverFile, lookupBook, suggestBooks } from "./covers.ts";
import { weatherAt } from "./weather.ts";
import { businessBar, markBusinessViewed, siteFor } from "./business-watch.ts";
import { fillDays } from "./business-site.mjs";
import { decideItem, gateBoard, sendRoundupNow, setMode, type Mode } from "./gate.ts";
import { setProgram, standingBoard } from "./standing.ts";
import { deleteHook, handleHook, hooksBoard, saveHook, setHookEnabled, testHook } from "./hooks.ts";
import { diaryBoard, forgetLearned, keepLearned } from "./diary.ts";
import { recentRecalls } from "./recall.ts";
import { presenceBoard } from "./presence.ts";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
};
import type { AgentInfo, AgentsList, BrainFiring, ChatEvent, ConversationDay, ConversationDays, DailyNote, Overview, UsageTotals } from "./web-types.ts";

/**
 * The dashboard: one HTML page plus a small JSON API, served by the Rook process.
 *
 * Security model: bind WEB_HOST to the Tailscale IP, so only devices on the owner's tailnet
 * can connect. On top of that:
 * - DASHBOARD_PIN gates every route that returns data, see src/web-auth.ts. The page itself
 *   stays public: it's only the shell, and it has to load to ask for the PIN.
 * - Host header allowlist, so DNS rebinding can't point a public name at it.
 * - Every API call needs the `X-Rook: 1` header. A cross-site page can't send that
 *   without a CORS preflight, which we never approve, so a malicious site open in
 *   the same browser can't drive Rook (which may have full shell access).
 */

const startedAt = Date.now();

// Over Tailscale on a phone the bytes are the slow part, not the server, so anything sizeable goes
// compressed. Brotli at a low quality costs a few ms on a 200 KB answer and still beats gzip.
function encodingFor(req: http.IncomingMessage | undefined): "br" | "gzip" | undefined {
  const accept = String(req?.headers["accept-encoding"] ?? "");
  return /\bbr\b/.test(accept) ? "br" : /\bgzip\b/.test(accept) ? "gzip" : undefined;
}
function compress(body: Buffer, enc: "br" | "gzip", quality = 4): Buffer {
  return enc === "br"
    ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
    : zlib.gzipSync(body, { level: quality === 11 ? 9 : 6 });
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  const raw = Buffer.from(JSON.stringify(body));
  const enc = raw.length > 1024 ? encodingFor(res.req) : undefined;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    vary: "Accept-Encoding",
    ...(enc && { "content-encoding": enc }),
  });
  res.end(enc ? compress(raw, enc) : raw);
};

function allowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  const name = os.hostname().toLowerCase();
  const fixed = new Set([config.webHost.toLowerCase(), "localhost", "127.0.0.1", "::1", name, ...config.webAllowedHosts]);
  // MagicDNS: <hostname>.<tailnet>.ts.net
  return fixed.has(host) || (host.startsWith(`${name}.`) && host.endsWith(".ts.net"));
}

/** A file body with byte ranges: Safari won't play a <video> from a server that can't answer them. */
function sendRanged(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer, type: string) {
  const head = { "content-type": type, "cache-control": "private, no-cache", "x-content-type-options": "nosniff", "accept-ranges": "bytes" };
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
    if (start > end || start >= body.length) {
      res.writeHead(416, { "content-range": `bytes */${body.length}` });
      return res.end();
    }
    res.writeHead(206, { ...head, "content-range": `bytes ${start}-${end}/${body.length}`, "content-length": end - start + 1 });
    return res.end(body.subarray(start, end + 1));
  }
  res.writeHead(200, head);
  return res.end(body);
}

/** Screen recordings run to gigabytes, so an upload streams to disk rather than through memory. */
const MAX_CAPTURE_BYTES = 4 * 1024 ** 3;
async function receiveCapture(req: http.IncomingMessage) {
  const name = decodeURIComponent(String(req.headers["x-file-name"] ?? "")).slice(0, 200);
  const note = decodeURIComponent(String(req.headers["x-note"] ?? "")).slice(0, 500);
  if (!name) throw new Error("x-file-name is required");
  if (Number(req.headers["content-length"] ?? 0) > MAX_CAPTURE_BYTES) throw new Error("That file is over 4 GB.");
  const tmp = path.join(config.dataDir, "content", `upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${path.extname(name).toLowerCase()}`);
  await fs.mkdir(path.dirname(tmp), { recursive: true });
  let size = 0;
  const out = createWriteStream(tmp);
  try {
    await pipeline(req, async function* (src) {
      for await (const chunk of src) {
        size += (chunk as Buffer).length;
        if (size > MAX_CAPTURE_BYTES) throw new Error("That file is over 4 GB.");
        yield chunk;
      }
    }, out);
    if (!size) throw new Error("The file was empty.");
    return await ingestCapture(tmp, { name, from: "dashboard", note, move: true });
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

/** A song for the Shorts library: streamed to a temp file, which addTrack re-encodes and takes over. */
async function receiveTrack(req: http.IncomingMessage) {
  const name = decodeURIComponent(String(req.headers["x-file-name"] ?? "")).slice(0, 200);
  if (!name) throw new Error("x-file-name is required");
  const big = "That file is over 40 MB. A song is usually under 10.";
  if (Number(req.headers["content-length"] ?? 0) > MAX_TRACK_BYTES) throw new Error(big);
  const tmp = path.join(config.dataDir, "content", `track-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await fs.mkdir(path.dirname(tmp), { recursive: true });
  let size = 0;
  try {
    await pipeline(req, async function* (src) {
      for await (const chunk of src) {
        size += (chunk as Buffer).length;
        if (size > MAX_TRACK_BYTES) throw new Error(big);
        yield chunk;
      }
    }, createWriteStream(tmp));
    if (!size) throw new Error("The file was empty.");
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  return addTrack(tmp, name);
}

async function readBody(req: http.IncomingMessage, max = 100_000): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

// ---------- overview ----------

const zero = (): UsageTotals => ({ runs: 0, costUsd: 0, tokens: 0, outputTokens: 0, errors: 0 });

function add(t: UsageTotals, e: UsageEntry) {
  t.runs++;
  t.costUsd += e.costUsd;
  t.tokens += e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens;
  t.outputTokens += e.outputTokens;
  if (e.isError) t.errors++;
}

async function usageBlock(): Promise<Overview["usage"]> {
  const now = Date.now();
  const entries = await entriesSince(now - 15 * 86400_000);
  const days: Array<UsageTotals & { date: string }> = [];
  for (let i = 13; i >= 0; i--) days.push({ date: dateKey(now - i * 86400_000), ...zero() });
  const byDate = new Map(days.map((d) => [d.date, d]));
  const today = zero();
  const week = zero();
  const labels = new Map<string, UsageTotals>();
  const todayKey = dateKey(now);
  for (const e of entries) {
    const d = byDate.get(dateKey(e.ts));
    if (d) add(d, e);
    if (dateKey(e.ts) === todayKey) add(today, e);
    if (e.ts >= now - 7 * 86400_000) {
      add(week, e);
      const label = e.label ?? e.channel;
      if (!labels.has(label)) labels.set(label, zero());
      add(labels.get(label)!, e);
    }
  }
  const byLabel = [...labels].map(([label, t]) => ({ label, ...t })).sort((a, b) => b.tokens - a.tokens);
  return { today, week, daily: days, byLabel };
}

async function dailyFiles(): Promise<string[]> {
  try {
    return (await fs.readdir(path.join(config.vaultDir, config.dailyDir))).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
  } catch {
    return [];
  }
}

/**
 * Open loops = unchecked boxes in the latest Daily note that has any boxes. The daily-note
 * rule carries open items forward, so that note's list is authoritative. "Days carried"
 * comes from the note's own "(carried N days)" tag, else from how far back the same item
 * appears in the last 14 notes.
 */
async function openLoops(): Promise<Overview["openLoops"]> {
  const files = (await dailyFiles()).slice(-14);
  const CARRIED = /\s*\*?\(carried (\d+) days?[^)]*\)\*?\s*/i;
  // Items usually lead with a bold title ("**Ship the draft.** Then send it."):
  // key on that, so a reworded tail still counts as the same loop.
  const norm = (s: string) =>
    (s.match(/^\*\*(.+?)\*\*/)?.[1] ?? s).replace(CARRIED, " ").toLowerCase().replace(/\[\[|\]\]|\*|`/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  const boxes = await Promise.all(
    files.map(async (f) => {
      const body = await fs.readFile(path.join(config.vaultDir, config.dailyDir, f), "utf8").catch(() => "");
      const items = [...body.matchAll(/^\s*[-*+] \[( |x|X)\] (.+)$/gm)].map((m) => ({ done: m[1] !== " ", text: m[2].trim() }));
      return { f, date: f.slice(0, 10), items };
    }),
  );
  const latest = [...boxes].reverse().find((b) => b.items.length);
  if (!latest) return [];
  const today = Date.parse(dateKey());
  const seen = new Set<string>();
  return latest.items
    .filter((i) => !i.done && !seen.has(norm(i.text)) && seen.add(norm(i.text)))
    .map((i) => {
      const key = norm(i.text);
      let first = latest.date;
      for (const b of boxes) if (b.date < first && b.items.some((x) => norm(x.text) === key)) first = b.date;
      const tagged = Number(i.text.match(CARRIED)?.[1] ?? 0);
      const computed = Math.round((today - Date.parse(first)) / 86400_000);
      return { text: i.text.replace(CARRIED, " ").trim().slice(0, 240), note: `${config.dailyDir}/${latest.f}`, date: latest.date, daysCarried: Math.max(tagged, computed, 0) };
    })
    .sort((a, b) => b.daysCarried - a.daysCarried);
}

async function overview(): Promise<Overview> {
  const [usage, rl, jobs, runs, sessions, loops, commits, recent] = await Promise.all([
    usageBlock(),
    lastRateLimit(),
    loadJobs(),
    lastJobRuns(),
    sessionsSnapshot(),
    openLoops(),
    vault.recentCommits(25),
    entriesSince(Date.now() - 7 * 86400_000),
  ]);
  const cur = currentRun();
  const waiting = config.browserLive ? await currentHandoff() : undefined;
  return {
    now: Date.now(),
    handoff: waiting ? { reason: waiting.reason, until: waiting.until } : null,
    page: (await dashboardPage()).version,
    // Courier waiting on an answer: the dashboard shows it on every tab, not only in the chat.
    question: config.browserLive ? ((await pendingQuestion()) ?? null) : null,
    habits: await habitsBar(),
    // Virgil's replies waiting on Post: the bar shows them on every tab.
    reddit: config.virgil ? (await waitingReplies()).length : 0,
    comments: config.content ? (await waitingComments().catch(() => [])).length : 0,
    // Discord drafts waiting on Send.
    discordDrafts: config.discord ? await deskWaiting().catch(() => 0) : 0,
    // Reels waiting on Post to YouTube.
    shorts: config.content ? await shortsWaiting().catch(() => 0) : 0,
    // New bookings, messages and sales since the business page was opened, and a call about to start.
    business: config.businessSite ? await businessBar().catch(() => undefined) : undefined,
    timezone: config.timezone,
    service: {
      uptimeSec: Math.round(process.uptime()),
      startedAt,
      queueDepth: queueDepth(),
      busy: Boolean(cur),
      currentRun: cur,
      currentRuns: currentRuns(),
      maxParallelRuns: parallelRuns() ? config.maxParallelRuns : 1,
      chatModel: config.chatModel,
      jobModel: config.jobModel,
      fallbackModel: config.limitFallbackModel || undefined,
      permissionMode: config.permissionMode,
      gitSync: config.gitSync,
      vaultDir: config.vaultDir,
      host: os.hostname(),
    },
    limits: rl && { status: rl.status, fiveHour: rl.fiveHour, sevenDay: rl.sevenDay, asOf: rl.at },
    usage,
    jobs: jobs.map((j) => ({ name: j.name, schedule: j.schedule, enabled: j.enabled, model: j.model, webhook: Boolean(j.webhook || j.forum), ...jobSchedule(j.name), last: runs[j.name] })),
    sessions,
    openLoops: loops,
    vaultActivity: commits,
    recentRuns: recent
      .slice(-25)
      .reverse()
      .map((e) => ({
        ts: e.ts,
        label: e.label ?? e.channel,
        channel: e.channel,
        model: e.model,
        costUsd: e.costUsd,
        tokens: e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens,
        numTurns: e.numTurns,
        durationMs: e.durationMs,
        isError: e.isError,
      })),
  };
}

// ---------- agents ----------

const avatarUrl = async (id: string, file?: string) => {
  if (!file) return undefined;
  const st = await fs.stat(file).catch(() => undefined);
  return st ? `/avatar/${id}?v=${Math.round(st.mtimeMs)}` : undefined;
};

/** Usage labels ("chat", "job:morning-brief") as something a person would say. */
function runTitle(label: string): string {
  if (label.startsWith("job:")) return `Ran ${label.slice(4)}`;
  return ({ chat: "Conversation", wrapup: "Filed a finished conversation", voice: "Siri request", dev: "Worked on its own code", test: "Test run" } as Record<string, string>)[label] ?? label;
}

/** Rook first, then the vault's specialists, each with jobs, live state and recent work. */
async function agentsList(): Promise<AgentsList> {
  const [team, runs, jobs, usage] = await Promise.all([roster(), agentRuns(), loadJobs(), entriesSince(Date.now() - 7 * 86400_000)]);
  const working = activeDelegations();
  const cur = currentRun();
  const week = Date.now() - 7 * 86400_000;
  const mentions = (slug: string) => jobs.filter((j) => new RegExp(`\\b${slug}\\b`, "i").test(j.prompt)).map((j) => j.name);
  const delegatingJobs = new Set(team.flatMap((a) => mentions(a.id)));

  const specialists: AgentInfo[] = await Promise.all(
    team.map(async (a) => {
      const mine = runs.filter((r) => r.agent === a.id).sort((x, y) => y.at - x.at);
      return {
        name: a.name,
        id: a.id,
        avatar: await avatarUrl(a.id, a.avatarFile),
        enabled: a.enabled,
        description: a.description,
        panel: a.panel,
        parent: a.parent,
        isolated: a.isolated,
        model: a.model ?? "inherit",
        tools: a.tools,
        notePath: a.notePath,
        memoryPath: a.memoryPath,
        personality: a.personality,
        memory: a.memory,
        memoryUpdatedAt: a.memoryUpdatedAt,
        jobs: mentions(a.id),
        active: working.find((d) => d.agent === a.name),
        recent: mine.slice(0, 20).map((r) => ({ at: r.at, task: r.task, durationMs: r.durationMs, via: r.via, ok: r.ok })),
        stats: { runs7d: mine.filter((r) => r.at >= week).length, lastRunAt: mine[0]?.at },
      };
    }),
  );

  const rookRuns = [...usage].sort((a, b) => b.ts - a.ts);
  const rook: AgentInfo = {
    name: "Rook",
    id: "rook",
    isRook: true,
    avatar: await avatarUrl("rook", await rookAvatarFile()),
    enabled: true,
    description: "The owner's operating partner. Runs the vault, the conversations and the schedule, and hands specialist work to the team.",
    model: config.chatModel,
    notePath: "SOUL.md",
    jobs: jobs.filter((j) => !delegatingJobs.has(j.name)).map((j) => j.name),
    active: cur && !working.length ? { task: cur.label, startedAt: cur.startedAt, steps: cur.steps.slice(-6) } : undefined,
    recent: rookRuns.slice(0, 20).map((e) => ({ at: e.ts, task: runTitle(e.label ?? e.channel), durationMs: e.durationMs, via: e.channel, ok: !e.isError })),
    stats: { runs7d: rookRuns.length, lastRunAt: rookRuns[0]?.ts },
  };
  return { agents: [rook, ...specialists] };
}

/** Absolute path of an agent's picture, only for known agents (no path input reaches the filesystem). */
async function avatarFile(id: string): Promise<string | undefined> {
  if (id === "rook") return rookAvatarFile();
  return (await roster()).find((a) => a.id === id)?.avatarFile;
}

// ---------- memory ----------

const convDir = () => path.join(config.vaultDir, config.conversationsDir);

async function conversationDays(): Promise<ConversationDays> {
  if (!config.conversationsDir) return { days: [] };
  const files = (await fs.readdir(convDir()).catch(() => [] as string[])).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse();
  const days = await Promise.all(
    files.slice(0, 120).map(async (f) => {
      const body = await fs.readFile(path.join(convDir(), f), "utf8").catch(() => "");
      return { date: f.slice(0, 10), exchanges: (body.match(/^### \d\d:\d\d · /gm) ?? []).length };
    }),
  );
  return { days };
}

const imagesOf = (message: string) => {
  const { text, images } = splitImagePrompt(message);
  return { user: text, images };
};

async function conversationDay(date: string): Promise<ConversationDay | undefined> {
  const body = await readLog(date);
  if (body === undefined) return undefined;
  return { date, entries: parseLog(body).map((e) => (e.kind === "exchange" ? { ...e, ...imagesOf(e.user) } : e)) };
}

async function dailyNote(date?: string): Promise<DailyNote | undefined> {
  const files = await dailyFiles();
  const i = date ? files.indexOf(`${date}.md`) : files.length - 1;
  if (i < 0) return undefined;
  const markdown = await fs.readFile(path.join(config.vaultDir, config.dailyDir, files[i]), "utf8");
  return { date: files[i].slice(0, 10), markdown, prev: files[i - 1]?.slice(0, 10), next: files[i + 1]?.slice(0, 10) };
}

// ---------- chat ----------

const MAX_CHAT_IMAGES = 20; // The byte cap below is the real limit; this just stops a stray select-all of a folder.
const MAX_CHAT_BODY = 40_000_000; // About 30 MB of files as base64. The browser shrinks images and warns before a send would pass this.

/**
 * The Dev terminal (src/dev.ts): Claude Code on Rook's own code, from the dashboard. Behind DEV_PIN on top
 * of the dashboard PIN, since it can change and restart the server's code. A run is started here and the
 * page polls its transcript, so a reload, a dropped connection or a run started from Telegram all show the same.
 */
async function devApi(req: http.IncomingMessage, res: http.ServerResponse, p: string, url: URL, notify: Notify) {
  if (!devEnabled()) return json(res, 404, { error: "Dev mode is off. Set DEV_PIN in .env on the server to turn it on.", off: true });
  if (p === "/api/dev/unlock" && req.method === "POST") {
    const r = devUnlock(String((await readBody(req, 1000)).pin ?? ""));
    if (r.ok) return json(res, 200, { token: r.token });
    if ("left" in r) return json(res, 401, { error: "wrong PIN", left: r.left });
    if (r.lockedNow) void notify(`Someone entered the wrong Dev PIN on the dashboard 5 times, so the Dev terminal is locked for ${Math.round(r.retryAfterMs / 60_000)} minutes.`).catch(() => {});
    return json(res, 429, { error: "locked", retryAfterMs: r.retryAfterMs });
  }
  const token = req.headers["x-dev"];
  if (!devTokenOk(typeof token === "string" ? token : undefined)) return json(res, 401, { error: "Dev PIN required", devPin: true });
  if (req.method === "GET") {
    if (p === "/api/dev") return json(res, 200, await devSnapshot(Number(url.searchParams.get("since")) || 0));
    if (p === "/api/dev/diff") return json(res, 200, { diff: await devDiff() });
    return json(res, 404, { error: "not found" });
  }
  if (p === "/api/dev/run") {
    const text = String((await readBody(req, 50_000)).text ?? "").trim();
    if (!text) return json(res, 400, { error: "Type what to change." });
    if (devBusy()) return json(res, 409, { error: "A dev run is already going. Wait for it, or stop it." });
    // Not awaited: the page follows along through /api/dev, and a closed tab mustn't cancel the run.
    void devRequest(text, undefined, "web").catch((err) => log.warn("dev run from the dashboard failed", (err as Error).message));
    return json(res, 200, { ok: true });
  }
  if (p === "/api/dev/stop") return json(res, 200, { stopped: stopDev() });
  if (p === "/api/dev/discard") return json(res, 200, { message: await discard() });
  if (p === "/api/dev/new") return json(res, 200, { message: await devNewSession() });
  if (p === "/api/dev/ship") return json(res, 200, { message: await ship() });
  return json(res, 404, { error: "not found" });
}

async function streamChat(req: http.IncomingMessage, res: http.ServerResponse) {
  const { message, agent, images, voice } = await readBody(req, MAX_CHAT_BODY);
  const words = typeof message === "string" ? message.trim() : "";
  const pictures: unknown[] = Array.isArray(images) ? images : [];
  if (!words && !pictures.length) return json(res, 400, { error: "message required" });
  if (pictures.length > MAX_CHAT_IMAGES) return json(res, 400, { error: `Send up to ${MAX_CHAT_IMAGES} files at a time.` });
  let decoded;
  try {
    decoded = pictures.map(decodeImage);
  } catch (err) {
    return json(res, 400, { error: (err as Error).message });
  }
  const paths: string[] = [];
  for (const { bytes, ext, name } of decoded) paths.push(await saveInboxImage(bytes, ext, name));
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
  const send = (e: ChatEvent) => {
    if (!res.destroyed) res.write(JSON.stringify(e) + "\n");
  };
  const who = typeof agent === "string" ? agent : undefined;
  // Courier waiting on an answer for a form takes this message as it, before Rook does (same as Telegram).
  if (!paths.length && !words.startsWith("/") && (await answerQuestion(words, "web").catch(() => false))) {
    send({ type: "reply", text: ANSWER_TAKEN, filesChanged: [], freshSession: false, durationMs: 0, costUsd: 0 });
    return res.end();
  }
  // A job application go-ahead ("/apply 3fa9c2", "apply to Acme"), recorded here outside the model like Telegram does.
  const intent = paths.length ? null : await applyIntent(words).catch(() => null);
  if (intent && "reply" in intent) {
    await logInstantReply(ownerKey(), "web", words, intent.reply, who).catch((err) => log.warn("could not log the apply reply", err));
    send({ type: "reply", text: intent.reply, filesChanged: [], freshSession: false, durationMs: 0, costUsd: 0 });
    return res.end();
  }
  let prompt = paths.length ? imagePrompt(paths, words) : words;
  if (intent) {
    await approve(intent.go);
    prompt = applyBrief(intent.go, intent.posting, who === "hunter");
  }
  send({ type: "queued", position: queueDepth() });
  try {
    // A dropped connection doesn't cancel the run: it finishes, gets filed and logged, and shows up in Memory.
    const call = voice === true;
    const onText = call ? (text: string) => send({ type: "said", text }) : undefined;
    // On a call, each sentence goes out as soon as it's written, so the phone can start speaking it.
    const speech = call ? sentenceStream((text) => send({ type: "say", text })) : undefined;
    const streaming = { onText, onTextDelta: speech?.push, onTextEnd: speech?.end };
    const r = await chat(ownerKey(), prompt, call ? "call" : "web", (step) => send({ type: "progress", step }), who, intent ? { timeoutMs: config.applyTimeoutMs, exclusive: true, ...streaming } : streaming);
    if (r.files.length) refreshBrainIndex();
    send({ type: "reply", text: withFileEmbeds(r.text, r.files) || "(no reply)", filesChanged: r.filesChanged, freshSession: r.freshSession, durationMs: r.durationMs, costUsd: r.costUsd });
  } catch (err) {
    if (err instanceof StoppedError) send({ type: "stopped" });
    else {
      log.error("dashboard chat failed", err);
      send({ type: "error", message: (err as Error).message, limitResetsAt: err instanceof LimitError ? err.resetsAt : undefined });
    }
  }
  res.end();
}

// ---------- server ----------

const htmlFile = () => path.join(config.root, "src", "dashboard", "index.html");

/** The page and its compressed copies, redone only when the file changes (a pull deploys it, no restart). */
let pageCache: { mtimeMs: number; version: string; etag: string; raw: Buffer; br: Buffer; gzip: Buffer } | undefined;
async function dashboardPage(): Promise<NonNullable<typeof pageCache>> {
  const file = htmlFile();
  const st = await fs.stat(file).catch(() => undefined);
  if (st && pageCache?.mtimeMs === st.mtimeMs) return pageCache;
  const file0 = st ? await fs.readFile(file) : Buffer.from("<h1>Dashboard file missing</h1>");
  // Stamped into the page so an open dashboard can tell it's an old copy after a deploy and reload
  // itself (index.html, checkVersion). Phones keep a Home Screen app's page alive for days.
  const version = createHash("sha1").update(file0).digest("base64url").slice(0, 12);
  const raw = Buffer.from(file0.toString("utf8").replace("__KEEPOS_VERSION__", version));
  const page = {
    mtimeMs: st?.mtimeMs ?? 0,
    version,
    etag: `"${createHash("sha1").update(raw).digest("base64url")}"`,
    raw,
    // Once per deploy, so the slow best-ratio settings are worth it.
    br: compress(raw, "br", 11),
    gzip: compress(raw, "gzip", 11),
  };
  if (st) pageCache = page;
  return page;
}

/** What makes the dashboard installable. A fixed list, so request paths never reach the filesystem. */
const PWA_FILES: Record<string, string> = {
  "/manifest.webmanifest": "application/manifest+json",
  "/sw.js": "text/javascript; charset=utf-8",
  "/icons/apple-touch-icon.png": "image/png",
  "/icons/icon-192.png": "image/png",
  "/icons/icon-512.png": "image/png",
};
/** Headings use Instrument Serif. Served from here because the page's CSP allows no outside fonts, and it works offline. */
const FONT_FILES = new Set(["/fonts/instrument-serif.woff2"]);

/** A coordinate from the query string, or undefined so weatherAt uses the fallback. Number("") is 0, a real place. */
function coord(v: string | null, max: number): number | undefined {
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) && Math.abs(n) <= max ? n : undefined;
}

/** ?page=N of a PDF as a PNG, with the page count in x-pdf-pages so the viewer knows how many to offer. */
async function sendPdfPage(res: http.ServerResponse, abs: string, raw: string | null) {
  if (!abs.toLowerCase().endsWith(".pdf")) return json(res, 404, { error: "not a pdf" });
  const page = Math.floor(Number(raw));
  const got = Number.isFinite(page) ? await pdfPage(abs, page) : undefined;
  if (!got) return json(res, 404, { error: "no such page" });
  res.writeHead(200, {
    "content-type": "image/png", "cache-control": "private, max-age=300", "x-content-type-options": "nosniff",
    "x-pdf-pages": String(got.pages),
  });
  return res.end(got.png);
}

async function route(req: http.IncomingMessage, res: http.ServerResponse, notify: Notify) {
  const url = new URL(req.url ?? "/", "http://rook");
  const p = url.pathname;

  if (!allowedHost(req.headers.host)) return json(res, 421, { error: "unknown host" });

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    const page = await dashboardPage();
    const headers = {
      "content-type": "text/html; charset=utf-8",
      // no-cache still asks every time, so a deploy shows on the next open; the ETag just makes
      // "nothing changed" a few hundred bytes instead of the whole page.
      "cache-control": "no-cache",
      etag: page.etag,
      vary: "Accept-Encoding",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    };
    if (req.headers["if-none-match"] === page.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    const enc = encodingFor(req);
    res.writeHead(200, { ...headers, ...(enc && { "content-encoding": enc }) });
    return res.end(enc ? page[enc] : page.raw);
  }
  // The live browser page (src/live.ts). Like "/", only a shell until the PIN is in.
  if (req.method === "GET" && p === "/live") {
    const html = await fs.readFile(path.join(config.root, "src", "dashboard", "live.html"), "utf8").catch(() => "<h1>Live page missing</h1>");
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    });
    return res.end(html);
  }
  if (req.method === "GET" && FONT_FILES.has(p)) {
    // The page asks for it with ?v=, so a changed font gets a new URL and this copy can be kept for good.
    res.writeHead(200, { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
    return res.end(await fs.readFile(path.join(config.root, "src", "dashboard", p)));
  }
  if (req.method === "GET" && PWA_FILES[p]) {
    res.writeHead(200, { "content-type": PWA_FILES[p], "cache-control": "no-cache", "x-content-type-options": "nosniff" });
    return res.end(await fs.readFile(path.join(config.root, "src", "dashboard", p)));
  }
  if (p === "/api/health") return json(res, 200, { ok: true });
  // Webhooks (src/hooks.ts): called by a phone Shortcut or a script, so no PIN; each hook's own token is the key.
  const hook = /^\/hook\/([a-z0-9-]{1,40})$/.exec(p);
  if (hook) return handleHook(req, res, hook[1]!, url, notify);

  if (p === "/api/login" && req.method === "POST") {
    if (req.headers["x-rook"] !== "1") return json(res, 403, { error: "missing X-Rook header" });
    const r = await login(String((await readBody(req, 1000)).pin ?? ""));
    if (r.ok) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": r.cookie });
      return res.end(JSON.stringify({ ok: true }));
    }
    if ("left" in r) return json(res, 401, { error: "wrong PIN", left: r.left });
    if (r.lockedNow) void notify(`Someone entered the wrong dashboard PIN 5 times, so it's locked for ${Math.round(r.retryAfterMs / 60_000)} minutes.`).catch(() => {});
    return json(res, 429, { error: "locked", retryAfterMs: r.retryAfterMs });
  }
  if (!(await isAuthed(req))) return json(res, 401, { error: "PIN required", pin: true });

  // Vault attachments for <img src>, which can't send the X-Rook header. Read-only, and only
  // files in the vault index are served, so there's no path traversal and nothing to forge.
  if (req.method === "GET" && p.startsWith("/avatar/")) {
    const abs = await avatarFile(decodeURIComponent(p.slice("/avatar/".length)));
    if (!abs) return json(res, 404, { error: "no avatar" });
    res.writeHead(200, {
      "content-type": MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream",
      // The link carries the file's mtime (?v=), so a new picture is a new URL and this one never goes stale.
      "cache-control": url.searchParams.has("v") ? "private, max-age=31536000, immutable" : "private, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    return res.end(await fs.readFile(abs));
  }

  // Book covers for the reading shelf (src/covers.ts), for <img> and CSS, which can't send the X-Rook header.
  // Only a cover the service saved is served; the link carries a version (?v=), so it never goes stale.
  const cover = req.method === "GET" ? p.match(/^\/book-cover\/([a-z0-9-]+)\.jpg$/) : null;
  if (cover) {
    const abs = await coverFile(cover[1]!);
    if (!abs) return json(res, 404, { error: "no cover" });
    res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
    return res.end(await fs.readFile(abs));
  }

  // Herald's slides for <img> and <video>, which can't send the X-Rook header. Only files a card lists are served.
  const slide = req.method === "GET" ? p.match(/^\/content-asset\/([0-9a-f]{6})\/([\w.-]+)$/) : null;
  if (slide) {
    const abs = await assetFile(slide[1], slide[2]);
    if (!abs) return json(res, 404, { error: "not found" });
    const body = await fs.readFile(abs);
    const head = {
      "content-type": MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "accept-ranges": "bytes",
    };
    // Safari won't play a <video> from a server that can't answer byte ranges, and the phone is mostly Safari.
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      if (start > end || start >= body.length) {
        res.writeHead(416, { "content-range": `bytes */${body.length}` });
        return res.end();
      }
      res.writeHead(206, { ...head, "content-range": `bytes ${start}-${end}/${body.length}`, "content-length": end - start + 1 });
      return res.end(body.subarray(start, end + 1));
    }
    res.writeHead(200, head);
    return res.end(body);
  }

  // The capture inbox's previews for <img> and <video>. Only the files made from a capture, never the
  // original recording, which can be gigabytes; an uploaded picture's original is small and is the picture.
  const capFile = req.method === "GET" ? p.match(/^\/content-capture\/([0-9a-f]{8})\/(poster\.jpg|preview\.mp4|sheet\.jpg|original\.(?:png|jpg|webp))$/) : null;
  if (capFile) {
    const abs = captures.file(capFile[1]!, capFile[2]!);
    const body = await fs.readFile(abs).catch(() => undefined);
    if (!body) return json(res, 404, { error: "not found" });
    return sendRanged(req, res, body, MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream");
  }
  const postPic = req.method === "GET" ? p.match(/^\/content-post\/((?:ig|x|tt|yt):[\w-]+)\/([\w.-]+)$/) : null;
  if (postPic) {
    const abs = postFile(postPic[1]!, postPic[2]!);
    const body = abs && (await fs.readFile(abs).catch(() => undefined));
    if (!body) return json(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" });
    return res.end(body);
  }
  // Songs in the Shorts library, for the dashboard's <audio> preview.
  const song = req.method === "GET" ? p.match(/^\/shorts-music\/([0-9a-f]{12})\.m4a$/) : null;
  if (song) {
    const abs = trackFile(song[1]!);
    const body = abs && (await fs.readFile(abs).catch(() => undefined));
    if (!body) return json(res, 404, { error: "not found" });
    return sendRanged(req, res, body, "audio/mp4");
  }
  // A catalog song heard before it's used, fetched through here (see previewStream). Not under /api/:
  // an <audio> element can't send the X-Rook header.
  const prev = req.method === "GET" ? p.match(/^\/shorts-preview\/([0-9a-f-]{36})$/) : null;
  if (prev) {
    try {
      const up = await previewStream(prev[1]!, req.headers.range);
      if (!up.ok || !up.body) return json(res, 502, { error: `The song didn't load (${up.status}).` });
      const pass = ["content-type", "content-length", "content-range", "accept-ranges"].flatMap((h) => { const v = up.headers.get(h); return v ? [[h, v]] : []; });
      res.writeHead(up.status, { ...Object.fromEntries(pass), "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" });
      await pipeline(Readable.fromWeb(up.body as any), res).catch(() => {});
      return;
    } catch (err) { return json(res, 502, { error: (err as Error).message }); }
  }
  const kitPic = req.method === "GET" ? p.match(/^\/content-kit\/((?:ig|x|tt|yt):[\w-]+|[0-9a-f]{6})\/([\w.-]+)$/) : null;
  if (kitPic) {
    const abs = kits.file(kitPic[1]!, kitPic[2]!);
    const body = abs && (await fs.readFile(abs).catch(() => undefined));
    if (!body) return json(res, 404, { error: "not found" });
    return sendRanged(req, res, body, MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream");
  }
  const socialPic = req.method === "GET" ? p.match(/^\/content-socials\/([\w.-]+)$/) : null;
  if (socialPic) {
    const abs = socialsFile(socialPic[1]!);
    const body = abs && (await fs.readFile(abs).catch(() => undefined));
    if (!body) return json(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": "image/png", "cache-control": "private, no-cache", "x-content-type-options": "nosniff" });
    return res.end(body);
  }

  // Images and PDFs sent in chat, for <img> and links, which can't send the X-Rook header.
  const pasted = req.method === "GET" ? p.match(/^\/chat-image\/([^/]+)$/) : null;
  if (pasted) {
    const abs = await inboxImage(pasted[1]);
    if (!abs) return json(res, 404, { error: "not found" });
    if (url.searchParams.has("page")) return sendPdfPage(res, abs, url.searchParams.get("page"));
    res.writeHead(200, {
      "content-type": MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    return res.end(await fs.readFile(abs));
  }

  if (req.method === "GET" && p.startsWith("/vault-file/")) {
    const rel = decodeURIComponent(p.slice("/vault-file/".length));
    const abs = await attachmentPath(rel);
    if (!abs) return json(res, 404, { error: "not found" });
    const ext = path.extname(rel).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": "private, max-age=300",
      "x-content-type-options": "nosniff",
      // An SVG can carry script: sandbox it. Only SVGs, because the sandbox also stops the browser's PDF viewer.
      ...(ext === ".svg" ? { "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox" } : {}),
    });
    return res.end(await fs.readFile(abs));
  }

  // Page one of a vault PDF as an image, so <img> can show it on any device (phones won't embed a PDF).
  if (req.method === "GET" && p.startsWith("/vault-preview/")) {
    const rel = decodeURIComponent(p.slice("/vault-preview/".length));
    const abs = rel.toLowerCase().endsWith(".pdf") ? await attachmentPath(rel) : undefined;
    if (abs && url.searchParams.has("page")) return sendPdfPage(res, abs, url.searchParams.get("page"));
    const png = abs && (await pdfPreview(abs));
    if (!png) return json(res, 404, { error: "no preview" });
    res.writeHead(200, { "content-type": "image/png", "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" });
    return res.end(png);
  }
  // Frames of the live browser for EventSource, which can't send the X-Rook header. Read-only;
  // driving the tab goes through /api/live/input, which needs it.
  if (req.method === "GET" && p === "/live/stream" && config.browserLive) {
    return streamTab(url.searchParams.get("tab") ?? "", req, res, viewerFrom(url.searchParams)).catch((err) => {
      if (!res.headersSent) json(res, 404, { error: (err as Error).message });
      else res.end();
    });
  }
  if (!p.startsWith("/api/")) return json(res, 404, { error: "not found" });
  if (req.headers["x-rook"] !== "1") return json(res, 403, { error: "missing X-Rook header" });

  if (p.startsWith("/api/dev")) return devApi(req, res, p, url, notify);

  if (req.method === "GET") {
    if (p === "/api/overview") return json(res, 200, await overview());
    if (p === "/api/business") {
      if (!config.businessSite) return json(res, 200, { configured: false });
      const days = Math.max(0, Math.min(365, Number(url.searchParams.get("days") ?? 7) || 0));
      try {
        const site = await siteFor(days);
        return json(res, 200, { configured: true, site, chart: fillDays(site.traffic?.daily, days) });
      } catch (err) {
        return json(res, 502, { configured: true, error: (err as Error).message });
      }
    }
    if (p === "/api/today") return json(res, 200, await today({ openLoops }));
    if (p === "/api/weather") {
      return json(res, 200, { weather: await weatherAt(coord(url.searchParams.get("lat"), 90), coord(url.searchParams.get("lon"), 180)) });
    }
    if (p === "/api/system") return json(res, 200, await systemInfo());
    if (p === "/api/agents") return json(res, 200, await agentsList());
    if (p === "/api/content/pulse") return json(res, 200, await pulseBoard());
    if (p === "/api/content/socials") return json(res, 200, await socialsBoard());
    const content = p.match(/^\/api\/agents\/([\w-]+)\/content$/);
    if (content) {
      const agent = (await roster()).find((a) => a.id === content[1] && a.panel === "content");
      return agent ? json(res, 200, await contentBoard()) : json(res, 404, { error: "no content panel" });
    }
    const board = p.match(/^\/api\/agents\/([\w-]+)\/jobs$/);
    if (board) {
      const agent = (await roster()).find((a) => a.id === board[1] && a.panel === "jobs");
      return agent ? json(res, 200, await jobBoard(path.posix.dirname(agent.notePath))) : json(res, 404, { error: "no job board" });
    }
    const holdings = p.match(/^\/api\/agents\/([\w-]+)\/portfolio$/);
    if (holdings) {
      const agent = (await roster()).find((a) => a.id === holdings[1] && a.panel === "portfolio");
      return agent ? json(res, 200, await portfolioBoard(config.dataDir)) : json(res, 404, { error: "no portfolio" });
    }
    const reddit = p.match(/^\/api\/agents\/([\w-]+)\/reddit$/);
    if (reddit) {
      const agent = (await roster()).find((a) => a.id === reddit[1] && a.panel === "reddit");
      return agent ? json(res, 200, { on: config.virgil, ...(await virgilBoard()) }) : json(res, 404, { error: "no reddit panel" });
    }
    const leads = p.match(/^\/api\/agents\/([\w-]+)\/leads$/);
    if (leads) {
      const agent = (await roster()).find((a) => a.id === leads[1] && a.panel === "leads");
      return agent ? json(res, 200, await leadsBoard(config.dataDir)) : json(res, 404, { error: "no lead list" });
    }
    // Songs Instagram lets apps use: trending with no query. Nothing about the token reaches the page.
    if (p === "/api/content/music") {
      const link = await facebookLink(config.dataDir);
      if (!link) return json(res, 409, { error: "Music isn't connected yet.", connected: false });
      try {
        return json(res, 200, { songs: await searchSongs(link, url.searchParams.get("q") ?? "") });
      } catch (err) {
        return json(res, 502, { error: (err as Error).message });
      }
    }
    if (p === "/api/content/facebook") return json(res, 200, await facebookStatus(config.dataDir));
    if (p === "/api/content/youtube") return json(res, 200, await shortsBoard());
    // Free songs for a Short: a mood from the dashboard's chips, or what he typed.
    if (p === "/api/content/youtube/songs") {
      const mood = url.searchParams.get("mood") ?? "", q = MOODS[mood] ?? url.searchParams.get("q") ?? "";
      try { return json(res, 200, { songs: await findSongs(q) }); }
      catch (err) { return json(res, 502, { error: (err as Error).message }); }
    }
    if (p === "/api/brain/index") return json(res, 200, await brainIndex());
    // The Brain page's live layer: notes touched since `since`, who's working, and what they're on.
    if (p === "/api/brain/firing") {
      const since = Number(url.searchParams.get("since")) || 0;
      const runs = currentRuns();
      const body: BrainFiring = {
        ...firingsSince(since),
        agents: [...new Set(activeDelegations().map((d) => d.agent))],
        runs: runs.map((r) => ({ label: r.label, agent: r.agent, step: r.steps.at(-1), startedAt: r.startedAt })),
      };
      return json(res, 200, body);
    }
    if (p === "/api/brain/search") return json(res, 200, await brainSearch(url.searchParams.get("q") ?? ""));
    if (p === "/api/brain/note") {
      const note = await brainNote(url.searchParams.get("path") ?? "");
      return note ? json(res, 200, note) : json(res, 404, { error: "no such note" });
    }
    if (p === "/api/logs") return json(res, 200, { lines: recentLogs(Math.min(500, Number(url.searchParams.get("n")) || 200)) });
    if (p === "/api/conversations") return json(res, 200, await conversationDays());
    if (p === "/api/apps") return json(res, 200, await appsBoard(url.searchParams.has("fresh")));
    if (p === "/api/dictionary") return json(res, 200, await readDictionary());
    if (p === "/api/habits") return json(res, 200, await habitsBoard());
    if (p === "/api/gate") return json(res, 200, await gateBoard());
    if (p === "/api/standing") return json(res, 200, await standingBoard());
    if (p === "/api/hooks") return json(res, 200, await hooksBoard());
    // The Presence page (src/presence.ts): where his phone says he is, his health numbers, and the Shortcuts to set up.
    if (p === "/api/presence") return json(res, 200, await presenceBoard());
    // The Calendar page (src/calendar-view.ts): his Google Calendar, read-only, for the days asked for.
    if (p === "/api/calendar") {
      const from = url.searchParams.get("from") ?? dateKey();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json(res, 400, { error: "from must be YYYY-MM-DD" });
      return json(res, 200, await calendarBoard(from, Number(url.searchParams.get("days")) || 7, url.searchParams.has("fresh")));
    }
    // The Memory page's Learned view: what Rook added to memory lately (src/diary.ts) and what recall brought up (src/recall.ts).
    if (p === "/api/learned") {
      const days = Math.min(30, Math.max(1, Number(url.searchParams.get("days")) || 7));
      return json(res, 200, { ...(await diaryBoard(days)), recalls: await recentRecalls(20) });
    }
    if (p === "/api/habits/guide") {
      try {
        return json(res, 200, await bookGuide(url.searchParams.get("id") ?? ""));
      } catch (err) {
        return json(res, 404, { error: (err as Error).message });
      }
    }
    if (p === "/api/habits/isbn") {
      try {
        return json(res, 200, await scanBook(url.searchParams.get("code") ?? ""));
      } catch (err) {
        return json(res, 404, { error: (err as Error).message });
      }
    }
    if (p === "/api/habits/suggest") {
      // Slow or down: no suggestions, and he types the title out.
      return json(res, 200, { books: await suggestBooks(url.searchParams.get("q") ?? "").catch(() => []) });
    }
    if (p === "/api/habits/lookup") {
      try {
        return json(res, 200, await lookupBook(url.searchParams.get("title") ?? "", url.searchParams.get("author") ?? ""));
      } catch {
        // Open Library being slow or down only means he types the number himself.
        return json(res, 200, {});
      }
    }
    if (p === "/api/push/key") return json(res, 200, { key: await pushKey() });
    if (p === "/api/chat/threads") return json(res, 200, { threads: await dashboardThreads(), running: runningThreads(ownerKey()), emails: await waitingEmails(), reddit: config.virgil ? await waitingReplies() : [], discord: config.discord ? await deskCards().catch(() => []) : [], question: (await pendingQuestion()) ?? null });
    let m = p.match(/^\/api\/conversations\/(\d{4}-\d{2}-\d{2})$/);
    if (m) {
      const day = await conversationDay(m[1]);
      return day ? json(res, 200, day) : json(res, 404, { error: "no log for that day" });
    }
    m = p.match(/^\/api\/daily\/(latest|\d{4}-\d{2}-\d{2})$/);
    if (m) {
      const note = await dailyNote(m[1] === "latest" ? undefined : m[1]);
      return note ? json(res, 200, note) : json(res, 404, { error: "no daily note" });
    }
  }

  if (req.method === "POST" && p.startsWith("/api/content/")) {
    try {
      if (p === "/api/content/approve-week") return json(res, 200, { approved: await approveWeek("dashboard") });
      if (p === "/api/content/facebook") {
        const { token } = await readBody(req, 4000);
        if (typeof token !== "string") return json(res, 400, { error: "token is required" });
        await connectFacebook(config.dataDir, token, process.env.INSTAGRAM_USER_ID ?? "");
        // Posts already waiting get their songs now, not at the next quarter hour.
        await autoPickMusic().catch(() => 0);
        return json(res, 200, await facebookStatus(config.dataDir));
      }
      if (p === "/api/content/youtube/start") return json(res, 200, { url: await youtubeSignInUrl() });
      if (p === "/api/content/youtube/connect") {
        await connectYouTube((await readBody(req, 8000)).url);
        return json(res, 200, await shortsBoard());
      }
      if (p === "/api/content/youtube/disconnect") {
        await disconnectYouTube();
        return json(res, 200, await shortsBoard());
      }
      if (p === "/api/content/youtube/auto") {
        await setShortsAuto((await readBody(req, 1000)).on);
        return json(res, 200, await shortsBoard());
      }
      if (p === "/api/content/youtube/music") {
        const track = await receiveTrack(req);
        return json(res, 200, { track, board: await shortsBoard() });
      }
      const gone = p.match(/^\/api\/content\/youtube\/music\/([0-9a-f]{12})\/remove$/);
      if (gone) {
        await removeTrack(gone[1]!);
        return json(res, 200, await shortsBoard());
      }
      const short = p.match(/^\/api\/content\/youtube\/(ig:\d{1,30})\/(post|drop|make|music|song)$/);
      if (short?.[2] === "song") {
        const { id } = await readBody(req, 1000);
        if (id !== undefined && typeof id !== "string") return json(res, 400, { error: "id is a string" });
        await pickSong(short[1]!, id || undefined);
        return json(res, 200, await shortsBoard());
      }
      if (short?.[2] === "music") {
        await setShortMusic(short[1]!, (await readBody(req, 2000)).music);
        return json(res, 200, await shortsBoard());
      }
      if (short) {
        if (short[2] === "make") {
          await offerShort(short[1]!, true);
          return json(res, 200, await shortsBoard());
        }
        const body = await readBody(req, 20_000);
        const r = await decideShort(short[1]!, short[2] as "post" | "drop", body);
        return json(res, r.ok ? 200 : 409, r.ok ? r : { error: r.message });
      }
      if (p === "/api/content/facebook/disconnect") {
        await disconnectFacebook(config.dataDir);
        return json(res, 200, { ok: true });
      }
      if (p === "/api/content/auto-music") {
        const { on } = await readBody(req, 1000);
        await setAutoMusic(on === true);
        return json(res, 200, { ok: true });
      }
      if (p === "/api/content/captures") return json(res, 200, await receiveCapture(req));
      const cap = p.match(/^\/api\/content\/captures\/([0-9a-f]{8})\/(remove|note)$/);
      if (cap) {
        if (cap[2] === "remove") await captures.remove(cap[1]!);
        else await captures.update(cap[1]!, { note: String((await readBody(req, 4000)).note ?? "") });
        return json(res, 200, { ok: true });
      }
      const dcDesk = p.match(/^\/api\/discord\/desk\/([0-9a-f]{8})$/);
      if (dcDesk) {
        const body = await readBody(req, 20_000);
        if (body.action !== "send" && body.action !== "drop") return json(res, 400, { error: "action is send or drop" });
        const r = await decideDesk(dcDesk[1]!, body.action, body.text);
        return json(res, r.ok ? 200 : 409, r.ok ? r : { error: r.message });
      }
      if (p === "/api/content/pulse/check") {
        void checkPosts(true).catch((err) => log.error("pulse check failed", err));
        return json(res, 200, { ok: true });
      }
      const asked = p.match(/^\/api\/content\/pulse\/((?:ig|x|tt|yt):[\w-]+)\/ask$/);
      if (asked) {
        await askAbout(asked[1]!);
        return json(res, 200, { ok: true });
      }
      if (p === "/api/content/film/plan") {
        planWeek();
        return json(res, 200, { ok: true });
      }
      const filmed = p.match(/^\/api\/content\/film\/(f[0-9a-f]{6})$/);
      if (filmed) {
        await filmAction(filmed[1]!, await readBody(req, 4000));
        return json(res, 200, { ok: true });
      }
      const hit = p.match(/^\/api\/content\/hit\/((?:ig|x|tt|yt):[\w-]+)$/);
      if (hit) {
        await hitAction(hit[1]!, await readBody(req, 1000));
        return json(res, 200, { ok: true });
      }
      if (p === "/api/content/inbound") {
        await logInbound(await readBody(req, 1000));
        return json(res, 200, { ok: true });
      }
      const said = p.match(/^\/api\/content\/comments\/(\d{1,40})\/(reply|skip)$/);
      if (said) {
        if (said[2] === "skip") await skipComment(said[1]!);
        else await replyTo(said[1]!, String((await readBody(req, 8000)).text ?? ""));
        return json(res, 200, { ok: true });
      }
      const wanted = p.match(/^\/api\/content\/kit\/((?:ig|x|tt|yt):[\w-]+|[0-9a-f]{6})$/);
      if (wanted) {
        await askForKit(wanted[1]!);
        return json(res, 200, { ok: true });
      }
      if (p === "/api/content/socials/refresh") {
        void readSocials();
        return json(res, 200, { ok: true });
      }
      if (p === "/api/content/veto") {
        const { on } = await readBody(req, 1000);
        await setVeto(on === true);
        return json(res, 200, { ok: true });
      }
      const c = p.match(/^\/api\/content\/([0-9a-f]{6})\/(approve|post-now|revoke|review|kill|edit|lead|make|music|posted)$/);
      if (!c) return json(res, 404, { error: "not found" });
      const [, id, action] = c;
      if (action === "approve") {
        const { postAt } = await readBody(req).catch(() => ({}));
        if (typeof postAt === "string" && !Number.isNaN(Date.parse(postAt))) await editCard(id, { postAt });
        await approveCard(id, "dashboard");
      }
      if (action === "post-now") startPostNow(id, "dashboard");
      if (action === "posted") {
        const { link } = await readBody(req, 2000).catch(() => ({}));
        await markPostedByHand(id, typeof link === "string" ? link : undefined);
      }
      if (action === "make") await makeCard(id, "dashboard");
      if (action === "revoke") await revokeCard(id);
      if (action === "review") await sendToReview(id);
      if (action === "kill") {
        const { reason, replace } = await readBody(req, 4000).catch(() => ({}));
        return json(res, 200, await killCard(id, typeof reason === "string" ? reason : undefined, { replace: replace === true }));
      }
      if (action === "lead") await logLead(id, (await readBody(req)).kind);
      if (action === "music") {
        const { music } = await readBody(req, 4000);
        await setCardMusic(id, music && typeof music === "object" ? music : null);
      }
      if (action === "edit") {
        const { caption, postAt } = await readBody(req);
        await editCard(id, { caption: typeof caption === "string" ? caption : undefined, postAt: typeof postAt === "string" ? postAt : undefined });
      }
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }

  // The owner moving a lead on or off the send list. The same rule as Cadence's tool: only verified leads can be ready.
  // The owner passing on one of Hunter's outreach targets, or taking it back. Telegram has the same by telling Hunter.
  const reach = req.method === "POST" ? p.match(/^\/api\/outreach\/([0-9a-f]{6})$/) : null;
  if (reach) {
    try {
      const { action } = await readBody(req, 1000);
      if (action !== "pass" && action !== "restore") return json(res, 400, { error: "action is pass or restore" });
      await setOutreachPass(reach[1], action === "pass");
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }
  // Track B pay the owner logs (or takes back), and a plan checkpoint he marks met. Hunter has the same through chat.
  if (req.method === "POST" && p === "/api/jobs/income") {
    try {
      const b = await readBody(req, 2000);
      if (b.action === "add") await addIncome(config.dataDir, "owner", { amount: b.amount, source: b.source, hours: b.hours, paidOn: b.paidOn, note: b.note }, dateKey());
      else if (b.action === "remove") await removeIncome(config.dataDir, String(b.id ?? ""));
      else return json(res, 400, { error: "action is add or remove" });
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }
  if (req.method === "POST" && p === "/api/jobs/checkpoint") {
    try {
      const b = await readBody(req, 1000);
      await markCheckpoint(config.dataDir, String(b.id ?? ""), Boolean(b.done));
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }
  // Today's job inputs: the owner ticking one, or logging one he did that wasn't on Hunter's list.
  if (req.method === "POST" && p === "/api/jobs/today") {
    try {
      const b = await readBody(req, 2000);
      if (b.action === "tick") await tickToday(String(b.key ?? ""), Boolean(b.done));
      else if (b.action === "log") await logInput(String(b.text ?? ""), String(b.track ?? "B"));
      else if (b.action === "unlog") await unlogInput(Number(b.at));
      else return json(res, 400, { error: "action is tick, log or unlog" });
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }
  // The owner passing on a posting (or bringing it back). In Telegram he tells Hunter.
  const posting = req.method === "POST" ? p.match(/^\/api\/postings\/([0-9a-f]{6})$/) : null;
  if (posting) {
    try {
      const { action } = await readBody(req, 1000);
      if (action !== "pass" && action !== "restore") return json(res, 400, { error: "action is pass or restore" });
      await setPostingPass(posting[1], action === "pass");
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }
  const lead = req.method === "POST" ? p.match(/^\/api\/leads\/([0-9a-f]{6})\/status$/) : null;
  if (lead) {
    try {
      const { status } = await readBody(req, 1000);
      return json(res, 200, { lead: await setLeadStatus(config.dataDir, lead[1], String(status), "set from the dashboard") });
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }

  if (p.startsWith("/api/live")) {
    if (!config.browserLive) return json(res, 404, { error: "The live browser is off (BROWSER_LIVE=true turns it on)." });
    if (req.method === "GET" && p === "/api/live") return json(res, 200, { handoff: (await currentHandoff()) ?? null, tabs: await liveTabs() });
    if (req.method === "POST" && p === "/api/live/input") {
      const b = await readBody(req, 10_000);
      await driveTab(String(b.tab ?? ""), b);
      return json(res, 200, { ok: true });
    }
    // Files from the owner's device: dropped onto the page, or picked for the file chooser it opened.
    if (req.method === "POST" && (p === "/api/live/drop" || p === "/api/live/file")) {
      const b = await readBody(req, Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 10_000);
      const files = (Array.isArray(b.files) ? b.files : []).map((f: any) => ({ name: String(f?.name ?? "file"), data: String(f?.data ?? "") }));
      if (!files.length) return json(res, 400, { error: "No file came through." });
      if (p === "/api/live/drop") await dropFiles(String(b.tab ?? ""), Number(b.x) || 0, Number(b.y) || 0, files);
      else await chooseFiles(String(b.tab ?? ""), files);
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && p === "/api/live/read") {
      const b = await readBody(req, 1000);
      return json(res, 200, await readTab(String(b.tab ?? "")));
    }
    if (req.method === "POST" && p === "/api/live/done") {
      const b = await readBody(req, 2000);
      return json(res, 200, { ok: await finishHandoff(String(b.note ?? "")) });
    }
  }

  // The System tab's Running now list: end a process, or stop the service it belongs to.
  // system.ts refuses anything the machine or KeepOS needs, whatever the page asks for.
  const killPid = req.method === "POST" ? p.match(/^\/api\/processes\/(\d+)\/kill$/) : null;
  if (killPid) {
    try {
      const { name, startedAt, force } = await readBody(req, 1000);
      return json(res, 200, await killProcess(Number(killPid[1]), { name: String(name ?? ""), startedAt: Number(startedAt) }, force === true));
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }
  if (req.method === "POST" && p === "/api/business/seen") {
    await markBusinessViewed();
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/services/stop") {
    try {
      const { name, scope, disable } = await readBody(req, 1000);
      return json(res, 200, await stopService(String(name ?? ""), scope, disable === true));
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }

  if (req.method === "POST") {
    if (p === "/api/chat") return streamChat(req, res);
    // The live call: one spoken turn in, one reply out loud. See src/call.ts.
    if (p === "/api/call/listen") {
      const { audio, type } = await readBody(req, 12_000_000);
      if (typeof audio !== "string" || !audio) return json(res, 400, { error: "audio required" });
      try {
        return json(res, 200, { text: await transcribe(Buffer.from(audio, "base64"), String(type ?? "")) });
      } catch (err) {
        log.warn("call: transcription failed", (err as Error).message);
        return json(res, 500, { error: "Couldn't make out that audio." });
      }
    }
    // Notifications on this phone (src/push.ts). The browser makes the subscription; this just keeps it.
    if (p === "/api/push/subscribe") {
      const { subscription, mode } = await readBody(req, 10_000);
      try {
        await subscribe(subscription ?? {}, mode === "calls" ? "calls" : "all");
        return json(res, 200, { ok: true });
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    if (p === "/api/push/unsubscribe") {
      const { endpoint } = await readBody(req, 10_000);
      if (typeof endpoint === "string") await unsubscribe(endpoint);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/push/mode") {
      const { endpoint } = await readBody(req, 10_000);
      return json(res, 200, { mode: typeof endpoint === "string" ? await modeFor(endpoint) : null });
    }
    if (p === "/api/push/test") return json(res, 200, { sent: await pushTest() });
    // Opening a "Rook is calling" notification: what the call is about, so Rook can say it first.
    if (p === "/api/call/answer") {
      const reason = await takePendingCall();
      log.info(`call: ${reason ? "answered" : "opened with nothing pending"}`);
      return json(res, 200, { reason });
    }
    if (p === "/api/call/warm") {
      log.info("call: started, loading voice");
      warmUp();
      return json(res, 200, { ok: true });
    }
    if (p === "/api/call/speak") {
      const { text, agent } = await readBody(req, 100_000);
      try {
        const { audio, type } = await speak(String(text ?? ""), typeof agent === "string" ? agent : undefined);
        res.writeHead(200, { "content-type": type, "cache-control": "no-store", "content-length": audio.length });
        return res.end(audio);
      } catch (err) {
        log.warn("call: speech failed", (err as Error).message);
        return json(res, 500, { error: (err as Error).message });
      }
    }
    // An answer to Courier's question, sent while a reply may still be running in this chat, so it
    // can't wait behind it in /api/chat. Telegram hears about it, like an email answered here.
    // The Apps page's Edit and Remove (src/apps-edit.ts). Errors are the owner's to read.
    if (p === "/api/apps/track" || p === "/api/apps/edit" || p === "/api/apps/untrack") {
      const b = await readBody(req, 10_000);
      try {
        const r = p === "/api/apps/track" ? await trackApp(b) : p === "/api/apps/edit" ? await editApp(b) : await untrackApp(b);
        // A new app gets its state written now rather than tomorrow morning.
        if (p === "/api/apps/track") {
          const job = (await loadJobs()).find((j) => j.name === "app-sync");
          if (job) void runJob(job, notify).catch((err) => log.error("app-sync after tracking failed", err));
        }
        return json(res, 200, { ...r, ...(await appsBoard(false)) });
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    // The message gate on the Jobs page (src/gate.ts): send or drop what it held, set a source's mode.
    if (p.startsWith("/api/gate/")) {
      const b = await readBody(req, 5_000);
      try {
        if (p === "/api/gate/send" || p === "/api/gate/discard") await decideItem(String(b.id ?? ""), p === "/api/gate/send" ? "send" : "discard");
        else if (p === "/api/gate/mode") await setMode(String(b.source ?? ""), String(b.mode ?? "") as Mode);
        else if (p === "/api/gate/roundup") await sendRoundupNow();
        else return json(res, 404, { error: "not found" });
        return json(res, 200, await gateBoard());
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    if (p === "/api/learned/keep" || p === "/api/learned/forget") {
      const b = await readBody(req, 2_000);
      try {
        await (p === "/api/learned/keep" ? keepLearned : forgetLearned)(String(b.id ?? ""));
        return json(res, 200, { ok: true });
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    // Webhooks on the Jobs page (src/hooks.ts).
    if (p.startsWith("/api/hooks/")) {
      const b = await readBody(req, 10_000);
      try {
        const id = String(b.id ?? "");
        if (p === "/api/hooks/save") await saveHook(b);
        else if (p === "/api/hooks/enable") await setHookEnabled(id, Boolean(b.on));
        else if (p === "/api/hooks/delete") await deleteHook(id);
        else if (p === "/api/hooks/test") await testHook(id, notify);
        else return json(res, 404, { error: "not found" });
        return json(res, 200, await hooksBoard());
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    // Standing orders on the Jobs page (src/standing.ts): pause or resume a program.
    if (p === "/api/standing/set") {
      const b = await readBody(req, 5_000);
      try {
        return json(res, 200, await setProgram(String(b.name ?? ""), Boolean(b.on)));
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    // The Dictionary tab (src/dictionary.ts). Errors are the owner's to read ("already in your dictionary").
    if (p === "/api/dictionary" || p === "/api/dictionary/delete") {
      const b = await readBody(req, 10_000);
      try {
        return json(res, 200, p === "/api/dictionary" ? await saveWord(b) : await deleteWord(b));
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    // A photo of a book's cover, when its barcode won't scan: read its title off it (src/cover-photo.ts).
    if (p === "/api/habits/cover-photo") {
      const { image } = await readBody(req, 6_000_000);
      try {
        const read = await readCoverPhoto(String(image ?? ""));
        return json(res, 200, { ...read, onShelf: read.title ? shelvedAs(read.title) : null });
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    // The Habits page (src/habits.ts). Ticks are plain code, no run; errors are the owner's to read.
    if (p.startsWith("/api/habits/")) {
      const b = await readBody(req, 10_000);
      try {
        if (p === "/api/habits/log") {
          try {
            await habitTick({ habit: String(b.habit ?? ""), amount: b.min ? "min" : b.amount, page: b.page, note: b.note, ...(b.book ? { book: String(b.book) } : {}) }, "dashboard");
          } catch (err) {
            // "Page 142 could be A or B": the page offers the books as buttons.
            const choices = (err as Error & { choices?: unknown }).choices;
            if (choices) return json(res, 409, { error: (err as Error).message, choices });
            throw err;
          }
        }
        else if (p === "/api/habits/undo") await habitUntick(String(b.habit ?? ""), "dashboard");
        else if (p === "/api/habits/book") {
          const status = ["reading", "paused", "dropped"].includes(b.status) ? b.status : undefined;
          await habitBook({ title: b.title, from: b.from, total: b.total, page: b.page, author: b.author, finished: b.finished === true, finishedOn: b.finishedOn, undated: b.undated === true, remove: b.remove === true, status, lead: b.lead === true, takeaway: b.takeaway, edit: b.edit === true, wish: b.wish === true, ...(typeof b.owned === "boolean" ? { owned: b.owned } : {}), ...(typeof b.why === "string" ? { why: b.why } : {}), ...(typeof b.isbn === "string" ? { isbn: b.isbn } : {}), ...(typeof b.coverPhoto === "string" ? { coverPhoto: b.coverPhoto } : {}) }, "dashboard");
        }
        else if (p === "/api/habits/guide") return json(res, 200, await bookGuide(String(b.id ?? ""), true));
        else if (p === "/api/habits/cover") {
          const action = ["next", "none", "auto"].includes(b.action) ? b.action : "auto";
          return json(res, 200, await bookCover(String(b.id ?? ""), action));
        }
        else if (p === "/api/habits/save") return json(res, 200, await saveHabitDef(b));
        else if (p === "/api/habits/delete") return json(res, 200, await deleteHabitDef(b));
        else return json(res, 404, { error: "not found" });
        return json(res, 200, await habitsBoard());
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    if (p === "/api/chat/answer") {
      const { text } = await readBody(req, 10_000);
      const said = typeof text === "string" ? text.trim() : "";
      if (!said) return json(res, 400, { error: "answer required" });
      if (!(await answerQuestion(said, "web"))) return json(res, 409, { error: "Courier isn't waiting on an answer anymore." });
      void notify(`Answered on the dashboard: "${said.length > 300 ? said.slice(0, 299) + "…" : said}"`, [], "courier-answer").catch(() => {});
      return json(res, 200, { ok: true, reply: ANSWER_TAKEN });
    }
    // Its own request on purpose: a dropped connection (phone locked, tab backgrounded) must not cancel anything.
    if (p === "/api/chat/stop") {
      const { agent } = await readBody(req, 1000);
      return json(res, 200, { ok: true, stopped: stopChat(ownerKey(), typeof agent === "string" ? agent : undefined) });
    }
    // The dashboard's Send / Don't send for an email Rook wants to send, the same decision as the Telegram buttons.
    const email = p.match(/^\/api\/emails\/([\w-]+)$/);
    if (email) {
      const body = await readBody(req, 20_000);
      const { action } = body;
      // Editing is dashboard-only: in Telegram he asks Hunter to change it instead.
      if (action === "edit") {
        const r = await editEmail(email[1], { subject: body.subject, body: body.body });
        return json(res, r.ok ? 200 : 409, r.ok ? r : { error: r.message });
      }
      if (action !== "send" && action !== "drop") return json(res, 400, { error: "action is send, drop or edit" });
      const r = await decide(email[1], action, "dashboard");
      return json(res, r.ok ? 200 : 409, r.ok ? r : { error: r.message });
    }
    // Post / Don't post for one of Virgil's Reddit replies, the same decision as the Telegram buttons.
    const rd = p.match(/^\/api\/reddit\/([0-9a-f]{8})$/);
    if (rd) {
      const body = await readBody(req, 20_000);
      if (body.action === "edit") {
        const r = await editReply(rd[1], body.text);
        return json(res, r.ok ? 200 : 409, r.ok ? r : { error: r.message });
      }
      if (body.action !== "post" && body.action !== "drop") return json(res, 400, { error: "action is post, drop or edit" });
      const r = await decideReply(rd[1], body.action, "dashboard", typeof body.reason === "string" ? body.reason : "");
      return json(res, r.ok ? 200 : 409, r.ok ? r : { error: r.message });
    }
    if (p === "/api/chat/new") {
      const { agent } = await readBody(req, 1000);
      return json(res, 200, { ok: true, report: await resetSession(agentKey(ownerKey(), typeof agent === "string" ? agent : undefined)) });
    }
    const m = p.match(/^\/api\/jobs\/([\w.-]+)\/run$/);
    if (m) {
      const job = (await loadJobs()).find((j) => j.name === m[1]);
      if (!job) return json(res, 404, { error: "no such job" });
      void runJob(job, notify).catch((err) => log.error(`dashboard run ${job.name} failed`, err));
      return json(res, 200, { ok: true });
    }
    const d = p.match(/^\/api\/jobs\/([\w.-]+)\/delete$/);
    if (d) {
      const r = await deleteJob(d[1]);
      return json(res, r.ok ? 200 : 404, r.ok ? r : { error: r.message });
    }
  }

  return json(res, 404, { error: "not found" });
}

export function startWeb(notify: Notify): void {
  if (!config.webHost) return;
  const server = http.createServer((req, res) => {
    route(req, res, notify).catch((err) => {
      log.error("dashboard request failed", req.method, req.url, err);
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
      else res.end();
    });
  });
  // Chat replies can take minutes; don't let Node cut the stream.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  const listen = () => server.listen(config.webPort, config.webHost);
  server.on("listening", () => log.info(`dashboard on http://${config.webHost}:${config.webPort}`));
  server.on("error", (err: NodeJS.ErrnoException) => {
    // At boot the Tailscale interface may not be up yet: keep trying instead of giving up.
    if (err.code === "EADDRNOTAVAIL" || err.code === "EADDRINUSE") {
      log.warn(`dashboard can't bind ${config.webHost}:${config.webPort} (${err.code}), retrying in 30s`);
      setTimeout(listen, 30_000);
    } else log.error("dashboard server error", err);
  });
  listen();
}

export function dashboardUrl(): string | undefined {
  return config.webHost ? `http://${config.webHost}:${config.webPort}` : undefined;
}

// GitHub allows 60 unauthenticated calls an hour, one per app per look, so the page reuses a recent read
// of GitHub. The notes themselves are read fresh every time, so a sync shows as soon as it lands.
let appsCache: { at: number; apps: AppWithPush[] } | undefined;
async function appsBoard(fresh: boolean) {
  const notes = trackedApps(config.vaultDir);
  const stale = !appsCache || Date.now() - appsCache.at > 10 * 60_000 || notes.some((n) => !appsCache!.apps.some((a) => a.repo === n.repo));
  if (fresh || stale) appsCache = { at: Date.now(), apps: await appsWithPushes(config.vaultDir) };
  const gh = new Map(appsCache!.apps.map((a) => [a.repo, a]));
  const apps = notes.map((n) => {
    const g = gh.get(n.repo);
    const behind = g?.pushedAt ? !n.synced || Date.parse(g.pushedAt) > Date.parse(n.synced) : undefined;
    return { ...g, ...n, behind };
  });
  return { apps, checkedAt: appsCache!.at, token: Boolean(process.env.GITHUB_TOKEN) };
}
