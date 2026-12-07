---
schedule: 30 6 * * *
enabled: true
check: node "$ROOK_ROOT/src/apps.mjs" check
---
App sync. Keep the notes on the owner's tracked apps (Projects/ notes with a repo: line) true to what's on GitHub. The check above means you only run on days at least one of them moved.

1. Call `app_state` with no app. Work only on the apps marked BEHIND. An app GitHub can't be read for: leave its note alone and remember it for the message.
2. For each one that's behind, call `app_state` with its name and update its note exactly as the filing steps in that answer say: rewrite `## Current state`, adjust `stage` and `summary` if they changed, set `synced` to the last push time, bump `updated`. Read the note's other sections and Now.md first so the state agrees with what the owner has said about the product. Never touch the other sections.
3. Then decide whether anything is worth telling the owner. Only these count:
   - an app changed stage (for example building to beta, or live);
   - one concrete recommendation per app that the new work makes timely and that he likely hasn't thought of (a gap the commits keep circling, a launch blocker, a cheap win next to what he just built). Product judgement, grounded in the repo, never a generic tip;
   - an app GitHub can't be read for (say why in one line: usually a private repo with no GITHUB_TOKEN on the server).
   If there's something, send at most 5 short lines, one per app, naming it. Otherwise output exactly NOTHING_TO_SEND.

When you send a recommendation, also add it to that note's **Next.** part as "Rook suggested (YYYY-MM-DD): …", and never send one that's already there.
