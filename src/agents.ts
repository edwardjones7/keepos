import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * Rook's specialists: named subagents with their own personality and memory, living in
 * the vault at AGENTS_DIR/<Name>/ (default Agents/):
 *
 *   <Name>.md    who they are. Frontmatter: description (when Rook should hand off), model,
 *                optional tools (comma separated), enabled, and parent (the specialist they
 *                report to, for a lead's team; absent = Rook), and vault: false for an agent that
 *                reads untrusted pages, so a page can't get it to leak the vault: it gets no memory
 *                and no mention of the vault, and its tools must not read files. The body is their
 *                personality and job. The owner edits it in Obsidian like SOUL.md.
 *   Memory.md    their own working memory, which they keep up to date themselves.
 *
 * Read fresh on every run and handed to the CLI with --agents, so an edit (or a memory
 * update from the last run) applies on the next one. Rook delegates through the Agent tool.
 */
export interface AgentDef {
  description: string;
  prompt: string;
  model?: string;
  tools?: string[];
}

/**
 * A tools list is an allowlist, so an agent with one would lose send_file. Isolated agents keep
 * theirs as written: they can't read files, and their tools are the whole safety boundary.
 */
export function agentTools(listed: string, isolated: boolean): string[] {
  const tools = listed.split(",").map((s) => s.trim()).filter(Boolean);
  return isolated || tools.includes("mcp__rook__send_file") ? tools : [...tools, "mcp__rook__send_file"];
}

/** Memory goes into the agent's prompt; past this it reads the rest itself. */
const MEMORY_CAP = 16_000;

function parse(raw: string): { meta: Record<string, string>; body: string } | undefined {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return undefined;
  const meta = Object.fromEntries(
    m[1]
      .split(/\r?\n/)
      .filter((l) => l.includes(":"))
      .map((l) => {
        const i = l.indexOf(":");
        return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
      }),
  );
  return { meta, body: m[2].trim() };
}

/**
 * Every agent's Memory.md carries the same header. The `agent` link ties it to <Name>.md, so in
 * Obsidian's graph (and Rook's Brain) each memory hangs off its own agent instead of floating as
 * one of several identical, unlinked "Memory" notes; the alias makes [[Kairo Memory]] resolve.
 */
export function memoryHeader(name: string): string {
  return `---\ntype: agent-memory\nagent: "[[${name}]]"\naliases: [${name} Memory]\ntags: [rook, agents, memory]\n---\n# ${name} Memory\n`;
}

/**
 * Read an agent's memory, first adding the standard header if the file lacks it (older files, or
 * an agent that rewrote it without one). Runs inside the serialized run queue, before the agent
 * starts, so the run's own vault commit picks the fix up. Returns "" when there is no memory yet.
 */
async function ensureMemoryHeader(file: string, name: string): Promise<string> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return ""; // first run: the agent creates it, header included
  }
  if (!raw.trim()) return "";
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm && /^agent:\s*\S/m.test(fm[1])) return raw.trim();
  // Keep any frontmatter the agent wrote, minus keys the header owns; drop a bare title the header replaces.
  const keep = (fm?.[1] ?? "").split(/\r?\n/).filter((l) => l.trim() && !/^(type|agent|aliases|tags):/.test(l));
  const body = (fm ? raw.slice(fm[0].length) : raw).replace(/^\s*#\s+.*Memory\s*\r?\n/i, "");
  let head = memoryHeader(name);
  if (keep.length) head = head.replace("\n---\n#", `\n${keep.join("\n")}\n---\n#`);
  const fixed = `${head}\n${body.trimStart()}`;
  try {
    await fs.writeFile(file, fixed);
    log.info(`agent ${name}: added the memory header to Memory.md`);
  } catch (err) {
    log.warn(`agent ${name}: could not fix Memory.md header`, (err as Error).message);
    return raw.trim();
  }
  return fixed.trim();
}

