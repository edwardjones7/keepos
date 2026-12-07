import path from "node:path";
import { config } from "./config.ts";

/** Called with a short human description of each step Rook takes during a run. */
export type ProgressFn = (step: string) => void;

// The vault copy the current call describes: a lane's worktree reads the same as the vault itself.
// Safe as a module variable because describeTool is synchronous.
let base = config.vaultDir;

function rel(p: unknown): string {
  if (typeof p !== "string" || !p) return "";
  const r = path.relative(base, p);
  return r && !r.startsWith("..") && !path.isAbsolute(r) ? r.replaceAll("\\", "/") : path.basename(p);
}

function clip(s: unknown, max = 50): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

function host(u: unknown): string {
  try {
    return new URL(String(u)).hostname;
  } catch {
    return clip(u, 40);
  }
}

/** Turn a Claude Code tool call into a phone-friendly status line. */
export function describeTool(name: string, input: any = {}, vaultRoot = config.vaultDir): string {
  base = vaultRoot;
  try {
    return describe(name, input);
  } finally {
    base = config.vaultDir;
  }
}

function describe(name: string, input: any): string {
  switch (name) {
    case "Read":
      return `reading ${rel(input.file_path)}`;
    case "Write":
    case "Edit":
    case "MultiEdit":
      return `updating ${rel(input.file_path)}`;
    case "Grep":
      return `searching vault for "${clip(input.pattern, 40)}"`;
    case "Glob":
      return `looking for ${clip(input.pattern, 40)}`;
    case "LS":
      return `listing ${rel(input.path) || "folder"}`;
    case "WebSearch":
      return `searching the web: ${clip(input.query)}`;
    case "WebFetch":
      return `opening ${host(input.url)}`;
    case "Task":
    case "Agent":
      return `sub-agent: ${clip(input.description ?? input.prompt, 40)}`;
    case "TodoWrite":
      return "planning";
    case "Bash":
      return `running ${clip(String(input.command ?? "").split(/\s+/)[0], 20)}`;
  }
  if (name.startsWith("mcp__browser__")) return describeBrowser(name.slice("mcp__browser__browser_".length), input);
  if (name.startsWith("mcp__jobs__")) {
    const t = name.slice("mcp__jobs__".length);
    return ({ scan: "scanning job boards", posting: "reading a job posting", track: "updating the job tracker", add: "adding a job to the tracker", pipeline: "checking the job pipeline", approval: "checking your go-ahead", today: "lining up today's job inputs", income: "checking bridge income", checkpoint: "checking the plan's checkpoints" } as Record<string, string>)[t] ?? "job tools";
  }
  if (name.startsWith("mcp__content__")) {
    const t = name.slice("mcp__content__".length);
    return ({ cards: "checking the content board", card: "reading a content card", create: "adding a content card", update: "updating a content card", scoreboard: "checking the numbers", pulse: "checking your posts", kit: "cutting TikTok and Shorts versions", pulse_note: "filing a read on a post", film: "planning your next clips", hit_plan: "writing your next steps", log_lead: "logging a lead", record_tiktok: "recording TikTok numbers", add_artifact: "adding a screenshot", capture_page: "screenshotting a page", render: "rendering slides", set_stage: "moving a content card", builds: "checking what the owner shipped", captures: "looking at your captures", add_capture: "adding it to the capture inbox", skip_capture: "passing on a capture", dump: "cutting the post from your capture", accounts: "reading your TikTok, X and Instagram" } as Record<string, string>)[t] ?? "working on content";
  }
  if (name.startsWith("mcp__leads__")) {
    const t = name.slice("mcp__leads__".length);
    if (t === "enrich") return `researching ${host(input.url)}`;
    return ({ find_spas: `finding med spas in ${clip(input.city, 30) || "a city"}`, save_lead: `saving ${clip(input.name, 40) || "a lead"}`, list_leads: "checking the lead list", meta_ads: "checking their Meta ads", lead: "reading a lead", set_status: "updating the lead list" } as Record<string, string>)[t] ?? "lead research";
  }
  if (name.startsWith("mcp__portfolio__")) {
    const t = name.slice("mcp__portfolio__".length);
    return ({ import: "loading your brokerage export", positions: "checking your brokerage holdings", performance: "comparing holdings to the market", quotes: "pulling market prices", activity: "reading your transactions", news: "reading the news", earnings: "checking earnings dates", filings: "reading SEC filings", chatter: "checking what traders are saying" } as Record<string, string>)[t] ?? "portfolio tools";
  }
  const n = name.toLowerCase();
  if (n.endsWith("send_file")) return "attaching a file";
  if (n === "mcp__rook__convert_to_pdf") return `making a PDF of ${clip(String(input.path ?? "").split(/[\\/]/).pop(), 40) || "the document"}`;
  if (n === "mcp__rook__discord") return "checking Discord";
  if (n === "mcp__rook__ask_discord") return "asking about Discord";
  if (n === "mcp__rook__discord_post") return "writing a Discord post";
  if (n === "mcp__rook__habits") return "checking your habits";
  if (n === "mcp__rook__standing_log") return `noting what I did (${clip(input.program, 30)})`;
  if (n === "mcp__rook__set_book") return input.takeaway ? "keeping a takeaway" : input.status ? `shelving ${clip(input.title, 30)}` : input.finished ? `finishing ${clip(input.title, 30)}` : `updating ${clip(input.title, 30) || "the book"}`;
  if (n === "mcp__rook__log_habit") return input.undo ? `taking back ${clip(input.habit, 30)}` : `ticking off ${clip(input.habit, 30)}`;
  if (n === "mcp__rook__log_miss") return "noting a search that missed";
  if (n === "mcp__rook__track_app") return `reading ${clip(input.repo, 40)} on GitHub`;
  if (n === "mcp__rook__app_state") return input.app ? `checking where ${clip(input.app, 30)} stands` : "checking your apps";
  if (n.endsWith("__recall")) return `searching memory for "${clip(input.query, 40)}"`;
  if (n === "mcp__businessweb__site_overview") return "checking example.com";
  if (n === "mcp__businessweb__bookings") return "checking calls booked on example.com";
  if (n === "mcp__businessweb__leads") return "checking leads from example.com";
  if (n === "mcp__businessweb__sales") return "checking example.com sales";
  if (n === "mcp__reddit__leads") return "looking for threads on Reddit";
  if (n === "mcp__reddit__thread") return "reading a Reddit thread";
  if (n === "mcp__reddit__rules" || n === "mcp__reddit__note_sub") return `reading r/${clip(input.sub, 24)}'s rules`;
  if (n === "mcp__reddit__file_reply") return "drafting a Reddit reply for you";
  if (n === "mcp__reddit__skip") return "passing on a thread";
  if (n === "mcp__reddit__history") return "reading his past replies";
  if (n.includes("expertta")) return "checking Expert TA";
  if (n.includes("gmail")) return "checking Gmail";
  if (n.includes("calendar") || n.includes("gcal")) return "checking calendar";
  if (n.includes("drive")) return "checking Drive";
  if (n.includes("notion")) return "checking Notion";
  return `using ${name.replace(/^mcp__/, "").replaceAll("__", " ")}`;
}

/** Playwright MCP tools (src/browser.ts). Their inputs carry a human description of the element. */
function describeBrowser(action: string, input: any): string {
  const el = clip(input.element, 40);
  switch (action) {
    case "navigate":
      return `opening ${host(input.url)} in the browser`;
    case "navigate_back":
      return "going back a page";
    case "snapshot":
      return "reading the page";
    case "take_screenshot":
      return "taking a screenshot";
    case "start_video":
      return "recording the browser";
    case "stop_video":
      return "saving the recording";
    case "click":
      return el ? `clicking ${el}` : "clicking";
    case "type":
    case "press_sequentially":
      return el ? `typing into ${el}` : "typing";
    case "fill_form":
      return "filling in a form";
    case "select_option":
      return el ? `choosing in ${el}` : "choosing an option";
    case "wait_for":
      return "waiting for the page";
    case "close":
      return "closing the browser";
  }
  return `browser: ${action.replaceAll("_", " ")}`;
}
