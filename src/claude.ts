import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config.ts";
import { browserMcpServer, portalPasswordReady } from "./browser.ts";
import { ensureLiveBrowser, handoffHoldMs, liveCdpEndpoint } from "./live.ts";
import { buildAgentPrompt, buildSystemPrompt, type Channel } from "./context.ts";
import { log } from "./log.ts";
import { detectLimit, parseRateLimit, type RateLimitInfo } from "./limits.ts";
import { describeTool, type ProgressFn } from "./progress.ts";
import { recordUsage } from "./usage.ts";
import { addDelegationStep, addStep, endDelegation, endRun, fire, startDelegation, startRun, type Firing } from "./activity.ts";
import { agentName, agentsFile, recordAgentRun } from "./agents.ts";

/**
 * Tools Rook may use without asking. Headless runs auto-deny anything else.
 * Vault writes are allowed (acceptEdits); shell is limited to read-only commands.
 * Override with ALLOWED_TOOLS (comma separated) if you want to widen or narrow it.
 * Ignored when PERMISSION_MODE=bypassPermissions (everything is allowed then).
 */
const DEFAULT_TOOLS = [
  "Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "LS", "TodoWrite",
  "WebSearch", "WebFetch", "Task",
  "Bash(ls:*)", "Bash(find:*)", "Bash(grep:*)", "Bash(wc:*)", "Bash(date:*)",
  "Bash(head:*)", "Bash(tail:*)", "Bash(cat:*)", "Bash(sort:*)", "Bash(uniq:*)", "Bash(sed -n:*)",
  "Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git rev-parse:*)",
  // claude.ai connectors (Gmail, Calendar, Drive, Notion...) come with the subscription login.
  "mcp__claude_ai_Gmail", "mcp__claude_ai_Google_Calendar", "mcp__claude_ai_Google_Drive", "mcp__claude_ai_Notion",
  // Rook's own connectors, configured in mcp.json (see mcp.example.json).
  "mcp__gcal", "mcp__gmail", "mcp__calendar",
  // Rook's own tools (follow-ups, sending files), see src/rook-mcp.mjs.
  "mcp__rook",
  // The owner's business work mailbox and his job-applications Gmail over IMAP (read + draft, never send), see src/mail-mcp.mjs.
  "mcp__business", "mcp__jobmail",
  // Canvas LMS (read-only), see src/canvas-mcp.mjs. Agent = subagents (Task is its old name).
  "mcp__canvas", "mcp__expertta", "Agent",
  // Procedures Rook loads on demand from the vault's .claude/skills (research, decisions, meetings...).
  "Skill",
  // Headless browser (Playwright MCP) when ROOK_BROWSER=true, see src/browser.ts.
  "mcp__browser",
  // Job postings and the application tracker for Hunter, when JOB_HUNT=true, see src/jobs-mcp.mjs.
  "mcp__jobs",
  // Med spa lead research and list, see src/leads-mcp.mjs.
  "mcp__leads",
  // The owner's brokerage holdings and market prices, read-only, see src/portfolio-mcp.mjs.
  "mcp__portfolio",
  // Herald's content cards and slide renderer. No approve or publish tool, see src/content-mcp.mjs.
  "mcp__content",
  // Virgil's Reddit threads and reply queue. No post tool: the owner taps Post, see src/reddit-mcp.mjs.
  "mcp__reddit",
  // example.com visits, booked calls, leads and sales, read-only, see src/business-site-mcp.mjs.
  "mcp__businessweb",
];

/**
 * MCP config for Rook's built-in tool server. Generated at runtime because it needs
 * absolute paths (node binary, repo, data dir) that differ between Windows and the server.
 */
