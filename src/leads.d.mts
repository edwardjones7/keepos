// Types for src/leads.mjs (plain JS so bare `node` can run the MCP server that uses it).
import type { LeadsBoard, LeadRow } from "./web-types.ts";

export const STATUSES: LeadRow["status"][];
export function leadsBoard(dataDir: string): Promise<LeadsBoard>;
export function setStatus(dataDir: string, id: string, status: string, note?: string): Promise<LeadRow>;
export function apifyBudget(token?: string): Promise<{ used: number; cap: number; resets?: string } | undefined>;
