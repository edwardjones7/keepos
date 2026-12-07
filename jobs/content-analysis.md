---
schedule: 0 10 * * 6
enabled: true
agent: herald
model: haiku
---
Content analysis. Hand this whole job to the **herald** agent (Agent tool) with this instruction: "Run the Saturday runs, in this order. (1) Formats: brief the scout agent with the topics and accounts in Agents/Herald/Watchlist.md (plain handles and topic words only) and rewrite Agents/Herald/Playbook.md from what it finds, with today's date: formats that work for code art and for builders posting real work, never content to copy, no news. Keep the section from his own posts and update it. (2) the owner's taste: run `feedback` with days 90 and `film` list, and rewrite Agents/Herald/Taste.md: short rules in his words, each with the kills, drops or rewrites behind it and their dates, newest first. Keep a rule until a newer call contradicts it, never write one he gave no evidence for, and Herald's own kills (marked 'by Herald, not the owner') are not his taste. (3) What the posts say: your Saturday step 3. (4) Numbers: have the analyst agent do its weekly read, then send the owner its few lines and the one change for next week."

Then relay Herald's answer to the owner exactly as written, signature included. Don't add your own commentary.

If Herald's answer is NOTHING_TO_SEND, or the herald agent is unavailable, output exactly NOTHING_TO_SEND.
