// deploy/ship.sh's voice when Telegram is off: a phone notification now, and a line Rook files in its chat
// when it next starts (index.ts, readShipNotes). Run outside the service, which may be down or broken.
// Usage: node --env-file=.env --import tsx deploy/say.ts "<text>"
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../src/config.ts";
import { pushMessage } from "../src/push.ts";

const text = process.argv[2]?.trim();
if (text) {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.appendFile(path.join(config.dataDir, "ship-notes.txt"), `${JSON.stringify(text)}\n`);
  await pushMessage(text, "ship", "/#dev");
}
