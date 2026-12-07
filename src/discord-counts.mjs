import fs from "node:fs";
import path from "node:path";

const HOUR = 3600_000, DAY = 24 * HOUR;

/** What a session with tools may know about Discord: numbers, channels, and the owner's own posts (by account id). No member's words, names or thread titles. */
export function discordCounts(dataDir, channel) {
  const only = channel ? findChannel(dataDir, channel) : undefined;
  let f;
  try {
    f = JSON.parse(fs.readFileSync(path.join(dataDir, "discord.json"), "utf8"));
  } catch {
    return "Discord isn't connected yet (DISCORD_BOT_TOKEN).";
  }
  const now = Date.now(), out = [];
  if (f.error) out.push(`Reading Discord is failing: ${f.error}`);
  for (const g of f.guilds) {
    const mine = f.messages.filter((m) => m.guild === g.id && !m.bot);
    const grown = (ms) => {
      const old = f.members.findLast((m) => m.guild === g.id && now - m.at >= ms);
      return old && g.members !== undefined ? `${g.members >= old.n ? "+" : ""}${g.members - old.n}` : "not known yet";
    };
    const talk = (ms) => {
      const l = mine.filter((m) => now - m.at < ms);
      return `${l.length} messages from ${new Set(l.map((m) => m.author)).size} people`;
    };
    out.push(`${g.name}: ${g.members ?? "?"} members, ${g.online ?? "?"} online. Members 24h ${grown(DAY)}, 7 days ${grown(7 * DAY)}, 30 days ${grown(30 * DAY)}. Last hour ${talk(HOUR)}, 24h ${talk(DAY)}, 7 days ${talk(7 * DAY)}.`);
    // Who keeps coming back, by account id only: the shape of the community without anyone's words.
    const seen = new Map();
    for (const m of mine) seen.set(m.author, [...(seen.get(m.author) ?? []), m.at]);
    const week = [...seen.values()].filter((ts) => ts.some((t) => now - t < 7 * DAY));
    const first = week.filter((ts) => Math.min(...ts) > now - 7 * DAY).length, back = week.filter((ts) => ts.some((t) => now - t >= 7 * DAY && now - t < 14 * DAY)).length;
    const counts = [...seen.values()].map((ts) => ts.filter((t) => now - t < 7 * DAY).length).filter(Boolean).sort((a, b) => b - a);
    const top5 = counts.slice(0, 5).reduce((a, b) => a + b, 0), all7 = counts.reduce((a, b) => a + b, 0);
    if (week.length) out.push(`  Last 7 days: ${week.length} people talked, ${first} for the first time in what's kept, ${back} were also here the week before. The 5 most active wrote ${Math.round((100 * top5) / all7)}% of it. Read back to ${new Date(Math.min(...mine.map((m) => m.at))).toISOString().slice(0, 10)}.`);
    const top = new Map(g.channels.map((c) => [c.id, c.parent ?? c.id])), by = new Map();
    for (const m of mine) if (now - m.at < DAY) by.set(top.get(m.channel), (by.get(top.get(m.channel)) ?? 0) + 1);
    const names = new Map(g.channels.filter((c) => !c.parent).map((c) => [c.id, `#${c.name}`]));
    out.push(`  All channels: ${g.channels.filter((c) => !c.parent).map((c) => `#${c.name}${c.denied ? " (no access)" : ""}`).join(", ")}`);
    for (const c of g.channels) if (c.topic && !c.parent && (!only || c.id === only.id)) out.push(`  #${c.name} description: ${c.topic}`);
    const own = f.messages.filter((m) => m.guild === g.id && m.author === g.owner && m.text && (!only || top.get(m.channel) === only.id)).slice(0, only ? 20 : 10);
    if (own.length) out.push(`  the owner's own posts${only ? ` in #${only.name}` : ""}, newest first, as raw Discord markdown:`);
    for (const m of own) {
      const replies = f.messages.filter((x) => x.reply === m.id && !x.bot).length, after = f.messages.filter((x) => x.channel === m.channel && x.at > m.at && !x.bot && x.author !== g.owner).length;
      out.push(`  [${new Date(m.at).toISOString().slice(0, 16)} ${names.get(top.get(m.channel)) ?? "elsewhere"}, ${replies} replies, ${after} messages from others since${m.files ? `, ${m.files} attachments` : ""}]\n${m.text.replace(/^/gm, "    ")}`);
    }
    const week7 = new Map();
    for (const m of mine) if (now - m.at < 7 * DAY) week7.set(top.get(m.channel), (week7.get(top.get(m.channel)) ?? 0) + 1);
    const quiet = g.channels.filter((c) => !c.parent && !c.denied && !week7.has(c.id)).map((c) => `#${c.name}`);
    if (week7.size) out.push(`  7 days by channel: ${[...week7].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${names.get(id) ?? "elsewhere"} ${n}`).join(", ")}${quiet.length ? `. Silent all week: ${quiet.join(", ")}` : ""}`);
    if (by.size) out.push(`  24h by channel: ${[...by].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${names.get(id) ?? "elsewhere"} ${n}`).join(", ")}`);
  }
  out.push(`Last read ${f.at ? new Date(f.at).toISOString() : "never"}. For what people said, use ask_discord in the same turn (everything: true for a whole-server growth and revenue read): the answer is shown to the owner with your reply.`);
  return out.join("\n");
}

/** A channel the owner named, however it's decorated. Threads are left out: members name those. */
export function findChannel(dataDir, given) {
  const f = JSON.parse(fs.readFileSync(path.join(dataDir, "discord.json"), "utf8"));
  const bare = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const all = f.guilds.flatMap((g) => g.channels.filter((c) => !c.parent && !c.denied).map((c) => ({ guild: g.id, id: c.id, name: c.name })));
  const hits = all.filter((c) => bare(given) && bare(c.name) === bare(given));
  if (hits.length !== 1) throw new Error(`${hits.length ? "More than one channel matches" : "No channel matches"} "${given}". Channels: ${all.map((c) => `#${c.name}`).join(", ")}.`);
  return hits[0];
}
