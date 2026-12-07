import assert from "node:assert/strict";
import { test } from "node:test";
import { experienceYears, hnFromThread, parseWorkday, triage, workdayPosted } from "./job-sources.mjs";

test("years of experience are read from how postings actually phrase them", () => {
  assert.equal(experienceYears("You have 3+ years of professional software experience."), 3);
  assert.equal(experienceYears("At least five years of industry experience"), 5);
  assert.equal(experienceYears("0-2 years of experience in Python"), 0);
  assert.equal(experienceYears("2 to 4 years of experience building web apps"), 2);
  assert.equal(experienceYears("We've been around for 10 years and ship weekly."), null);
  assert.equal(experienceYears("No experience required, we teach you."), null);
  assert.equal(experienceYears(""), null);
});

test("triage passes on what the owner can't take, and keeps the rest", () => {
  assert.equal(triage({ title: "Machine Learning Engineer, PhD" }), "wants a PhD");
  assert.equal(triage({ title: "AI Engineer", notes: "Master's/PhD" }), "wants a Master's");
  assert.equal(triage({ title: "Software Engineer", notes: "Bachelor's/Master's" }), null);
  assert.equal(triage({ title: "Software Engineer", description: "Must have an active Secret clearance." }), "needs a security clearance");
  assert.equal(triage({ title: "Software Engineer", description: "5+ years of experience with distributed systems" }), "asks for 5+ years");
  assert.equal(triage({ title: "Forward Deployed Engineer", description: "1+ years of experience, or a strong project portfolio" }), null);
  assert.equal(triage({ title: "Software Engineer" }), null);
});

test("Workday careers links and dates", () => {
  assert.deepEqual(parseWorkday("https://initech.wd5.myworkdayjobs.com/initech_careers"), { host: "initech.wd5.myworkdayjobs.com", tenant: "initech", site: "initech_careers" });
  assert.deepEqual(parseWorkday("https://initrode.wd5.myworkdayjobs.com/en-US/Careers/job/Springfield-IL/Engineer_R123"), { host: "initrode.wd5.myworkdayjobs.com", tenant: "initrode", site: "Careers" });
  assert.equal(parseWorkday("https://example.com/careers"), null);
  const now = Date.parse("2026-11-12T12:00:00Z");
  assert.equal(workdayPosted("Posted Today", now), now);
  assert.equal(workdayPosted("Posted 3 Days Ago", now), now - 3 * 86_400_000);
  assert.equal(workdayPosted("Posted 30+ Days Ago", now), now - 30 * 86_400_000);
});

test("HN Who is hiring keeps early-career engineering roles in NYC, NJ, Springfield or US remote", () => {
  const c = (id: number, text: string) => ({ id, author: "x", text, created_at_i: 1_794_000_000 });
  const posts = hnFromThread({
    children: [
      c(1, "Acme AI | Software Engineer (New Grad welcome) | NYC | Onsite<p>We build agents. Junior and new grad engineers welcome."),
      c(2, "BigCo | Senior Staff Engineer | Remote (US)<p>10+ years required."),
      c(3, "EuroCo | Junior Developer | Remote (EU only)<p>Entry level backend role."),
      c(4, "Springfield Robotics | Automation Engineer | Springfield<p>Entry-level role, recent grads encouraged."),
      c(5, "Designer Shop | Product Designer | NYC<p>Junior designers welcome."),
    ],
  });
  assert.deepEqual(posts.map((p) => p.company), ["Acme AI", "Springfield Robotics"]);
  assert.equal(posts[0]!.url, "https://news.ycombinator.com/item?id=1");
  assert.equal(posts[0]!.title, "Software Engineer");
  assert.equal(posts[0]!.source, "hn");
});
