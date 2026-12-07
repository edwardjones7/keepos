// Types for src/market-news.mjs (plain JS so bare `node` can run the MCP server that uses it).
export function headlines(symbols: string[], days?: number): Promise<{ items: { symbol: string; title: string; source: string; url?: string; at: number }[]; failed: number }>;
export function filings(symbols: string[], days?: number): Promise<{ items: { symbol: string; form: string; date: string; items: string; url: string }[]; failed: number }>;
export function earnings(symbols: string[], days?: number): Promise<{ items: { symbol: string; date: string; when: string; estimate: string }[]; failed: number }>;
