import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { discordCall } from "./discord.ts";
import { log } from "./log.ts";

/**
 * The news forum in the owner's Discord server. A job (jobs/discord-news.md, jobs/discord-essay.md) writes
 * articles as JSON; this posts each as its own forum thread from Rook's bot, and remembers the threads so
 * Rook answers whoever talks under one (src/discord.ts). Posting stays here, not in the run, so nothing a
 * feed slipped into the run can ping anyone or post anywhere else.
 */
export interface Article { tag: string; title: string; body: string; source: string; link: string }
interface Posted { thread: string; title: string; link: string; tag: string; at: number }

const file = path.join(config.dataDir, "discord-news.json");
let threads: Set<string> | undefined;

async function posted(): Promise<Posted[]> {
  return JSON.parse(await fs.readFile(file, "utf8").catch(() => "[]")) as Posted[];
}

/** Whether a channel is one of the news threads Rook started. */
export async function isNewsThread(channel: string): Promise<boolean> {
  threads ??= new Set((await posted()).map((p) => p.thread));
  return threads.has(channel);
}

const COLORS: Record<string, number> = { tech: 0x3b82f6, business: 0x10b981, ideas: 0xa855f7 };
const web = (s: unknown) => typeof s === "string" && /^https?:\/\/\S+$/.test(s.trim()) ? s.trim() : "";

/** The reply is JSON, maybe wrapped in a code fence or a stray line; anything malformed is dropped, not guessed at. */
export function parseArticles(text: string): Article[] {
  const from = text.indexOf("{"), to = text.lastIndexOf("}");
  if (from < 0 || to < from) throw new Error("the reply wasn't the articles JSON");
  const raw = (JSON.parse(text.slice(from, to + 1)) as { articles?: unknown[] }).articles ?? [];
  return raw.flatMap((a) => {
    const x = a as Record<string, unknown>;
    const art = {
      tag: String(x.tag ?? "").trim(), title: String(x.title ?? "").replace(/\s+/g, " ").trim().slice(0, 100),
      body: String(x.body ?? "").trim().slice(0, 1900), source: String(x.source ?? "").trim().slice(0, 60), link: web(x.link),
    };
    return art.title && art.body && art.link ? [art] : [];
  });
}

/** The article's own cover image (og:image), so the forum card has a picture. None is fine. */
async function cover(link: string): Promise<{ data: Blob; name: string } | undefined> {
  try {
    const page = await fetch(link, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15_000) });
    const html = (await page.text()).slice(0, 400_000);
    const m = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::src)?["'][^>]*>/i)?.[0];
    const src = web(m?.match(/content=["']([^"']+)["']/i)?.[1]?.replace(/&amp;/g, "&"));
    if (!src) return undefined;
    const img = await fetch(new URL(src, page.url), { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15_000) });
    const type = img.headers.get("content-type") ?? "";
    const ext = type.match(/^image\/(png|jpe?g|webp|gif)/)?.[1]?.replace("jpeg", "jpg");
    const data = await img.blob();
    if (!img.ok || !ext || data.size > 8_000_000) return undefined;
    return { data, name: `cover.${ext}` };
  } catch {
    return undefined;
  }
}

/** Post each article as a forum thread. Returns the titles that went up. */
export async function postArticles(forumEnv: string, text: string): Promise<string[]> {
  const forum = process.env[forumEnv];
  if (!forum || !/^\d+$/.test(forum)) throw new Error(`${forumEnv} isn't set in .env`);
  if (!process.env.DISCORD_BOT_TOKEN) throw new Error("DISCORD_BOT_TOKEN isn't set");
  const articles = parseArticles(text);
  const tags = (await discordCall<{ available_tags?: { id: string; name: string }[] }>("GET", `/channels/${forum}`)).available_tags ?? [];
  const done: string[] = [];
  for (const a of articles) {
    const tag = tags.find((t) => t.name.toLowerCase() === a.tag.toLowerCase());
    const img = await cover(a.link);
    const payload = {
      name: a.title,
      ...(tag ? { applied_tags: [tag.id] } : {}),
      message: {
        content: a.body,
        allowed_mentions: { parse: [] },
        embeds: [{
          title: `Read the full story${a.source ? ` at ${a.source}` : ""}`, url: a.link,
          color: COLORS[a.tag.toLowerCase()] ?? 0x64748b,
          ...(img ? { image: { url: `attachment://${img.name}` } } : {}),
        }],
        ...(img ? { attachments: [{ id: 0, filename: img.name }] } : {}),
      },
    };
    try {
      const thread = await discordCall<{ id: string }>("POST", `/channels/${forum}/threads`, payload, img ? [{ ...img }] : undefined);
      done.push(a.title);
      const list = [{ thread: thread.id, title: a.title, link: a.link, tag: a.tag, at: Date.now() }, ...(await posted())].slice(0, 300);
      await fs.writeFile(file, JSON.stringify(list, null, 2));
      threads?.add(thread.id);
    } catch (err) {
      log.warn(`discord news: couldn't post "${a.title}": ${(err as Error).message}`);
    }
  }
  if (articles.length && !done.length) throw new Error("Discord refused every article");
  return done;
}
