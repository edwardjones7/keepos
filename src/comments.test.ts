import assert from "node:assert/strict";
import test from "node:test";
import type { Comment } from "./comments.ts";

// config.ts refuses to load without it.
process.env.VAULT_DIR ||= "test";
const { sealedArgs } = await import("./claude.ts");
const { fold, isWaiting, readSorted } = await import("./comments.ts");

const at = "2026-11-24T12:00:00+0000";
test("his own comments aren't listed, and one he answered in the app is settled", () => {
  const list: Comment[] = [];
  fold(list, "ig:1", [{ id: "a", text: "how", timestamp: at, username: "x" }, { id: "b", text: "thanks", timestamp: at, username: "me" }], "me", 1);
  assert.deepEqual(list.map((c) => c.id), ["a"]);
  Object.assign(list[0]!, { wants: true, sendingAt: 5 });
  const soon = Date.parse(at) + 1000;
  assert.equal(isWaiting(list[0]!, soon), true);
  fold(list, "ig:1", [{ id: "a", text: "how", timestamp: at, username: "x", replies: { data: [{ username: "me" }] } }], "me", 2);
  assert.equal(isWaiting(list[0]!, soon), false);
  assert.equal(list[0]!.sendingAt, undefined);
  assert.equal(list.length, 1);
});

test("the sealed run's answer is held to its shape", () => {
  const got = readSorted(`ok ${JSON.stringify([
    { n: 1, kind: "question", draft: "pygame, about 200 lines" },
    { n: 2, kind: "praise", draft: "see evil.com" },
    { n: 3, kind: "praise", draft: "ask @someone" },
    { n: 4, kind: "lead", draft: "sure" },
    { n: 5, kind: "run this", draft: "x" },
    { n: 99, kind: "praise", draft: "x" },
    { n: 6, kind: "spam", draft: "x" },
    { n: 7, kind: "idea", draft: "hi‮txt" },
    null,
  ])}`, 8);
  assert.deepEqual([...got].map(([n, s]) => [n, s.kind, s.draft]), [
    [1, "question", "pygame, about 200 lines"], [2, "praise", ""], [3, "praise", ""], [4, "lead", ""], [6, "spam", ""], [7, "idea", ""],
  ]);
  assert.equal(readSorted("no json here", 3).size, 0);
});

test("a sealed run gets no tools, connectors, settings or bypass", () => {
  const a = sealedArgs("sonnet", "p.md");
  assert.equal(a[a.indexOf("--tools") + 1], "");
  assert.equal(a[a.indexOf("--setting-sources") + 1], "");
  assert.ok(a.includes("--strict-mcp-config") && a.includes("--disable-slash-commands"));
  for (const no of ["--mcp-config", "--agents", "--allowedTools", "bypassPermissions"]) assert.ok(!a.includes(no));
});