export async function loadAgents(): Promise<Record<string, AgentDef>> {
  const root = path.join(config.vaultDir, config.agentsDir);
  let dirs: import("node:fs").Dirent[];
  try {
    dirs = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return {};
  }
  const out: Record<string, AgentDef> = {};
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith("_") || d.name.startsWith(".")) continue;
    const dir = path.join(root, d.name);
    const rel = (f: string) => path.posix.join(config.agentsDir, d.name, f);
    let parsed;
    try {
      parsed = parse(await fs.readFile(path.join(dir, `${d.name}.md`), "utf8"));
    } catch {
      continue; // a folder without its <Name>.md is not an agent
    }
    if (!parsed || !parsed.meta.description) {
      log.warn(`agent ${d.name}: needs frontmatter with a description, skipping`);
      continue;
    }
    if (parsed.meta.enabled === "false") continue;

    const isolated = parsed.meta.vault === "false";
    const memory = isolated ? "" : await ensureMemoryHeader(path.join(dir, "Memory.md"), d.name);
    const clipped = memory.length > MEMORY_CAP;

    const lead = parsed.meta.parent;
    const intro = lead
        ? `You are ${d.name}, on ${lead}'s team. ${lead} is one of Rook's specialists and hands you work. You report back to ${lead}, not to the owner, so write your final answer as a working result for ${lead} to use.`
        : `You are ${d.name}, one of Rook's specialists. Rook is the owner's personal agent and hands you work in your area. You report back to Rook, who relays to the owner, so write your final answer as the message the owner should read, in your own voice.`;
    const prompt = isolated ? `${intro}\n\n${parsed.body}` : [
      intro,
      `You work inside the owner's Obsidian vault (the current directory). Who the owner is: USER.md. How Rook talks: SOUL.md. Read either when it matters, not by default.`,
      "",
      parsed.body,
      "",
      "When a picture tells the owner more than words would (a chart, a screenshot, a slide, a diagram), send it with `mcp__rook__send_file`. If you make or download one, save it to the temp folder and pass the absolute path. Skip it when words do the job.",
      "",
      "## Your memory",
      `Your memory file is \`${rel("Memory.md")}\`. It is how you know where the owner is at between runs: nobody else keeps it for you, and you remember nothing that is not in it.`,
      `- Keep its frontmatter block exactly as it is (it links the file to [[${d.name}]] in the vault graph), and keep \`# ${d.name} Memory\` as the title.`,
      "- Before you finish ANY run, update it: current state, what changed, what you told the owner, what to check next time. Rewrite stale lines instead of only appending. Keep it under ~300 lines; prune what no longer matters.",
      "- Facts that belong to the whole vault (a deadline, a grade, a course detail) go in the normal vault notes too. Your memory is your working view, not the only copy.",
      memory
        ? `\nCurrent contents${clipped ? " (truncated: read the file for the rest)" : ""}:\n<memory>\n${memory.slice(0, MEMORY_CAP)}\n</memory>`
        : `\nIt does not exist yet. Create it on this run, starting with this exact header, then the sections your instructions describe:\n\n${memoryHeader(d.name)}`,
    ].join("\n");

    out[d.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-")] = {
      // --agents has no scoping, so Rook sees team members too. This keeps it going through their lead.
      description: `${d.name}: ${lead ? `Only ${lead} delegates to this agent. ` : ""}${parsed.meta.description}`,
      prompt,
      ...(parsed.meta.model ? { model: parsed.meta.model } : {}),
      ...(parsed.meta.tools ? { tools: agentTools(parsed.meta.tools, isolated) } : {}),
    };
  }
  return out;
}

export interface DirectAgent {
  id: string;
  name: string;
  model?: string;
}

export async function directAgents(): Promise<DirectAgent[]> {
  // An agent cut off from the vault can't run as a normal chat, which starts inside the vault.
  return (await roster()).filter((a) => a.enabled && !a.isolated).map((a) => ({ id: a.id, name: a.name, model: a.model }));
}

/**
 * A specialist the owner can talk to himself, or undefined if there's no such agent or it's paused.
 * Goes through roster(), not loadAgents(), because this runs outside the queue and loadAgents() writes.
 */
export async function directAgent(id: string): Promise<DirectAgent | undefined> {
  return (await directAgents()).find((a) => a.id === id);
}

/** Write the agents for this run to a file for --agents. Undefined when there are none. */
export async function agentsFile(): Promise<string | undefined> {
  const agents = await loadAgents().catch((err) => {
    log.warn("agents: could not load", (err as Error).message);
    return {};
  });
  if (!Object.keys(agents).length) return undefined;
  const file = path.join(config.dataDir, "agents.json");
  await fs.writeFile(file, JSON.stringify(agents, null, 2));
  return file;
}

