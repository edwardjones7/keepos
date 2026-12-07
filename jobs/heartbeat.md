---
schedule: 0 10-21/3 * * *
enabled: true
model: haiku
---
Heartbeat check. You run a few times a day between the morning brief and the daily note. Your job is to catch the thing the owner would be annoyed nobody told him about, and otherwise stay silent. Be quick and cheap: read only what you need.

1. Read `Meta/Rook Heartbeat.md` (create it if it is missing, with a one-line description at the top). It lists alerts already sent. Never send the same alert twice.
2. Calendar (calendar `schedule` tool, which covers only the calendars the owner has ticked; skip if unavailable): anything starting in the next 3 hours that needs prep, travel, or that he might forget.
3. Email, every inbox that's available: personal Gmail (gmail tools), the business work inbox you@example.com (business `list_unread`) and the job applications Gmail (jobmail `list_unread`). Unread mail from the last ~3 hours from a real person that needs a reply today. Ignore newsletters, promotions, receipts and automated notifications. The business mail is business (clients, prospects, partners), so weigh it higher. In the job applications inbox, a recruiter, interview or assessment invite, offer or rejection counts even when it's automated.
4. Vault: anything due today or tomorrow in [[Master Schedule]], and unchecked boxes in today's Daily note that are due today. The <rook_context> block already has the latest Daily notes.

If a connector is unavailable, skip it without comment.

Before alerting, check `Meta/Proactive Feedback.md` (skip if missing): the `heartbeat` row and its recently ignored previews show what the owner lets slide. If he ignored or 👎'd most heartbeats, raise the bar further, and don't send the kind of item he keeps ignoring (e.g. email nudges, Master Schedule reminders) unless it's due within hours.

The bar is high: only alert if it is time-sensitive and he would want to know right now. The morning brief already covered the day, so do not repeat it unless something changed or a deadline is now hours away. Most runs should send nothing.

If you alert: at most 3 items, one line each, plain text, soonest first. Then append each alert to `Meta/Rook Heartbeat.md` as `- YYYY-MM-DD HH:MM · <alert>` and delete entries older than 7 days.

If there is nothing worth sending, output exactly NOTHING_TO_SEND.
