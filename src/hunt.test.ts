import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// config.ts refuses to load without these, and tests must not need real secrets.
const data = await fs.mkdtemp(path.join(os.tmpdir(), "hunt-test-"));
process.env.VAULT_DIR ||= "test";
process.env.DATA_DIR = data;
const { applyIntent, followUpsDue } = await import("./hunt.ts");

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-12T16:00:00Z");

await fs.mkdir(path.join(data, "jobs"), { recursive: true });
await fs.writeFile(
  path.join(data, "jobs", "postings.json"),
  JSON.stringify({
    aaa111: { company: "Stripe", title: "Software Engineer Intern", url: "https://x", status: "packet-ready" },
    bbb222: { company: "Datadog Inc.", title: "Backend Engineer", url: "https://d/1", status: "shortlisted" },
    ccc333: { company: "Datadog Inc.", title: "Frontend Engineer", url: "https://d/2", status: "shortlisted" },
    ddd444: { company: "Ramp", title: "SWE", url: "https://x", status: "applied" },
    // One Lever posting under two ids (its page and its /apply form), like Hooli's.
    eee555: { company: "Hooli", title: "Forward Deployed Software Engineer New Grad", url: "https://jobs.lever.co/hooli/66b4/apply", status: "needs-you" },
    fff666: { company: "hooli", title: "Forward Deployed Software Engineer, New Grad - Platform", url: "https://jobs.lever.co/hooli/66b4", status: "shortlisted" },
    ggg777: { company: "Anduril", title: "Software Engineer, New Grad", url: "https://a/1", status: "shortlisted" },
    hhh888: { company: "Anduril", title: "Software Engineer, Robotics", url: "https://a/2", status: "shortlisted" },
    iii999: { company: "Umbrella Optics", title: "AI Applications Engineer", url: "https://e/1", status: "packet-ready" },
    jjj000: { company: "Capital One", title: "Associate SWE", url: "https://c/1", status: "shortlisted" },
    kkk111: { company: "Globex Health", title: "Data Engineer", url: "https://c/2", status: "shortlisted" },
  }),
);

const go = async (text: string) => {
  const r = await applyIntent(text);
  return r && "go" in r ? r.go : r && "reply" in r ? "reply" : null;
};

test("plain words that name one posting approve it", async () => {
  assert.equal(await go("/apply aaa111"), "aaa111");
  assert.equal(await go("apply to stripe"), "aaa111");
  assert.equal(await go("yeah go ahead and apply to Stripe"), "aaa111");
  assert.equal(await go("apply to the datadog backend one"), "bbb222");
  assert.equal(await go("can you apply to stripe?"), "aaa111");
  assert.equal(await go("go apply to stripe for me"), "aaa111");
});

test("part of a company's name is enough, unless it's a common word", async () => {
  assert.equal(await go("apply to umbrella"), "iii999");
  assert.equal(await go("apply to the optics one"), "iii999");
  assert.equal(await go("apply to capital"), null); // "capital" alone points at nobody in particular
  assert.equal(await go("apply to capital one"), "jjj000");
});

test("one posting under two ids is one job, and the stuck one picks back up", async () => {
  assert.equal(await go("apply to hooli"), "eee555");
  assert.equal(await go("apply to hooli platform"), "eee555");
});

test("the answer to a which-one resolves in code", async () => {
  assert.equal(await go("apply to anduril"), "reply");
  assert.equal(await go("first, check my email"), null);
  assert.equal(await go("the robotics one"), "hhh888");
  assert.equal(await go("apply to anduril"), "reply");
  assert.equal(await go("1"), "ggg777");
  assert.equal(await go("1"), null); // answered already
});

test("anything vague, negated or a question never approves", async () => {
  assert.equal(await go("should I apply to stripe?"), null);
  assert.equal(await go("don't apply to stripe"), null);
  assert.equal(await go("apply the fix to the readme"), null);
  assert.equal(await go("apply to datadog"), "reply"); // two roles: asks which
  assert.equal(await go("apply to ramp"), "reply"); // already applied
});

test("follow-ups come due once per stage", () => {
  const db = {
    a: { company: "A", title: "t", url: "", status: "applied", appliedAt: NOW - 11 * DAY },
    b: { company: "B", title: "t", url: "", status: "applied", appliedAt: NOW - 3 * DAY },
    c: { company: "C", title: "t", url: "", status: "interviewing", appliedAt: NOW - 30 * DAY },
    d: { company: "D", title: "t", url: "", status: "applied", appliedAt: NOW - 25 * DAY },
  };
  assert.deepEqual(followUpsDue(db, {}, NOW).map((x) => [x.id, x.stage]), [["a", 1], ["d", 2]]);
  assert.deepEqual(followUpsDue(db, { a: 1, d: 2 }, NOW), []);
  assert.deepEqual(followUpsDue(db, { d: 1 }, NOW).map((x) => x.id), ["a", "d"]);
});
