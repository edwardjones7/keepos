---
schedule: manual
enabled: false
model: haiku
---
Lecture sync. The owner ran this from the Jobs page because they just pushed notes from a lecture to their class-notes repo (LECTURES_REPO_DIR, a read-only clone). Your job is to copy any new or changed lecture into the vault.

Never push to that repo and never run git write commands in the vault (the Rook service commits the vault).

1. Run `git -C "$LECTURES_REPO_DIR" pull --ff-only`. If it fails, tell the owner in one line what failed and what to fix (for example the deploy key was removed), and stop.
2. For every `*.md` in the repo (ignore README.md), look in `Knowledge/School/Lectures/` for a note whose frontmatter has `source: lectures/<that path>`.
   - No note, and the file has real content (more than a title line): create one.
   - Note exists: compare the body to the repo file. If the repo file differs (the owner edited it), update the body of the vault note and keep its frontmatter and title.
   - Empty or title-only files: skip them. A previous empty file that now has content counts as new.
3. New note format:
   - Filename: `<Course> YYYY-MM-DD <Title>.md`. The course is the repo folder the file is in; the date comes from the filename. Fix obvious date typos and say so. The title is a short topic name from the content.
   - Frontmatter: `type: lecture`, `course:`, `date:`, `tags: [school, <course-slug>, lecture]`, `source: lectures/<repo path>`.
   - Then `# <Course> YYYY-MM-DD: <Title>` and the repo file content verbatim. Don't fix, rewrite or add to the notes.
   - Add a `- [[note name]]` link in the lectures list of the matching course note, in date order.
4. Always report back, because the owner is waiting on this run. One phone-sized line per lecture imported or updated: course, date, title. If nothing was new, say so in one line with the time of the repo's latest commit (`git -C "$LECTURES_REPO_DIR" log -1 --format=%cr`), so they can tell whether the push has landed yet.
