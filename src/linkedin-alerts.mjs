// LinkedIn job openings, from the job alert emails LinkedIn sends the owner. LinkedIn refuses automated
// reads of its job search (it answers 429 to an honest user agent), and pretending to be a browser
// is off the table, so the openings come the way LinkedIn itself hands them out: by email, to the
// job Gmail (directly or forwarded). The service reads the inbox (src/outreach-watch.ts) and keeps
// the jobs in data/jobs/linkedin-alerts.json; Hunter's scan picks them up from there (src/jobs-mcp.mjs).
// Plain JS, so the jobs tool server under bare `node` can share it.
import fs from "node:fs/promises";
import path from "node:path";

const DAY = 86_400_000;
const FILE = "linkedin-alerts.json";
// Kept this long after the email came: past it the opening is stale and the scan's window is shorter anyway.
const KEEP_DAYS = 21;

/** Who sends them: job alerts, and LinkedIn's "jobs you may be interested in". A forward quotes the address too. */
export const ALERT_SENDERS = ["jobalerts-noreply@linkedin.com", "jobs-noreply@linkedin.com"];

const JOB_URL = /https?:\/\/(?:[\w-]+\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/(?:[\w%-]*?-)?(\d{6,})/i;
// Lines in a job's block that aren't its title, company or place.
const NOISE = /^(-{3,}|_{3,}|={3,}|view job:?|apply now|easy apply|actively recruiting|promoted|be an early applicant|apply with resume.*|\d+ (school )?(alumni|connections?|applicants?).*|.*\bconnections?\b.*|.*\balumni\b.*|your job alert.*|.*new jobs? (match|for you).*|jobs? you may be interested in.*|see all jobs.*|.*\bresponds? (fast|within).*|this company is actively hiring|top applicant|.*\$\s?\d.*|\d+ (days?|hours?|weeks?) ago|new|.*\b(fwd|forwarded message)\b.*|(from|to|date|subject|sent):.*)$/i;

/**
 * The jobs in one alert email's text: each "View job: <url>" (or a bare job link) closes a block
 * whose first lines are the title, the company and the place. Pure, for tests.
 */
export function jobsFromAlert(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n").map((l) => l.replace(/^[>\s]+/, "").replace(/\s+/g, " ").trim());
  const jobs = new Map();
  let block = [];
  for (const line of lines) {
    const m = JOB_URL.exec(line);
    if (!m) {
      if (/^(-{3,}|_{3,}|={3,})$/.test(line)) block = [];
      else if (line && !NOISE.test(line) && !/^https?:\/\//i.test(line) && !/^<https?:/i.test(line)) block.push(line);
      continue;
    }
    // A link in the middle of a sentence, or the same job twice: only the first, with its own block.
    const [title, company, place] = block;
    block = [];
    if (!title || !company || jobs.has(m[1])) continue;
    jobs.set(m[1], {
      id: m[1],
      title: title.slice(0, 160),
      company: company.replace(/\s*·.*$/, "").slice(0, 120),
      locations: place ? [place.slice(0, 120)] : [],
      url: `https://www.linkedin.com/jobs/view/${m[1]}/`,
    });
  }
  return [...jobs.values()];
}

/** The alert's search, from its subject ("Your job alert for software engineer in New York"), for notes. */
export function alertName(subject) {
  const m = /job alert for (.+?)\s*$/i.exec(String(subject ?? "").replace(/^(fwd?|fw):\s*/i, ""));
  return m ? m[1].replace(/["“”]/g, "").slice(0, 80) : "";
}

const file = (dataDir) => path.join(dataDir, "jobs", FILE);

/** { mails: uids already read, jobs: id → job with when its email came, lastMailAt } */
export async function readAlerts(dataDir) {
  try {
    return { mails: [], jobs: {}, ...JSON.parse(await fs.readFile(file(dataDir), "utf8")) };
  } catch {
    return { mails: [], jobs: {} };
  }
}

/** Fold one email's jobs in, and drop jobs past KEEP_DAYS. Returns how many were new. */
export function addAlert(state, mail, jobs, now = Date.now()) {
  let added = 0;
  const alert = alertName(mail.subject);
  for (const j of jobs) {
    if (state.jobs[j.id]) continue;
    state.jobs[j.id] = { ...j, posted: mail.date, alert };
    added++;
  }
  state.mails = [...state.mails.filter((u) => u !== mail.key), mail.key].slice(-500);
  state.lastMailAt = Math.max(state.lastMailAt || 0, mail.date);
  for (const [id, j] of Object.entries(state.jobs)) if (now - j.posted > KEEP_DAYS * DAY) delete state.jobs[id];
  return added;
}

export async function writeAlerts(dataDir, state) {
  await fs.mkdir(path.dirname(file(dataDir)), { recursive: true });
  const tmp = `${file(dataDir)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 1));
  await fs.rename(tmp, file(dataDir));
}

/** For the scan: the jobs as postings, in the shape every other source gives. */
export async function alertPostings(dataDir) {
  const { jobs } = await readAlerts(dataDir);
  return Object.values(jobs).map((j) => ({
    company: j.company,
    title: j.title,
    locations: j.locations,
    url: j.url,
    posted: j.posted,
    source: "linkedin",
    notes: j.alert ? `LinkedIn alert: ${j.alert}` : "LinkedIn alert",
  }));
}
