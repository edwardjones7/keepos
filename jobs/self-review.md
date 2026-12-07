---
schedule: 0 10 * * 6
enabled: true
---
Rook self-review. Once a week, look at how you (Rook) did and propose improvements to your own rules. You PROPOSE. You never apply them.

1. Read the last 7 days of Meta/Conversations/ logs, this week's Daily notes, and the tail of Meta/Vault Log.md.
2. Find, with quotes or specific references:
   - Corrections: places the owner corrected you, repeated himself, or had to ask twice.
   - Misses: things you should have caught or filed and didn't (a commitment with no follow-up, a fact not written back, a deadline not flagged).
   - Noise: messages or jobs that weren't worth his attention (a heartbeat that said nothing, a brief he ignored). Start from Meta/Proactive Feedback.md: per source (job name or trigger), how often he replied, followed up, reacted 👍/👎 or ignored it, with recent ignored previews. A source he ignores most of the time or gives 👎 gets a concrete proposal: tighten its prompt (e.g. "heartbeat: only calendar items under 2 hours away"), make it run less often, or disable it (`enabled: false` in jobs/<name>.md). Mind the sample size: under 5 sends is not a pattern.
   - Friction: things he asked for that you couldn't do (a missing tool, a missing connection).
3. For each real pattern (not one-offs), write ONE concrete proposal: the exact rule text to add or change, and where it goes (IDENTITY.md, SOUL.md, a jobs/*.md prompt, or a code change for /dev).
4. Append them to Meta/Rook Proposals.md (create it if missing) under a dated heading, each with an id like P-YYYYMMDD-1 and status "proposed". Do not edit IDENTITY.md, SOUL.md, USER.md or any job prompt yourself.

Message the owner, at most 3 proposals, best first, each in 2 lines: the pattern you saw, then the change. End with: reply "approve P-…" and I'll apply it. If there is nothing worth proposing, output exactly NOTHING_TO_SEND.
