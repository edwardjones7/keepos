import assert from "node:assert/strict";
import { test } from "node:test";
import { GrammyError, HttpError } from "grammy";
import { sendFormatted, sendWithRetry, toPlainText, toTelegramHtml } from "./format.ts";

const rejected = () => new GrammyError("rejected", { ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, "sendMessage", {});
const dropped = () => new HttpError("Network request failed", new Error("socket hang up"));
const MESSAGE = "**Changed:** added `[[Lecture Sync]]` to [[the owner MOC|the MOC]].\n- **Stale plan:** line 11";

function recorder(fail: Array<() => Error>) {
  const calls: Array<{ text: string; html: boolean }> = [];
  const send = async (text: string, opts?: { parse_mode: "HTML" }) => {
    calls.push({ text, html: Boolean(opts) });
    const err = fail.shift();
    if (err) throw err();
    return "sent";
  };
  return { calls, send };
}

test("formats bold, code and wiki links for Telegram", () => {
  assert.equal(toTelegramHtml(MESSAGE), "<b>Changed:</b> added <code>[[Lecture Sync]]</code> to the MOC.\n• <b>Stale plan:</b> line 11");
  assert.equal(toTelegramHtml("__big__ and [[Note]]"), "<b>big</b> and Note");
});

test("a network failure never downgrades the message to raw text", async () => {
  const { calls, send } = recorder([dropped]);
  await assert.rejects(sendFormatted(send, MESSAGE), HttpError);
  assert.equal(calls.length, 1);
});

test("a retry after a network failure still sends it formatted", async () => {
  const { calls, send } = recorder([dropped]);
  assert.equal(await sendWithRetry(() => sendFormatted(send, MESSAGE), [0]), "sent");
  assert.deepEqual(calls.map((c) => c.html), [true, true]);
});

test("rejected formatting falls back to text with no markdown left in it", async () => {
  const { calls, send } = recorder([rejected]);
  await sendFormatted(send, MESSAGE);
  assert.equal(calls[1].html, false);
  assert.equal(calls[1].text, "Changed: added Lecture Sync to the MOC.\n• Stale plan: line 11");
});

test("plain text keeps link addresses and drops the rest of the syntax", () => {
  assert.equal(toPlainText("# Title\n~~old~~ *new* [site](https://x.com/a)"), "Title\nold new site (https://x.com/a)");
});

test("doesn't retry a request Telegram refused", async () => {
  let tries = 0;
  await assert.rejects(sendWithRetry(async () => { tries++; throw rejected(); }, [0, 0]), GrammyError);
  assert.equal(tries, 1);
});
