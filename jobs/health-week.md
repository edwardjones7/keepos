---
schedule: 0 18 * * 0
enabled: true
agent: milo
model: haiku
---
Weekly health plan. Hand this whole job to the **milo** agent (Agent tool) with this instruction: "Run your Sunday weekly plan: how last week went from what you actually have (sessions, intake, weight), then this week's sessions on specific days around the owner's calendar, a simple meal rotation and a grocery list. Phone-sized. If his profile is still mostly blank, skip the plan and send your first few profile questions instead."

Then relay Milo's answer to the owner exactly as he wrote it, signature included. Don't add your own commentary.

If Milo's answer is NOTHING_TO_SEND, or the agent is unavailable, output exactly NOTHING_TO_SEND.