// One per vault folder a run can work in: the vault itself, or a lane's worktree (src/vault.ts), so a
// run's tools read and write the same copy it does, and its outbox and call requests stay its own.
const rookMcpFiles = new Map<string, string>();
async function rookMcpConfig(vaultDir = config.vaultDir, runDir = config.dataDir): Promise<string> {
  const known = rookMcpFiles.get(vaultDir);
  if (known) return known;
  const tag = vaultDir === config.vaultDir ? "" : `-${path.basename(vaultDir)}`;
  const file = path.join(config.dataDir, `rook-mcp${tag}.json`);
  const server = {
    command: process.execPath,
    args: [path.join(config.root, "src", "rook-mcp.mjs")],
    env: {
      ROOK_DATA_DIR: config.dataDir,
      ROOK_RUN_DIR: runDir,
      VAULT_DIR: vaultDir,
      TZ: config.timezone,
      // Read-only, for private repos in track_app / app_state (src/apps.mjs). Public ones work without.
      ...(process.env.GITHUB_TOKEN ? { GITHUB_TOKEN: process.env.GITHUB_TOKEN } : {}),
    },
  };
  const servers: Record<string, unknown> = { rook: server };
  if (process.env.BUSINESS_MAIL_USER && process.env.BUSINESS_MAIL_PASS) {
    const pick = ["BUSINESS_MAIL_USER", "BUSINESS_MAIL_PASS", "BUSINESS_MAIL_HOST", "BUSINESS_MAIL_PORT"];
    servers.business = {
      command: process.execPath,
      args: [path.join(config.root, "src", "mail-mcp.mjs")],
      env: Object.fromEntries(pick.filter((k) => process.env[k]).map((k) => [k, process.env[k]!])),
    };
  }
  if (process.env.JOB_MAIL_USER && process.env.JOB_MAIL_PASS) {
    const pick = ["JOB_MAIL_USER", "JOB_MAIL_PASS", "JOB_MAIL_HOST", "JOB_MAIL_PORT"];
    servers.jobmail = {
      command: process.execPath,
      args: [path.join(config.root, "src", "mail-mcp.mjs")],
      env: { MAILBOX: "jobs", ...Object.fromEntries(pick.filter((k) => process.env[k]).map((k) => [k, process.env[k]!])) },
    };
  }
  if (process.env.CANVAS_TOKEN) {
    servers.canvas = {
      command: process.execPath,
      args: [path.join(config.root, "src", "canvas-mcp.mjs")],
      env: { CANVAS_TOKEN: process.env.CANVAS_TOKEN, CANVAS_URL: process.env.CANVAS_URL || "https://your-school.instructure.com", TZ: config.timezone },
    };
  }
  if (process.env.EXPERTTA_USER && process.env.EXPERTTA_PASSWORD) {
    servers.expertta = {
      command: process.execPath,
      args: [path.join(config.root, "src", "expertta-mcp.mjs")],
      env: { EXPERTTA_USER: process.env.EXPERTTA_USER, EXPERTTA_PASSWORD: process.env.EXPERTTA_PASSWORD, ROOK_DATA_DIR: config.dataDir, TZ: config.timezone },
    };
  }
  // Reads only the calendars the owner has ticked (see calendar-mcp.mjs). Needs the gcal login files.
  const googleDir = process.env.GOOGLE_DIR || path.join(os.homedir(), ".gmail-mcp");
  const hasGcal = await Promise.all(["gcp-oauth.keys.json", "gcal-tokens.json"].map((f) => fs.access(path.join(googleDir, f)).then(() => true, () => false)));
  if (hasGcal.every(Boolean)) {
    servers.calendar = {
      command: process.execPath,
      args: [path.join(config.root, "src", "calendar-mcp.mjs")],
      env: { GOOGLE_DIR: googleDir, TZ: config.timezone },
    };
  }
  if (config.jobHunt) {
    servers.jobs = {
      command: process.execPath,
      args: [path.join(config.root, "src", "jobs-mcp.mjs")],
      env: {
        ROOK_DATA_DIR: config.dataDir,
        JOBS_WATCHLIST: path.join(vaultDir, config.agentsDir, "Hunter", "Watchlist.md"),
        // For the application tool: Hunter's Profile.md and packets, the only vault files the submitter sees.
        JOBS_AGENT_DIR: path.join(vaultDir, config.agentsDir, "Hunter"),
        BROWSER_LIVE: String(config.browser && config.browserLive),
        PORTAL_PASSWORD: portalPasswordReady() ? "ready" : "missing",
        // Outreach emails go out from the job Gmail when it's set up, so replies land in the inbox Hunter reads.
        OUTREACH_FROM: process.env.JOB_MAIL_USER && process.env.JOB_MAIL_PASS ? "jobs" : "gmail",
        OUTREACH_DAILY_CAP: String(config.outreachDailyCap),
        TZ: config.timezone,
        ...(process.env.HUNTER_IO_KEY ? { HUNTER_IO_KEY: process.env.HUNTER_IO_KEY } : {}),
        ...(config.jobsResume ? { JOBS_RESUME_PATH: path.join(vaultDir, ...config.jobsResume.split("/")) } : {}),
      },
    };
  }
  if (config.leads) {
    servers.leads = {
      command: process.execPath,
      args: [path.join(config.root, "src", "leads-mcp.mjs")],
      env: {
        ROOK_DATA_DIR: config.dataDir,
        ...(process.env.APIFY_TOKEN ? { APIFY_TOKEN: process.env.APIFY_TOKEN, ...(process.env.APIFY_MONTHLY_USD ? { APIFY_MONTHLY_USD: process.env.APIFY_MONTHLY_USD } : {}) } : {}),
      },
    };
  }
  if (config.portfolio) {
    servers.portfolio = {
      command: process.execPath,
      args: [path.join(config.root, "src", "portfolio-mcp.mjs")],
      env: {
        ROOK_DATA_DIR: config.dataDir,
        TZ: config.timezone,
        ...(process.env.SEC_CONTACT ? { SEC_CONTACT: process.env.SEC_CONTACT } : {}),
        ...(config.snaptrade ? { SNAPTRADE_CLIENT_ID: process.env.SNAPTRADE_CLIENT_ID!, SNAPTRADE_CONSUMER_KEY: process.env.SNAPTRADE_CONSUMER_KEY! } : {}),
      },
    };
  }
  if (config.content) {
    servers.content = {
      command: process.execPath,
      args: [path.join(config.root, "src", "content-mcp.mjs")],
      // Apify reads the watchlist accounts' public numbers (src/watchlist.mjs), within the lead tools' budget.
      env: {
        ROOK_DATA_DIR: config.dataDir,
        VAULT_DIR: vaultDir,
        // capture_page opens its tab in the live browser when there is one: a real Chromium gets past bot checks headless doesn't.
        ...(config.browser && config.browserLive ? { BROWSER_CDP: liveCdpEndpoint() } : {}),
        ...(process.env.APIFY_TOKEN ? { APIFY_TOKEN: process.env.APIFY_TOKEN, ...(process.env.APIFY_MONTHLY_USD ? { APIFY_MONTHLY_USD: process.env.APIFY_MONTHLY_USD } : {}) } : {}),
      },
    };
  }
  if (config.virgil) {
    // Only the read-side key: the account's password stays with the service, which does the posting.
    const pick = ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USERNAME", "REDDIT_USER_AGENT", "PRODUCT_URL", "VIRGIL_DAILY_CAP"];
    servers.reddit = {
      command: process.execPath,
      args: [path.join(config.root, "src", "reddit-mcp.mjs")],
      env: { ROOK_DATA_DIR: config.dataDir, ...Object.fromEntries(pick.filter((k) => process.env[k]).map((k) => [k, process.env[k]!])) },
    };
  }
  if (process.env.BUSINESS_SITE_KEY) {
    servers.businessweb = {
      command: process.execPath,
      args: [path.join(config.root, "src", "business-site-mcp.mjs")],
      env: { BUSINESS_SITE_KEY: process.env.BUSINESS_SITE_KEY, TZ: config.timezone, ...(process.env.BUSINESS_SITE_URL ? { BUSINESS_SITE_URL: process.env.BUSINESS_SITE_URL } : {}) },
    };
  }
  const browser = browserMcpServer();
  if (browser) servers.browser = browser;
  // Holds the mailbox and Expert TA passwords, the Canvas, Apify, SnapTrade and example.com keys when those are on, so keep it owner-only.
  await fs.writeFile(file, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });
  await fs.chmod(file, 0o600).catch(() => {});
  rookMcpFiles.set(vaultDir, file);
  return file;
}

