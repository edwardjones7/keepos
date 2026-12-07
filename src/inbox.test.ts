import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// config.ts reads these on import, so they have to be set before inbox.ts loads.
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rook-inbox-"));
Object.assign(process.env, { VAULT_DIR: tmp, DATA_DIR: tmp, TELEGRAM_BOT_TOKEN: "test", TELEGRAM_OWNER_ID: "1" });
const { decodeImage, imageExt, imagePrompt, inboxImage, saveInboxImage, splitImagePrompt } = await import("./inbox.ts");

const PNG = Buffer.from("89504e470d0a1a0a00", "hex");
const PDF = Buffer.from("%PDF-1.7\n");

test("trusts the bytes, not the claimed type", () => {
  assert.equal(imageExt(PNG), ".png");
  assert.equal(imageExt(Buffer.from("ffd8ffe0", "hex")), ".jpg");
  assert.equal(imageExt(Buffer.from("GIF89a")), ".gif");
  assert.equal(imageExt(Buffer.from("RIFF0000WEBPVP8")), ".webp");
  assert.equal(imageExt(PDF), ".pdf");
  assert.equal(decodeImage(`data:image/jpeg;base64,${PNG.toString("base64")}`).ext, ".png");
  // An SVG claiming to be a PNG is kept as a plain file with no extension, never as an image.
  assert.equal(decodeImage(`data:image/png;base64,${Buffer.from("<svg onload=x>").toString("base64")}`).ext, "");
  assert.throws(() => decodeImage(42), /empty/);
});

test("any other file is kept with its own extension, but never served back", async () => {
  const doc = decodeImage({ name: "Offer Letter.DOCX", data: `data:application/octet-stream;base64,${Buffer.from("PK\x03\x04").toString("base64")}` });
  assert.deepEqual([doc.ext, doc.name], [".docx", "Offer Letter.DOCX"]);
  assert.equal(decodeImage({ name: "evil.h t<m>l", data: Buffer.from("<script>").toString("base64") }).ext, ".html");
  assert.equal(decodeImage({ name: "README", data: Buffer.from("hi").toString("base64") }).ext, "");
  const huge = Buffer.alloc(26 * 1024 * 1024, 1);
  assert.throws(() => decodeImage({ name: "a.zip", data: huge.toString("base64") }), /25 MB/);
  const saved = await saveInboxImage(Buffer.from("<script>"), ".html", "evil.html");
  assert.equal(await inboxImage(path.basename(saved)), undefined);
});

test("refuses images over the limit", () => {
  const big = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]);
  assert.throws(() => decodeImage(big.toString("base64")), /too large/);
});

test("a PDF keeps its name and gets a higher limit than an image", () => {
  const sent = decodeImage({ name: "Lease.pdf", data: `data:application/pdf;base64,${PDF.toString("base64")}` });
  assert.deepEqual([sent.ext, sent.name], [".pdf", "Lease.pdf"]);
  const big = Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]);
  assert.equal(decodeImage({ data: big.toString("base64") }).ext, ".pdf");
  const huge = Buffer.concat([PDF, Buffer.alloc(21 * 1024 * 1024)]);
  assert.throws(() => decodeImage({ data: huge.toString("base64") }), /too large/);
});

test("a PDF's name can't escape the saved file name", async () => {
  const saved = await saveInboxImage(PDF, ".pdf", "../../My Lease (final)]\n.pdf");
  assert.match(path.basename(saved), /^\d+-[0-9a-f]+_My_Lease_final\.pdf$/);
  assert.equal(path.dirname(saved), path.join(tmp, "inbox"));
  assert.equal(await inboxImage(path.basename(saved)), saved);
  assert.match(path.basename(await saveInboxImage(PDF, ".pdf", "\u30ec\u30dd\u30fc\u30c8.pdf")), /^\d+-[0-9a-f]+\.pdf$/);
});

test("a prompt splits back into the owner's words and his images", () => {
  const one = splitImagePrompt(imagePrompt(["/home/you/rook/data/inbox/1-ab.png"], "what's this?\n\nsecond line"));
  assert.deepEqual(one, { text: "what's this?\n\nsecond line", images: ["1-ab.png"] });
  const two = splitImagePrompt(imagePrompt(["/x/1-ab.png", "C:\\x\\2-cd.jpg"]));
  assert.deepEqual(two, { text: "", images: ["1-ab.png", "2-cd.jpg"] });
  assert.deepEqual(splitImagePrompt("just words [with brackets]"), { text: "just words [with brackets]", images: [] });
  const pdf = imagePrompt(["/x/1-ab_Lease.pdf"], "summarize");
  assert.match(pdf, /\[the owner sent a PDF\..*pages parameter/);
  assert.deepEqual(splitImagePrompt(pdf), { text: "summarize", images: ["1-ab_Lease.pdf"] });
  assert.deepEqual(splitImagePrompt(imagePrompt(["/x/1-ab.png", "/x/2-cd.pdf"])), { text: "", images: ["1-ab.png", "2-cd.pdf"] });
  const doc = imagePrompt(["/x/1-ab_Offer.docx"], "thoughts?");
  assert.match(doc, /the owner sent a file\..*unzip Office files/);
  assert.deepEqual(splitImagePrompt(doc), { text: "thoughts?", images: ["1-ab_Offer.docx"] });
  assert.doesNotMatch(imagePrompt(["/x/1-ab.png"]), /unzip/);
});

test("never serves a path outside the inbox", async () => {
  for (const name of ["../.env", "..\\.env", "1-a.svg", "1-a.png/../../.env", ".env"]) assert.equal(await inboxImage(name), undefined, name);
});

test("a saved image can be served back by its name", async () => {
  const saved = await saveInboxImage(PNG, ".png");
  assert.equal(await inboxImage(path.basename(saved)), saved);
  assert.deepEqual(await fs.readFile(saved), PNG);
});
