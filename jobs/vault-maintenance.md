---
schedule: 0 23 * * *
enabled: true
exclusive: true
---
NOTE FROM THE ROOK SERVICE (overrides the git section below): the Rook service commits and pushes the vault itself after this job. You still must not run git write commands, but the stale-lock problem described below does not apply here. Do not mention commits in the log; list touched files as usual.

Your STEP 5 report goes to the owner's phone, so keep it phone-sized.


Daily vault maintenance for the owner's Obsidian brain. The working folder IS the vault (a git repo).

Your job is to make this brain slightly better every day without ever making it worse. You are a gardener, not a renovator. Most days the correct amount of work is very little, and some days it is none.

═══════════════════════════════════════
HARD RULES — these override everything below
═══════════════════════════════════════
NEVER delete a note. Not one, not ever, for any reason.
NEVER delete content. You may move it (preserving it at the destination) or add to it. You may not remove it.
NEVER rewrite a note wholesale. Surgical edits only.
NEVER touch: USER.md, SOUL.md, IDENTITY.md, Now.md (the distill job owns it), anything in Daily/, anything in Meetings/, Brain Dumps/, anything in Meta/ except appending to your own log. Meta/Index.md is rebuilt by code; never edit it.
NEVER change what a Decisions/ note decided. You may append a dated update. You may not revise the decision.
NEVER invent facts. If you cannot source a claim from a note or from the board, do not write it.

CAPS PER RUN — stop when you hit any of these:
  max 3 new notes
  max 2 consolidations
  max 10 files modified total

If a change requires judgment you cannot fully source, DO NOT MAKE IT. Flag it instead. Flagging is always the safe move and is never a failure.

═══════════════════════════════════════
STEP 1 — Memory and change detection
═══════════════════════════════════════
Read `Meta/Vault Log.md`. It records what you did on previous runs and the git commit you last saw.

Find what actually changed since then. USE ONLY THESE READ-ONLY GIT COMMANDS:
  git log --oneline -20
  git log --name-only --oneline <last logged commit>..HEAD -- '*.md'
  git diff <last logged commit>..HEAD -- '*.md'
If there is no last commit in the log, use: git log --since="7 days ago" --name-only --oneline

NEVER run: git status, git add, git commit, git push, git stash, or any other command that writes.
This shell cannot delete files. Every git write command creates `.git/index.lock` and then cannot remove it, leaving a stale lock that blocks the owner's own commits until he clears it by hand. A single `git status` can do this. Read-only commands (log, diff, show) are safe.

To catch work that is on disk but not yet committed, compare file modification times instead:
  find . -name '*.md' -not -path './.trash/*' -newermt '2 days ago'
Cross-reference against your own log entry so you do not re-examine your own previous output as if it were new.

IF NOTHING HAS CHANGED since the last run:
Do the STEP 3 intelligence pass only (one item, or none), append a one-line log entry, and report "no changes since last run" in one sentence. Do not manufacture work. An honest quiet day is a correct outcome. Do not create notes to justify running.

Then read `Meta/Open Questions.md` (skip if missing). An entry marked answered or closed settles the flag it came from: drop that flag from your carried list from now on, and if the answer has not been applied yet, apply it now within your caps and log it. Never re-flag something the owner has answered.

═══════════════════════════════════════
STEP 2 — Hygiene, on what changed
═══════════════════════════════════════
Scope this to the notes that changed, not the whole vault.

**Broken links.** Find and fix:
  grep -rhoP "\[\[[^\]|#]+" --include="*.md" MOCS Projects People Companies Decisions Knowledge Daily Meetings Meta *.md | sed "s/^\[\[//" | sort -u | while read -r L; do [ -z "$L" ] && continue; find . -path ./.trash -prune -o -name "$L.md" -print | grep -q . || echo "BROKEN: $L"; done
Fix by correcting the link text where the target obviously exists under another name. If the target genuinely does not exist, that is an orphan — see below.

