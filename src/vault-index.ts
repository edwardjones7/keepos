import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * Meta/Index.md: one line per note, rebuilt by code before every vault commit so it costs
 * no model run. Rook reads it to find where something lives before falling back to grep,
 * and its "Possibly stale" section surfaces notes whose frontmatter claims they're live but
 * nobody has touched in a while, which the gardener and distill jobs pick up.
 */
export const INDEX_PATH = "Meta/Index.md";

// Dated logs are found by date, not by description, and would swamp the index.
const SKIP_DIRS = new Set([".git", ".obsidian", ".trash", ".claude", "node_modules"]);
const SKIP_PREFIXES = ["Meta/Conversations/", "Meta/Sent/", "Daily/", "Weekly/"];
const STALE_DAYS = 45;
const LIVE_STATUSES = new Set(["active", "in-progress", "in progress", "open", "ongoing", "live", "current"]);
// Only work items go stale. A decision stays in force, a reference note stays true and a friend
// stays a friend without anyone touching the note.
const STALE_TYPES = new Set(["project", "company"]);

interface Entry { rel: string; type?: string; status?: string; updated?: string; desc: string }

function frontmatter(body: string): { fm: Record<string, string>; rest: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (!m) return { fm: {}, rest: body };
  const fm: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return { fm, rest: body.slice(m[0].length) };
}

/** The first line of prose, skipping headings, embeds, callout markers and tables. */
function firstLine(rest: string): string {
  for (const raw of rest.split(/\r?\n/)) {
    const l = raw.replace(/^>\s*(\[![^\]]*\]\s*)?/, "").replace(/^[-*]\s+/, "").trim();
    if (!l || l.startsWith("#") || l.startsWith("|") || l.startsWith("![[") || l.startsWith("```") || /^-{3,}$/.test(l)) continue;
    return l.replace(/\s+/g, " ");
  }
  return "";
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

async function walk(root: string, dir = ""): Promise<string[]> {
  const out: string[] = [];
  for (const d of await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => [])) {
    if (SKIP_DIRS.has(d.name)) continue;
    const rel = dir ? `${dir}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...(await walk(root, rel)));
    else if (d.name.endsWith(".md") && !SKIP_PREFIXES.some((p) => rel.startsWith(p)) && rel !== INDEX_PATH) out.push(rel);
  }
  return out;
}

export async function buildIndex(root = config.vaultDir, today = new Date()): Promise<string> {
  const entries: Entry[] = [];
  for (const rel of (await walk(root)).sort((a, b) => a.localeCompare(b))) {
    const { fm, rest } = frontmatter(await fs.readFile(path.join(root, rel), "utf8"));
    entries.push({ rel, type: fm.type, status: fm.status, updated: /^\d{4}-\d{2}-\d{2}/.exec(fm.updated ?? "")?.[0], desc: clip(fm.description || firstLine(rest), 110) });
  }

  const cutoff = new Date(today.getTime() - STALE_DAYS * 86400_000).toISOString().slice(0, 10);
  const stale = entries.filter((e) => STALE_TYPES.has((e.type ?? "").toLowerCase()) && e.status && LIVE_STATUSES.has(e.status.toLowerCase()) && e.updated && e.updated < cutoff);

  const line = (e: Entry) => {
    const tags = [e.type, e.status, e.updated].filter(Boolean).join(" · ");
    return `- [[${e.rel.replace(/\.md$/, "")}]]${tags ? ` (${tags})` : ""}${e.desc ? ` — ${e.desc}` : ""}`;
  };
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    const top = e.rel.includes("/") ? e.rel.split("/")[0] : "(root)";
    groups.set(top, [...(groups.get(top) ?? []), e]);
  }

  const parts = [
    "# Vault Index",
    "",
    `Rebuilt by the Rook service before every commit. Don't edit it by hand: changes are overwritten. Fix the note's frontmatter or first line instead. Daily/, Weekly/ and Meta/Conversations/ are left out (find those by date). ${entries.length} notes.`,
    "",
  ];
  if (stale.length) {
    parts.push(`## Possibly stale`, "", `Projects and companies marked live in frontmatter whose \`updated\` is more than ${STALE_DAYS} days old.`, "", ...stale.map(line), "");
  }
  for (const [top, list] of groups) parts.push(`## ${top}`, "", ...list.map(line), "");
  return parts.join("\n");
}

/** Rewrite Meta/Index.md if it changed. Never throws: an index failure must not block a commit. */
export async function refreshIndex(root = config.vaultDir): Promise<boolean> {
  try {
    const next = await buildIndex(root);
    const file = path.join(root, ...INDEX_PATH.split("/"));
    const prev = await fs.readFile(file, "utf8").catch(() => "");
    // A Windows checkout has CRLF, which git normalizes away; counting it as a change makes an empty commit fail.
    if (prev.replace(/\r\n/g, "\n") === next) return false;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, next);
    return true;
  } catch (err) {
    log.warn("vault index rebuild failed", err);
    return false;
  }
}
