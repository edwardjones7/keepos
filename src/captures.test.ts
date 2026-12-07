import assert from "node:assert/strict";
import { test } from "node:test";
import { bestWindow } from "./captures.mjs";
import { cropBox, validateDump } from "./dump.mjs";

test("a short recording keeps its whole length", () => {
  assert.deepEqual(bestWindow([], 9.3), { start: 0, seconds: 9.3 });
});

test("a long recording is trimmed to where the most happens, with a beat of lead-in", () => {
  // 60s at two samples a second; the action is from 40s to 50s.
  const scores = Array.from({ length: 120 }, (_, i) => (i >= 80 && i < 100 ? 0.5 : 0.001));
  const w = bestWindow(scores, 60);
  assert.equal(w.seconds, 12);
  assert.ok(w.start <= 40 && w.start + w.seconds >= 50, JSON.stringify(w));
});

test("the trim never runs past the end", () => {
  const scores = Array.from({ length: 40 }, (_, i) => (i > 36 ? 1 : 0));
  const w = bestWindow(scores, 20);
  assert.ok(w.start + w.seconds <= 20, JSON.stringify(w));
});

test("a 16:9 recording crops to 4:5 around the focus, and a zero focus means the edge", () => {
  assert.deepEqual(cropBox(1920, 1080), { cw: 864, ch: 1080, x: 528, y: 0 });
  assert.deepEqual(cropBox(1920, 1080, { focus: [0, 0] }), { cw: 864, ch: 1080, x: 0, y: 0 });
  assert.deepEqual(cropBox(1920, 1080, { focus: [1, 0.5] }), { cw: 864, ch: 1080, x: 1056, y: 0 });
  const z = cropBox(1920, 1080, { zoom: 2 });
  assert.equal(z.cw / z.ch, 0.8);
  assert.equal(z.cw, 432);
});

test("the frame refuses templates: one short lowercase line at most, one aspect per post", () => {
  assert.deepEqual(validateDump([{ capture: "0000000a" }]), []);
  assert.match(validateDump([{ capture: "0000000a", caption: "Swipe To See" }]).join(), /lowercase/);
  assert.match(validateDump([{ capture: "0000000a", caption: "x".repeat(61) }]).join(), /60/);
  assert.match(validateDump([{ capture: "0000000a", caption: "two\nlines" }]).join(), /one line/);
  assert.match(validateDump([{ capture: "0000000a" }, { capture: "0000000b", aspect: "source" }]).join(), /same aspect/);
  assert.match(validateDump([{ capture: "../etc" }]).join(), /capture id/);
});
