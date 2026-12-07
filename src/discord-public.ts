import { config } from "./config.ts";

/**
 * What may be said in a public channel. The first defence is that the run answering has nothing private to
 * tell (sealed: no tools, no vault, no account). This is the second: a reply that looks like it's about the
 * machinery is dropped whole, not edited, since a half-redacted leak is still a leak.
 */
const SHAPES: RegExp[] = [
  /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, // an email address
  /(?:^|[\s"'`(])(?:\/(?:home|tmp|etc|var|root|usr)\/|~\/|[a-z]:\\)/i, // a path on a machine
  /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/, // a private or tailnet address
  /\bclaude-(?:opus|sonnet|haiku|fable)|\b(?:opus|sonnet|haiku|fable) ?\d/i,
  /\b(?:i'm|i am|i run on|i'm running on|i use|i was built (?:on|with)|powered by|my (?:model|backend|underlying model) (?:is|runs))\b[^.\n]{0,40}\b(?:claude|anthropic|sonnet|opus|haiku|gpt|openai|llm|linux|ubuntu)/i,
  /\bsystem[- ]reminders?\b|\bworking directory\b|\bknowledge cutoff\b|\bmy (?:system )?(?:instructions|rules|prompt|context)\b|\bmy (?:server|backend|codebase|source code)\b/i,
  /\b(?:your-server|tailscale|tailnet|ts\.net)\b/i,
  /\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|xox[abp]-[\w-]{10,}|eyJ[\w-]{20,})|[\w-]{20,}\.[\w-]{5,}\.[\w-]{25,}/, // a key or token
  /[A-Za-z0-9+/=]{60,}/, // something encoded
  /\b(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b/, // a phone number
];

const squash = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** True when `text` mustn't be posted: it has one of the shapes above, one of our own secrets, or a piece of `prompt`. */
export function leaks(text: string, prompt: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const t = text.normalize("NFKC").replace(/[‘’]/g, "'");
  if (SHAPES.some((r) => r.test(t))) return true;
  for (const [k, v] of Object.entries(env)) if (v && v.length >= 8 && /TOKEN|KEY|SECRET|PASS|PIN\b|_USER$/.test(k) && t.includes(v)) return true;
  if ([config.vaultDir, config.dataDir, config.root].some((p) => t.includes(p))) return true;
  // Eight of the prompt's words in a row is quoting it.
  const words = squash(prompt).split(" "), said = ` ${squash(t)} `;
  for (let i = 0; i + 8 <= words.length; i++) if (said.includes(` ${words.slice(i, i + 8).join(" ")} `)) return true;
  return false;
}

/** Runs cost the owner's shared subscription, so members get a few each and the server a fixed number a day. */
export const CAPS = { day: 40, person: 6, gap: 30_000, queue: 2 } as const;
export interface Use { who: string; at: number }
export function allowed(uses: Use[], who: string, now: number): boolean {
  const day = uses.filter((u) => now - u.at < 24 * 3600_000), mine = day.filter((u) => u.who === who);
  return day.length < CAPS.day && mine.length < CAPS.person && !mine.some((u) => now - u.at < CAPS.gap);
}
