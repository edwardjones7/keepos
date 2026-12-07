// Everything that happens in the job hunt, as one append-only log (data/jobs/events.jsonl): every
// posting Hunter tracks, every application the owner approves and Courier submits, every email filed,
// edited, sent, turned down, replied to or bounced. The dashboard's tracking and Hunter's own
// numbers are read from it, so the hunt can learn what works.
//
// Several processes write it (the jobs MCP server, email approvals, the outreach watcher, the
// dashboard), so it's append-only: one short line per event, written with a single append, which
// never overwrites anything another process wrote.
import fs from "node:fs";
import path from "node:path";

const file = (dataDir) => path.join(dataDir, "jobs", "events.jsonl");
const MAX_FIELD = 4000;

/** Record one event. Never throws: losing a log line must not break the action it describes. */
export function logEvent(dataDir, type, fields = {}) {
  try {
    const ev = { at: Date.now(), type };
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null || v === "") continue;
      ev[k] = typeof v === "string" ? v.slice(0, MAX_FIELD) : v;
    }
    fs.mkdirSync(path.dirname(file(dataDir)), { recursive: true });
    fs.appendFileSync(file(dataDir), `${JSON.stringify(ev)}\n`);
  } catch {
    // The log is for learning; the action already happened.
  }
}

/** Events since a time, oldest first. A torn last line (a write in progress) is skipped. */
export function readEvents(dataDir, since = 0) {
  let raw = "";
  try {
    raw = fs.readFileSync(file(dataDir), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.at >= since) out.push(ev);
    } catch {
      // skip
    }
  }
  return out;
}
