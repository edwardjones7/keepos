// Real pictures for posts, from the web: a direct image link, or a page whose share image (og:image,
// twitter:image) is the picture, like a launch post or a news story. The model chooses the URL and reads
// untrusted pages, so a fetch may only reach public https hosts, every redirect is checked again, and
// only image bytes under a size cap come back.
import dns from "node:dns/promises";
import net from "node:net";

const MAX_IMAGE = 12 * 1024 * 1024;
const MAX_PAGE = 3 * 1024 * 1024;
export const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Loopback, private, link-local, CGNAT (Tailscale), multicast and reserved: never fetched from the server. */
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateIp(v.slice(7));
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || v.startsWith("fe80") || v.startsWith("ff");
}

/** The URL, once it's https, has no login in it, and resolves only to public addresses. */
export async function publicUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("That isn't a link.");
  }
  if (u.protocol !== "https:") throw new Error("Only https links.");
  if (u.username || u.password) throw new Error("Links with a login in them aren't allowed.");
  const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error(`Can't find ${u.hostname}.`);
  if (addrs.some((a) => isPrivateIp(a.address))) throw new Error("That address isn't on the public internet.");
  return u;
}

async function get(raw, accept) {
  let url = await publicUrl(raw);
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { accept, "user-agent": "Mozilla/5.0 (compatible; yourhandle-content/1.0)" },
      signal: AbortSignal.timeout(20_000),
    });
    const to = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && to) {
      url = await publicUrl(new URL(to, url).href);
      continue;
    }
    if (!res.ok) throw new Error(`${url.hostname} answered ${res.status}.`);
    return { res, url };
  }
  throw new Error("Too many redirects.");
}

async function read(res, max) {
  if (Number(res.headers.get("content-length")) > max) throw new Error("That file is too big.");
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > max) throw new Error("That file is too big.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const typeOf = (res) => (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
const unescape = (s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The page's own share image, the one a link preview shows. */
export function pageImage(html, base) {
  for (const key of ["og:image:secure_url", "og:image", "twitter:image", "twitter:image:src"]) {
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
      if (!new RegExp(`(?:property|name)\\s*=\\s*["']${key}["']`, "i").test(tag)) continue;
      const content = tag.match(/content\s*=\s*["']([^"']+)["']/i)?.[1];
      if (content) return new URL(unescape(content.trim()), base).href;
    }
  }
  return undefined;
}

/** { bytes, ext, source }: the picture behind a link, or an error that says what to try instead. */
export async function fetchImage(raw) {
  const first = await get(raw, "image/avif,image/webp,image/png,image/jpeg,text/html;q=0.8");
  let { res, url } = first;
  if (typeOf(res) === "text/html") {
    const html = (await read(res, MAX_PAGE)).toString("utf8");
    const img = pageImage(html, url);
    if (!img) throw new Error("That page has no share image. Take a screenshot of it with the browser instead.");
    ({ res, url } = await get(img, "image/webp,image/png,image/jpeg"));
  }
  const ext = IMAGE_TYPES[typeOf(res)];
  if (!ext) throw new Error(`That link is ${typeOf(res) || "an unknown type"}, not a JPEG, PNG or WebP picture.`);
  return { bytes: await read(res, MAX_IMAGE), ext, source: url.href };
}
