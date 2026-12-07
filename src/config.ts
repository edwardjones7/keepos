import path from "node:path";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing env var ${name} (see .env.example)`);
  return v;
}

/** Null rather than Number()'s 0 when unset: 0 is a real coordinate, so a blank would pass for a location. */
function envNumber(name: string): number | null {
  const v = process.env[name]?.trim();
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const root = path.resolve(import.meta.dirname, "..");

export const config = {
  root,
  /** Absolute path to the brain vault (a git clone). */
  vaultDir: env("VAULT_DIR"),
  /** Where Rook keeps its own runtime state (sessions, logs). Not in the vault. */
  dataDir: path.resolve(process.env.DATA_DIR || path.join(root, "data")),
  jobsDir: path.join(root, "jobs"),
  /** iPhone automation prompts, one per moment in the owner's day (src/events.ts). */
  eventsDir: path.join(root, "events"),
  /** Vault folder of Rook's specialist subagents, one folder per agent (see src/agents.ts). */
  agentsDir: (process.env.AGENTS_DIR || "Agents").replace(/[\\/]+$/, ""),

  telegramToken: process.env.TELEGRAM_BOT_TOKEN || "",
  /**
   * Off (TELEGRAM_ENABLED=false, or no token): the bot never connects and every message goes through the
   * dashboard and its phone notifications.
   */
  telegram: process.env.TELEGRAM_ENABLED !== "false" && !!process.env.TELEGRAM_BOT_TOKEN,
  /** Only this Telegram user id may talk to Rook. Empty = setup mode (bot only tells you your id). */
  ownerId: Number(process.env.TELEGRAM_OWNER_ID || 0),

  timezone: env("TZ", "America/New_York"),
  claudeBin: env("CLAUDE_BIN", "claude"),
  chatModel: env("CHAT_MODEL", "sonnet"),
  jobModel: env("JOB_MODEL", "sonnet"),
  /** Start a fresh session after this many hours of silence. Short sessions are the anti-drift mechanism. */
  sessionIdleHours: Number(env("SESSION_IDLE_HOURS", "4")),
  /** When a session ends, give it one last turn to file anything durable. Skipped for sessions shorter than WRAPUP_MIN_TURNS. */
  wrapUp: env("WRAPUP", "true") === "true",
  wrapUpMinTurns: Number(env("WRAPUP_MIN_TURNS", "2")),
  /**
   * Claude Code permission mode. acceptEdits = vault writes + the ALLOWED_TOOLS list only.
   * bypassPermissions = any tool, any shell command, as the service's Linux user. Refuses to run as root.
   */
  permissionMode: env("PERMISSION_MODE", "acceptEdits"),
  claudeTimeoutMs: Number(env("CLAUDE_TIMEOUT_MS", String(10 * 60_000))),
  /** Model to retry with when the usage limit refuses a run (e.g. haiku). Empty = no fallback. */
  limitFallbackModel: process.env.LIMIT_FALLBACK_MODEL || "",
  /** How many times a job that hit the usage limit is retried after the limit resets. */
  jobLimitRetries: Number(env("JOB_LIMIT_RETRIES", "3")),

  /** git pull/commit/push around every run. Turn off while testing against your live local vault if you prefer. */
  gitSync: env("GIT_SYNC", "true") === "true",
  /**
   * How many runs may work at once, each in its own git worktree of the vault (src/vault.ts lanes).
   * 1 = the old single queue, everything in the vault itself. Needs GIT_SYNC, since lanes merge through git.
   * Each run is its own claude process (a few hundred MB) and they share one usage limit, so keep it small.
   */
  maxParallelRuns: Math.max(1, Number(env("MAX_PARALLEL_RUNS", "2")) || 1),

  /** Vault folder of YYYY-MM-DD.md daily notes, and how many of the latest to hand a fresh session. */
  dailyDir: process.env.DAILY_DIR || "Daily",
  recentDailyNotes: Number(env("RECENT_DAILY_NOTES", "3")),

  /**
   * Vault note where Rook's code writes, each morning, how the owner responded to its proactive messages
   * (src/feedback.ts). The heartbeat and self-review jobs read it. Empty = no note (messages are still logged).
   */
  /** HH:MM list: when the gate (src/gate.ts) sends the roundup of messages from sources the owner mostly ignores. */
  gateRoundupAt: process.env.GATE_ROUNDUP_AT || "12:30,18:30",
  feedbackNote: (process.env.FEEDBACK_NOTE ?? "Meta/Proactive Feedback.md").replace(/^[\\/]+/, ""),

  /** Vault folder for the daily conversation logs. Set CONVERSATIONS_DIR= (empty) to turn the archive off. */
  conversationsDir: (process.env.CONVERSATIONS_DIR ?? "Meta/Conversations").replace(/[\\/]+$/, ""),

  /**
   * Dashboard. Bind it to the server's Tailscale IP (e.g. 100.x.y.z) so only your tailnet can reach it;
   * it can drive Rook, which may have full shell access. Empty WEB_HOST = dashboard off.
   */
  webHost: process.env.WEB_HOST ?? "127.0.0.1",
  /** Asked for before the dashboard shows anything. Empty = no PIN. See src/web-auth.ts. */
  dashboardPin: process.env.DASHBOARD_PIN ?? "",
  webPort: Number(env("WEB_PORT", "8787")),
  /** Bearer token for the Siri / iPhone automation endpoint (src/voice.ts). Empty = that server is off. */
  askToken: process.env.ASK_TOKEN ?? "",
  voicePort: Number(env("VOICE_PORT", "8788")),
  /** Extra Host header names to accept (e.g. the MagicDNS name), comma separated. */
  webAllowedHosts: (process.env.WEB_ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),

  /** How many days of conversation logs a fresh session remembers (summaries + where the last chat ended). 0 = off. */
  recentConversationDays: Number(env("RECENT_CONVERSATION_DAYS", "3")),

  /** Optional MCP config file (Gmail, Calendar...). Relative paths resolve from the repo root. */
  mcpConfig: process.env.MCP_CONFIG ? path.resolve(root, process.env.MCP_CONFIG) : "",

  /** Give Rook a headless browser (Playwright MCP, see src/browser.ts). Needs Chromium installed once. */
  browser: env("ROOK_BROWSER", "false") === "true",
  /**
   * Run that browser as Rook's own Chromium with a saved profile, which the owner can watch and drive
   * from the dashboard (/live) when Hunter hits a captcha or a login. See src/live.ts.
   */
  browserLive: env("BROWSER_LIVE", "false") === "true",
  /** Local DevTools port for the live browser. Bound to 127.0.0.1 only. */
  browserCdpPort: Number(env("BROWSER_CDP_PORT", "9223")),
  /** Chromium to launch for the live browser. Empty = the one Playwright installed. */
  browserExecutable: process.env.BROWSER_EXECUTABLE ?? "",

  /** Job postings and the application tracker for Hunter (src/jobs-mcp.mjs). Applying also needs ROOK_BROWSER. */
  jobHunt: env("JOB_HUNT", "false") === "true",
  /** Most cold outreach emails Hunter may file for the owner's Send in one day (src/outreach.mjs). Bumps and replies don't count. */
  outreachDailyCap: Number(env("OUTREACH_DAILY_CAP", "12")),
  /**
   * A clone of the public keepos repo where Rook publishes its live counts daily (src/stats.ts), for
   * the README badges and the blog post. Empty = off. The clone's deploy key can push to that repo only.
   */
  statsRepoDir: process.env.STATS_REPO_DIR ?? "",
  /** How long an /apply run may take. Workday applications run long: account, email check, five to seven pages. */
  applyTimeoutMs: Number(env("APPLY_TIMEOUT_MS", String(30 * 60_000))),
  /**
   * Passwords the browser can type without the model ever seeing them (Playwright MCP --secrets,
   * dotenv format). Hunter types the name, JOBS_PORTAL_PASSWORD, and the browser fills the value;
   * anything it reads back has the value swapped for the name. Mode 600, in data/, never in git.
   */
  browserSecretsFile: process.env.BROWSER_SECRETS_FILE ?? "",
  /** The owner's resume, vault-relative (e.g. Career/Resume.pdf), for Hunter to attach to applications. */
  jobsResume: (process.env.JOBS_RESUME ?? "").replace(/^[\\/]+/, ""),

  /** Free med spa lead research for Cadence and Scraper (src/leads-mcp.mjs). On unless LEADS=false. */
  leads: env("LEADS", "true") !== "false",

  /** Read-only brokerage holdings for Argus through SnapTrade Personal (src/snaptrade.mjs). */
  snaptrade: Boolean(process.env.SNAPTRADE_CLIENT_ID && process.env.SNAPTRADE_CONSUMER_KEY),

  /** Herald's content tools, jobs and dashboard panel (src/content-mcp.mjs). */
  content: env("CONTENT", "false") === "true",
  /** The public repo posts send people to. Its stars are counted hourly (src/results.ts). Empty = not counted. */
  contentRepo: env("CONTENT_REPO", "you/your-content-repo"),
  /** Master switch for publishing. Separate from CONTENT so Herald can plan and render with posting off. */
  contentPosting: env("CONTENT_POSTING", "false") === "true",
  /** Runs the whole publish path except the Instagram call. */
  contentDryRun: env("CONTENT_DRY_RUN", "false") === "true",
  /** Brands allowed to publish. Cards for other brands can exist but never go out. */
  contentBrands: env("CONTENT_BRANDS", "personal").split(",").map((s) => s.trim()).filter(Boolean),

  /** example.com's visits, bookings, leads and sales (src/business-site.mjs): the tools, the dashboard page and the booking pings. */
  businessSite: Boolean(process.env.BUSINESS_SITE_KEY),

  /** Read the owner's Discord server through a bot, which moderates only on his tap (src/discord.ts). */
  discord: Boolean(process.env.DISCORD_BOT_TOKEN),

  /** Virgil: watch relevant subreddits for threads where the product helps, and file replies for the owner's Post (src/virgil.ts). */
  virgil: env("VIRGIL", "false") === "true",
  /** Watch prices, filings and headlines all day and wake Argus when something trips (src/market-watch.ts). */
  marketWatch: env("MARKET_WATCH", "false") === "true",
  /** Telegram nudges for habits still open (src/habits.ts). Plain code, no Claude usage. Ticking off works either way. */
  habitNudges: env("HABIT_NUDGES", "true") === "true",
  /** HH:MM of the evening sweep: one message with every habit still open, or nothing if they're all done. */
  habitSweepAt: env("HABIT_SWEEP_AT", "20:30"),
  /** Real covers for the reading shelf from Open Library (src/covers.ts): only a book's title and author are sent. */
  bookCovers: env("BOOK_COVERS", "true") === "true",
  /** A refresher guide for each book on the shelf, written once by a JOB_MODEL run into Knowledge/Books (src/guides.ts). */
  bookGuides: env("BOOK_GUIDES", "true") === "true",

  /** Argus's portfolio tools (src/portfolio-mcp.mjs). On with SnapTrade, or PORTFOLIO=true for CSVs only. */
  portfolio: env("PORTFOLIO", "false") === "true" || Boolean(process.env.SNAPTRADE_CLIENT_ID && process.env.SNAPTRADE_CONSUMER_KEY),

  /** Home screen weather when the phone gives no position (src/weather.ts). Null coordinates = no fallback. Set only in the server's .env. */
  weatherFallback: {
    lat: envNumber("WEATHER_FALLBACK_LAT"),
    lon: envNumber("WEATHER_FALLBACK_LON"),
    name: process.env.WEATHER_FALLBACK_NAME?.trim() || "",
  },

  /** Optional shell command that prints a transcript to stdout. {input} is replaced by the audio file path. */
  transcribeCmd: process.env.TRANSCRIBE_CMD || "",

  /** Optional shell command: reply text on stdin, writes an OGG/Opus voice note to {output}. See deploy/speak.sh. */
  speakCmd: process.env.SPEAK_CMD || "",
  /** Optional: a process that keeps Whisper and Piper loaded for live calls. See deploy/voice_worker.py. */
  voiceWorker: process.env.VOICE_WORKER || "",
  /** Rook's Kokoro voice for calls and voice notes: a voice id or a blend ("bm_george:0.7+bm_lewis:0.3"). Specialists set theirs with `voice:` in their vault note. */
  rookVoice: process.env.ROOK_VOICE || "bm_george:0.7+bm_lewis:0.3",
  /** How fast voices talk on a live call (1 = Kokoro's normal pace). Quicker than voice notes, because a call is back and forth. */
  callSpeechSpeed: Number(env("CALL_SPEECH_SPEED", "1.15")),
};
