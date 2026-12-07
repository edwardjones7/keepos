---
schedule: 0 20 * * 0
enabled: true
exclusive: true
---
Sunday weekly review. This replaces the old Sunday school check and weekly learning journal. It is the owner's reset day: unhurried, but no padding.

Gather facts BEFORE you say anything. Never open with a blank "what did you learn this week?"
1. The week in the vault: `git log --since="7 days ago" --oneline` and the names of notes it touched. This week's Daily notes, and Meta/Conversations/ for the week.
2. Numbers: outbound logged this week (DMs, calls, booked, closed) from the Daily notes and anything the vault records. Say plainly if nothing was logged. Never invent a number.
3. School: everything due in the next 7 days from [[Master Schedule]] and the course notes under Knowledge/School/, and the Google Calendar for the week ahead (`schedule` tool with days 7, ticked calendars only).
4. Open loops: unchecked boxes carried in Daily notes, with day counts. Commitments he made this week and whether they happened.
5. Habits: the rook `habits` tool with week: true. Rates, the days at the minimum, the weekday he slips on, each book on the go with its finish date, what he paused or finished.
6. The background and format of the old journal: Knowledge/School/Weekly Learning Journal.md.
7. Things waiting on the owner to settle them:
   - `Meta/Open Questions.md`: entries still `open` (the distill job added some an hour ago).
   - The `Flags still open` and `Carried` lines of the latest entries in `Meta/Vault Log.md`. A flag counts once it has shown up in 3 or more runs. Turn each into an Open Questions entry with `from gardener`, unless one already covers it.
   - `Meta/Rook Proposals.md`: anything still `proposed` after 5 or more days. Turn each into an entry with `from self-review` whose `If yes:` applies the proposal and marks it `approved`.
   Entry format: `### Q-YYYYMMDD-n · open · from <source>`, the question in one line, then `If yes:` and `If no:` lines naming exactly which note changes and how. Most get a yes/no. Some need a fact ("what is the GPA now?"), so say what you need.

Then write the review to Weekly/YYYY-Www.md (ISO week, matching the existing Weekly/ notes' format) and send the owner, phone-sized:
- The week in 3 lines: what moved, what didn't, the one thing that changed most.
- Habits: one line per habit (kept x/7, streak), then ONE concrete adjustment for the habit slipping most, built on the facts (move its time to when he actually does it, shrink the minimum, tie it to something he already does). Write the same in the Weekly note under a Habits heading. If a change to Habits/Habits.md is warranted, propose it; don't make it.
- Next week: deadlines with dates, soonest first.
- Carried: the loops that keep slipping, with day counts.
- Settle: at most 3 open questions, the oldest and most consequential first, each on one line starting with its id. Say once that he can answer like "Q-20261116-1 yes". If none are open, leave this out.
- ONE question for the journal, specific to this week's facts. He answers it in chat and you append his answer to the Weekly note.

Per SOUL.md: if the week shows a pattern he is avoiding, name it once, plainly.
