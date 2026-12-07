import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.ts";
import type { BrainIndex, BrainNode, BrainNote, BrainSearch } from "./web-types.ts";

/**
 * The vault as Obsidian sees it: notes, wikilinks resolved the way Obsidian resolves
 * them, backlinks, ghost nodes for links to notes that don't exist yet, and the
 * graph colour groups. Read-only. Rebuilt from disk at most every REBUILD_MS, which
 * is cheap for a vault of a few hundred notes and always reflects Rook's latest writes.
 */

const REBUILD_MS = 20_000;
// Anything a note might embed or Rook might send: documents, sheets, archives, audio and video as well as
// pictures. Only these are served from the vault, and anything outside MIME in web.ts goes as a download.
export const ATTACHMENT_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".pdf", ".heic",
  ".doc", ".docx", ".xls", ".xlsx", ".csv", ".ppt", ".pptx", ".key", ".pages", ".numbers", ".odt", ".ods", ".odp", ".rtf", ".txt", ".ics", ".vcf",
  ".zip", ".mp3", ".m4a", ".wav", ".mp4", ".mov", ".eml",
]);

/**
 * The owner's Obsidian colour groups (.obsidian/graph.json). The .obsidian folder is gitignored,
 * so the server's clone doesn't have it: these are the defaults, and a graph.json found in
 * the vault overrides them.
 */
const DEFAULT_GROUPS: Array<[string, string[], number]> = [
  ["Core", ["IDENTITY", "SOUL", "USER"], 14087679],
  ["MOCS", ["MOCS"], 12761343],
  ["Projects", ["Projects"], 14259449],
  ["Knowledge", ["Knowledge"], 10914298],
  ["Decisions", ["Decisions"], 13015801],
  ["Daily", ["Daily"], 10331131],
  ["Meetings", ["Meetings"], 14846194],
  ["People", ["People"], 16358132],
  ["Companies", ["Companies"], 15765459],
];

const hex = (rgb: number) => `#${rgb.toString(16).padStart(6, "0")}`;

async function colorGroups(): Promise<BrainIndex["groups"]> {
  try {
    const g = JSON.parse(await fs.readFile(path.join(config.vaultDir, ".obsidian", "graph.json"), "utf8"));
    const groups = (g.colorGroups ?? [])
      .map((c: any) => {
        const parts = String(c.query ?? "").split(/\s+OR\s+/);
        if (!parts.every((p) => /^path:\S+$/.test(p))) return undefined; // only simple path queries are supported
        const prefixes = parts.map((p) => p.slice(5).replace(/^"|"$/g, ""));
        return { name: prefixes.join(" / "), prefixes, color: hex(Number(c.color?.rgb ?? 0)) };
      })
      .filter(Boolean);
    if (groups.length) return groups;
  } catch {}
  return DEFAULT_GROUPS.map(([name, prefixes, rgb]) => ({ name, prefixes, color: hex(rgb) }));
}

interface NoteRec {
  path: string;
  title: string;
  folder: string;
  mtime: number;
  size: number;
  frontmatter?: string;
  body: string;
  links: Record<string, string | null>; // raw target -> resolved path
  outgoing: Set<string>;
}

interface Index {
  builtAt: number;
  notes: Map<string, NoteRec>;
  attachments: Set<string>;
  backlinks: Map<string, Array<{ path: string; context: string }>>;
  graph: BrainIndex;
}

/**
 * What the vault's git history says, for the graph: when each note was last committed (mtime is only when this
 * clone last wrote the file), and how often two notes changed in the same commit. Commits touching more than
 * 8 notes are sweeps (maintenance, renames), not notes worked on together, so they don't count as pairs.
 */
interface History { at: number; last: Map<string, number>; pairs: Map<string, number> }
let history: History | undefined;
const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
async function gitHistory(): Promise<History> {
  if (history && Date.now() - history.at < 300_000) return history;
  const last = new Map<string, number>(), pairs = new Map<string, number>();
  try {
    const { stdout } = await promisify(execFile)("git", ["-c", "core.quotePath=false", "log", "--since=120.days", "--name-only", "--no-renames", "--format=@%ct", "--", "*.md"], { cwd: config.vaultDir, maxBuffer: 64 * 1024 * 1024 });
    let at = 0, files: string[] = [];
    const flush = () => {
      if (files.length >= 2 && files.length <= 8) for (let i = 0; i < files.length; i++) for (let j = i + 1; j < files.length; j++) {
        const k = pairKey(files[i], files[j]);
        pairs.set(k, (pairs.get(k) ?? 0) + 1);
      }
      files = [];
    };
    for (const line of stdout.split("\n")) {
      if (line.startsWith("@")) { flush(); at = Number(line.slice(1)) * 1000; }
      else if (line.trim()) { if (!last.has(line)) last.set(line, at); files.push(line); } // newest first
    }
    flush();
  } catch {
    // No git (or no history): heat falls back to mtime and links stay unweighted.
  }
  return (history = { at: Date.now(), last, pairs });
}

let cache: Index | undefined;
let building: Promise<Index> | undefined;

