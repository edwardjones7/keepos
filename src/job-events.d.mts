// Types for src/job-events.mjs (plain JS so the jobs MCP server can run it with bare `node`).
export interface JobEvent {
  at: number;
  type: string;
  [field: string]: unknown;
}
export function logEvent(dataDir: string, type: string, fields?: Record<string, unknown>): void;
export function readEvents(dataDir: string, since?: number): JobEvent[];