const allowedTools = process.env.ALLOWED_TOOLS
  ? process.env.ALLOWED_TOOLS.split(",").map((s) => s.trim()).filter(Boolean)
  : DEFAULT_TOOLS;

/** The run was killed after CLAUDE_TIMEOUT_MS. It may already have edited files. */
export class TimeoutError extends Error {
  name = "TimeoutError";
}

/** The owner stopped the run. Like a timeout, it may already have edited files. */
export class StoppedError extends Error {
  name = "StoppedError";
}

/**
 * Reading strangers' words: no tools, no MCP servers (claude.ai connectors included), no settings, skills or
 * hooks, and never bypassPermissions. All such a run can do is answer.
 */
export const sealedArgs = (model: string, promptFile: string): string[] => [
  "-p", "--output-format", "stream-json", "--verbose",
  "--model", model,
  "--permission-mode", "default",
  "--system-prompt-file", promptFile,
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--disable-slash-commands",
];

export interface RunOptions {
  /** A run that can do nothing but answer (sealedArgs). Needs `cwd` and `systemPrompt`. */
  sealed?: boolean;
  prompt: string;
  channel: Channel;
  model?: string;
  /** Resume this Claude session (continuing a conversation). */
  resume?: string;
  /** Short tag for the usage log, e.g. "job:morning-brief". */
  label?: string;
  /** Called with a human-readable line for every tool Rook uses. */
  onProgress?: ProgressFn;
  /** Run somewhere other than the vault (dev mode works in a code worktree). */
  cwd?: string;
  /** The vault copy this run works in: a lane's worktree when runs are parallel (src/vault.ts). */
  vaultRoot?: string;
  /** Where this run's tools leave files to send and call requests (src/outbox.ts, src/push.ts). */
  runDir?: string;
  /** Replace the vault system prompt entirely (dev mode is not a vault conversation). */
  systemPrompt?: string;
  /** Run as this specialist (slug) instead of Rook: the owner is talking to them directly. */
  agent?: string;
  /** What the owner asked, recorded in the specialist's run history. Only for direct conversations. */
  task?: string;
  /** Aborting kills the run and rejects with StoppedError. */
  signal?: AbortSignal;
  /** Longer than CLAUDE_TIMEOUT_MS for runs known to take a while (a Workday application). */
  timeoutMs?: number;
  /**
   * The reply's text as it's written, a few words at a time (a live call speaks it while Rook is still writing).
   * Setting it turns on the CLI's partial messages, which nothing else needs. Rook's own text only, never a subagent's.
   */
  onTextDelta?: (text: string) => void;
  /** A block of streamed text ended: it may stop mid-sentence before a tool call, so whatever is held can go out. */
  onTextEnd?: () => void;
  /** Every stream-json event as the CLI writes it. The dashboard's dev terminal shows tool calls and their output from these. */
  onEvent?: (ev: any) => void;
}

