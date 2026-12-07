---
schedule: 0 21 * * *
enabled: true
---
Write today's Daily note following "The daily note rule" in IDENTITY.md exactly: Daily/YYYY-MM-DD.md for today's date, four parts (the number, what got done, what it means, what's next), never invent a number, dead days get three lines.

Add one line to "what got done" for habits, from the rook `habits` tool: what was kept today, at the minimum or missed, and the page of each book in progress. Never mark a habit done the log doesn't show.

Sources: today's vault changes (git log --since=midnight --name-only, git diff), today's conversations as reflected in the vault, your CRM only if a connector for them is available (if not, say the number is unavailable, do not guess), yesterday's Daily note for carried items.

RECONCILE BEFORE WRITING "What's next": read today's Meta/Conversations/YYYY-MM-DD.md and search it for each carried item. If the owner said it was done, sent, decided or dropped, mark it [x] or drop it from the carry list instead of carrying it. Also call mcp__jobmail__list_unread (days=2) and record application confirmations, interview invites, assessments and rejections in Projects/Job Hunt.md and the Daily note. Update Meta/Rook Tools.md if a tool was added or changed today. Carry counts only increase for items with no evidence of completion.

If today's note already exists, do not overwrite anything a human wrote. Add or complete only the missing parts.

Then send the owner a 2-4 line summary: the number, the one finding that matters, and tomorrow's first move.
