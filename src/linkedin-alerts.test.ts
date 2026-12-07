import assert from "node:assert/strict";
import { test } from "node:test";
import { addAlert, alertName, jobsFromAlert, type AlertState } from "./linkedin-alerts.mjs";

const ALERT = `Your job alert for software engineer in New York, United States
30+ new jobs match your preferences.

Software Engineer, New Grad
Datadog
New York, NY
Actively recruiting
3 school alumni
View job: https://www.linkedin.com/comm/jobs/view/4091234567/?trackingId=abc%3D&refId=xyz

---------------------------------------------------------

Junior AI Engineer
Acme AI · Series A
New York City Metropolitan Area (Hybrid)
$95K-$120K / year
Easy Apply
View job: https://www.linkedin.com/comm/jobs/view/4097654321/?trackingId=def

---------------------------------------------------------

See all jobs: https://www.linkedin.com/comm/jobs/search?keywords=software
`;

test("a LinkedIn alert email gives each job's title, company, place and a clean link", () => {
  const jobs = jobsFromAlert(ALERT);
  assert.deepEqual(jobs, [
    { id: "4091234567", title: "Software Engineer, New Grad", company: "Datadog", locations: ["New York, NY"], url: "https://www.linkedin.com/jobs/view/4091234567/" },
    { id: "4097654321", title: "Junior AI Engineer", company: "Acme AI", locations: ["New York City Metropolitan Area (Hybrid)"], url: "https://www.linkedin.com/jobs/view/4097654321/" },
  ]);
  assert.equal(alertName("Your job alert for software engineer in New York"), "software engineer in New York");
  assert.equal(alertName("Fwd: Your job alert for \"AI engineer\" in Springfield"), "AI engineer in Springfield");
});

test("a forwarded alert reads the same, and a link with no job before it is skipped", () => {
  const fwd = `---------- Forwarded message ---------
From: LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>
Date: Mon, Dec 7, 2026 at 9:02 AM
Subject: Your job alert for software engineer

> Automation Engineer I
> Initech
> Springfield, IL
> View job: <https://www.linkedin.com/comm/jobs/view/4090000001/?trackingId=q>
>
> https://www.linkedin.com/comm/jobs/view/4090000002/
`;
  assert.deepEqual(jobsFromAlert(fwd).map((j) => [j.id, j.title, j.company, j.locations[0]]), [["4090000001", "Automation Engineer I", "Initech", "Springfield, IL"]]);
});

test("each email is read once, a job seen twice keeps its first date, and old ones drop off", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const state: AlertState = { mails: [], jobs: {} };
  const jobs = jobsFromAlert(ALERT);
  assert.equal(addAlert(state, { key: "1:10", date: now - 3600_000, subject: "Your job alert for software engineer" }, jobs, now), 2);
  assert.equal(addAlert(state, { key: "1:11", date: now, subject: "x" }, jobs.slice(0, 1), now), 0);
  assert.equal(state.jobs["4091234567"]!.posted, now - 3600_000);
  assert.deepEqual(state.mails, ["1:10", "1:11"]);
  addAlert(state, { key: "1:12", date: now + 30 * 86_400_000, subject: "x" }, [], now + 30 * 86_400_000);
  assert.equal(Object.keys(state.jobs).length, 0);
});
