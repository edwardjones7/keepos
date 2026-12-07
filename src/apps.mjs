#!/usr/bin/env node
// The owner's tracked apps: a project note in the vault's Projects/ with a `repo:` line in its
// frontmatter is an app Rook keeps current from GitHub. GitHub, not a local clone, because the owner
// develops on more than one machine and the server only has deploy keys for its own repos.
// Plain JS with no dependencies, so the rook MCP server (run with bare `node`) can import it.
//
// `node src/apps.mjs check` prints one line per tracked repo with its last push: the app-sync job's
// `check`, so the job costs nothing on days none of them moved.
import fs from "node:fs";
import path from "node:path";

const API = "https://api.github.com";
export const PROJECTS_DIR = "Projects";
export const STAGES = ["idea", "building", "beta", "live", "paused", "dead"];

/** "https://github.com/a/b(.git)", "github.com/a/b/tree/main", "git@github.com:a/b.git" or "a/b" → "a/b". */
export function parseRepo(input) {
  const s = String(input ?? "").trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const m = s.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)/i) || s.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!m) throw new Error(`"${input}" isn't a GitHub repo. Give a link like https://github.com/owner/name or owner/name.`);
  return `${m[1]}/${m[2]}`;
}

async function gh(p, { raw = false } = {}) {
  const headers = { "User-Agent": "rook", Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(API + p, { headers, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null;
  if (!res.ok) {
    const limited = res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0";
    throw new Error(limited ? "GitHub's rate limit is used up for now (set GITHUB_TOKEN for a higher one)." : `GitHub said ${res.status} for ${p}.`);
  }
  return raw ? res.text() : res.json();
}

/** The repo's basics, or a clear error when it can't be seen (private without a token looks the same as missing). */
export async function repoMeta(repo) {
  const r = await gh(`/repos/${repo}`);
  if (!r) {
    throw new Error(
      process.env.GITHUB_TOKEN
        ? `Can't see ${repo}: it doesn't exist or the token can't read it.`
        : `Can't see ${repo}. If it's private, Rook needs a read-only GITHUB_TOKEN in the server's .env (fine-grained, Contents and Metadata: read).`,
    );
  }
  return {
    repo: r.full_name,
    url: r.html_url,
    description: r.description || "",
    homepage: r.homepage || "",
    private: r.private,
    language: r.language || "",
    branch: r.default_branch,
    pushedAt: r.pushed_at,
    createdAt: r.created_at,
    archived: r.archived,
  };
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n…(cut, ${s.length - n} more characters)` : s);

/**
 * What Rook needs to know an app: basics, STATE.md (the repo's own account of itself, if it keeps
 * one), the README on a first look, the top level of the tree, and the commits since the last sync.
 */
export async function repoDigest(input, { since, full = false } = {}) {
  const repo = parseRepo(input);
  const meta = await repoMeta(repo);
  const ref = encodeURIComponent(meta.branch);
  const sinceIso = since && Number.isFinite(Date.parse(since)) ? new Date(Date.parse(since)).toISOString() : undefined;
  const [state, readme, tree, pkg, commits] = await Promise.all([
    gh(`/repos/${repo}/contents/STATE.md?ref=${ref}`, { raw: true }).catch(() => null),
    full ? gh(`/repos/${repo}/readme`, { raw: true }).catch(() => null) : null,
    full ? gh(`/repos/${repo}/contents/?ref=${ref}`).catch(() => null) : null,
    full ? gh(`/repos/${repo}/contents/package.json?ref=${ref}`, { raw: true }).catch(() => null) : null,
    gh(`/repos/${repo}/commits?sha=${ref}&per_page=${sinceIso ? 100 : 30}${sinceIso ? `&since=${sinceIso}` : ""}`).catch(() => []),
  ]);
  const out = [
    `# ${meta.repo}${meta.private ? " (private)" : ""}${meta.archived ? " (archived)" : ""}`,
    meta.url,
    meta.description ? `Description: ${meta.description}` : null,
    meta.homepage ? `Live at: ${meta.homepage}` : null,
    `Language: ${meta.language || "?"} · branch ${meta.branch} · created ${meta.createdAt.slice(0, 10)} · last push ${meta.pushedAt}`,
  ];
  if (Array.isArray(tree)) out.push("", "## Top level", tree.map((f) => (f.type === "dir" ? `${f.name}/` : f.name)).join("  "));
  if (pkg) {
    try {
      const p = JSON.parse(pkg);
      const deps = Object.keys({ ...p.dependencies, ...p.devDependencies });
      out.push("", "## package.json", `name ${p.name ?? "?"} · scripts: ${Object.keys(p.scripts ?? {}).join(", ") || "none"}`, deps.length ? `deps: ${deps.join(", ")}` : null);
    } catch {}
  }
  out.push("", "## STATE.md", state ? clip(state.trim(), 8000) : "None in the repo. Work the state out from the commits (and the README on a first look).");
  if (readme) out.push("", "## README", clip(readme.trim(), 5000));
  const list = Array.isArray(commits) ? commits : [];
  out.push(
    "",
    sinceIso ? `## Commits since ${sinceIso} (${list.length}${list.length === 100 ? "+" : ""})` : `## Latest ${list.length} commits`,
    list.length
      ? list.map((c) => `- ${c.commit.author?.date?.slice(0, 10) ?? "?"} ${c.sha.slice(0, 7)} ${c.commit.message.split("\n")[0]}`).join("\n")
      : "None.",
  );
  return { meta, text: out.filter((l) => typeof l === "string").join("\n").replace(/\n{3,}/g, "\n\n") };
}

/** Just the commits since a date, one line each: cheaper than a digest when only "what changed" matters. */
export async function recentCommits(input, sinceIso) {
  const repo = parseRepo(input);
  const meta = await repoMeta(repo);
  const list = await gh(`/repos/${repo}/commits?sha=${encodeURIComponent(meta.branch)}&per_page=100&since=${encodeURIComponent(sinceIso)}`);
  return (Array.isArray(list) ? list : []).map((c) => ({ date: c.commit.author?.date ?? "", sha: c.sha.slice(0, 7), message: c.commit.message.split("\n")[0] }));
}

function frontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  return Object.fromEntries(
    m[1].split(/\r?\n/).filter((l) => /^[\w-]+:/.test(l)).map((l) => {
      const i = l.indexOf(":");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
    }),
  );
}

/** The `## Current state` section the sync keeps, up to the next H2. */
function stateSection(raw) {
  const m = raw.match(/^## Current state[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  return m ? m[1].trim() : "";
}

/** Every project note with a repo: line, read straight from the vault (no GitHub calls). */
export function trackedApps(vaultDir) {
  const dir = path.join(vaultDir, PROJECTS_DIR);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
  const apps = [];
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    const fm = frontmatter(raw);
    if (!fm.repo) continue;
    let repo;
    try {
      repo = parseRepo(fm.repo);
    } catch {
      continue;
    }
    apps.push({
      name: raw.match(/^# (.+)$/m)?.[1].trim() || f.replace(/\.md$/, ""),
      note: path.posix.join(PROJECTS_DIR, f),
      repo,
      stage: fm.stage || "",
      summary: fm.summary || "",
      synced: fm.synced || "",
      state: stateSection(raw),
    });
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name));
}

/** Find a tracked app by name, note or repo, loosely. */
export function findApp(vaultDir, q) {
  const apps = trackedApps(vaultDir);
  const k = String(q ?? "").toLowerCase().trim();
  let repo = "";
  try {
    repo = parseRepo(q).toLowerCase();
  } catch {}
  return (
    apps.find((a) => a.repo.toLowerCase() === repo || a.name.toLowerCase() === k || a.note.toLowerCase() === k) ||
    apps.find((a) => a.repo.toLowerCase().split("/")[1] === k) ||
    apps.find((a) => a.name.toLowerCase().includes(k) || a.repo.toLowerCase().includes(k))
  );
}

/** Tracked apps with their last push from GitHub; one that can't be read says why instead. */
export async function appsWithPushes(vaultDir) {
  return Promise.all(
    trackedApps(vaultDir).map(async (a) => {
      try {
        const m = await repoMeta(a.repo);
        return { ...a, url: m.url, private: m.private, homepage: m.homepage, pushedAt: m.pushedAt, behind: !a.synced || Date.parse(m.pushedAt) > Date.parse(a.synced) };
      } catch (err) {
        return { ...a, url: `https://github.com/${a.repo}`, error: err.message };
      }
    }),
  );
}

if (process.argv[2] === "check" && import.meta.filename === path.resolve(process.argv[1])) {
  const vault = process.env.VAULT_DIR || process.cwd();
  const apps = await appsWithPushes(vault);
  // An error line still changes the output when it clears, so a fixed token triggers a sync.
  for (const a of apps) console.log(`${a.repo} ${a.pushedAt ?? `error: ${a.error}`}`);
}
