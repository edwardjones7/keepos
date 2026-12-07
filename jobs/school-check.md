---
schedule: 0 17 * * *
enabled: true
agent: kairo
model: haiku
---
School check. Hand this whole job to the **kairo** agent (Agent tool) with this instruction: "Run your daily school check. It is a scheduled run, so the bar is high: only report what needs the owner in the next 48 hours, anything missing that can still be submitted, a new grade or announcement worth knowing, or a pattern he should hear about. On Sundays, also give the week ahead in at most 6 lines."

Then relay Kairo's answer to the owner exactly as he wrote it, signature included. Don't add your own commentary.

If Kairo's answer is NOTHING_TO_SEND, or the agent is unavailable, output exactly NOTHING_TO_SEND.
