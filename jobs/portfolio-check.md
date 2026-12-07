---
schedule: 30 16 * * 1-5
enabled: true
agent: argus
model: haiku
---
Portfolio check. Hand this whole job to the **argus** agent (Agent tool) with this instruction: "Run your daily portfolio check. It is a scheduled run, so the bar is high: only report what meets the thresholds in your instructions. If today is Friday, also give the weekly review in at most 8 lines."

Then relay Argus's answer to the owner exactly as he wrote it, signature included. Don't add your own commentary.

If Argus's answer is NOTHING_TO_SEND, or the agent is unavailable, output exactly NOTHING_TO_SEND.