// ---------- for the dashboard ----------

const AVATAR_FILES = ["avatar.png", "avatar.jpg", "avatar.jpeg", "avatar.webp"];
/** Rook's own picture lives in the repo (it isn't one of the vault's specialists). */
const ROOK_AVATARS = ["images/rook-avatar.jpg", "images/rook.png"];

/** Display name for the slug Rook delegates with ("kairo" -> "Kairo"). */
export function agentName(slug: string): string {
  return slug ? slug[0].toUpperCase() + slug.slice(1) : slug;
}

export interface RosterEntry {
  name: string;
  id: string;
  enabled: boolean;
  description: string;
  model?: string;
  tools?: string[];
  notePath: string;
  memoryPath: string;
  personality: string;
  memory?: string;
  memoryUpdatedAt?: number;
  avatarFile?: string; // absolute path
  panel?: string; // which workspace the dashboard shows for them (frontmatter `panel:`)
  parent?: string; // slug of the specialist they report to (frontmatter `parent:`); absent = Rook
  isolated?: boolean; // frontmatter `vault: false`: no vault access and no memory, see the header comment
  voice?: string; // frontmatter `voice:`: their Kokoro voice on calls and voice notes, see voiceFor in call.ts
}

/** Every specialist folder in the vault, disabled ones included. */
export async function roster(): Promise<RosterEntry[]> {
  const root = path.join(config.vaultDir, config.agentsDir);
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => [] as import("node:fs").Dirent[]);
  const out: RosterEntry[] = [];
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith("_") || d.name.startsWith(".")) continue;
    const dir = path.join(root, d.name);
    const parsed = parse(await fs.readFile(path.join(dir, `${d.name}.md`), "utf8").catch(() => ""));
    if (!parsed?.meta.description) continue;
    const memFile = path.join(dir, "Memory.md");
    const [memory, memStat] = await Promise.all([fs.readFile(memFile, "utf8").catch(() => undefined), fs.stat(memFile).catch(() => undefined)]);
    let avatarFile: string | undefined;
    for (const f of AVATAR_FILES) {
      if (await fs.access(path.join(dir, f)).then(() => true, () => false)) {
        avatarFile = path.join(dir, f);
        break;
      }
    }
    out.push({
      name: d.name,
      id: d.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-"),
      enabled: parsed.meta.enabled !== "false",
      panel: parsed.meta.panel,
      parent: parsed.meta.parent?.toLowerCase().replace(/[^a-z0-9-]+/g, "-"),
      isolated: parsed.meta.vault === "false",
      voice: parsed.meta.voice,
      description: parsed.meta.description,
      model: parsed.meta.model,
      tools: parsed.meta.tools?.split(",").map((s) => s.trim()).filter(Boolean),
      notePath: path.posix.join(config.agentsDir, d.name, `${d.name}.md`),
      memoryPath: path.posix.join(config.agentsDir, d.name, "Memory.md"),
      personality: parsed.body,
      // The page already says whose memory it is; show the notes, not the vault header.
      memory: memory?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").replace(/^\s*#\s+.*Memory\s*\r?\n/i, "").trim(),
      memoryUpdatedAt: memStat?.mtimeMs,
      avatarFile,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function rookAvatarFile(): Promise<string | undefined> {
  for (const f of ROOK_AVATARS) {
    const abs = path.join(config.root, f);
    if (await fs.access(abs).then(() => true, () => false)) return abs;
  }
  return undefined;
}

// ---------- delegation history ----------

export interface AgentRunRecord {
  agent: string; // slug
  at: number;
  task: string;
  durationMs?: number;
  via: string;
  ok?: boolean;
}

const runsFile = () => path.join(config.dataDir, "agent-runs.jsonl");

export async function recordAgentRun(r: AgentRunRecord): Promise<void> {
  try {
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.appendFile(runsFile(), JSON.stringify(r) + "\n");
  } catch (err) {
    log.warn("agents: could not record run", (err as Error).message);
  }
}

export async function agentRuns(): Promise<AgentRunRecord[]> {
  const raw = await fs.readFile(runsFile(), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as AgentRunRecord];
      } catch {
        return [];
      }
    });
}
