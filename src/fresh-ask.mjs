import fs from "node:fs";
import path from "node:path";

/**
 * A tool asking the service (src/fresh.ts) to read something live before it answers, since the service
 * holds the keys and writes the files. Never fails the tool: what's on disk still comes back, with how old it is.
 */
export async function askFresh(dataDir, what, waitMs = 75_000) {
  const dir = path.join(dataDir, "fresh"), done = path.join(dir, `${what}.json`), asked = Date.now();
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(done, "utf8"));
    } catch {
      return {};
    }
  };
  const was = read();
  if (!was.error && asked - (was.at ?? 0) < 45_000) return "Read live just now.";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${what}.ask`), "");
  while (Date.now() - asked < waitMs) {
    await new Promise((r) => setTimeout(r, 300));
    const now = read();
    if ((now.started ?? 0) >= asked - 1000) return now.error ? `The live read failed (${now.error}), so this is the last good one.` : `Read live at ${new Date(now.at).toISOString()}.`;
  }
  return "The live read is taking a while, so this is the last one.";
}
