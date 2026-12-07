import { isSilent } from "./silent.ts";
import { postArticles } from "./discord-news.ts";
import fs from "node:fs/promises";
import path from "node:path";
import cron, { type ScheduledTask } from "node-cron";
import { config } from "./config.ts";
import { runTask } from "./rook.ts";
import type { OutFile } from "./outbox.ts";
import { log } from "./log.ts";
import { LimitError, formatReset } from "./limits.ts";
import { enqueue } from "./queue.ts";
import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Proactive jobs live in jobs/*.md: frontmatter (schedule, enabled, model, check, exclusive) plus
 * the prompt as the body. Add a job by adding a file. No code changes.
 */
export interface Job {
  name: string;
  schedule: string;
  enabled: boolean;
  model?: string;
  /**
   * Optional shell command run before each scheduled run. It prints whatever the job works from (a
   * commit hash, a file's mtime...), and the job only runs when that output changed since its last
   * good run. Polling jobs cost no usage while nothing's new. If the command fails, the job runs, so
   * the job's own prompt still gets to notice and report the problem.
   */
  check?: string;
  /**
   * Run alone, in the vault itself, instead of beside other runs (MAX_PARALLEL_RUNS). For jobs that
   * move or rewrite notes across the vault, where a parallel run's edits would clash on merge.
   */
  exclusive?: boolean;
  /** The specialist the job hands its work to, so its message lands in that agent's dashboard chat. */
  agent?: string;
  /**
   * The env var holding a Discord webhook URL. The job's reply is posted there (a public channel)
   * instead of being sent to the owner. Named, not inlined, so the URL's token never lands in git.
   */
  webhook?: string;
  /** The env var holding a Discord forum channel id. The reply is articles JSON, each posted as a thread by Rook's bot (src/discord-news.ts). */
  forum?: string;
  prompt: string;
}

export async function loadJobs(): Promise<Job[]> {
  const files = (await fs.readdir(config.jobsDir)).filter((f) => f.endsWith(".md"));
  const jobs: Job[] = [];
  for (const f of files) {
    const raw = await fs.readFile(path.join(config.jobsDir, f), "utf8");
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!m) {
      log.warn(`job ${f} has no frontmatter, skipping`);
      continue;
    }
    const meta = Object.fromEntries(
      m[1].split(/\r?\n/).map((l) => {
        const i = l.indexOf(":");
        return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
      }),
    );
    jobs.push({
      name: f.replace(/\.md$/, ""),
      schedule: meta.schedule,
      enabled: meta.enabled !== "false",
      model: meta.model || undefined,
      check: meta.check || undefined,
      exclusive: meta.exclusive === "true",
      agent: meta.agent?.toLowerCase() || undefined,
      webhook: meta.webhook || undefined,
      forum: meta.forum || undefined,
      prompt: m[2].trim(),
    });
  }
  return jobs;
}

/** Which agent a job speaks for, or undefined for Rook's own jobs (and sources that aren't jobs). */
export async function jobAgent(name: string): Promise<string | undefined> {
  return (await loadJobs().catch(() => [])).find((j) => j.name === name)?.agent;
}

/** source: what sent it (a job name, "email-triage", "followup"...), so src/feedback.ts can tell which pings land. */
export type Notify = (text: string, files?: OutFile[], source?: string) => Promise<void>;

export interface RunJobOptions {
  /** Started by the schedule, so a check may skip it. A run the owner asks for always runs. */
  scheduled?: boolean;
  /** Re-run the job after the usage limit resets, instead of skipping it until tomorrow. */
  retryOnLimit?: boolean;
  attempt?: number;
}

/** Jobs waiting for the usage limit to reset (in memory: a restart drops them). */
const pendingRetries = new Map<string, NodeJS.Timeout>();
const retryAt = new Map<string, number>();

export function pendingJobRetries(): string[] {
  return [...pendingRetries.keys()];
}

/** The cron tasks, kept so the dashboard can show each job's next run. */
const tasks = new Map<string, ScheduledTask>();

export interface JobRunRecord {
  at: number;
  ok: boolean;
  durationMs: number;
  sent: boolean;
  summary: string;
}

const runsFile = () => path.join(config.dataDir, "job-runs.json");

export async function lastJobRuns(): Promise<Record<string, JobRunRecord>> {
  try {
    return JSON.parse(await fs.readFile(runsFile(), "utf8"));
  } catch {
    return {};
  }
}

async function recordJobRun(name: string, rec: JobRunRecord) {
  try {
    const all = await lastJobRuns();
    all[name] = rec;
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.writeFile(runsFile(), JSON.stringify(all, null, 2));
  } catch (err) {
    log.warn("could not record job run", err);
  }
}

