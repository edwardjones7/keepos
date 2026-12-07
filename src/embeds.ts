import { roster } from "./agents.ts";
import { config } from "./config.ts";

/**
 * Live dashboard panels inside a chat reply. Rook writes {{ui:jobs}} on its own line, and the
 * dashboard chat draws the real panel there, live and working like on the agent's page
 * (src/dashboard/index.html, withEmbeds). Telegram can't draw it, so it gets a link to that page.
 *
 * The name is the agent's `panel:` frontmatter, not the agent, so a rename doesn't break old replies.
 */
export const EMBEDS: Record<string, string> = {
  jobs: "Job tracker",
  leads: "Lead list",
  portfolio: "Portfolio",
  content: "Content board",
  school: "Report card",
};

/** `{{ui:content:<card id>}}` is one post rather than the whole board. */
export const EMBED_LINE = /^[ \t]*\{\{ui:([a-z-]+)(?::([\w-]+))?\}\}[ \t]*$/gm;

/** What Rook is told, in the channels that can show it (src/context.ts). */
export const EMBED_NOTE =
  `To show the owner one of his dashboard panels in the chat, live and clickable just as it is on its page, put its token on a line by itself: ` +
  Object.entries(EMBEDS).map(([k, v]) => `{{ui:${k}}} (${v.toLowerCase()})`).join(", ") +
  `. Use one when he asks to see, check or look through one of those, and keep your own text to a line or two around it, since the panel has the details. ` +
  `After you make or change one post, show only that post with {{ui:content:<card id>}}, never the whole content board: the board is for when he asks to see the week. ` +
  `The dashboard draws the panel; Telegram turns the token into a link to it.`;

/** For Telegram and push: each token becomes "Job tracker: <link>", or just the name with no dashboard. */
export async function embedsAsLinks(text: string): Promise<string> {
  if (!text.includes("{{ui:")) return text;
  const base = config.webHost ? `http://${config.webHost}:${config.webPort}` : "";
  const agents = base ? await roster().catch(() => []) : [];
  return text.replace(EMBED_LINE, (_, name: string, item?: string) => {
    const label = item ? "That post" : (EMBEDS[name] ?? name);
    const who = agents.find((a) => a.panel === name && a.enabled);
    const at = item ? `/${encodeURIComponent(item)}` : "";
    return base && who ? `${label}: ${base}/#agents/${encodeURIComponent(who.id)}${at}` : `(${label} is on the dashboard)`;
  });
}