const titleOf = (p: string) => path.posix.basename(p).replace(/\.md$/i, "");
/** Agents/<Name>/Memory.md -> "<Name>". Every specialist's memory file has the same name, so the folder says whose it is. */
const agentMemoryOf = (p: string): string | undefined => {
  if (!p.startsWith(`${config.agentsDir}/`)) return undefined;
  const parts = p.slice(config.agentsDir.length + 1).split("/");
  return parts.length === 2 && /^memory\.md$/i.test(parts[1]) ? parts[0] : undefined;
};
/** "Kairo Memory" rather than several identical "Memory" nodes. */
const displayTitle = (p: string) => {
  const agent = agentMemoryOf(p);
  return agent ? `${agent} Memory` : titleOf(p);
};
const folderOf = (p: string) => (p.includes("/") ? p.slice(0, p.indexOf("/")) : "");

async function walk(dir: string, rel = ""): Promise<Array<{ rel: string; abs: string }>> {
  const out: Array<{ rel: string; abs: string }> = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith(".")) continue; // .git, .obsidian, .trash
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(abs, r)));
    else if (e.isFile()) out.push({ rel: r, abs });
  }
  return out;
}

// [[target]], [[target|alias]], [[target#heading]], ![[embed]]. In tables the pipe is escaped as \|.
const WIKILINK = /(!?)\[\[([^\]|#^\\]+)(?:\\?[#^][^\]|]*)?(?:\\?\|[^\]]*)?\]\]/g;

function stripCode(s: string): string {
  return s.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

async function build(): Promise<Index> {
  const files = await walk(config.vaultDir);
  const notePaths = files.filter((f) => f.rel.toLowerCase().endsWith(".md"));
  const attachments = new Set(files.filter((f) => ATTACHMENT_EXT.has(path.extname(f.rel).toLowerCase())).map((f) => f.rel));

  // Obsidian resolution: exact path (without .md) first, else by file name, shortest path wins.
  const byPath = new Map<string, string>();
  const byName = new Map<string, string>();
  const attByPath = new Map<string, string>();
  const attByName = new Map<string, string>();
  const byLen = (a: string, b: string) => a.length - b.length || a.localeCompare(b);
  for (const p of notePaths.map((f) => f.rel).sort(byLen)) {
    byPath.set(p.replace(/\.md$/i, "").toLowerCase(), p);
    const n = titleOf(p).toLowerCase();
    if (!byName.has(n)) byName.set(n, p);
    // Matches the `aliases: [<Name> Memory]` in the memory header, so [[Kairo Memory]] resolves as in Obsidian.
    const agent = agentMemoryOf(p);
    if (agent && !byName.has(`${agent} memory`.toLowerCase())) byName.set(`${agent} memory`.toLowerCase(), p);
  }
  for (const a of [...attachments].sort(byLen)) {
    attByPath.set(a.toLowerCase(), a);
    const n = path.posix.basename(a).toLowerCase();
    if (!attByName.has(n)) attByName.set(n, a);
  }
  const resolve = (raw: string): string | null => {
    const t = raw.trim().replace(/^\/+/, "");
    const ext = path.posix.extname(t).toLowerCase();
    if (ext && ext !== ".md") return attByPath.get(t.toLowerCase()) ?? attByName.get(path.posix.basename(t).toLowerCase()) ?? null;
    const k = t.replace(/\.md$/i, "").toLowerCase();
    return byPath.get(k) ?? byName.get(k.split("/").pop()!) ?? null;
  };

  const notes = new Map<string, NoteRec>();
  const backlinks = new Map<string, Array<{ path: string; context: string }>>();
  const ghosts = new Map<string, string>(); // lowercase name -> display name

  for (const f of notePaths) {
    const [raw, st] = await Promise.all([fs.readFile(f.abs, "utf8").catch(() => ""), fs.stat(f.abs).catch(() => undefined)]);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    const body = fm ? raw.slice(fm[0].length) : raw;
    const rec: NoteRec = {
      path: f.rel,
      title: displayTitle(f.rel),
      folder: folderOf(f.rel),
      mtime: st?.mtimeMs ?? 0,
      size: st?.size ?? raw.length,
      frontmatter: fm?.[1],
      body,
      links: {},
      outgoing: new Set(),
    };
    // Properties (frontmatter) links count too, as in Obsidian: they show in the graph and backlinks.
    for (const line of [...(fm?.[1] ?? "").split(/\r?\n/), ...stripCode(body).split(/\r?\n/)]) {
      for (const m of line.matchAll(WIKILINK)) {
        const target = m[2].trim();
        if (!target) continue;
        const to = resolve(target);
        rec.links[target] = to;
        if (to && to.toLowerCase().endsWith(".md")) {
          if (to === rec.path) continue;
          rec.outgoing.add(to);
          if (!backlinks.has(to)) backlinks.set(to, []);
          const list = backlinks.get(to)!;
          if (!list.some((b) => b.path === rec.path)) list.push({ path: rec.path, context: line.trim().slice(0, 240) });
        } else if (!to && !m[1] && !path.posix.extname(target)) {
          const key = target.toLowerCase();
          if (!ghosts.has(key)) ghosts.set(key, target.split("/").pop()!);
          rec.outgoing.add(`?${ghosts.get(key)}`);
        }
      }
    }
    // A specialist's memory always belongs to its agent, header or not: link it to <Name>.md.
    const agent = agentMemoryOf(rec.path);
    const owner = agent && byPath.get(`${config.agentsDir}/${agent}/${agent}`.toLowerCase());
    if (owner && owner !== rec.path && !rec.outgoing.has(owner)) {
      rec.outgoing.add(owner);
      if (!backlinks.has(owner)) backlinks.set(owner, []);
      backlinks.get(owner)!.push({ path: rec.path, context: `Memory of [[${agent}]]` });
    }
    notes.set(rec.path, rec);
  }

  // Graph: one node per note plus one per unresolved target; undirected edges, duplicates merged.
  const nodes: BrainNode[] = [];
  const idx = new Map<string, number>();
  const hist = await gitHistory();
  for (const n of notes.values()) {
    idx.set(n.path, nodes.length);
    nodes.push({ id: n.path, title: n.title, folder: n.folder, mtime: n.mtime, touched: hist.last.get(n.path) ?? n.mtime, size: n.size, degree: 0 });
  }
  for (const name of new Set(ghosts.values())) {
    idx.set(`?${name}`, nodes.length);
    nodes.push({ id: `?${name}`, title: name, folder: "", unresolved: true, degree: 0 });
  }
  const edgeCount = new Map<string, number>();
  for (const n of notes.values()) {
    const a = idx.get(n.path)!;
    for (const to of n.outgoing) {
      const b = idx.get(to);
      if (b === undefined || b === a) continue;
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1);
    }
  }
  const edges: BrainIndex["edges"] = [];
  for (const [key, count] of edgeCount) {
    const [a, b] = key.split(",").map(Number);
    const co = hist.pairs.get(pairKey(nodes[a].id, nodes[b].id));
    edges.push(co ? [a, b, count, co] : [a, b, count]);
    nodes[a].degree++;
    nodes[b].degree++;
  }

  const folders = [...new Set([...notes.values()].map((n) => n.folder).filter(Boolean))].sort();
  return {
    builtAt: Date.now(),
    notes,
    attachments,
    backlinks,
    graph: { builtAt: Date.now(), notes: nodes, edges, groups: await colorGroups(), folders },
  };
}

async function index(): Promise<Index> {
  if (cache && Date.now() - cache.builtAt < REBUILD_MS) return cache;
  building ??= build().finally(() => (building = undefined));
  cache = await building;
  return cache;
}

export async function brainIndex(): Promise<BrainIndex> {
  return (await index()).graph;
}

export async function brainNote(p: string): Promise<BrainNote | undefined> {
  const ix = await index();
  const n = ix.notes.get(p);
  if (!n) return undefined;
  return {
    path: n.path,
    title: n.title,
    folder: n.folder,
    mtime: n.mtime,
    frontmatter: n.frontmatter,
    markdown: n.body,
    // The file as it is on disk, for Copy: a skill pasted elsewhere needs its frontmatter and exact whitespace.
    raw: await fs.readFile(path.join(config.vaultDir, n.path), "utf8").catch(() => undefined),
    links: n.links,
    backlinks: (ix.backlinks.get(n.path) ?? []).map((b) => ({ path: b.path, title: displayTitle(b.path), context: b.context })),
    outgoing: [...n.outgoing].filter((o) => !o.startsWith("?")),
  };
}

export async function brainSearch(q: string): Promise<BrainSearch> {
  const query = q.trim().toLowerCase();
  if (query.length < 2) return { q, results: [] };
  const ix = await index();
  const results: BrainSearch["results"] = [];
  for (const n of ix.notes.values()) {
    const titleMatch = n.title.toLowerCase().includes(query) || n.path.toLowerCase().includes(query);
    const snippets: string[] = [];
    for (const line of n.body.split(/\r?\n/)) {
      const i = line.toLowerCase().indexOf(query);
      if (i < 0) continue;
      const start = Math.max(0, i - 60);
      snippets.push((start ? "…" : "") + line.slice(start, i + query.length + 100).trim());
      if (snippets.length === 3) break;
    }
    if (titleMatch || snippets.length) results.push({ path: n.path, title: n.title, folder: n.folder, titleMatch, snippets });
  }
  results.sort((a, b) => Number(b.titleMatch) - Number(a.titleMatch) || b.snippets.length - a.snippets.length || a.title.localeCompare(b.title));
  return { q, results: results.slice(0, 40) };
}

/** Rebuild on the next read, for a file that must show up right now (Rook may have just made it). */
export function refreshBrainIndex(): void {
  cache = undefined;
}

/** Absolute path of an attachment, only if it's a known vault attachment (no traversal possible). */
export async function attachmentPath(rel: string): Promise<string | undefined> {
  const ix = await index();
  return ix.attachments.has(rel) ? path.join(config.vaultDir, ...rel.split("/")) : undefined;
}

