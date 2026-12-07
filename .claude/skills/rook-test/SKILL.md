---
name: rook-test
description: How to check a change to Rook actually works before calling it done (typecheck, a real headless turn with npm run ask, a job with npm run job, the dashboard in a browser) without colliding with the production bot. Use after changing anything in src/ or jobs/, or when asked to run, try or test Rook.
---

# Testing Rook locally

Production polls the Telegram token around the clock. **Never run `npm start` or `npm run dev` locally** while it's up: two pollers fight over the token and both break. Everything below exercises the same code paths without Telegram.

| Changed | Check |
|---|---|
| Any `.ts` | `npm run typecheck` (always, before saying done) |
| Prompting, context, claude.ts, tools | `npm run ask -- "a prompt that exercises it"` |
| A job | `npm run job -- <job-name>` |
| Dashboard (`src/dashboard/`, `src/web.ts`) | see below |

`ask` and `job` are real runs: they spend the owner's shared subscription usage, read and write the local vault (`VAULT_DIR`), and with `GIT_SYNC=true` they commit and push it. Keep test prompts few and cheap (`CHAT_MODEL=haiku npm run ask -- ...` is fine for plumbing checks), and set `GIT_SYNC=false` for experiments that could leave junk in the vault.

## Dashboard

The web server (`startWeb`, port `WEB_PORT`, default 8787) starts inside `src/index.ts` together with the bot, so it can't be started on its own safely. Options, best first:
1. **Look at the real thing with `npm run shots`** on the server. It signs its own short session (no PIN), opens every page headless at phone and desktop width, never clicks, and writes `data/shots/<page>-<phone|desktop>[-dark].png`. Pass page names to narrow it, `--dark` for dark mode too, `--phone` or `--desktop` for one size. The server's dashboard reads `index.html` from disk on every load, so after a deploy (pull only, no restart needed for HTML) this shows your change:
   ```
   ssh you@your-server 'cd ~/rook && npm run shots -- system --dark'
   scp 'you@your-server:~/rook/data/shots/*.png' <your scratch dir>/
   ```
   Then open the PNGs with the Read tool. To see an undeployed page, `scp` your `index.html` to the server and add `--html=<that file>`: the shots use your copy with live data. The sidebar stops short in tall shots: that's full-page capture of a fixed element, not a bug.
2. **Try it in a browser with `npm run preview`** (on the owner's machine or any device on the tailnet). It serves this checkout's `src/dashboard/` on http://localhost:8790 and passes every other request to the real server, so the data is live and so is anything you click. Changes to `index.html` show on reload; server-side changes (`src/*.ts`) only show once deployed.
3. Open the static page `src/dashboard/index.html` and stub the `/api/*` responses (the `webapp-testing` skill's Playwright pattern can intercept routes and take screenshots at phone and desktop width).
4. Ask the owner for the production dashboard URL on Tailscale and look at it with the browser tools. It's read-mostly, so don't click anything that triggers a run.

Then run the `deslop` skill over any user-facing change.

## Windows vs production

You're developing on Windows and production is Ubuntu. Use `path.join` and `path.posix` for vault-relative paths, never hardcoded separators, and don't assume `bash` or GNU tools in code that spawns processes.

## Reporting

Say exactly what you ran and what came back. If you skipped a check (for example no usage budget left, or it would hit a live mailbox), say that rather than implying it passed.
