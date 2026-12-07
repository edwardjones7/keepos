/**
 * Dashboard edits to a tracked app (src/apps.mjs): track a repo, change its stage, summary or repo,
 * or stop tracking it.
 * Tracking is just the repo: line in a Projects/ note, so removing an app takes that line (and
 * synced:) out and leaves the note itself, which is still memory about the product.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import * as vault from "./vault.ts";
import { dateKey } from "./time.ts";
import { parseRepo, repoMeta, trackedApps, PROJECTS_DIR, STAGES } from "./apps.mjs";

const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Only a tracked app's own note, so the endpoint can't be pointed at any other file in the vault. */
function noteFile(note: unknown): { rel: string; abs: string } {
  const rel = String(note ?? "");
  const app = trackedApps(config.vaultDir).find((a) => a.note === rel);
  if (!app || path.posix.dirname(rel) !== PROJECTS_DIR) throw new Error("That app isn't tracked anymore.");
  return { rel, abs: path.join(config.vaultDir, ...rel.split("/")) };
}

/** Set (or with null, drop) one frontmatter field, keeping every other line as it was. */
function setField(raw: string, key: string, value: string | null): string {
  const m = raw.match(/^---(\r?\n)([\s\S]*?)\r?\n---/);
  if (!m) throw new Error("That note has no frontmatter.");
  const nl = m[1]!;
  const lines = m[2]!.split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  // Quoted only when YAML would misread it (a colon, a leading quote or symbol).
  const line = value === null ? null : `${key}: ${/[:#]|^["'\-[{>|*&!%@`]/.test(value) ? JSON.stringify(value) : value}`;
  if (at >= 0) {
    if (line === null) lines.splice(at, 1);
    else lines[at] = line;
  } else if (line !== null) lines.push(line);
  return `---${nl}${lines.join(nl)}${nl}---${raw.slice(m[0].length)}`;
}

async function rewrite(note: unknown, change: (raw: string) => string, message: (name: string) => string) {
  await vault.pull();
  const { rel, abs } = noteFile(note);
  const name = trackedApps(config.vaultDir).find((a) => a.note === rel)!.name;
  await vault.withGit(async () => {
    const raw = await fs.readFile(abs, "utf8");
    await fs.writeFile(abs, change(raw));
  });
  await vault.commit(message(name));
  return name;
}

export async function editApp(input: { note?: unknown; stage?: unknown; summary?: unknown; repo?: unknown }) {
  const stage = clean(input.stage, 20).toLowerCase();
  if (stage && !STAGES.includes(stage)) throw new Error(`Stage is one of ${STAGES.join(", ")}.`);
  const summary = clean(input.summary, 300);
  const repo = input.repo === undefined ? undefined : parseRepo(clean(input.repo, 200));
  const current = trackedApps(config.vaultDir).find((a) => a.note === input.note);
  if (repo && repo.toLowerCase() !== current?.repo.toLowerCase() && trackedApps(config.vaultDir).some((a) => a.repo.toLowerCase() === repo.toLowerCase())) {
    throw new Error(`${repo} is already tracked in another note.`);
  }
  const name = await rewrite(
    input.note,
    (raw) => {
      let out = setField(raw, "stage", stage || null);
      out = setField(out, "summary", summary || null);
      // A different repo is a different history: clear synced so the next sync files it fresh.
      if (repo && repo.toLowerCase() !== current?.repo.toLowerCase()) out = setField(setField(out, "repo", repo), "synced", null);
      return setField(out, "updated", dateKey());
    },
    (n) => `Rook: apps: edit ${n}`,
  );
  return { name };
}

export async function untrackApp(input: { note?: unknown }) {
  const name = await rewrite(input.note, (raw) => setField(setField(raw, "repo", null), "synced", null), (n) => `Rook: apps: stop tracking ${n}`);
  return { name };
}

/** Loose name match, so "product" finds Projects/the product.md and "my-cool-app" finds "MyCoolApp". */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Track a repo straight from the dashboard, without a chat turn: add the repo: line to the project
 * note with the same name, or start a new one. The app-sync job writes its Current state after.
 */
export async function trackApp(input: { repo?: unknown }) {
  const repo = parseRepo(clean(input.repo, 200));
  const already = trackedApps(config.vaultDir).find((a) => a.repo.toLowerCase() === repo.toLowerCase());
  if (already) throw new Error(`${repo} is already tracked as ${already.name}.`);
  const meta = await repoMeta(repo); // a clear error when it can't be read, before touching the vault
  const short = repo.split("/")[1]!;
  await vault.pull();
  const dir = path.join(config.vaultDir, PROJECTS_DIR);
  const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".md"));
  const tracked = new Set(trackedApps(config.vaultDir).map((a) => a.note));
  let match: string | undefined;
  for (const f of files) {
    const raw = await fs.readFile(path.join(dir, f), "utf8");
    const title = raw.match(/^# (.+)$/m)?.[1] ?? "";
    if ([f.replace(/\.md$/, ""), title].some((n) => n && norm(n) === norm(short))) {
      if (tracked.has(path.posix.join(PROJECTS_DIR, f))) continue; // already tracks another repo
      match = f;
      break;
    }
  }
  const name = short.replace(/[-_]+/g, " ").trim();
  const file = match ?? `${name.replace(/[\\/:*?"<>|]/g, "")}.md`;
  const abs = path.join(dir, file);
  await vault.withGit(async () => {
    if (match) {
      const raw = await fs.readFile(abs, "utf8");
      let out = setField(raw, "repo", repo);
      if (meta.description && !/^summary:/m.test(raw)) out = setField(out, "summary", meta.description);
      await fs.writeFile(abs, setField(out, "updated", dateKey()));
    } else {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        abs,
        [
          "---",
          "type: project",
          "status: active",
          `repo: ${repo}`,
          ...(meta.description ? [`summary: ${JSON.stringify(meta.description)}`] : []),
          `updated: ${dateKey()}`,
          "tags: [app]",
          "---",
          "",
          `# ${name}`,
          "",
          `Tracked from the dashboard on ${dateKey()}. Rook writes the state below on its next app sync.`,
          "",
        ].join("\n"),
      );
    }
  });
  const note = path.posix.join(PROJECTS_DIR, file);
  await vault.commit(`Rook: apps: track ${repo}`);
  return { name: match ? (trackedApps(config.vaultDir).find((a) => a.note === note)?.name ?? name) : name, note, created: !match };
}
