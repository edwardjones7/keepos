/** Talk to Rook from the terminal: npm run ask -- "what's on my plate this week?" */
import { chat } from "./rook.ts";

const msg = process.argv.slice(2).join(" ");
if (!msg) {
  console.error('Usage: npm run ask -- "your message"');
  process.exit(1);
}
// ASK_AGENT=hunter talks to that specialist directly instead of Rook.
const r = await chat("cli", msg, "cli", (step) => console.error(`  · ${step}`), process.env.ASK_AGENT);
console.log(r.text);
for (const f of r.files) console.log(`[file] ${f.path}`);
console.error(`\n[${Math.round(r.durationMs / 1000)}s, session ${r.sessionId.slice(0, 8)}${r.freshSession ? " (new)" : ""}, files changed: ${r.filesChanged.join(", ") || "none"}]`);
