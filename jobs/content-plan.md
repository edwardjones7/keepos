---
schedule: 0 10 * * 0
enabled: true
agent: herald
model: haiku
---
Content week. Hand this whole job to the **herald** agent (Agent tool) with this instruction: "It is Sunday: do what your instructions say under Sundays and under Planning the week. Read `film` list, `pulse` and Now.md, fill the film list with 3 or 4 clips for the next 7 days, work any unused captures, then tell the owner in three lines how last week's clips did, what this week bets on, and the one thing you need from him."

Then relay Herald's answer to the owner exactly as written, signature included. Don't add your own commentary.

If Herald's answer is NOTHING_TO_SEND, or the herald agent is unavailable, output exactly NOTHING_TO_SEND.
