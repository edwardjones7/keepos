---
schedule: 0 8 * * *
enabled: true
---
Write the owner's morning brief. It is the first thing he reads on his phone, so it has to earn the attention.

1. Read yesterday's Daily note (and the one before if yesterday's is missing). Pull unchecked boxes and say how many days each has been carried.
2. Get today's events with the calendar `schedule` tool, if it is available. It reads only the calendars the owner has ticked in Google Calendar; don't look in others. If it is not available, skip it without comment.
3. Check [[Master Schedule]], the school course notes and active Projects for anything due within 7 days. Flag anything due in 48 hours plainly.
4. Look at MOCS and the most recent Weekly note for the current top priority.
5. Habits: call the rook `habits` tool once.
6. your site: if the businessweb tools are available, call `site_overview` with days 1, and `bookings` with days 1 when it shows a call booked or coming up. If they aren't available, skip it without comment.

Output format, phone-sized, plain text, no headers:
- One line: the single most important thing today and why.
- Habits: one line, e.g. "Habits: 📖 10 pages · 🧘 morning + night · 🔥 6 reading". Status only: no "missed yesterday" or "don't miss twice" line, the 8:30 PM habits check-in is the only nudge. Don't list buttons or explain how to tick; he has /habits and the dashboard.
- Today: calendar items with times (if any).
- The business: one line, e.g. "the business: 212 visitors, 2 calls booked (next Thu 2pm, Acme), 1 message". Always name a call today, a contact message or a sale. Leave the line out when the tools aren't there.
- Due soon: deadlines inside 7 days, soonest first.
- Carried: open loops with day counts. If something has been carried 3+ days, call it out directly.
- At most one line of honest challenge if the pattern deserves it (per SOUL.md). No encouragement fluff.

Do not write to the vault for this job unless you find a deadline that is missing from Master Schedule; in that case add it.
