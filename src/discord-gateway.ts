import { log } from "./log.ts";

/**
 * The standing connection that makes the bot show as online, and hears the moment it's mentioned.
 * Reading the server doesn't depend on it: that's the poll in src/discord.ts.
 */
export interface Heard {
  id: string; type: number; channel_id: string; guild_id?: string; content: string;
  author: { id: string; bot?: boolean; username?: string; global_name?: string | null };
  member?: { nick?: string | null };
  webhook_id?: string;
  mentions?: { id: string }[];
  mention_roles?: string[];
  /** The message this one replies to, when it's a reply. */
  referenced_message?: { author: { id: string } } | null;
}
interface Payload { op: number; d: unknown; s?: number | null; t?: string | null }
interface Role { id: string; tags?: { bot_id?: string } }

/** GUILDS, GUILD_MESSAGES, MESSAGE_CONTENT. */
const INTENTS = 1 | (1 << 9) | (1 << 15);
/** Discord won't change its mind about these, and retrying them can get a token reset. */
const FATAL: Record<number, string> = {
  4004: "Discord refused the bot token. Reset it and put the new one in .env.",
  4010: "Discord refused the connection.", 4011: "Discord refused the connection.", 4012: "Discord refused the connection.", 4013: "Discord refused the connection.",
  4014: "Turn on Message Content Intent under Bot in Discord's developer portal.",
};

/** Picking @Rook from Discord's list may tag the bot or the role Discord made for it, so either counts. */
export const calls = (m: Heard, me: string, myRoles: ReadonlySet<string>): boolean =>
  (m.type === 0 || m.type === 19) && !m.author.bot && !m.webhook_id && !!m.guild_id && (!!m.mentions?.some((u) => u.id === me) || !!m.mention_roles?.some((r) => myRoles.has(r)));

const state: { online: boolean; error?: string } = { online: false };
export const gatewayState = () => ({ ...state });

/** hears: messages to answer without a mention (under Rook's news articles). */
export function startGateway(token: string, onMention: (m: Heard, me: string) => void, hears?: (m: Heard, me: string) => Promise<boolean>): void {
  const myRoles = new Set<string>();
  const seen = new Set<string>();
  let me = "", tries = 0;

  const connect = () => {
    const ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");
    let seq: number | null = null, acked = true, over = false;
    let first: NodeJS.Timeout | undefined, beat: NodeJS.Timeout | undefined;
    const send = (op: number, d: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op, d })); };
    const end = (code: number) => {
      if (over) return;
      over = true;
      clearTimeout(first);
      clearInterval(beat);
      clearTimeout(quiet);
      state.online = false;
      try { ws.close(); } catch { /* already gone */ }
      if (FATAL[code]) {
        state.error = FATAL[code];
        return log.error(`discord gateway: ${state.error}`);
      }
      // Discord allows 1000 fresh connections a day, so back off to two minutes.
      const wait = Math.min(120_000, 2000 * 2 ** Math.min(tries++, 6)) + Math.random() * 3000;
      if (tries > 3) state.error = "Can't stay connected to Discord. Still trying.";
      setTimeout(connect, wait);
    };
    // A socket that opens and says nothing would otherwise hang here for good.
    const quiet = setTimeout(() => end(0), 30_000);
    const heartbeat = () => {
      // The last beat went unanswered: the line is dead even if the socket hasn't noticed.
      if (!acked) return end(0);
      acked = false;
      send(1, seq);
    };

    ws.onmessage = (e) => {
      let p: Payload;
      try { p = JSON.parse(String(e.data)) as Payload; } catch { return; }
      if (over) return;
      if (typeof p.s === "number") seq = p.s;
      if (p.op === 10) {
        const every = (p.d as { heartbeat_interval: number }).heartbeat_interval;
        first = setTimeout(() => {
          heartbeat();
          beat = setInterval(heartbeat, every);
        }, every * Math.random());
        send(2, {
          token, intents: INTENTS, properties: { os: "linux", browser: "rook", device: "rook" },
          presence: { status: "online", since: null, afk: false, activities: [] },
        });
      } else if (p.op === 11) acked = true;
      else if (p.op === 1) send(1, seq);
      else if (p.op === 7 || p.op === 9) end(0);
      else if (p.op === 0) {
        if (p.t === "READY") {
          me = (p.d as { user: { id: string } }).user.id;
          clearTimeout(quiet);
          tries = 0;
          state.online = true;
          delete state.error;
          log.info("discord gateway: online");
        } else if (p.t === "GUILD_CREATE") {
          for (const r of (p.d as { roles?: Role[] }).roles ?? []) if (r.tags?.bot_id === me) myRoles.add(r.id);
        } else if (p.t === "GUILD_ROLE_CREATE") {
          const r = (p.d as { role: Role }).role;
          if (r.tags?.bot_id === me) myRoles.add(r.id);
        } else if (p.t === "MESSAGE_CREATE") {
          const m = p.d as Heard;
          if (seen.has(m.id)) return;
          const take = () => {
            seen.add(m.id);
            if (seen.size > 500) seen.delete(seen.values().next().value!);
            onMention(m, me);
          };
          if (calls(m, me, myRoles)) return take();
          const person = (m.type === 0 || m.type === 19) && !m.author.bot && !m.webhook_id && !!m.guild_id;
          if (person && hears) void hears(m, me).then((yes) => { if (yes && !seen.has(m.id)) take(); }, () => {});
        }
      }
    };
    ws.onclose = (e) => end(e.code);
    ws.onerror = () => end(0);
  };
  connect();
}
