import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { log } from "./log.ts";

/** Live reads that Rook's tools ask for (src/fresh-ask.mjs). One of each at a time; plain code, no model run. */
export function startFresh(reads: Record<string, () => Promise<unknown>>): void {
  const dir = path.join(config.dataDir, "fresh");
  const busy = new Set<string>();
  setInterval(() => {
    for (const [what, read] of Object.entries(reads)) {
      if (busy.has(what)) continue;
      busy.add(what);
      void (async () => {
        const started = Date.now();
        const took = await fs.unlink(path.join(dir, `${what}.ask`)).then(() => true, () => false);
        if (!took) return;
        const error = await read().then(() => undefined, (err) => (err as Error).message.slice(0, 200));
        await fs.writeFile(path.join(dir, `${what}.tmp`), JSON.stringify({ started, at: Date.now(), error }));
        await fs.rename(path.join(dir, `${what}.tmp`), path.join(dir, `${what}.json`));
      })().catch((err) => log.warn(`fresh ${what}: ${(err as Error).message}`)).finally(() => busy.delete(what));
    }
  }, 500).unref();
}
