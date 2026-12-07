import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchImage, isPrivateIp, pageImage } from "./web-image.mjs";

test("private, local and Tailscale addresses are never fetched", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.10", "169.254.169.254", "100.64.99.7", "0.0.0.0", "::1", "fd7a:115c:a1e0::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "142.250.80.46", "2607:f8b0:4004:800::200e"]) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test("a page's share image is found whatever order its attributes are in", () => {
  const base = new URL("https://blog.example.com/posts/launch");
  assert.equal(pageImage(`<meta property="og:image" content="https://cdn.example.com/a.jpg">`, base), "https://cdn.example.com/a.jpg");
  assert.equal(pageImage(`<meta content="/img/b.png" name="twitter:image" />`, base), "https://blog.example.com/img/b.png");
  assert.equal(pageImage(`<meta property="og:image" content="https://x.test/a.jpg?w=1&amp;h=2">`, base), "https://x.test/a.jpg?w=1&h=2");
  assert.equal(pageImage(`<meta name="description" content="nothing">`, base), undefined);
});

test("only public https links are fetched", async () => {
  await assert.rejects(fetchImage("http://example.com/a.jpg"), /Only https/);
  await assert.rejects(fetchImage("https://localhost/a.jpg"), /public internet/);
  await assert.rejects(fetchImage("https://user:pw@example.com/a.jpg"), /login/);
  await assert.rejects(fetchImage("not a link"), /isn't a link/);
});
