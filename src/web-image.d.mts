// Types for src/web-image.mjs (plain JS so bare `node` can run the content MCP server that uses it).
export const IMAGE_TYPES: Record<string, "jpg" | "png" | "webp">;
export function isPrivateIp(ip: string): boolean;
export function publicUrl(raw: string): Promise<URL>;
export function pageImage(html: string, base: URL | string): string | undefined;
export function fetchImage(url: string): Promise<{ bytes: Buffer; ext: "jpg" | "png" | "webp"; source: string }>;
