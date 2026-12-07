---
schedule: 30 8 * * *
enabled: true
agent: herald
model: haiku
---
Content morning. Hand this whole job to the **herald** agent (Agent tool) with this instruction: "Run your morning, as your instructions say under 'Every morning': the film list first (a clip due today, one past its day, or fewer than 2 open), verdicts that are due, prune idea cards with no capture, check what shipped (`builds` and yesterday's Daily note), work any unused captures, and read the accounts (`accounts`, then open the X profile screenshot and the IG grid with Read). No AI news and no Scout today. Only message the owner for a clip due, an ask, something waiting on him, or something off on a profile; otherwise answer NOTHING_TO_SEND."

Then relay Herald's answer to the owner exactly as written, signature included. Don't add your own commentary.

If Herald's answer is NOTHING_TO_SEND, or the herald agent is unavailable, output exactly NOTHING_TO_SEND.
