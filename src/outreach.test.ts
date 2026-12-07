import assert from "node:assert/strict";
import { test } from "node:test";
import { amountIn, companyIn, fundingFromItem, hnJobFromHit, isHot, linkedinFromItem, parseFormD, type Signal } from "./job-signals.mjs";
import { bumpsDue, signOff, candidates, checkSend, outreachStats, patternOf, personKind, type OutreachTarget } from "./outreach.mjs";
import { buildMessage } from "./smtp.ts";

// config.ts (behind outreach-watch.ts) refuses to load without these, and tests must not need real secrets.
process.env.VAULT_DIR ||= "test";
process.env.DATA_DIR ||= "test-data";
const { matchMail } = await import("./outreach-watch.ts");

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-18T15:00:00Z");

test("every outreach email ends with Best and the owner's name, whatever sign-off the model wrote", () => {
  for (const b of ["Hi Jane,\n\nShort note.\n\nYour", "Hi Jane,\n\nShort note.\n\nBest,\nYour", "Hi Jane,\n\nShort note.\n\nThanks, Your Name", "Hi Jane,\n\nShort note.\n— Your Name", "Hi Jane,\n\nShort note.", "Hi Jane,\n\nShort note.\n\nBest,\nYour Name\n"]) {
    assert.equal(signOff(b), "Hi Jane,\n\nShort note.\n\nBest,\nYour Name");
  }
  // A name in the middle of the email isn't a sign-off.
  assert.equal(signOff("I'm Your Name, a recent grad.\nTalk soon?"), "I'm Your Name, a recent grad.\nTalk soon?\n\nBest,\nYour Name");
});

test("email formats are read off a real address and the person's name", () => {
  assert.equal(patternOf("jane.doe@acme.ai", "Jane Doe"), "first.last");
  assert.equal(patternOf("jane@acme.ai", "Jane Doe"), "first");
  assert.equal(patternOf("jdoe@acme.ai", "Dr. Jane Doe"), "flast");
  assert.equal(patternOf("josé@acme.ai", "José Núñez"), undefined);
  assert.equal(patternOf("jose.nunez@acme.ai", "José Núñez"), "first.last");
  assert.equal(patternOf("hello@acme.ai", "Jane Doe"), undefined);
});

test("one known address at the company settles everyone's format", () => {
  const c = candidates({ name: "Sam Lee", domain: "acme.ai", known: ["jane.doe@acme.ai Jane Doe"] });
  assert.deepEqual(c[0], { email: "sam.lee@acme.ai", confidence: "pattern", why: "the company's format (first.last), from a real address there" });
  // Without one, the usual startup format leads and everything is a guess.
  const g = candidates({ name: "Sam Lee", domain: "acme.ai" });
  assert.equal(g[0].email, "sam@acme.ai");
  assert.ok(g.every((x) => x.confidence === "guess"));
  // Published on the site under his name beats any format.
  const f = candidates({ name: "Sam Lee", domain: "acme.ai", seen: ["slee@acme.ai", "hello@acme.ai"] });
  assert.equal(f[0].email, "slee@acme.ai");
  assert.equal(f[0].confidence, "found");
  // A known address at another domain says nothing about this one.
  assert.equal(candidates({ name: "Sam Lee", domain: "acme.ai", known: ["jane.doe@gmail.com Jane Doe"] })[0].confidence, "guess");
});

test("who got the email is sorted into founders, engineers and recruiters", () => {
  assert.equal(personKind("Co-founder & CEO"), "founder");
  assert.equal(personKind("CTO"), "founder");
  assert.equal(personKind("Founding Engineer"), "engineer");
  assert.equal(personKind("Senior Technical Recruiter"), "recruiter");
  assert.equal(personKind("Head of Engineering"), "engineer");
  assert.equal(personKind("Office Manager"), "other");
});

const target = (over: Partial<OutreachTarget> = {}): OutreachTarget => ({
  id: "abc123", company: "Acme", people: [], emails: [], status: "ready", passedByOwner: false, ...over,
});
const email = (o: Partial<OutreachTarget["emails"][number]>) => ({ request: "r1", to: "a@acme.ai", subject: "hi", at: NOW - 5 * DAY, status: "sent" as const, sentAt: NOW - 5 * DAY, ...o });