const checksFile = () => path.join(config.dataDir, "job-checks.json");
const readChecks = async (): Promise<Record<string, string>> => JSON.parse(await fs.readFile(checksFile(), "utf8").catch(() => "{}"));
const sh = promisify(exec);

/** What the job's check prints now, or undefined when there's no check or it failed (then the job runs). */
async function checkOutput(job: Job): Promise<string | undefined> {
  if (!job.check) return undefined;
  try {
    // ROOK_ROOT lets a check run one of Rook's own scripts (jobs/app-sync.md) on any machine.
    return (await sh(job.check, { cwd: config.vaultDir, timeout: 60_000, env: { ...process.env, ROOK_ROOT: config.root } })).stdout.trim();
  } catch (err) {
    log.warn(`job ${job.name}: check failed, running anyway`, (err as Error).message.slice(0, 200));
    return undefined;
  }
}

async function saveCheck(name: string, output: string) {
  const all = await readChecks();
  all[name] = output;
  await fs.writeFile(checksFile(), JSON.stringify(all, null, 2));
}

const execGit = promisify(execFile);
const repoGit = async (...args: string[]) => (await execGit("git", args, { cwd: config.root })).stdout.trim();

export interface DeleteJobResult {
  ok: boolean;
  message: string;
}

/**
 * Delete a job: unschedule it now, and remove jobs/<name>.md through git (commit + push), so the
 * server's clone, GitHub and every other copy stay in step and the next `git pull` deploy still
 * fast-forwards. It stays in git history, so it can be brought back. Runs in the run queue so it
 * never overlaps a /ship or another git operation on the repo.
 */
export function deleteJob(name: string): Promise<DeleteJobResult> {
  return enqueue(async () => {
    if (!/^[\w.-]+$/.test(name)) return { ok: false, message: "Bad job name." };
    const rel = `jobs/${name}.md`;
    const file = path.join(config.jobsDir, `${name}.md`);
    try {
      await fs.access(file);
    } catch {
      return { ok: false, message: `No job named ${name}.` };
    }

    // Stop it first: even if git fails below, it won't fire again in this process.
    tasks.get(name)?.stop();
    tasks.delete(name);
    clearTimeout(pendingRetries.get(name));
    pendingRetries.delete(name);

    const tracked = await repoGit("ls-files", "--error-unmatch", rel).then(() => true, () => false);
    if (!tracked) {
      await fs.rm(file, { force: true });
      log.info(`job ${name}: deleted (untracked file)`);
      return { ok: true, message: `Deleted ${name}.` };
    }
    await repoGit("pull", "--ff-only", "--quiet").catch((err) => log.warn("job delete: pull failed", err));
    await repoGit("rm", "--quiet", rel);
    await repoGit("commit", "--quiet", "-m", `Delete job ${name}`, "--", rel);
    try {
      await repoGit("push", "--quiet", "origin", "HEAD");
    } catch {
      try {
        await repoGit("pull", "--rebase", "--quiet");
        await repoGit("push", "--quiet", "origin", "HEAD");
      } catch (err) {
        log.warn(`job ${name}: deleted and committed, but push failed`, err);
        return { ok: true, message: `Deleted ${name}. Committed on the server, but the push to GitHub failed; it will go up with the next push.` };
      }
    }
    log.info(`job ${name}: deleted (committed and pushed)`);
    return { ok: true, message: `Deleted ${name}. It's still in git history if you want it back.` };
  });
}

export function jobSchedule(name: string): { nextRun?: number; pendingRetryAt?: number } {
  const next = tasks.get(name)?.getNextRun();
  return { nextRun: next ? next.getTime() : undefined, pendingRetryAt: pendingRetries.has(name) ? retryAt.get(name) : undefined };
}