export interface RunResult {
  text: string;
  sessionId: string;
  isError: boolean;
  durationMs: number;
  model: string;
  costUsd: number;
  rateLimit?: RateLimitInfo;
}

/**
 * Run one Claude Code turn headlessly. Uses stream-json so we see each tool call
 * (for live progress) and the subscription rate-limit events (for /status).
 * Throws LimitError when the run was refused because the usage limit is used up.
 */
export async function runClaude(opts: RunOptions): Promise<RunResult> {
  if (opts.signal?.aborted) throw new StoppedError("stopped");
  if (opts.sealed && (!opts.cwd || opts.systemPrompt === undefined || opts.agent || opts.resume)) throw new Error("a sealed run needs its own folder and prompt, and no session or agent");
  // Written to a file, not passed inline: USER.md alone would blow past Windows' command-line limit.
  await fs.mkdir(config.dataDir, { recursive: true });
  const promptFile = path.join(config.dataDir, `system-${randomUUID()}.md`);
  const specialist = opts.agent ? agentName(opts.agent) : undefined;
  await fs.writeFile(promptFile, opts.systemPrompt ?? (specialist ? buildAgentPrompt(specialist, opts.channel) : await buildSystemPrompt(opts.channel)), "utf8");

  // Claude Code tells every run the account's email, and on a desktop its saved memory. A sealed run answers
  // strangers, so it gets a throwaway home with nothing in it and only the login token from the environment.
  const sealedHome = opts.sealed && process.env.CLAUDE_CODE_OAUTH_TOKEN ? await fs.mkdtemp(path.join(os.tmpdir(), "sealed-")) : undefined;
  const model = opts.model ?? config.chatModel;
  const args = opts.sealed ? sealedArgs(model, promptFile) : [
    "-p",
    "--output-format", "stream-json",
    "--verbose", // required by the CLI for stream-json in print mode
    "--model", model,
    "--permission-mode", config.permissionMode,
    "--append-system-prompt-file", promptFile,
    "--allowedTools", allowedTools.join(","),
    // A deny holds even under bypassPermissions. Email goes out through request_email_send, which waits
    // for the owner's tap in Telegram or on the dashboard (src/email-approval.ts).
    "--disallowedTools", "mcp__gmail__send_email",
  ];
  if (opts.onTextDelta) args.push("--include-partial-messages");
  // Every run, since Chromium can exit between runs. If it won't start, the run goes on without a browser.
  if (!opts.sealed && config.browser && config.browserLive) await ensureLiveBrowser().catch((err) => log.error("live browser didn't start", err));
  if (!opts.sealed) {
    args.push("--mcp-config", await rookMcpConfig(opts.vaultRoot, opts.runDir));
    if (config.mcpConfig) args.push(config.mcpConfig);
  }
  const agents = opts.sealed ? undefined : await agentsFile();
  if (agents) args.push("--agents", agents);
  if (opts.agent) args.push("--agent", opts.agent);
  const specialists = new Set<string>(agents ? Object.keys(JSON.parse(await fs.readFile(agents, "utf8").catch(() => "{}"))) : []);
  if (opts.resume) args.push("--resume", opts.resume);

  const runId = startRun(opts.label ?? opts.channel);
  // Shown the same way as a hand-off, so the dashboard says who's working and on what.
  const startedAt = Date.now();
  if (specialist) startDelegation(runId, specialist, opts.task ?? opts.label ?? opts.channel);
  const onProgress = (step: string) => {
    addStep(runId, step);
    if (specialist) addDelegationStep(runId, specialist, step);
    opts.onProgress?.(step);
  };
  let ok = false;
  try {
    const { result, rateLimit, stderr } = await spawnClaude(args, opts.prompt, onProgress, opts.cwd ?? opts.vaultRoot ?? config.vaultDir, {
      ...(sealedHome ? { sealedHome } : {}),
      runId,
      vaultRoot: opts.vaultRoot ?? config.vaultDir,
      via: opts.label ?? opts.channel,
      specialists,
      timeoutMs: opts.timeoutMs ?? config.claudeTimeoutMs,
      onTextDelta: opts.onTextDelta,
      onTextEnd: opts.onTextEnd,
      onEvent: opts.onEvent,
    }, opts.signal);
    if (!result) {
      const limit = detectLimit(stderr, rateLimit);
      if (limit) throw limit;
      throw new Error(`claude produced no result: ${stderr.slice(0, 500)}`);
    }

    const text = String(result.result ?? "").trim();
    const isError = Boolean(result.is_error);
    const u = result.usage ?? {};
    await recordUsage(
      {
        ts: Date.now(),
        channel: opts.channel,
        label: opts.label,
        model,
        costUsd: Number(result.total_cost_usd ?? 0),
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
        numTurns: result.num_turns ?? 0,
        durationMs: result.duration_ms ?? 0,
        isError,
      },
      rateLimit,
    );

    if (isError) {
      const limit = detectLimit(text, rateLimit);
      if (limit) throw limit;
    }
    ok = !isError;
    return {
      text,
      sessionId: result.session_id,
      isError,
      durationMs: result.duration_ms ?? 0,
      model,
      costUsd: Number(result.total_cost_usd ?? 0),
      rateLimit,
    };
  } finally {
    if (specialist) endDelegation(runId, specialist);
    if (opts.agent && opts.task) void recordAgentRun({ agent: opts.agent, at: startedAt, task: opts.task, durationMs: Date.now() - startedAt, via: opts.label ?? opts.channel, ok });
    endRun(runId);
    fs.rm(promptFile, { force: true }).catch(() => {});
    if (sealedHome) fs.rm(sealedHome, { recursive: true, force: true }).catch(() => {});
  }
}

