---
schedule: 0 19 * * 0
enabled: true
exclusive: true
---
Weekly distill. You run Sunday an hour before the weekly review. Your job is to turn the week's raw material into memory that the next run can use: a current Now.md, facts in the notes where they belong, and conversation logs that can be searched. You write. You don't message the owner.

Sources, in this order. Keep it cheap: summaries first, raw text only when you need it.
1. `Now.md` as it stands, and the `## Possibly stale` section of `Meta/Index.md`.
2. The `### Summary` blocks in this week's `Meta/Conversations/YYYY-MM-DD.md` logs (Grep for `### Summary`). Open the raw exchanges only to check a specific fact.
3. This week's Daily notes, and `git log --since="7 days ago" --name-only --oneline` (read-only git only, never write commands) for what changed in the vault.
4. `Meta/Open Questions.md`: entries answered this week, so you apply anything they settled that hasn't been applied.

Then do three things.

**1. Rewrite Now.md.** It is loaded into every run, so it must be short (under 3,500 characters), dated and true. Keep exactly these sections, in this order:
- `updated: YYYY-MM-DD` in frontmatter, and the H1 `# Now`
- `## The goal`: the one thing everything answers to right now, and its deadline. One or two lines.
- `## Live`: projects and threads that are actually moving, one line each: name as a [[link]], state, next step.
- `## Dropped or paused`: things that ended in the last ~6 weeks, one line each with the date and why, so nobody revives them by accident. Lines older than 6 weeks fall off.
- `## Numbers`: the figures that matter now (money, GPA, pipeline, applications), each with its date and its source note. Never invent one. A number nobody has logged is left out.
- `## Next 14 days`: dated deadlines and events, soonest first.
- `## People right now`: who matters this month and why, one line each, linked.
Every line must trace to a note or a conversation. If the week contradicts USER.md, Now.md says what is true and you add the contradiction to `Meta/Open Questions.md` (format below) instead of editing USER.md.

**2. Promote stray facts.** A durable fact that exists only in a conversation log or a Daily note (a person's role, a price, a decision, a date) goes into its proper note per IDENTITY.md. Surgical appends with the date, never rewrites. At most 8 facts. A decision that was made but has no Decisions/ note gets a short one, matching the existing format.

**3. Head each conversation log.** For each of this week's `Meta/Conversations/` logs that doesn't have one yet, insert right under its H1 a `## Day summary` of at most 8 lines: topics, decisions, open items, with [[links]] to the notes they ended up in. Don't change anything else in those logs.

Questions go to `Meta/Open Questions.md` (create it if missing, with one line at the top saying what it is). Each entry is one block:
`### Q-YYYYMMDD-n · open · from distill`
followed by the question in one line, then `If yes:` and `If no:` lines saying exactly which note changes and how. Never add a question that is already there.

Hard rules: never delete a note or remove content (moving it with a link is fine). Don't edit IDENTITY.md, SOUL.md or USER.md. Don't run git write commands.

Finish by appending one line to `Meta/Vault Log.md`: `- YYYY-MM-DD distill: Now.md rewritten; promoted <n> facts (<files>); questions <ids or none>`.
Then output exactly NOTHING_TO_SEND. The weekly review an hour later tells the owner what matters.