export async function runJob(job: Job, notify: Notify, opts: RunJobOptions = {}): Promise<void> {
  const attempt = opts.attempt ?? 1;
  // Any run (cron, /run, or the retry itself) supersedes a pending limit retry, so the job never runs twice.
  clearTimeout(pendingRetries.get(job.name));
  pendingRetries.delete(job.name);
  const seen = await checkOutput(job);
  if (opts.scheduled && seen !== undefined && seen === (await readChecks())[job.name]) return; // nothing new to work on
  const started = Date.now();
  log.info(`job ${job.name}: start${attempt > 1 ? ` (retry ${attempt - 1})` : ""}`);
  try {
    const r = await runTask(job.name, job.prompt, job.model, { exclusive: job.exclusive });
    if (seen !== undefined && !r.isError) await saveCheck(job.name, seen).catch((err) => log.warn("could not save job check", err));
    log.info(`job ${job.name}: done in ${Math.round(r.durationMs / 1000)}s, ${r.filesChanged.length} files changed`);
    let sent = !r.isError && !isSilent(r.text);
    let summary = sent || r.isError ? r.text : "Nothing worth sending";
    if (sent && job.forum) {
      // The reply is JSON for the code, so the dashboard shows what went up instead.
      try {
        const titles = await postArticles(job.forum, r.text);
        sent = titles.length > 0;
        summary = sent ? `Posted to Discord: ${titles.join(" · ")}` : "No articles worth posting";
      } catch (err) {
        sent = false;
        summary = `Couldn't post to Discord: ${(err as Error).message}`;
        log.warn(`job ${job.name}: ${summary}`);
        await notify(`⚠️ ${job.name}: ${summary}`, [], "system");
      }
    }
    await recordJobRun(job.name, {
      at: started,
      ok: !r.isError,
      durationMs: Date.now() - started,
      sent,
      summary: summary.slice(0, 280),
    });
    if (r.isError) await notify(`⚠️ Job ${job.name} errored:\n${r.text}`, [], "system");
    else if (job.forum) return;
    else if (sent && job.webhook) {
      await postWebhook(job.webhook, r.text).catch(async (err) => {
        log.warn(`job ${job.name}: webhook post failed`, (err as Error).message);
        await notify(`⚠️ ${job.name} couldn't post to Discord: ${(err as Error).message}`, [], "system");
      });
    } else if (sent) await notify(r.text, r.files, job.name);
  } catch (err) {
    if (err instanceof LimitError && (opts.retryOnLimit ?? true) && attempt <= config.jobLimitRetries) {
      // Wait until a couple of minutes after the reset; without a reset time, try again in an hour.
      const delay = err.resetsAt ? Math.max(60_000, err.resetsAt * 1000 - Date.now() + 2 * 60_000) : 3600_000;
      const at = Math.round((Date.now() + delay) / 1000);
      log.warn(`job ${job.name}: usage limit, retrying at ${new Date(at * 1000).toISOString()}`);
      clearTimeout(pendingRetries.get(job.name));
      retryAt.set(job.name, at * 1000);
      pendingRetries.set(
        job.name,
        setTimeout(() => {
          pendingRetries.delete(job.name);
          void runJob(job, notify, { ...opts, attempt: attempt + 1 });
        }, delay),
      );
      await notify(`⏸ ${job.name} hit the usage limit. I'll run it ${err.resetsAt ? formatReset(at) : "again in an hour"}.`, [], "system").catch(() => {});
      return;
    }
    log.error(`job ${job.name} failed`, err);
    await recordJobRun(job.name, { at: started, ok: false, durationMs: Date.now() - started, sent: false, summary: (err as Error).message.slice(0, 280) });
    await notify(`⚠️ Job ${job.name} failed: ${(err as Error).message}`, [], "system").catch(() => {});
  }
}

/**
 * Post to a Discord webhook, split on paragraph breaks to stay under Discord's 2000-character cap.
 * allowed_mentions is empty so nothing the model wrote (or copied from a feed) can ping @everyone.
 */
async function postWebhook(envVar: string, text: string): Promise<void> {
  const url = process.env[envVar];
  if (!url) throw new Error(`${envVar} isn't set in .env`);
  const chunks: string[] = [];
  let cur = "";
  for (const para of text.split(/\n{2,}/)) {
    for (const piece of para.match(/[\s\S]{1,1900}/g) ?? []) {
      if (cur && cur.length + piece.length + 2 > 1900) { chunks.push(cur); cur = ""; }
      cur = cur ? `${cur}\n\n${piece}` : piece;
    }
  }
  if (cur) chunks.push(cur);
  for (const content of chunks) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: 4 /* no link embeds */ }),
    });
    if (!res.ok) throw new Error(`Discord answered ${res.status}`);
  }
}

/** `schedule: manual`: never on a timer, only when the owner taps Run now (or sends /run). */
export const onDemand = (job: Pick<Job, "schedule">) => job.schedule.trim().toLowerCase() === "manual";

export async function scheduleJobs(notify: Notify): Promise<Job[]> {
  const jobs = await loadJobs();
  for (const job of jobs) {
    if (!job.enabled) continue;
    if (onDemand(job)) {
      log.info(`${job.name} runs on demand only`);
      continue;
    }
    if (!cron.validate(job.schedule)) {
      log.warn(`job ${job.name}: invalid schedule "${job.schedule}"`);
      continue;
    }
    tasks.set(job.name, cron.schedule(job.schedule, () => void runJob(job, notify, { scheduled: true }), { timezone: config.timezone }));
    log.info(`scheduled ${job.name} @ "${job.schedule}" (${config.timezone})`);
  }
  return jobs;
}
