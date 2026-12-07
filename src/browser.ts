import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { liveCdpEndpoint } from "./live.ts";

/**
 * Rook's web browser: Microsoft's Playwright MCP server, headless, for pages WebFetch can't
 * handle (JavaScript-rendered sites, clicking through, forms, screenshots). Off unless
 * ROOK_BROWSER=true, because browsing is token-hungry and widens the prompt-injection surface:
 * a page Rook opens can try to steer an agent that has a shell.
 *
 * Constraints, all deliberate:
 * - --isolated: a fresh in-memory profile every run. No saved logins or cookies, so a hostile
 *   page can't act as the owner anywhere, and nothing carries over between runs.
 * - Rook's own dashboard is blocked: it can drive Rook, and a page must not be able to make the
 *   browser call it. (Playwright says origin lists aren't a hard boundary; the dashboard's own
 *   auth is. This just removes the easy path.)
 * - File access stays limited to the run's working directory (the vault), which is the default.
 */
const secretsFile = () => config.browserSecretsFile || path.join(config.dataDir, "browser-secrets.env");

/**
 * Whether the browser will swap JOBS_PORTAL_PASSWORD for the real password. Without it the agent
 * would type that name itself, as a weak password everyone can read, so it must not make accounts.
 */
export function portalPasswordReady(): boolean {
  if (!config.browser || !config.browserLive) return false;
  try {
    return /^JOBS_PORTAL_PASSWORD=\S{8,}/m.test(fs.readFileSync(secretsFile(), "utf8"));
  } catch {
    return false;
  }
}

export function browserMcpServer(): Record<string, unknown> | undefined {
  if (!config.browser) return undefined;
  // Only the live browser, which is the owner's own with saved logins, gets the passwords.
  const secrets = config.browserLive && fs.existsSync(secretsFile()) ? secretsFile() : undefined;
  const dashboard = [
    `http://${config.webHost || "127.0.0.1"}:${config.webPort}`,
    `http://127.0.0.1:${config.webPort}`,
    `http://localhost:${config.webPort}`,
  ];
  // BROWSER_LIVE swaps the throwaway browser for Rook's own Chromium with a saved profile, which
  // The owner can drive from /live (src/live.ts). Its caller starts that Chromium before the run.
  const mode = config.browserLive
    ? ["--cdp-endpoint", liveCdpEndpoint()]
    : ["--headless", "--isolated", "--browser", "chromium"];
  return {
    command: process.execPath,
    args: [
      path.join(config.root, "node_modules", "@playwright", "mcp", "cli.js"),
      ...mode,
      "--blocked-origins", [...new Set(dashboard)].join(";"),
      "--output-dir", path.join(config.dataDir, "browser"),
      ...(secrets ? ["--secrets", secrets] : []),
      // For browser_start_video and browser_stop_video, so Maker can record a real demo for a clip slide.
      // The recordings land in the output dir above, which is where add_artifact looks for them.
      "--caps", "devtools",
      // A run is at most CLAUDE_TIMEOUT_MS; don't keep Chromium around after that.
      "--idle-timeout", String(config.claudeTimeoutMs),
    ],
  };
}