/** A tool_result's content is a string or a list of blocks. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("") : "";
}

/**
 * A run that hands work to a background agent ends in several result events: "it's running", the real
 * answer once the agent reports, then an empty zero-turn one. Keeping only the last lost the answer.
 * The text comes from the last result that says something (or failed); tokens, turns and time are per
 * result so they add up; the cost is already a running total.
 */
export function mergeResults(prev: any, next: any): any {
  const says = Boolean(next.is_error) || String(next.result ?? "").trim() !== "";
  const pu = prev.usage ?? {}, nu = next.usage ?? {};
  const add = (k: string) => (Number(pu[k]) || 0) + (Number(nu[k]) || 0);
  return {
    ...(says ? next : prev),
    session_id: next.session_id ?? prev.session_id,
    total_cost_usd: Math.max(Number(prev.total_cost_usd) || 0, Number(next.total_cost_usd) || 0),
    num_turns: (Number(prev.num_turns) || 0) + (Number(next.num_turns) || 0),
    duration_ms: (Number(prev.duration_ms) || 0) + (Number(next.duration_ms) || 0),
    usage: {
      ...(says ? nu : pu),
      input_tokens: add("input_tokens"),
      output_tokens: add("output_tokens"),
      cache_read_input_tokens: add("cache_read_input_tokens"),
      cache_creation_input_tokens: add("cache_creation_input_tokens"),
    },
  };
}

