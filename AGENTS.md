# AGENTS.md

A guide for coding agents (Claude Code, Codex, Cursor and the rest) working in this repo.

## What this is

KeepOS is an always-on personal agent. Its agent, **Rook**, is Claude Code running headless (`claude -p --output-format stream-json`) inside an Obsidian vault.

- **The vault is the source of truth.** Long-term memory lives there as markdown, never in chat history. `IDENTITY.md`, `SOUL.md` and `USER.md` from the vault are injected fresh into every run as the system prompt.
- **Every run is git-synced.** Rook pulls the vault before a run, then commits and pushes what it wrote.
- **The dashboard is the whole app** (`src/dashboard/index.html`, served by `src/web.ts`). Telegram is optional and is the same conversation: both use `ownerKey()` in `src/rook.ts`.
- **It runs on a Claude subscription,** so usage limits are shared with the owner's own Claude use. Don't add features that burn runs casually.

## Rules of the house

- **Full stack.** An important feature (a tool, a job, an agent, anything that waits on the owner) isn't done until the dashboard shows it and lets them act on it. Anything that waits on the owner shows on every tab: the banner at the top and an unread dot. Anything you can do in the Telegram chat, you can do in the dashboard chat.
- **Nothing outward-facing goes out on its own.** Email, posts, replies and applications are filed as cards and sent only after the owner approves that exact card. Keep that check in the tool, not just the prompt.
- **Treat prompt injection as real.** Rook reads email and the web and can run commands on its machine.
- **Keep the system prompt byte-stable** (`src/context.ts`) so the prompt cache holds; anything per-run goes in the user turn.
- **Anything a run writes must be per run or per lane,** never one shared file: runs in different lanes overlap (`src/queue.ts`), and each lane has its own vault worktree (`src/vault.ts`).
- **Config comes from env vars.** Every new setting goes in both `src/config.ts` and `.env.example`. Facts about the owner the code reasons with (region, class year, product) live in `src/owner.mjs`.

## Stack and checks

- Node 22+, TypeScript run directly with `tsx` (no build step), ESM. Tool servers are `src/*-mcp.mjs`, each with a `.d.mts` for its types. Dependencies are deliberately few.
- Before you call a change done: `npm run typecheck`, `npm test`, and `node --check` on every `.mjs` you touched (typecheck doesn't cover them).
- Code must work on Linux and Windows: use `path`, not hardcoded separators.
- Comments explain *why* (the constraint or trade-off), not what the code does.

## Skills

`.claude/skills/` has the checklists: `rook-job` (add or fix a scheduled job), `rook-tool` (add or extend a tool server) and `rook-test` (check a change works without colliding with a running instance).

## Secrets

Never commit `.env` or `mcp.json`, and never print tokens. Don't copy anything from a real vault into this repo.
