import assert from "node:assert/strict";
import { test } from "node:test";

// config.ts refuses to load without these, and tests must not need real secrets.
process.env.VAULT_DIR ||= "test";
const { conditionsFor, roundCoord } = await import("./weather.ts");

test("coordinates are rounded to about 1km", () => {
  assert.equal(roundCoord(51.507456), 51.51);
  assert.equal(roundCoord(-0.126789), -0.13);
});

test("weather codes map to words, and an unknown code doesn't throw", () => {
  assert.equal(conditionsFor(1), "Mostly clear");
  assert.equal(conditionsFor(9999), "Unknown");
});
