---
name: rook-job
description: Add, change or debug one of Rook's scheduled proactive jobs (jobs/*.md, cron frontmatter, NOTHING_TO_SEND, model choice). Use when the owner wants Rook to do something on a schedule ("every morning", "remind me weekly", "check X daily") or a job misfires, runs at the wrong time, or spams.
---

# Rook jobs

A job is one markdown file in `jobs/`. The filename (minus `.md`) is the job name used by `/run <name>`, `npm run job -- <name>` and the usage log. No code change is needed to add one; `src/jobs.ts` picks up every file at startup.

## Format

```markdown
---
schedule: 0 17 * * *
enabled: true
model: haiku
---
The prompt Rook gets, written as an instruction to Rook.
```

- `schedule`: node-cron syntax, evaluated in `TZ` (America/New_York). Invalid expressions are logged and skipped, not fatal, so check the log line `scheduled <name> @ ...`.
- `enabled: false` keeps the file but doesn't schedule it.
- `schedule: manual` makes an on-demand job: never on a timer, only when the owner taps Run now on the Jobs page or sends `/run <name>`. Use it for things he triggers himself (lecture-sync after a class). Such a run should always report back, even when there's nothing new, since he's waiting on it.
- `model`: `haiku` for routine checks, `sonnet` for writing and judgement, `opus` only when it's clearly worth it. Omit to use `JOB_MODEL`. Every run spends the owner's shared subscription limit, so pick the cheapest model that does the job well and the lowest frequency that's still useful.

## Writing the prompt

- **Silence is the default.** If there's nothing worth the owner's attention, the prompt must tell Rook to output exactly `NOTHING_TO_SEND`; the runner suppresses that (see `runJob` in `src/jobs.ts`). A job that messages every time with "nothing new" teaches the owner to ignore Rook.
- State the bar for sending in concrete terms (what counts as worth a message), how long the message may be, and where anything durable gets written in the vault.
- Rook already gets IDENTITY/SOUL/USER and recent daily notes in its system prompt. Don't restate them; reference vault notes by `[[name]]` instead.
- To hand work to a specialist, say "hand this to the **<name>** agent (Agent tool)" and relay rules. Copy `jobs/school-check.md`. Also set `agent: <name>` in the frontmatter, so the message shows in that agent's dashboard chat instead of Rook's.
- Jobs run serialized through `src/queue.ts` with chat turns, so a long job delays the owner's replies. Keep them tight.

## Test before committing

```bash
npm run job -- <name>     # runs once against the local vault, prints the result
```

This uses real runs and real tools (email, calendar). It doesn't send to Telegram. Check that the output is what the owner should actually read, including the `NOTHING_TO_SEND` case.

## Shipping

Commit the job file by name. Production picks it up only after a deploy and restart (`npm run deploy`). Rook can also change jobs itself (deleting via `deleteJob` in `src/jobs.ts`, writing them through `/dev`), and those commits land on `main`, so pull before you start.