interface StreamOutcome {
  result?: any;
  rateLimit?: RateLimitInfo;
  stderr: string;
}

interface StreamContext {
  runId: number; // src/activity.ts
  vaultRoot: string; // so status lines show vault-relative paths from a lane's worktree too
  via: string; // what started this run, recorded with each delegation
  specialists: Set<string>; // slugs of Rook's named agents; built-in subagents aren't tracked
  timeoutMs: number;
  onTextDelta?: (text: string) => void;
  onTextEnd?: () => void;
  onEvent?: (ev: any) => void;
  sealedHome?: string;
}

/**
 * The vault note or folder a tool call touches, vault-relative, for the Brain page's live firing. Only paths
 * inside the vault count: Rook's code, temp files and the web aren't part of the brain.
 */
function vaultTouch(name: string, input: any, vaultRoot: string): { path: string; kind: Firing["kind"] } | undefined {
  const inVault = (p: unknown): string | undefined => {
    if (typeof p !== "string" || !p) return undefined;
    const r = path.relative(vaultRoot, path.resolve(vaultRoot, p)).split(path.sep).join("/");
    return r.startsWith("..") || path.isAbsolute(r) ? undefined : r;
  };
  if (name === "Read") { const p = inVault(input?.file_path); return p?.endsWith(".md") ? { path: p, kind: "read" } : undefined; }
  if (name === "Write" || name === "Edit" || name === "MultiEdit") { const p = inVault(input?.file_path); return p?.endsWith(".md") ? { path: p, kind: "write" } : undefined; }
  if (name === "Grep" || name === "Glob" || name === "LS") {
    // A search sweeps a folder: its own path, else the fixed part of a glob ("Projects/**/*.md" -> "Projects").
    const fixed = typeof input?.pattern === "string" && name === "Glob" ? input.pattern.split(/[*?[{]/)[0].replace(/\/[^/]*$/, "") : "";
    // A Grep with no path searches the whole vault ("" sweeps everything).
    const p = inVault(input?.path ?? (fixed || (name === "Grep" ? "." : undefined)));
    return p !== undefined ? { path: p, kind: "search" } : undefined;
  }
  return undefined;
}

function spawnClaude(args: string[], prompt: string, onProgress: ProgressFn | undefined, cwd: string, ctx: StreamContext, signal?: AbortSignal): Promise<StreamOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.claudeBin, args, {
      cwd,
      // The bot is an admin of the owner's server and only his taps moderate it (src/discord.ts), so no run carries its token.
      env: ctx.sealedHome
        ? {
            PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TZ: process.env.TZ, HOME: ctx.sealedHome, USERPROFILE: ctx.sealedHome, CLAUDE_CONFIG_DIR: ctx.sealedHome,
            CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          }
        : { ...process.env, DISCORD_BOT_TOKEN: undefined },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const outcome: StreamOutcome = { stderr: "" };
    let buf = "";
    // Open hand-offs to named specialists, keyed by the Agent tool_use id. The specialist's own
    // messages carry that id as parent_tool_use_id, which is how their steps get attributed.
    const delegations = new Map<string, { slug: string; task: string; at: number; background?: boolean }>();
    const emit = (step: string) => {
      try {
        onProgress?.(step);
      } catch {}
    };

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return; // stray non-JSON output
      }
      try {
        ctx.onEvent?.(ev);
      } catch {}
      if (ev.type === "result") outcome.result = outcome.result ? mergeResults(outcome.result, ev) : ev;
      else if (ev.type === "system" && ev.subtype === "task_notification") {
        // A background hand-off ends here, not at its tool_result (see the launch case below).
        const d = delegations.get(ev.tool_use_id);
        if (d?.background) {
          delegations.delete(ev.tool_use_id);
          endDelegation(ctx.runId, agentName(d.slug));
          void recordAgentRun({ agent: d.slug, at: d.at, task: d.task, durationMs: Number(ev.usage?.duration_ms) || Date.now() - d.at, via: ctx.via, ok: ev.status === "completed" });
        }
      }
      else if (ev.type === "stream_event") {
        // A subagent's text is its report to Rook, not something the owner should hear.
        if (ev.parent_tool_use_id) return;
        const e = ev.event;
        try {
          if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") ctx.onTextDelta?.(String(e.delta.text ?? ""));
          else if (e?.type === "content_block_stop") ctx.onTextEnd?.();
        } catch {}
      }
      else if (ev.type === "rate_limit_event") outcome.rateLimit = parseRateLimit(ev.rate_limit_info);
      else if (ev.type === "assistant") {
        const parent: string | undefined = ev.parent_tool_use_id ?? undefined;
        const sub = parent ? delegations.get(parent) : undefined;
        for (const block of ev.message?.content ?? []) {
          if (block.type !== "tool_use") continue;
          const slug = String(block.input?.subagent_type ?? "");
          if ((block.name === "Agent" || block.name === "Task") && ctx.specialists.has(slug)) {
            const task = String(block.input?.description ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
            delegations.set(block.id, { slug, task, at: Date.now() });
            startDelegation(ctx.runId, agentName(slug), task);
            emit(`handing to ${agentName(slug)}: ${task}`);
            continue;
          }
          const touched = vaultTouch(block.name, block.input, ctx.vaultRoot);
          if (touched) fire(touched.path, touched.kind, sub ? agentName(sub.slug) : undefined);
          const step = describeTool(block.name, block.input, ctx.vaultRoot);
          if (sub) {
            addDelegationStep(ctx.runId, agentName(sub.slug), step);
            emit(`${agentName(sub.slug)}: ${step}`);
          } else emit(step);
        }
      } else if (ev.type === "user") {
        for (const block of ev.message?.content ?? []) {
          const d = block.type === "tool_result" ? delegations.get(block.tool_use_id) : undefined;
          if (!d) continue;
          // A background agent answers its launch at once. Recording that logged a 0s "ok" run whatever
          // the agent then did, so the hand-off stays open until its task_notification.
          if (!block.is_error && /^Async agent launched/.test(toolResultText(block.content))) {
            d.background = true;
            continue;
          }
          delegations.delete(block.tool_use_id);
          endDelegation(ctx.runId, agentName(d.slug));
          void recordAgentRun({ agent: d.slug, at: d.at, task: d.task, durationMs: Date.now() - d.at, via: ctx.via, ok: !block.is_error });
        }
      }
    };

    // While Hunter waits on the owner to solve a captcha (src/live.ts), the clock pauses until his wait runs out.
    const onTimeout = () => {
      const hold = handoffHoldMs();
      if (hold > 0) return void (timer = setTimeout(onTimeout, hold));
      child.kill();
      reject(new TimeoutError(`claude timed out after ${ctx.timeoutMs / 1000}s`));
    };
    let timer = setTimeout(onTimeout, ctx.timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      child.kill();
      reject(new StoppedError("stopped"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    // Decode as a stream, so a multi-byte character split across chunks survives.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d) => (outcome.stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      handleLine(buf);
      // A background agent the run ended without hearing back from: it was cut off, so it didn't finish.
      for (const [, d] of delegations) {
        if (!d.background) continue;
        endDelegation(ctx.runId, agentName(d.slug));
        void recordAgentRun({ agent: d.slug, at: d.at, task: d.task, durationMs: Date.now() - d.at, via: ctx.via, ok: false });
      }
      if (!outcome.result) log.error("claude exited without a result", code, outcome.stderr.slice(0, 1000));
      resolve(outcome);
    });

    // Prompt goes over stdin for the same command-line-length reason.
    child.stdin.end(prompt);
  });
}
