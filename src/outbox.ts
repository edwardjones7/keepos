import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { refreshBrainIndex } from "./brain.ts";
import { config } from "./config.ts";

/**
 * Files Rook asked to show the owner during a run (send_file in rook-mcp.mjs). The tool can't reach
 * the chat itself, so it leaves them here and whoever started the run delivers them with the reply.
 * Each lane has its own outbox (runDir, src/queue.ts), and a lane runs one at a time, so everything
 * in an outbox belongs to the run that just ended there.
 */
export interface OutFile {
  path: string; // vault-relative, forward slashes
  name: string;
  caption?: string;
}

const file = (runDir: string) => path.join(runDir, "outbox.json");

/** Empty the outbox. Also called before a run, so a crashed run's files don't ride on the next reply. */
export async function takeOutbox(runDir = config.dataDir): Promise<OutFile[]> {
  const raw = await fs.readFile(file(runDir), "utf8").catch(() => "");
  if (!raw) return [];
  await fs.rm(file(runDir), { force: true });
  try {
    const seen = new Set<string>();
    // send_file may have just copied a picture in, and the dashboard only serves what's indexed.
    refreshBrainIndex();
    // A run retried on the fallback model can queue the same file twice.
    return (JSON.parse(raw) as OutFile[]).filter((f) => !seen.has(f.path) && seen.add(f.path));
  } catch {
    return [];
  }
}

export const vaultAbs = (rel: string) => path.join(config.vaultDir, ...rel.split("/"));

/** The reply as the dashboard and the conversation log show it: embeds render the file in place. */
export function withFileEmbeds(text: string, files: OutFile[]): string {
  return [text, ...files.map((f) => `![[${f.path}]]`)].filter(Boolean).join("\n\n");
}

/**
 * One page as a PNG plus the page count, for the dashboard's PDF viewer: phones won't show a PDF inside
 * the installed app, so it pages through pictures instead. Undefined if poppler isn't installed or the page is past the end.
 */
export async function pdfPage(abs: string, page: number): Promise<{ png: Buffer; pages: number } | undefined> {
  const { stdout } = await promisify(execFile)("pdfinfo", [abs], { timeout: 10_000 }).catch(() => ({ stdout: "" }));
  const pages = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1] ?? 0);
  if (!pages || page < 1 || page > pages) return undefined;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rook-page-"));
  const out = path.join(dir, "page");
  try {
    // 150 dpi: a letter page comes out ~1275px wide, sharp on a phone and still readable zoomed in.
    await promisify(execFile)("pdftoppm", ["-png", "-r", "150", "-f", String(page), "-l", String(page), "-singlefile", abs, out], { timeout: 20_000 });
    return { png: await fs.readFile(`${out}.png`), pages };
  } catch {
    return undefined;
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** First page as a PNG, so a PDF can be seen without opening it. Undefined if pdftoppm isn't installed. */
export async function pdfPreview(abs: string): Promise<Buffer | undefined> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rook-preview-"));
  const out = path.join(dir, "page");
  try {
    await promisify(execFile)("pdftoppm", ["-png", "-r", "120", "-f", "1", "-l", "1", "-singlefile", abs, out], { timeout: 20_000 });
    return await fs.readFile(`${out}.png`);
  } catch {
    return undefined;
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
