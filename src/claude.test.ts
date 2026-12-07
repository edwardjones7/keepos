import assert from "node:assert/strict";
import { test } from "node:test";

// config.ts refuses to load without these, and tests must not need real secrets.
process.env.VAULT_DIR ||= "test";
const { mergeResults, toolResultText } = await import("./claude.ts");

// The three result events a real run with one background agent ended in (claude -p, stream-json).
const running = { type: "result", subtype: "success", is_error: false, num_turns: 2, duration_ms: 2511, total_cost_usd: 0.0085, result: "The background agent is running. I'll reply with its result once it finishes.", session_id: "s", usage: { input_tokens: 4, output_tokens: 295, cache_read_input_tokens: 44808, cache_creation_input_tokens: 22295 } };
const answer = { ...running, num_turns: 1, duration_ms: 732, result: "PONG", usage: { input_tokens: 4, output_tokens: 43, cache_read_input_tokens: 33910, cache_creation_input_tokens: 387 } };
const empty = { ...running, num_turns: 0, duration_ms: 7, result: "", stop_reason: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };

test("a run with a background agent keeps the agent's answer, not the empty last result", () => {
  const r = [answer, empty].reduce(mergeResults, running);
  assert.equal(r.result, "PONG");
  assert.equal(r.num_turns, 3);
  assert.equal(r.duration_ms, 2511 + 732 + 7);
  assert.equal(r.usage.output_tokens, 338);
  // Cost is a running total in each event, so adding them would count it three times.
  assert.equal(r.total_cost_usd, 0.0085);
});

test("an error at the end still wins, even with no text", () => {
  assert.equal(mergeResults(answer, { ...empty, is_error: true }).is_error, true);
});

test("a tool result's text, from a string or blocks", () => {
  assert.equal(toolResultText("Async agent launched successfully."), "Async agent launched successfully.");
  assert.equal(toolResultText([{ type: "text", text: "Async agent " }, { type: "text", text: "launched" }]), "Async agent launched");
  assert.equal(toolResultText(undefined), "");
});
