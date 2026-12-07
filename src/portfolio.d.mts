// Types for src/portfolio.mjs (plain JS so bare `node` can run the MCP server that uses it).
import type { PortfolioBoard } from "./web-types.ts";

export function portfolioBoard(dataDir: string): Promise<PortfolioBoard>;
export function liveMoves(symbols: string[]): Promise<Map<string, { price: number; dayPct: number | null; today: boolean }>>;
export function watchSnapshot(dataDir: string): Promise<{ dayPct: number | null; holdings: { symbol: string; weight: number; dayPct: number | null }[] }>;
export function recordDailyValue(dataDir: string): Promise<{ date: string; value: number }>;
