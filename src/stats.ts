import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { roster } from "./agents.ts";
import { brainIndex } from "./brain.ts";
import { config } from "./config.ts";
import { loadJobs } from "./jobs.ts";
import { log } from "./log.ts";

/**
 * Rook's public numbers (specialists, tool servers, jobs, tests, size), counted from the running
 * system so the keepos README and the example.com blog post never drift from the truth. Plain code,
 * no model run, so the daily refresh costs nothing.
 *
 * Only counts leave the machine: no names, notes or paths. The file is pushed to the public keepos
 * repo (STATS_REPO_DIR, a clone with a deploy key that can write to that repo only), where the
 * README badges and the blog read it.
 */
const exec = promisify(execFile);

export interface PublicStats {
  updatedAt: string; // ISO date the counts were taken
  specialists: number; // enabled specialists under Rook
  mcpServers: number; // Rook's own MCP tool servers (src/*-mcp.mjs)
  jobs: number; // enabled scheduled jobs
  haikuJobs: number; // of those, how many run on Haiku
  tests: number;
  commits: number;
  firstCommit: string; // YYYY-MM-DD
  linesOfCode: number; // src/, tests excluded
  notes: number; // vault notes in the brain graph
  links: number;
}

async function srcFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await srcFiles(p)));
    else if (/\.(ts|mts|mjs|html)$/.test(e.name)) out.push(p);
  }
  return out;
}

const git = async (...args: string[]) => (await exec("git", args, { cwd: config.root })).stdout.trim();

export async function countStats(): Promise<PublicStats> {
  const files = await srcFiles(path.join(config.root, "src"));
  const tests = files.filter((f) => /\.test\.ts$/.test(f));
  let testCount = 0;
  let lines = 0;
  for (const f of files) {
    const text = await fs.readFile(f, "utf8");
    // Same count node --test reports: one per test() / it() call.
    if (tests.includes(f)) testCount += (text.match(/^\s*(test|it)\(/gm) ?? []).length;
    else lines += text.split("\n").length;
  }
  const [team, jobs, graph, commits, first] = await Promise.all([
    roster(),
    loadJobs(),
    brainIndex(),
    git("rev-list", "--count", "HEAD"),
    git("log", "--reverse", "--format=%cs"),
  ]);
  const on = jobs.filter((j) => j.enabled);
  return {
    updatedAt: new Date().toISOString().slice(0, 10),
    specialists: team.filter((a) => a.enabled).length,
    mcpServers: files.filter((f) => /-mcp\.mjs$/.test(f)).length,
    jobs: on.length,
    haikuJobs: on.filter((j) => /haiku/i.test(j.model ?? "")).length,
    tests: testCount,
    commits: Number(commits),
    firstCommit: first.split("\n")[0],
    linesOfCode: lines,
    notes: graph.notes.filter((n) => !n.id.startsWith("?")).length,
    links: graph.edges.length,
  };
}

/** Count, write stats.json into the keepos clone, and push it if anything changed. */
export async function publishStats(): Promise<PublicStats | undefined> {
  const repo = config.statsRepoDir;
  if (!repo) return undefined;
  const g = async (...args: string[]) => (await exec("git", args, { cwd: repo })).stdout.trim();
  const stats = await countStats();
  await g("pull", "--ff-only", "--quiet");
  const file = path.join(repo, "stats.json");
  const before = await fs.readFile(file, "utf8").catch(() => "");
  // Compare without the date, so a day with no real change makes no commit.
  const same = before && JSON.stringify({ ...JSON.parse(before), updatedAt: "" }) === JSON.stringify({ ...stats, updatedAt: "" });
  if (same) return stats;
  await fs.writeFile(file, JSON.stringify(stats, null, 2) + "\n");
  await g("add", "stats.json");
  await g("commit", "--quiet", "-m", "Update live stats from Rook");
  await g("push", "--quiet");
  log.info(`stats published: ${stats.specialists} specialists, ${stats.mcpServers} tool servers, ${stats.jobs} jobs, ${stats.tests} tests`);
  return stats;
}

// `npm run stats` prints the counts; `npm run stats -- --publish` also pushes them.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const out = process.argv.includes("--publish") ? await publishStats() : await countStats();
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}
