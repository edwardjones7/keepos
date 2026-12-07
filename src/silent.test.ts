import assert from "node:assert/strict";
import { test } from "node:test";
import { isSilent } from "./silent.ts";

test("stays silent on the marker alone, however it's dressed", () => {
  for (const t of ["NOTHING_TO_SEND", " NOTHING_TO_SEND\n", "**NOTHING_TO_SEND**", "`NOTHING_TO_SEND`.", ""]) assert.equal(isSilent(t), true, t);
});

test("stays silent when the model explains itself around the marker", () => {
  assert.equal(isSilent("Nothing has changed. The pull was up to date.\n\nNOTHING_TO_SEND"), true);
  assert.equal(isSilent("Nothing changed, so NOTHING_TO_SEND"), true);
  assert.equal(isSilent("NOTHING_TO_SEND\n\nThe pull was up to date."), true);
});

test("sends real messages, including ones that quote the marker", () => {
  assert.equal(isSilent("CS101 2026-01-04: imported Lecture 3"), false);
  assert.equal(isSilent('P-12: make heartbeat output NOTHING_TO_SEND on quiet days.\nReply "approve P-12".'), false);
});