test("send rules keep outreach personal: one cold email per person, three per company, a daily cap", () => {
  const ok = { body: "Hi Jane,\nshort note.\nOwner", subject: "Quick question", cap: 12, now: NOW, proof: "found" };
  const t = target();
  assert.equal(checkSend({ ...ok, targets: [t], target: t, to: "jane@acme.ai" }), null);
  assert.match(checkSend({ ...ok, targets: [t], target: t, to: "not an email" })!, /isn't an email/);
  assert.match(checkSend({ ...ok, targets: [t], target: t, to: "jane@acme.ai", body: "x".repeat(1300) })!, /short/);

  const sent = target({ emails: [email({ to: "jane@acme.ai" })] });
  assert.match(checkSend({ ...ok, targets: [sent], target: sent, to: "jane@acme.ai" })!, /One cold email per person/);
  // A bounced address doesn't count against the company, and the next guess is fine.
  const bounced = target({ emails: [email({ to: "jane@acme.ai", status: "bounced" }), email({ request: "r2", to: "b@acme.ai" }), email({ request: "r3", to: "c@acme.ai" })] });
  assert.equal(checkSend({ ...ok, targets: [bounced], target: bounced, to: "jane.doe@acme.ai" }), null);
  const three = target({ emails: ["a", "b", "c"].map((x, i) => email({ request: `r${i}`, to: `${x}@acme.ai` })) });
  assert.match(checkSend({ ...ok, targets: [three], target: three, to: "d@acme.ai" })!, /limit/);

  const today = Array.from({ length: 12 }, (_, i) => target({ id: `t${i}`, emails: [email({ request: `q${i}`, to: `p${i}@x${i}.com`, at: NOW - 3600_000, status: "waiting", sentAt: undefined })] }));
  const fresh = target({ id: "new000" });
  assert.match(checkSend({ ...ok, targets: [...today, fresh], target: fresh, to: "z@acme.ai", tz: "UTC" })!, /daily cap/);

  assert.match(checkSend({ ...ok, targets: [t], target: target({ status: "passed" }), to: "jane@acme.ai" })!, /passed/);
});

test("cold email goes only to an address read off a real page or verified, never a guess", () => {
  const ok = { body: "Hi Jane,\nshort note.", subject: "Quick question", cap: 12, now: NOW };
  const t = target();
  for (const proof of [undefined, "guess", "pattern"]) assert.match(checkSend({ ...ok, proof, targets: [t], target: t, to: "jane@acme.ai" })!, /isn't confirmed/);
  for (const proof of ["found", "verified"]) assert.equal(checkSend({ ...ok, proof, targets: [t], target: t, to: "jane@acme.ai" }), null);
  const replied = target({ emails: [email({ to: "jane@acme.ai", status: "replied" })] });
  assert.equal(checkSend({ ...ok, targets: [replied], target: replied, to: "jane@acme.ai", inReplyTo: "<x@y>" }), null);
});

test("one bump per email, only after a few quiet days, and replies only to someone who wrote back", () => {
  const ok = { body: "Bumping this.", subject: "Re: hi", cap: 12, now: NOW };
  const quiet = target({ emails: [email({ to: "jane@acme.ai" })] });
  assert.equal(checkSend({ ...ok, targets: [quiet], target: quiet, to: "jane@acme.ai", followupOf: "r1" }), null);
  const early = target({ emails: [email({ to: "jane@acme.ai", sentAt: NOW - DAY })] });
  assert.match(checkSend({ ...ok, targets: [early], target: early, to: "jane@acme.ai", followupOf: "r1" })!, /Wait/);
  const bumped = target({ emails: [email({ to: "jane@acme.ai" }), email({ request: "r2", to: "jane@acme.ai", followupOf: "r1", status: "sent" })] });
  assert.match(checkSend({ ...ok, targets: [bumped], target: bumped, to: "jane@acme.ai", followupOf: "r1" })!, /One is enough/);
  assert.match(checkSend({ ...ok, targets: [quiet], target: quiet, to: "jane@acme.ai", inReplyTo: "<x@y>" })!, /hasn't replied/);
  const replied = target({ emails: [email({ to: "jane@acme.ai", status: "replied" })] });
  assert.equal(checkSend({ ...ok, targets: [replied], target: replied, to: "jane@acme.ai", inReplyTo: "<x@y>" }), null);

  assert.deepEqual(bumpsDue([quiet], NOW).map((d) => d.email.request), ["r1"]);
  assert.deepEqual(bumpsDue([bumped, early, replied], NOW), []);
});

test("reply rates are split by lead source and by who got the email", () => {
  const ts = [
    target({ id: "a", source: { kind: "funding" }, people: [{ name: "A", role: "CEO", email: "a@a.com" }], emails: [email({ to: "a@a.com", status: "replied" })] }),
    target({ id: "b", source: { kind: "funding" }, people: [{ name: "B", role: "Engineer", email: "b@b.com" }], emails: [email({ to: "b@b.com" })] }),
    target({ id: "c", source: { kind: "hn-job" }, people: [{ name: "C", role: "Founder", email: "c@c.com" }], emails: [email({ to: "c@c.com", status: "waiting" })] }),
  ];
  const s = outreachStats(ts);
  assert.equal(s.sent, 2);
  assert.equal(s.replied, 1);
  assert.deepEqual(s.bySource, [{ key: "funding", sent: 2, replied: 1, rate: 50 }]);
  assert.deepEqual(s.byPerson.map((r) => [r.key, r.replied]).sort(), [["engineer", 0], ["founder", 1]]);
});

test("replies and bounces in the job inbox are matched to the addresses emailed", () => {
  const sent = [{ to: "jane@acme.ai", sentAt: NOW - DAY }, { to: "sam@beta.io", sentAt: NOW - DAY }];
  const m = matchMail(
    [
      { from: "Jane Doe <jane@acme.ai>", subject: "Re: Quick question", snippet: "Sure, let's talk", date: NOW, uid: 7 },
      { from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>", subject: "Delivery Status Notification (Failure)", snippet: "Address not found Your message wasn't delivered to sam@beta.io because", date: NOW, uid: 8 },
      { from: "Jane Doe <jane@acme.ai>", subject: "old thread", snippet: "", date: NOW - 3 * DAY, uid: 2 },
    ],
    sent,
  );
  assert.deepEqual(m.replies, { "jane@acme.ai": { at: NOW, uid: 7, subject: "Re: Quick question" } });
  assert.deepEqual(m.bounces, { "sam@beta.io": { at: NOW, uid: 8 } });
});

test("YC hiring ads give the company and batch", () => {
  const s = hnJobFromHit({ objectID: "50545238", title: "Evidence (YC S21) Is Hiring", url: "https://www.ycombinator.com/companies/evidence/jobs/1xb9PpP", created_at_i: NOW / 1000 })!;
  assert.equal(s.company, "Evidence");
  assert.deepEqual(s.tags, ["YC S21"]);
  assert.equal(s.kind, "hn-job");
  assert.equal(hnJobFromHit({ objectID: "1", title: "Globex is hiring a founding engineer in NYC", created_at_i: NOW / 1000 })!.company, "Globex");
});

test("funding headlines keep early raises and drop late ones", () => {
  const item = (title: string, src = "TechCrunch") => `<title>${title} - ${src}</title><link>https://news.google.com/rss/articles/x</link><pubDate>Wed, 18 Nov 2026 12:00:00 GMT</pubDate><source url="https://techcrunch.com">${src}</source>`;
  const s = fundingFromItem(item("Tensorlake raises $7M seed to build AI document pipelines"))!;
  assert.equal(s.company, "Tensorlake");
  assert.equal(s.amount, 7_000_000);
  assert.equal(s.title, "Tensorlake raises $7M seed to build AI document pipelines");
  assert.equal(fundingFromItem(item("Fintech startup PROTEGEY Raises Seed Funding for AI-Powered Compliance Platform"))!.company, "PROTEGEY");
  assert.equal(fundingFromItem(item("Databricks raises $10B Series J")), null);
  assert.equal(fundingFromItem(item("Acme raises $120 million Series A")), null);
  assert.equal(fundingFromItem(item("How founders should think about raising a seed")), null);
  assert.equal(companyIn("US regtech Arva AI lands $20m Series A"), "Arva AI");
  assert.equal(companyIn("Medical Imaging AI Startup Soombit AI Raises USD 9.1M Series A"), "Soombit AI");
  assert.equal(companyIn("New York-based Globex raises $5M seed"), "Globex");
  assert.equal(fundingFromItem(item("Egypt’s Chipverse Raises Pre-Seed Funding To Expand GPU Infrastructure")), null);
  assert.equal(fundingFromItem(item("Lemonpeel Raises Rs 8 crore In Pre-Seed Round")), null);
  assert.equal(amountIn("Raises USD 9.1M Series A"), 9_100_000);
  assert.equal(amountIn("$1.2 billion"), 1_200_000_000);
  assert.equal(amountIn("€5M"), undefined);
});

test("a Form D gives the company, the amount and the people on it", () => {
  const xml = `<edgarSubmission><submissionType>D</submissionType><primaryIssuer><entityName>ACME ROBOTICS INC</entityName><issuerAddress><city>SPRINGFIELD</city><stateOrCountry>IL</stateOrCountry></issuerAddress><yearOfInc><withinFiveYears>true</withinFiveYears></yearOfInc></primaryIssuer>
    <relatedPersonsList><relatedPersonInfo><relatedPersonName><firstName>Jane</firstName><lastName>Doe</lastName></relatedPersonName><relatedPersonRelationshipList><relationship>Executive Officer</relationship><relationship>Director</relationship></relatedPersonRelationshipList><relationshipClarification>CEO</relationshipClarification></relatedPersonInfo></relatedPersonsList>
    <offeringData><industryGroup><industryGroupType>Other Technology</industryGroupType></industryGroup><typeOfFiling><newOrAmendment><isAmendment>false</isAmendment></newOrAmendment></typeOfFiling><offeringSalesAmounts><totalOfferingAmount>5000000</totalOfferingAmount><totalAmountSold>3500000</totalAmountSold></offeringSalesAmounts></offeringData></edgarSubmission>`;
  const d = parseFormD(xml);
  assert.equal(d.company, "Acme Robotics Inc");
  assert.equal(d.city, "Springfield");
  assert.equal(d.amount, 3_500_000);
  assert.equal(d.amendment, false);
  assert.equal(d.young, true);
  assert.deepEqual(d.people, [{ name: "Jane Doe", role: "CEO, Executive Officer, Director" }]);
});

test("LinkedIn posts need to be hiring for an engineering role, and the hot ones are fresh with few likes", () => {
  const post = (content: string, likes = 12) => ({ linkedinUrl: "https://www.linkedin.com/posts/jane_hiring-123", content, author: { name: "Jane Doe", info: "Co-founder at Acme", linkedinUrl: "https://www.linkedin.com/in/janedoe" }, postedAt: { timestamp: NOW - 3 * 3600_000 }, engagement: { likes } });
  const s = linkedinFromItem(post("We're hiring a founding engineer in NYC to build AI agents. New grads welcome."), NOW)!;
  assert.equal(s.author?.name, "Jane Doe");
  assert.equal(s.likes, 12);
  assert.ok(isHot(s, NOW));
  assert.equal(isHot({ ...s, likes: 400 } as Signal, NOW), false);
  assert.equal(isHot({ ...s, at: NOW - 2 * DAY } as Signal, NOW), false);
  assert.equal(linkedinFromItem(post("We're hiring a Senior Staff Engineer, 8+ years."), NOW), null);
  assert.equal(linkedinFromItem(post("Great quarter for the team! Thanks everyone."), NOW), null);
  assert.equal(linkedinFromItem(post("We're #hiring a new Founding Research Engineer (RL) in Paris, Île-de-France."), NOW), null);
  assert.ok(linkedinFromItem(post("We're hiring a founding engineer. London or remote in the US."), NOW));
  assert.equal(linkedinFromItem({ ...post("We're hiring engineers"), linkedinUrl: "javascript:alert(1)" }, NOW), null);
});

test("an SMTP message threads a bump under the first email and encodes the body", () => {
  const { raw, messageId } = buildMessage({ user: "me@gmail.com", to: ["jane@acme.ai"], subject: "Re: Quick question", body: "Hi Jane,\n.just bumping\nOwner", inReplyTo: "<first@gmail.com>" });
  assert.match(messageId, /^<[\w-]+@gmail\.com>$/);
  assert.match(raw, /\r\nIn-Reply-To: <first@gmail\.com>\r\n/);
  assert.match(raw, /\r\nReferences: <first@gmail\.com>\r\n/);
  const body = raw.split("\r\n\r\n")[1].replace(/\r\n/g, "");
  assert.equal(Buffer.from(body, "base64").toString(), "Hi Jane,\r\n.just bumping\r\nOwner");
});

test("the activity feed says what happened in plain words, and leaves out the noise", async () => {
  const { eventLine } = await import("./hunt.ts");
  const none = () => undefined;
  assert.deepEqual(eventLine({ at: 1, type: "posting.status", company: "Initech", title: "SWE New Grad", to: "applied" }, none), { text: "Applied to Initech, SWE New Grad", tone: "good" });
  assert.equal(eventLine({ at: 1, type: "posting.status", company: "X", to: "passed" }, none), undefined);
  assert.deepEqual(eventLine({ at: 1, type: "email.replied", company: "Globex", hours: 5 }, none), { text: "Globex replied after 5h", tone: "good" });
  assert.deepEqual(eventLine({ at: 1, type: "email.sent", request: "r1", to: "maya@globex.ai", edited: true }, (r) => (r === "r1" ? "Globex" : undefined)), { text: "Sent to maya@globex.ai at Globex (edited)", tone: "you" });
});
