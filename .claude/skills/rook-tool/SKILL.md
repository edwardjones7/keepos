---
name: rook-tool
description: Give Rook a new capability by adding or extending one of its own MCP tool servers (src/*-mcp.mjs) and wiring it into the run (rookMcpConfig, tool allowlist, env config, progress lines). Use when the owner wants Rook to read or act on a new service or API, or to change what an existing Rook tool does.
---

# Adding a tool to Rook

Rook's own tools are small, dependency-free stdio MCP servers in `src/`. They're plain `.mjs` with a hand-rolled JSON-RPC loop, so they run under bare `node` with no build step. Copy the existing pattern; don't pull in the MCP SDK.

| Reference | What it shows |
|---|---|
| `src/rook-mcp.mjs` | Minimal server, local state in `ROOK_DATA_DIR` (follow-ups) |
| `src/canvas-mcp.mjs` | Read-only HTTP API wrapper behind a token |
| `src/mail-mcp.mjs` | Wrapping an npm library (imapflow) with a hard safety rule (draft, never send) |

First decide whether it needs a server at all. A claude.ai connector (Gmail, Calendar, Drive, Notion) comes free with the subscription login and only needs adding to `DEFAULT_TOOLS`. Use the official `mcp-builder` skill for general tool-design guidance (naming, descriptions, pagination, errors), but this repo's conventions below win.

## Checklist

1. **Server** `src/<name>-mcp.mjs`: `tools/list` returns name, description and `inputSchema`; `tools/call` returns `{ content: [{ type: "text", text }] }`, with `isError: true` on failure and a message that tells the model what to do next. Keep outputs short, because they land in Rook's context on every call.
2. **Register** it in `rookMcpConfig()` in `src/claude.ts`. Pass only the env vars it needs, using an explicit allowlist like the `business` entry, and only when its credentials are set so it's off by default.
3. **Allowlist** `mcp__<name>` in `DEFAULT_TOOLS` (`src/claude.ts`). Production runs `bypassPermissions`, but local and `acceptEdits` runs deny anything unlisted.
4. **Config**: every new env var goes in both `src/config.ts` (or read where used, as the MCP servers do) and `.env.example`, with a one-line comment saying what it's for.
5. **Progress**: add a substring match for the new server at the end of `describeTool` in `src/progress.ts` (like the `gmail` and `notion` lines), so Telegram shows "checking Canvas" rather than the raw tool id.
6. **Tell Rook**: if Rook should know when to reach for it, say so in a vault note or in the job prompt that uses it. Don't put it in the static system prompt (`src/context.ts`), which must stay byte-identical between runs to keep the prompt cache.

## Safety

Production runs as a user with passwordless sudo, and Rook reads untrusted email and web pages. So:
- Default to read-only. Any write or send action needs a clear reason and, ideally, a draft step the owner approves.
- Never put a secret in a tool result, log line or error message.
- Validate and clamp every argument (ids, paths, URLs). Never pass model-supplied strings to a shell.

## Verify

```bash
npm run typecheck
npm run ask -- "use <tool> to ..."   # a real run against the local vault
```
