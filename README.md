# KeepOS

[![CI](https://github.com/edwardjones7/keepos/actions/workflows/ci.yml/badge.svg)](https://github.com/edwardjones7/keepos/actions/workflows/ci.yml)
![specialists](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fedwardjones7%2Fkeepos%2Fmain%2Fstats.json&style=flat-square&color=2f6fed&query=%24.specialists&label=specialists)
![MCP tool servers](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fedwardjones7%2Fkeepos%2Fmain%2Fstats.json&style=flat-square&color=2f6fed&query=%24.mcpServers&label=MCP%20tool%20servers)
![scheduled jobs](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fedwardjones7%2Fkeepos%2Fmain%2Fstats.json&style=flat-square&color=2f6fed&query=%24.jobs&label=scheduled%20jobs)
![tests](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fedwardjones7%2Fkeepos%2Fmain%2Fstats.json&style=flat-square&color=2f6fed&query=%24.tests&label=tests)
![lines of code](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fedwardjones7%2Fkeepos%2Fmain%2Fstats.json&style=flat-square&color=2f6fed&query=%24.linesOfCode&label=lines%20of%20code)

An always-on personal agent that lives in your notes.

KeepOS runs Claude Code headless inside an Obsidian vault on your own server. Its agent, **Rook**, reads your notes before it answers and writes to them before it finishes, so everything it knows is a markdown file you can open, read and fix. It messages you on a schedule, hands work to specialist agents that keep their own memory, drives a real browser, and hands that browser to you on your phone when a site wants a human. You reach it from an installable dashboard (and, optionally, Telegram).

This is the system I run every day, published from my private copy on each deploy with my personal data taken out. The badges are live: Rook counts itself every morning and publishes [`stats.json`](stats.json). How it works day to day is in [the write-up](https://elenos.ai/blog/rook-personal-ai-agent/).

<p align="center"><img src="docs/dashboard-home.png" alt="The KeepOS dashboard home: what needs you, what's next, open loops, habits and the agent team" width="900"></p>

## What it does

- **One conversation, everywhere.** The dashboard chat and Telegram are the same thread. Stop a reply, start a new chat, send a file or answer a "Send / Don't send" from either one, and the other shows it.
- **Memory you can read.** The vault is the source of truth. `IDENTITY.md`, `SOUL.md` and `USER.md` are injected fresh into every run; conversations are archived into daily notes; a wrap-up turn files what mattered before a session retires.
- **Proactive.** Jobs are markdown files with cron frontmatter (`jobs/*.md`): a morning brief, a daily note, vault maintenance, a heartbeat, weekly reviews. A job that has nothing worth saying returns `NOTHING_TO_SEND` and stays quiet.
- **Specialists.** A specialist is a note: `Agents/<Name>/<Name>.md` with a description, a model, a tool allowlist and an optional parent. Rook hands work to it with the Agent tool; each keeps its own `Memory.md`. Sandboxed ones (`vault: false`) see only the web and their own tools.
- **Tools as MCP servers.** Eleven small servers in `src/*-mcp.mjs`: mail over IMAP, calendar, a job pipeline, Canvas, a homework platform, a portfolio (read-only), content publishing, Reddit, lead research and Rook's own tools.
- **Nothing outward-facing goes out on its own.** Emails, posts, replies and job applications are filed as cards; they go out only after you tap Send on that exact card.
- **Live browser handoff.** When a site throws a captcha or a login, the agent sends you a link to its real tab. Tap the box, press Done, and it carries on.
- **It edits its own code.** From chat, Rook can change this codebase in a separate git worktree, typecheck it and ship it after a PIN; a deploy that doesn't start reverts itself.

## Screenshots

These are from this repo, run locally against a made-up vault.

| | |
| --- | --- |
| <img src="docs/dashboard-agents.png" alt="Agents page: Rook and its specialists as a tree"> | <img src="docs/dashboard-brain.png" alt="Brain page: the vault as a 3D brain-shaped graph"> |
| **Agents.** Rook and its specialists, each with its own personality and memory in the vault. | **Brain.** The vault as a living graph. Signals travel along links as notes are read and written. |
| <img src="docs/dashboard-jobs.png" alt="Jobs page: today's schedule, what reaches you, standing orders"> | <img src="docs/dashboard-habits.png" alt="Habits page: today's habits and streaks"> |
| **Jobs.** The rest of today's runs, what gets through to you and when, and standing orders it carries out without asking. | **Habits.** Daily and weekly habits, ticked in any words in chat, with one nudge a day only if something's still open. |

<p align="center"><img src="docs/phone-agents.png" alt="The agents page on a phone" width="280">&nbsp;&nbsp;&nbsp;<img src="docs/live-handoff.png" alt="The live handoff page on a phone: the agent's browser tab with a reCAPTCHA and a Done button" width="280"></p>

## How it works

```mermaid
flowchart LR
  you([Dashboard / Telegram]) -->|message| web[Server<br/>owner only]
  cron([jobs/*.md<br/>cron]) --> queue
  watch([Watchers<br/>mail · calendar · posts]) --> queue
  web --> queue[Run queue<br/>parallel lanes]
  queue --> wt[Vault worktree<br/>per lane]
  wt --> claude["claude -p<br/>stream-json"]
  claude <-->|read / write| vault[(Obsidian vault<br/>IDENTITY · SOUL · USER<br/>Agents/*)]
  claude -->|Agent tool| spec[Specialists<br/>own prompt + Memory.md]
  claude -->|MCP| tools[Tool servers<br/>mail · jobs · content · …]
  claude -->|MCP| browser[Live Chromium]
  browser -.->|captcha / login| you
  tools -.->|cards: Send / Don't send| you
  claude --> merge[merge + git push]
  claude -->|live status + reply| web
```

Every message and every scheduled job becomes one headless Claude Code run inside the vault. The run's tool calls stream back as live status lines ("reading Projects/Trip.md"), and whatever it wrote is committed and pushed when it ends.

**Concurrency.** Runs in different lanes (a conversation thread, a job) overlap up to `MAX_PARALLEL_RUNS`; each lane runs in order. Each lane gets its own git worktree of the vault, merged back when the run ends. A merge that clashes is parked on a `rook/parked/*` branch, never forced. Anything that shares one browser runs alone.

**Prompt caching.** The system prompt is kept byte-identical between runs so the prompt cache holds; anything that changes per run goes in the user turn.

**Rate limits.** It runs on a Claude subscription, so it detects subscription limits, logs usage, and retries jobs later instead of failing them.

## Safety

The agent runs with full access on its own box, and it reads email and the web, so prompt injection is treated as real:

- Only the owner can talk to it: a Telegram owner id, and a PIN-signed session for the dashboard.
- Everything that leaves the machine waits on a human tap: email, social posts, Reddit replies, job applications. Each tool checks the card was approved before it acts.
- Cold emails go only to addresses read off a real page or verified, never to guesses.
- Read-only where it can be: money, school and calendar integrations can't change anything.
- Public tool servers refuse private network addresses (SSRF guards) and strip local paths and tailnet hosts from anything they post.
- This repo is itself exported through an allowlist, a rewrite pass and a leak scan that blocks the publish if anything personal is left; the public tree must typecheck and pass the tests before it's proposed.

## Quick start

You need Node 22+, Git, and [Claude Code](https://docs.claude.com/en/docs/claude-code) signed in (`claude` on your PATH).

```bash
git clone https://github.com/edwardjones7/keepos && cd keepos
npm install
cp .env.example .env          # set VAULT_DIR; everything else is optional
cp -r example-vault ~/vault   # or point VAULT_DIR at your own Obsidian vault
(cd ~/vault && git init && git add -A && git commit -m "start")
npm start                     # dashboard on http://127.0.0.1:8787
```

Fill in `USER.md` in the vault first: Rook reads it on every run. Then try it from the terminal without the server:

```bash
npm run ask -- "What's in my vault about the example project?"
npm run job -- morning-brief
```

Each integration turns on when its settings are present in `.env` (mail, Canvas, SnapTrade, Reddit, Discord, voice). To run it 24/7, `deploy/rook.service` is a systemd unit and `deploy/ship.sh` restarts it only between replies and rolls back if the new code doesn't start.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | Entry: web server, optional Telegram bot, job scheduler, watchers |
| `src/claude.ts` | Spawns `claude -p`, parses stream-json, tool allowlist, permission mode |
| `src/context.ts` | Builds the system prompt, byte-stable for the prompt cache |
| `src/rook.ts` | Conversation sessions: resume, idle retirement, wrap-up turn |
| `src/queue.ts`, `src/vault.ts` | Run lanes, per-lane vault worktrees, merge and park |
| `src/jobs.ts`, `jobs/*.md` | Scheduled prompts. Add a job by adding a file |
| `src/*-mcp.mjs` | Tool servers for Claude, one per integration |
| `src/web.ts`, `src/dashboard/` | The dashboard API and the single-page app |
| `src/live.ts` | The browser and its live handoff page |
| `src/dev.ts` | Rook changing its own code in a worktree |
| `src/owner.mjs` | Your own facts the code needs (region, product, class year), read from `.env` |
| `example-vault/` | A starter vault with Rook and fourteen specialists |
| `brain-graph/` | The 3D brain graph as a standalone page for any Obsidian vault |
| `deploy/` | systemd unit, safe ship script, voice workers |

## Development

```bash
npm run typecheck
npm test
```

[`AGENTS.md`](AGENTS.md) is the guide for coding agents working in this repo; the `.claude/skills/` folder has the checklists for adding a job, adding a tool and testing a change.

## License

MIT. Built by [Edward Jones](https://github.com/edwardjones7).