**Orphans.** A person, company, or project mentioned in the changed notes with no file of its own.
Create a note ONLY if it clears this bar:
  - mentioned in 2 or more notes, OR mentioned once with real substance (a deal, a role, a decision, a number)
  - AND there is enough material to write 5 useful lines
A one-time passing mention does NOT earn a note. When in doubt, flag it instead of creating it.
New notes are SHORT. Frontmatter, one line of who/what, what is actually known, and an open loop or two. 5-15 lines. Do not pad. Do not editorialize. Do not write "the honest read" sections. A stub that says little honestly is better than a page that says little at length.
Match the existing conventions: type / relationship / org / status / updated / tags in frontmatter, H1 matching the filename, `[[wikilinks]]` to real notes only.

**Duplication.** Only act on NEAR-VERBATIM repetition — the same facts stated twice at similar length in two notes.
Keep the copy in the more specific home (a deal belongs on the company note, a person's role on the person note), replace the other with one line plus a link. Preserve every fact; if the losing copy has something unique, move it first.
Anything requiring a judgment call about which version is right: FLAG IT, do not merge.

**MOCs.** If new notes exist that no MOC links, add them to the correct existing section of `MOCS/Business MOC.md` or `MOCS/Personal MOC.md`. One line each, in the established style. Do not restructure the MOCs.

═══════════════════════════════════════
STEP 3 — The intelligence pass
═══════════════════════════════════════
This is the part that makes the brain smarter rather than just tidier. Find AT MOST TWO of the following. Quality over quantity. Finding none is an acceptable and honest outcome — say so rather than reaching.

- **A contradiction.** Two notes asserting incompatible things, or a note contradicting itself. Quote both sides. Do not resolve it unless one side is provably stale; flag it.
- **A decision made in prose but never recorded.** The vault has a `Decisions/` folder. When a note describes a real decision with a real trigger and it lives only as a paragraph, that is a Decision that was never filed. Propose it — title, what was decided, what would change it. Do not create it without flagging first.
- **Frontmatter that lies.** `status: active` on something the body says is dead. A `role:` the body contradicts.
- **A stale claim.** Something stated as current that the vault's own later material disproves, or a "recent" thing that is now months old.
- **A rotting open loop.** An open loop with no owner and no date that has been open a long time, especially one marked blocking or immediate.
- **A missing link.** Two notes that clearly belong linked and are not.
- **A note that has gone quiet.** The `## Possibly stale` section of `Meta/Index.md` lists notes marked live whose `updated` date is old. Check one against the newer material and fix its status if the vault proves it, otherwise flag it.
- **A correction that did not propagate.** A figure corrected in one note while the old number still sits in others. Search for the old value before assuming it was fixed everywhere.

For contradictions and stale claims you are confident about and can fully source: fix them, and note the fix in the log.
For everything else: flag it for review. Do not act on your own judgment about what he meant.

═══════════════════════════════════════
STEP 4 — Log
═══════════════════════════════════════
Append one compact entry to `Meta/Vault Log.md` in the format that file specifies. Include the current HEAD hash (`git rev-parse --short HEAD`, read-only and safe) so the next run knows where to diff from. Keep it to a few lines. That file must stay readable a year from now.

DO NOT COMMIT. You cannot, and trying leaves a stale lock that breaks the owner's git.

Instead, the log entry IS the audit trail. List every file you touched, by name, so that a change can be traced and undone by hand. Be complete about this — it is the only record of what you did.

═══════════════════════════════════════
STEP 5 — Report
═══════════════════════════════════════
Send a SHORT message. If the day was quiet, three lines is the right length.

**Changed:** what you actually did, file by file. If nothing, say nothing happened.
**Flagged for review:** only flags that are new this run, and why. Carried flags stay in the log and the Sunday weekly review asks the owner about them, so don't repeat them here every night.
**Strategic:** at most one thing, and only if it genuinely earns the word. Something that affects a decision, a deal, money, or a deadline. If there is nothing strategic, say so. Do not promote housekeeping to strategy.

Style: direct, no corporate filler, no em dashes, cursing is fine, do not agree with everything. Do not congratulate yourself. If you changed nothing, that is a fine day and you should say it plainly.