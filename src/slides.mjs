import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * @yourhandle carousels, rendered from HTML so the look is code and an agent only writes the words.
 * Tokens, type scale and the three-zone grid come from the vault's Brand Kit - yourhandle note.
 * That kit bans the gradients, illustrations and serif type in Orbit's slide system, which stays
 * The business look. So this is written fresh, not ported, and carries only the kit's components.
 *
 * A bad slide throws rather than renders. The owner's approval is for the image he sees, so a silent
 * fallback font or text cut off at the zone edge must never reach him as a finished post.
 */
const W = 1080;
const H = 1350;
/** How far a picture may be enlarged before it looks soft. 1.25 hides on a phone; a 1x screenshot doubled doesn't. */
const SOFT_MAX = 1.25;
const FONTS =
  "https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&family=Poppins:wght@300;400;600;800&display=block";

const CSS = `
  :root{ --bg:#000; --ink:#fff; --ink-2:rgba(255,255,255,.76); --ink-3:rgba(255,255,255,.48);
    --ink-4:rgba(255,255,255,.28); --line:rgba(255,255,255,.11); --line-2:rgba(255,255,255,.20);
    --accent:#a200ff; --accent-2:#c466ff; --display:"Poppins",sans-serif; --mono:"JetBrains Mono",monospace; }
  *{ margin:0; padding:0; box-sizing:border-box; }
  html,body{ width:${W}px; height:${H}px; background:var(--bg); }
  .stage{ width:${W}px; height:${H}px; padding:80px 76px 64px; display:flex; flex-direction:column;
    color:var(--ink); font-family:var(--display); }
  .kicker{ height:26px; margin-bottom:38px; display:flex; align-items:center; gap:16px; font:400 19px var(--mono);
    letter-spacing:.06em; text-transform:uppercase; color:var(--ink-3); }
  .kicker i{ width:7px; height:7px; background:var(--accent); }
  .body{ height:1080px; display:flex; flex-direction:column; justify-content:center; gap:44px; overflow:hidden; }
  .footer{ height:62px; border-top:1px solid var(--line); display:flex; align-items:flex-end; justify-content:space-between;
    font:400 17px var(--mono); letter-spacing:.04em; color:var(--ink-3); }
  em{ font-style:normal; color:var(--accent-2); }
  /* The kit says .95, but at 116px Poppins' descenders touch the next line's ascenders. */
  h1{ font-size:116px; font-weight:600; line-height:1.02; letter-spacing:-.035em; }
  h2{ font-size:70px; font-weight:600; line-height:1.03; letter-spacing:-.025em; }
  h3{ font-size:82px; font-weight:600; line-height:1.06; letter-spacing:-.03em; }
  p{ font-size:29px; font-weight:300; line-height:1.45; color:var(--ink-2); }
  .paras{ display:flex; flex-direction:column; gap:26px; }
  .closing{ font-size:36px; font-weight:300; line-height:1.3; color:var(--ink); }
  .strip{ display:flex; flex-wrap:wrap; font:400 20px var(--mono); letter-spacing:.02em; color:var(--ink-3);
    border-top:1px solid var(--line-2); border-bottom:1px solid var(--line-2); padding:18px 0; }
  .strip span+span::before{ content:"|"; margin:0 16px; color:var(--ink-4); }
  .strip span:first-child{ color:var(--ink); }
  .strip span:last-child{ color:var(--accent-2); }
  .frame{ display:block; width:100%; object-fit:cover; object-position:top; border:1px solid var(--line-2); }
  .caption{ font:400 19px/1.5 var(--mono); color:var(--ink-3); margin-top:-26px; }
  .bars{ display:flex; flex-direction:column; gap:44px; }
  .bar-head{ display:flex; justify-content:space-between; align-items:baseline; margin-bottom:14px; }
  .bar-label{ font:400 20px var(--mono); color:var(--ink-3); }
  .bar-value{ font-size:36px; font-weight:600; }
  .track{ height:24px; background:rgba(255,255,255,.06); }
  .fill{ height:24px; min-width:9px; background:var(--ink-3); }
  .fill.hot{ background:var(--accent); }
  .sheet{ font:400 27px/1.5 var(--mono); }
  .row{ display:grid; grid-template-columns:208px 1fr; padding:14px 0; border-bottom:1px solid var(--line); }
  .row b{ font-weight:400; color:var(--ink-4); }
`;

/* The performance look: a stop-the-scroll cover and a cream editorial news slide. Structures taken from
   what performs on Instagram (Agents/Herald/Playbook.md), in the owner's colours. Kept apart from CSS above so
   the plain build-log slides stay as the Brand Kit describes them. */
const SHOW_CSS = `
  :root{ --hot:#a200ff; --paper:#f6f1e7; --paper-2:#fffdf8; --ink-d:#16121f; --ink-d2:#57505f; --mark:#e9d2ff; }
  .cover{ position:relative; width:${W}px; height:${H}px; overflow:hidden; background:#000; color:#fff; font-family:var(--display); }
  .rain{ position:absolute; inset:0; display:grid; grid-template-columns:repeat(34,1fr); overflow:hidden; font:400 22px/1.25 var(--mono); color:#7d5cff; opacity:.34;
    -webkit-mask:linear-gradient(#000 0%,#000 55%,transparent 85%); mask:linear-gradient(#000 0%,#000 55%,transparent 85%); }
  .rain span{ writing-mode:vertical-rl; white-space:nowrap; overflow:hidden; height:100%; min-width:0; display:block; text-align:left; }
  .wordmark{ position:absolute; top:70px; left:0; right:0; height:120px; display:flex; align-items:center; justify-content:center; font-size:112px; font-weight:600; letter-spacing:-.03em; }
  .wordmark img{ height:104px; max-width:760px; }
  .hero{ position:absolute; left:0; right:0; top:210px; height:790px; display:flex; align-items:flex-end; justify-content:center; }
  .hero img.person{ height:100%; object-fit:contain; position:relative; z-index:2; }
  .hero.logos{ align-items:center; gap:0; }
  .hero.logos::before{ content:""; position:absolute; left:50%; top:50%; width:900px; height:700px; transform:translate(-50%,-50%); background:radial-gradient(closest-side,rgba(162,0,255,.5),transparent); }
  .hero.logos .tile{ position:relative; left:auto; right:auto; top:auto; width:370px; height:370px; border-radius:76px; }
  .hero.logos .tile img{ width:220px; height:220px; }
  .hero.logos .tile.l{ transform:rotate(-8deg) translate(26px,-14px); z-index:3; }
  .hero.logos .tile.r{ transform:rotate(8deg) translate(-26px,30px); z-index:4; }
  .hero.logos .tile.solo{ width:470px; height:470px; border-radius:96px; transform:rotate(-4deg); }
  .hero.logos .tile.solo img{ width:290px; height:290px; }
  .tile{ position:absolute; z-index:3; width:230px; height:230px; border-radius:46px; display:grid; place-items:center; background:linear-gradient(145deg,#ffffff,#e4e0ec); box-shadow:0 26px 50px rgba(0,0,0,.7), inset 0 2px 0 #fff, inset 0 -8px 16px rgba(60,50,80,.22); }
  .tile img{ width:138px; height:138px; }
  .tile.l{ left:50px; top:150px; transform:rotate(-9deg); }
  .tile.r{ right:50px; top:150px; transform:rotate(9deg); }
  .shade{ position:absolute; left:0; right:0; bottom:0; height:560px; z-index:3; background:linear-gradient(transparent,#000 46%); }
  .hook{ position:absolute; z-index:4; left:48px; right:48px; bottom:66px; text-align:center; display:grid; justify-items:center; gap:18px; }
  .hook h1{ font-size:74px; font-weight:800; line-height:1.04; letter-spacing:-.015em; text-transform:uppercase; }
  .bar{ display:inline-block; background:var(--hot); color:#fff; font-size:64px; font-weight:800; line-height:1.15; padding:6px 26px; text-transform:uppercase; }
  .paper{ position:relative; width:${W}px; height:${H}px; overflow:hidden; background:var(--paper); color:var(--ink-d); font-family:var(--display); padding:70px 64px 56px; display:flex; flex-direction:column; gap:30px;
    background-image:linear-gradient(rgba(22,18,31,.05) 1px,transparent 1px),linear-gradient(90deg,rgba(22,18,31,.05) 1px,transparent 1px); background-size:54px 54px; }
  .p-top{ display:flex; justify-content:space-between; align-items:center; font:500 24px var(--mono); color:var(--ink-d2); }
  .p-top i{ width:72px; height:8px; background:var(--hot); }
  .p-head{ display:grid; grid-template-columns:auto 1fr; gap:6px 30px; align-items:start; }
  .p-num{ grid-row:1 / span 2; font-size:128px; font-weight:800; line-height:.92; color:var(--hot); letter-spacing:-.04em; }
  .p-kick{ font:500 25px var(--mono); color:var(--ink-d2); padding-top:8px; }
  .p-head h2{ font-size:82px; font-weight:800; line-height:1; letter-spacing:-.03em; }
  .p-body{ font-size:35px; line-height:1.34; font-weight:400; }
  .src{ flex:1; min-height:0; background:var(--paper-2); box-shadow:0 18px 40px rgba(22,18,31,.14); padding:38px 42px; display:flex; flex-direction:column; gap:18px; overflow:hidden; }
  .src:not(:has(img)){ flex:0 1 auto; margin:auto 0; }
  .src:not(:has(img)) p{ font-size:38px; }
  .src h3{ font-size:42px; font-weight:800; line-height:1.14; letter-spacing:-.01em; }
  .src small{ font:400 23px var(--mono); color:var(--ink-d2); }
  .src p{ font-size:30px; line-height:1.42; color:#2d2835; }
  .src img{ width:100%; flex:1; min-height:0; object-fit:cover; object-position:top; }
  .src mark{ background:var(--mark); color:inherit; padding:1px 4px; }
  .stack{ display:flex; align-items:center; gap:26px; background:var(--paper-2); padding:20px 26px; }
  .stack small{ font:500 24px var(--mono); color:var(--ink-d2); margin-right:auto; }
  .stack img{ height:62px; max-width:150px; }
  .mid{ flex:1; min-height:0; display:flex; flex-direction:column; justify-content:center; gap:20px; }
  .win{ background:#14101d; color:#f1ecf9; box-shadow:0 22px 44px rgba(22,18,31,.3); overflow:hidden; }
  .win-bar{ display:flex; align-items:center; gap:12px; padding:24px 30px; background:#231c30; font:500 31px var(--mono); color:#c9bfd8; }
  .win-bar i{ width:17px; height:17px; border-radius:50%; background:#5a4f6b; }
  .win-bar i:first-child{ background:var(--hot); }
  .win-bar span{ margin-left:12px; }
  .win-body{ padding:40px 40px; font:400 41px/1.55 var(--mono); }
  .win-body div{ white-space:pre-wrap; overflow-wrap:anywhere; }
  .win-body mark{ background:var(--hot); color:#fff; padding:0 8px; }
  .rows{ display:grid; gap:18px; flex:1; grid-auto-rows:1fr; max-height:820px; }
  .row-c{ display:grid; grid-template-columns:auto 1fr; gap:6px 30px; align-content:center; align-items:center; background:var(--paper-2); padding:26px 32px; box-shadow:0 10px 24px rgba(22,18,31,.08); }
  .row-c .tag{ grid-row:1 / span 2; width:112px; height:112px; display:grid; place-items:center; background:var(--hot); color:#fff; font-size:54px; font-weight:800; }
  .row-c .tag.logo{ background:#fff; box-shadow:inset 0 0 0 2px rgba(22,18,31,.08); }
  .row-c .tag img{ width:76px; height:76px; }
  .row-c b{ font-size:50px; font-weight:800; line-height:1.15; letter-spacing:-.01em; }
  .row-c > span:last-child{ font-size:36px; line-height:1.28; color:var(--ink-d2); }
  .stat{ text-align:center; display:grid; gap:10px; justify-items:center; }
  .stat b{ font-size:300px; font-weight:800; line-height:1; letter-spacing:-.05em; color:var(--hot); }
  .stat span{ font-size:46px; line-height:1.22; font-weight:600; max-width:880px; }
  .cmp{ display:grid; grid-template-columns:1fr 1fr; gap:16px; flex:1; max-height:820px; }
  .cmp > div{ padding:40px 34px; background:var(--paper-2); display:grid; gap:34px; align-content:center; }
  .cmp > div:last-child{ background:var(--hot); color:#fff; }
  .cmp h4{ font:500 29px var(--mono); opacity:.75; }
  .cmp p{ font-size:44px; line-height:1.18; font-weight:700; letter-spacing:-.01em; color:inherit; }
  .cta{ position:absolute; z-index:4; inset:0; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:34px; padding:0 70px; text-align:center; }
  .cta small{ font:500 40px var(--display); color:#d8cfe6; }
  .cta .bar{ font-size:150px; padding:10px 54px; letter-spacing:-.01em; }
  .cta h2{ font-size:62px; font-weight:800; line-height:1.1; letter-spacing:-.015em; }
  .cta p{ font-size:34px; line-height:1.3; color:#d8cfe6; }
  .cta-foot{ position:absolute; z-index:4; left:0; right:0; bottom:60px; text-align:center; font:500 28px var(--mono); color:#d8cfe6; }
  .cover .veil{ position:absolute; inset:0; background:rgba(0,0,0,.55); z-index:1; }
  .chips{ display:flex; gap:14px; }
  .chips span{ flex:1; background:rgba(22,18,31,.06); padding:16px 20px; font:500 24px var(--mono); color:var(--ink-d2); }
  .chips b{ display:block; font:700 31px var(--display); color:var(--ink-d); margin-top:4px; }
  .p-foot{ display:flex; justify-content:space-between; font:500 22px var(--mono); color:var(--ink-d2); }
`;

// Real brand marks, because a named logo reads as reporting and a generic icon reads as a template.
// Pinned so a logo can't change under an approved post. Marks are fetched once and kept on disk.
const AI_LOGOS = "https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@1.102.0/icons";
const ALL_LOGOS = "https://cdn.jsdelivr.net/npm/simple-icons@16.36.0/icons";
/** Brand colours for marks that only come in one colour. Anything else renders near-black, which suits a white tile. */
const BRAND_HEX = { git: "#F05032", googlechrome: "#4285F4", supabase: "#3FCF8E", telegram: "#26A5E4", stripe: "#635BFF", instagram: "#E4405F", github: "#181717", vercel: "#000000", notion: "#000000", openai: "#000000", grok: "#000000", slack: "#4A154B", youtube: "#FF0000", discord: "#5865F2", linkedin: "#0A66C2", shopify: "#7AB55C", figma: "#F24E1E", docker: "#2496ED", python: "#3776AB", postgresql: "#4169E1" };
const LOGO_CACHE = path.join(os.tmpdir(), "rook-logos");

async function svgAt(url, cacheName) {
  const file = path.join(LOGO_CACHE, cacheName);
  const cached = await fs.readFile(file, "utf8").catch(() => undefined);
  if (cached) return cached;
  const res = await fetch(url);
  if (!res.ok) return undefined;
  const svg = await res.text();
  await fs.mkdir(LOGO_CACHE, { recursive: true });
  await fs.writeFile(file, svg);
  return svg;
}
const uri = (svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
const tint = (svg, hex) => (/currentColor/.test(svg) ? svg.replaceAll("currentColor", hex) : svg.replace("<svg", `<svg fill="${hex}"`));

/** The best real mark for a slug: full colour, then one colour with the brand's hex. */
async function logoMark(slug) {
  const hex = BRAND_HEX[slug] ?? "#111111";
  const color = await svgAt(`${AI_LOGOS}/${slug}-color.svg`, `${slug}-color.svg`);
  if (color) return uri(color);
  const mono = (await svgAt(`${ALL_LOGOS}/${slug}.svg`, `${slug}-simple.svg`)) ?? (await svgAt(`${AI_LOGOS}/${slug}.svg`, `${slug}-mono.svg`));
  if (!mono) throw new Error(`no logo found for "${slug}". Use a simpleicons.org slug`);
  return uri(tint(mono, hex));
}

/** The brand's own wordmark, in white for the dark cover. Undefined when only the plain name is available. */
async function logoWordmark(slug) {
  const svg = await svgAt(`${AI_LOGOS}/${slug}-text.svg`, `${slug}-text.svg`);
  return svg ? uri(tint(svg, "#ffffff")) : undefined;
}

async function loadLogos(spec) {
  const logos = {};
  for (const s of spec.slides) {
    for (const slug of [...(s.icons ?? []), ...(s.logos ?? []), ...(s.list ?? []).flatMap((r) => r.logo ?? [])]) logos[slug] ??= await logoMark(slug);
    if (s.logo) logos[`text:${s.logo}`] = await logoWordmark(s.logo);
    for (const m of `${s.html ?? ""}${s.css ?? ""}`.matchAll(/\{\{(logo|wordmark):([a-z0-9-]+)\}\}/g)) {
      if (m[1] === "logo") logos[m[2]] ??= await logoMark(m[2]);
      else logos[`text:${m[2]}`] ??= await logoWordmark(m[2]);
    }
  }
  return logos;
}

/** Glyph columns for the cover, seeded so the same slide always renders the same. */
function rain(seed) {
  let x = seed % 2147483647 || 1;
  const next = () => (x = (x * 48271) % 2147483647) / 2147483647;
  const glyphs = "01アカサタナハマヤラワ{}[]/=+";
  return Array.from({ length: 34 }, () => `<span>${Array.from({ length: 110 }, () => glyphs[Math.floor(next() * glyphs.length)]).join("")}</span>`).join("");
}

const hl = (s) => esc(s).replace(/==([^=]+)==/g, "<mark>$1</mark>");

function coverHtml(s, media, index, logos = {}) {
  const [l, r] = s.icons ?? [];
  const tile = (name, side) => (logos[name] ? `<div class="tile ${side}"><img src="${logos[name]}" alt=""/></div>` : "");
  const word = s.logo && logos[`text:${s.logo}`];
  return `<div class="cover"><div class="rain">${rain(index * 7919 + String(s.headline).length)}</div>
    ${word ? `<div class="wordmark"><img src="${word}" alt=""/></div>` : s.wordmark ? `<div class="wordmark">${esc(s.wordmark)}</div>` : ""}
    ${media ? `<div class="hero"><img class="person" src="${media}" alt=""/>${tile(l, "l")}${tile(r, "r")}</div>`
      : `<div class="hero logos">${r ? tile(l, "l") + tile(r, "r") : tile(l, "solo")}</div>`}
    <div class="shade"></div>
    <div class="hook"><h1>${esc(s.headline)}</h1>${s.bar ? `<span class="bar">${esc(s.bar)}</span>` : ""}</div></div>`;
}

function ctaHtml(s, index, footer) {
  return `<div class="cover"><div class="rain">${rain(index * 104729 + 11)}</div><div class="veil"></div>
    <div class="cta"><small>Comment</small><span class="bar">${esc(s.keyword)}</span><h2>${esc(s.headline ?? "")}</h2>${s.closing ? `<p>${esc(s.closing)}</p>` : ""}</div>
    <div class="cta-foot">Follow ${esc(footer ?? "@yourhandle")} for the systems I actually run</div></div>`;
}

function blockHtml(s, logos) {
  if (s.window) return `<div class="win"><div class="win-bar"><i></i><i></i><i></i><span>${esc(s.window.name ?? "")}</span></div><div class="win-body">${(s.window.lines ?? []).map((l) => `<div>${hl(l) || "&nbsp;"}</div>`).join("")}</div></div>`;
  if (s.list) return `<div class="rows">${s.list.map((r, i) => `<div class="row-c"><span class="tag${r.logo && logos[r.logo] ? " logo" : ""}">${r.logo && logos[r.logo] ? `<img src="${logos[r.logo]}" alt=""/>` : i + 1}</span><b>${esc(r.title)}</b><span>${esc(r.text ?? "")}</span></div>`).join("")}</div>`;
  if (s.stat) return `<div class="stat"><b>${esc(s.stat.value)}</b><span>${esc(s.stat.label ?? "")}</span></div>`;
  if (s.compare) {
    const side = (c) => `<div><h4>${esc(c.title)}</h4>${(c.items ?? []).map((t) => `<p>${esc(t)}</p>`).join("")}</div>`;
    return `<div class="cmp">${side(s.compare.before)}${side(s.compare.after)}</div>`;
  }
  return "";
}

function paperHtml(s, media, { index, total, footer, logos = {} }) {
  const n = String(index - 1).padStart(2, "0");
  const src = s.source;
  const block = blockHtml(s, logos);
  return `<div class="paper"><div class="p-top"><i></i><span>${String(index).padStart(2, "0")} / ${String(total).padStart(2, "0")}</span></div>
    <div class="p-head"><div class="p-num">${n}</div><div class="p-kick">${esc(s.kicker ?? "")}</div><h2>${esc(s.headline)}</h2></div>
    ${s.body ? `<div class="p-body">${esc(s.body)}</div>` : ""}
    ${block ? `<div class="mid">${block}</div>` : ""}
    ${media || src ? `<div class="src">${src?.title ? `<h3>${esc(src.title)}</h3>` : ""}${src?.meta ? `<small>${esc(src.meta)}</small>` : ""}${(src?.lines ?? []).map((t) => `<p>${hl(t)}</p>`).join("")}${media ? `<img src="${media}" alt=""/>` : ""}</div>` : ""}
    ${s.logos?.length ? `<div class="stack"><small>${esc(s.logosLabel ?? "Built on")}</small>${s.logos.map((n) => (logos[n] ? `<img src="${logos[n]}" alt=""/>` : "")).join("")}</div>` : ""}
    ${s.chips?.length ? `<div class="chips">${s.chips.map(([k, v]) => `<span>${esc(k)}<b>${esc(v)}</b></span>`).join("")}</div>` : ""}
    <div class="p-foot"><span>${esc(footer ?? "@yourhandle")}</span><span>SAVE FOR LATER</span></div></div>`;
}

const SHOW_KINDS = ["cover", "editorial", "cta", "art", "clip"];

/** Faces Maker can design with, one link so any slide can mix them. */
const ART_FONTS =
  "https://fonts.googleapis.com/css2?family=Anton&family=Archivo+Black&family=Bebas+Neue&family=Fraunces:opsz,wght@9..144,400;9..144,700;9..144,900&family=IBM+Plex+Mono:wght@400;600&family=Inter:wght@400;600;800&family=JetBrains+Mono:wght@400;500;700&family=Playfair+Display:wght@500;800&family=Poppins:wght@300;400;600;800&family=Space+Grotesk:wght@400;700&display=block";
const ART_MIN_FONT = 26;
const ART_MARGIN = 30;

/**
 * A slide Maker designs itself, so a post's form can fit its idea. The markup is agent-written and the
 * agent may have read untrusted pages, so it runs with scripts off, a strict CSP and the network route
 * below, and can only reach fonts plus what's inlined here.
 */
function artHtml(s, media, logos = {}) {
  const fill = (text) =>
    String(text ?? "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/\son\w+\s*=/gi, " data-off=")
      .replace(/\{\{logo:([a-z0-9-]+)\}\}/g, (_, slug) => logos[slug] ?? "")
      .replace(/\{\{wordmark:([a-z0-9-]+)\}\}/g, (_, slug) => logos[`text:${slug}`] ?? "")
      .replace(/\{\{image\}\}/g, media ?? "")
      .replace(/\{\{avatar\}\}/g, logos[AVATAR] ?? BLANK);
  const csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com";
  return `<!doctype html><html><head><meta charset="utf-8"/><meta http-equiv="Content-Security-Policy" content="${csp}"/><link href="${ART_FONTS}" rel="stylesheet"/>
<style>*{margin:0;padding:0;box-sizing:border-box}html,body{width:${W}px;height:${H}px;overflow:hidden}.art{position:relative;width:${W}px;height:${H}px;overflow:hidden}${fill(s.css)}</style></head>
<body><div class="art">${fill(s.html)}</div></body></html>`;
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Copy is plain text. `*word*` marks the slide's one accent; everything else is escaped. */
const rich = (s) => esc(s).replace(/\*([^*]+)\*/g, "<em>$1</em>");

const paras = (list) => (list?.length ? `<div class="paras">${list.map((p) => `<p>${rich(p)}</p>`).join("")}</div>` : "");
const closing = (s) => (s ? `<div class="closing">${rich(s)}</div>` : "");

const LAYOUTS = {
  hook: (s) =>
    `${s.spec?.length ? `<div class="strip">${s.spec.map((c) => `<span>${esc(c)}</span>`).join("")}</div>` : ""}
     <h1>${rich(s.headline)}</h1>${closing(s.closing)}`,
  statement: (s) => `<h2>${rich(s.headline)}</h2>${paras(s.body)}${closing(s.closing)}`,
  payoff: (s) => `${paras(s.body)}<h3>${rich(s.headline)}</h3>${closing(s.closing)}`,
  artifact: (s, media) =>
    `${s.headline ? `<h2>${rich(s.headline)}</h2>` : ""}
     <img class="frame" style="height:${s.imageHeight ?? 700}px" src="${media}" alt=""/>
     ${s.caption ? `<div class="caption">${esc(s.caption)}</div>` : ""}`,
  bars: (s) => {
    const max = Math.max(...s.bars.map((b) => b.value));
    const rows = s.bars.map(
      (b) => `<div><div class="bar-head"><span class="bar-label">${esc(b.label)}</span><span class="bar-value">${esc(b.display ?? b.value)}</span></div>
        <div class="track"><div class="fill${b.hot ? " hot" : ""}" style="width:${max ? (b.value / max) * 100 : 0}%"></div></div></div>`,
    );
    return `<h2>${rich(s.headline)}</h2><div class="bars">${rows.join("")}</div>${closing(s.closing)}`;
  },
  sheet: (s) =>
    `${s.headline ? `<h2>${rich(s.headline)}</h2>` : ""}
     <div class="sheet">${s.rows.map(([k, v]) => `<div class="row"><b>${esc(k)}</b><span>${esc(v)}</span></div>`).join("")}</div>
     ${closing(s.closing)}`,
};

/** Rules that hold before anything renders. Returns the problems found, empty when it's clean. */
export function validateCarousel(spec) {
  const problems = [];
  const slides = spec?.slides;
  if (!Array.isArray(slides) || slides.length < 1 || slides.length > 10) {
    return ["a carousel needs 1 to 10 slides"];
  }
  slides.forEach((s, i) => {
    const at = `slide ${i + 1}`;
    const show = SHOW_KINDS.includes(s.kind);
    if (!LAYOUTS[s.kind] && !show) problems.push(`${at}: unknown kind "${s.kind}" (use ${[...Object.keys(LAYOUTS), ...SHOW_KINDS].join(", ")})`);
    if (!s.label && !show) problems.push(`${at}: needs a label`);
    if (["hook", "statement", "payoff", "bars", "cover", "editorial"].includes(s.kind) && !s.headline) problems.push(`${at}: needs a headline`);
    for (const m of `${s.html ?? ""}${s.css ?? ""}`.matchAll(/\{\{(?:logo|wordmark):([^}]*)\}\}/g)) {
      if (!/^[a-z0-9-]+$/.test(m[1])) problems.push(`${at}: bad logo name "${m[1]}"`);
    }
    if (s.kind === "cta" && !s.keyword) problems.push(`${at}: needs a keyword`);
    if (s.kind === "art" && !s.html) problems.push(`${at}: needs html`);
    if (s.kind === "art" && String(s.html).length + String(s.css ?? "").length > 40_000) problems.push(`${at}: html and css are too long`);
    if (s.video !== undefined && s.kind !== "art") problems.push(`${at}: only art slides can move. A recording goes on its own clip slide`);
    if (s.kind === "art" && s.video !== undefined && !Number.isFinite(s.video?.seconds)) problems.push(`${at}: video needs seconds, like {"seconds": 6}`);
    if (s.kind === "clip" && !/^[\w.-]+\.mp4$/i.test(String(s.clip ?? "")) || s.kind !== "clip" && s.clip) problems.push(`${at}: a clip slide needs clip, the .mp4 name add_artifact gave back`);
    if (s.kind === "artifact" && !s.image) problems.push(`${at}: needs an image`);
    if (s.kind === "bars" && !s.bars?.length) problems.push(`${at}: needs bars`);
    if (s.kind === "sheet" && !s.rows?.length) problems.push(`${at}: needs rows`);
    if (s.image && !/^[\w.-]+\.(png|jpe?g)$/i.test(s.image)) problems.push(`${at}: bad image name`);
    for (const slug of [...(s.icons ?? []), ...(s.logos ?? []), ...(s.logo ? [s.logo] : []), ...(s.list ?? []).flatMap((r) => r.logo ?? [])]) {
      if (!/^[a-z0-9-]+$/.test(slug)) problems.push(`${at}: bad logo name "${slug}"`);
    }
    const copy = [s.headline, s.closing, ...(s.body ?? [])].filter(Boolean).join(" ");
    const accents = (copy.match(/\*[^*]+\*/g) ?? []).length + (s.bars?.filter((b) => b.hot).length ?? 0);
    if (accents > 1) problems.push(`${at}: one accent per slide, found ${accents}`);
  });
  return problems;
}

/**
 * The bar for anything meant to post. Text on a plain background is what looked bad, so every slide has
 * to carry something to look at, and a run of the same block can't pass either.
 */
export function validatePost(spec) {
  const problems = validateCarousel(spec);
  const slides = spec?.slides ?? [];
  if (problems.length) return problems;
  // A clip can lead only when it is the whole post, which goes out as a Reel.
  if (!["cover", "art"].includes(slides[0].kind) && !(slides.length === 1 && slides[0].kind === "clip")) problems.push("slide 1 must be a cover or art");
  if (slides.filter(isVideoSlide).length > MAX_VIDEOS) problems.push(`at most ${MAX_VIDEOS} video slides per carousel`);
  if (slides.length < 2) return problems;
  const visual = (s) => ["window", "list", "stat", "compare", "source", "image"].filter((k) => s[k]);
  slides.forEach((s, i) => {
    if (!SHOW_KINDS.includes(s.kind)) problems.push(`slide ${i + 1}: "${s.kind}" is the old look. Use cover, editorial or cta`);
    if (s.kind === "editorial" && !visual(s).length) problems.push(`slide ${i + 1}: needs something to look at: window, list, stat, compare, source or image`);
  });
  const mid = slides.filter((s) => s.kind === "editorial").map((s) => visual(s)[0]);
  if (mid.some((k, i) => k && k === mid[i - 1] && k === mid[i - 2])) problems.push("three slides in a row use the same block. Mix window, list, stat, compare and source");
  return problems;
}

export function slideHtml(slide, { index, total, footer, media, logos }) {
  if (slide.kind === "clip") throw new Error("a clip slide is a video, not HTML");
  if (slide.kind === "art") return artHtml(slide, media, logos);
  if (SHOW_KINDS.includes(slide.kind)) {
    const inner = slide.kind === "cover" ? coverHtml(slide, media, index, logos)
      : slide.kind === "cta" ? ctaHtml(slide, index, footer)
      : paperHtml(slide, media, { index, total, footer, logos });
    return `<!doctype html><html><head><meta charset="utf-8"/><link href="${FONTS}" rel="stylesheet"/><style>${CSS}${SHOW_CSS}</style></head><body>${inner}</body></html>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"/><link href="${FONTS}" rel="stylesheet"/><style>${CSS}</style></head>
<body><div class="stage">
  <div class="kicker"><i></i>${String(index).padStart(2, "0")} / ${esc(String(slide.label).replace(/^\s*\d+\s*\/\s*/, ""))}</div>
  <div class="body">${LAYOUTS[slide.kind](slide, media)}</div>
  <div class="footer"><span>${esc(footer ?? "@yourhandle")}</span><span>${String(index).padStart(2, "0")}/${String(total).padStart(2, "0")}</span></div>
</div></body></html>`;
}

/*
 * Video slides. Instagram's spec (Reels, and the strictest of its video rules): MP4 with the moov atom
 * first and no edit lists, H.264 4:2:0 progressive with closed GOPs, 23 to 60 fps, AAC at 48kHz or
 * less, 3 seconds at minimum. Every video here leaves through encodeMp4 so it meets that once.
 */
export const VIDEO_MIN = 3;
export const VIDEO_MAX = 15;
const FPS = 30;
// Instagram's carousel limit. Every slide may move; a post that moves throughout
// reads as made, not templated. Instagram processes the videos in parallel, see instagram.ts.
const MAX_VIDEOS = 10;

export const isVideoSlide = (s) => s?.kind === "clip" || (s?.kind === "art" && s.video !== undefined);
export const isVideoAsset = (name) => /\.mp4$/i.test(name);
/** The still that stands in for a video wherever only an image works: the dashboard, Read, a Reel cover. */
export const posterOf = (name) => name.replace(/\.mp4$/i, ".poster.jpg");
/** A few frames side by side, so whoever judges the slide can see the motion without playing it. */
export const framesOf = (name) => name.replace(/\.mp4$/i, ".frames.jpg");
const clampSeconds = (n) => Math.min(VIDEO_MAX, Math.max(VIDEO_MIN, Number(n) || VIDEO_MIN));
// Instagram loops a video slide, so a slide that ends as its last line lands snaps straight back to
// the start before anyone has read it. Each moving slide holds its finished state
// for about as long as its words take to read: a quarter second a word, 4 to 9 seconds.
const READ_WORDS_PER_SECOND = 4;
const HOLD_MIN = 4;
const HOLD_MAX = 9;
export const holdFor = (words) => Math.min(HOLD_MAX, Math.max(HOLD_MIN, words / READ_WORDS_PER_SECOND));
/** How long a moving slide runs: what it asked for, or its last animation plus the hold, whichever is longer. */
export const slideSeconds = (asked, lastAnimationMs, words) => clampSeconds(Math.max(Number(asked) || 0, lastAnimationMs / 1000 + holdFor(words)));

function ffmpeg(tool, args, feed) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { stdio: [feed ? "pipe" : "ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    child.on("error", (e) => reject(e.code === "ENOENT" ? new Error(`${tool} isn't installed, so video slides can't be made`) : e));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${tool} failed: ${err.trim().split("\n").slice(-3).join(" ")}`))));
    if (feed) {
      // If ffmpeg dies mid-stream the write fails too; the close handler carries the real reason.
      child.stdin.on("error", () => {});
      feed(child.stdin).then(() => child.stdin.end(), (e) => (child.kill(), reject(e)));
    }
  });
}

/** Codec, size and length of a video, as ffprobe reports them. */
export async function probeVideo(file) {
  const raw = await ffmpeg("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,pix_fmt,r_frame_rate:format=duration", "-of", "json", file]);
  const j = JSON.parse(raw);
  const v = j.streams?.[0] ?? {};
  const [num, den] = String(v.r_frame_rate ?? "0/1").split("/").map(Number);
  return { codec: v.codec_name, width: v.width, height: v.height, pixFmt: v.pix_fmt, fps: den ? num / den : 0, duration: Number(j.format?.duration) || 0 };
}

/**
 * Encode to the Instagram spec at the slide size. Audio is a silent track: carousels play muted, and
 * a video with no audio stream at all is one Instagram has been known to reject.
 */
async function encodeMp4(input, out, { seconds, filter, feed }) {
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    await ffmpeg("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", ...input,
      "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
      // Screenshots arrive as full-range JPEG. Players and Instagram expect TV range, so convert it
      // rather than let it be flagged full range (yuvj420p).
      "-map", "0:v:0", "-map", "1:a:0", "-vf", `${filter},setsar=1,fps=${FPS},scale=out_range=tv,format=yuv420p`, "-color_range", "tv", "-t", String(seconds), "-shortest",
      // maxrate keeps a 15 second slide near 15MB, far under Instagram's limits and quick for it to fetch.
      "-c:v", "libx264", "-preset", "medium", "-profile:v", "high", "-crf", "20", "-maxrate", "8M", "-bufsize", "16M", "-g", String(FPS * 2),
      "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
      "-movflags", "+faststart", "-use_editlist", "0", "-f", "mp4", tmp,
    ], feed);
    await fs.rename(tmp, out);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** The poster (the last frame, where the motion has landed) and the frame sheet, next to the video. */
async function stills(file) {
  const { duration } = await probeVideo(file);
  await ffmpeg("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(Math.max(0, duration - 0.1)), "-i", file, "-frames:v", "1", "-q:v", "3", posterOf(file)]);
  await ffmpeg("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-vf", `fps=4/${duration},scale=540:-2,tile=4x1`, "-frames:v", "1", "-q:v", "4", framesOf(file)]);
}

/**
 * A recording (a browser video, a screen capture) cut to a slide: 1080x1350, at most 15 seconds, silent.
 * `cover` fills the slide and crops the sides; `contain` keeps the whole frame on black.
 */
export async function transcodeClip(src, out, { start = 0, seconds = VIDEO_MAX, fit = "cover" } = {}) {
  const filter = fit === "contain"
    ? `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`
    : `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
  const len = clampSeconds(seconds);
  // Browser recordings often carry no duration in their header, so the length is checked on the result.
  await encodeMp4(["-ss", String(Math.max(0, Number(start) || 0)), "-t", String(len), "-i", src], out, { seconds: len, filter });
  const info = await probeVideo(out);
  if (info.duration < VIDEO_MIN - 0.05) {
    await fs.rm(out, { force: true });
    throw new Error(`that clip is only ${info.duration.toFixed(1)}s from where it starts. Instagram needs at least ${VIDEO_MIN}s`);
  }
  await stills(out);
  return info;
}

// A carousel turned into a Reel, so it can carry a song from Instagram's library (only Reels can).
const REEL_W = 1080;
const REEL_H = 1920;
const REEL_STILL_SECONDS = 4;
const REEL_MAX_SECONDS = 90;

/**
 * Every slide in order as one 9:16 video: each slide whole in the middle, over a blurred, darkened copy
 * of itself so the frame is filled without cropping a word. A still slide holds 4 seconds; a moving one
 * plays through. Silent: the song is attached by Instagram (src/instagram.ts publishReel).
 */
export async function renderReel(dir, assets, out) {
  const parts = [];
  const filter = `split[a][b];[a]scale=${REEL_W}:${REEL_H}:force_original_aspect_ratio=increase,crop=${REEL_W}:${REEL_H},boxblur=40:3,eq=brightness=-0.18[bg];[b]scale=${W}:${H}[fg];[bg][fg]overlay=0:${(REEL_H - H) / 2}`;
  let total = 0;
  try {
    for (const [i, name] of assets.entries()) {
      if (total >= REEL_MAX_SECONDS) break;
      const src = path.join(dir, name);
      const video = isVideoAsset(name);
      const seconds = Math.min(REEL_MAX_SECONDS - total, video ? (await probeVideo(src)).duration : REEL_STILL_SECONDS);
      const part = `${out}.part${i}.mp4`;
      parts.push(part);
      await encodeMp4(video ? ["-i", src] : ["-loop", "1", "-framerate", String(FPS), "-i", src], part, { seconds, filter });
      total += seconds;
    }
    const list = `${out}.parts.txt`;
    await fs.writeFile(list, parts.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join("\n"));
    try {
      // Every part came out of encodeMp4 with the same settings, so they join without re-encoding.
      await ffmpeg("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", out]);
    } finally {
      await fs.rm(list, { force: true });
    }
  } finally {
    await Promise.all(parts.map((p) => fs.rm(p, { force: true })));
  }
  return { seconds: total };
}

/** Pin every CSS animation on the page to one moment, so frames come out evenly spaced however slow the capture. */
const seek = (page, ms) => page.evaluate((t) => {
  for (const a of document.getAnimations()) {
    a.pause();
    a.currentTime = t;
  }
}, ms);

/**
 * Record an art slide's CSS animation frame by frame. A real-time screen recording drops frames
 * whenever the machine is busy; stepping the animation clock can't, so the result is smooth every time.
 */
async function recordSlide(page, seconds, out) {
  const frames = Math.round(seconds * FPS);
  await encodeMp4(["-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-"], out, {
    seconds,
    filter: `scale=${W}:${H}`,
    feed: async (stdin) => {
      for (let i = 0; i < frames; i++) {
        await seek(page, (i * 1000) / FPS);
        if (!stdin.write(await page.screenshot({ type: "jpeg", quality: 95 }))) await Promise.race([once(stdin, "drain"), once(stdin, "close")]);
        // ffmpeg quit early. Its own exit reports why, so just stop feeding it.
        if (stdin.destroyed) return;
      }
    },
  });
  await stills(out);
}

/*
 * The account's profile photo, for {{avatar}} in a slide's header. One file beside the cards
 * (data/content/avatar.jpg), so every post uses the same face and a new photo changes them all.
 */
// Not a valid logo slug, so a {{logo:...}} placeholder can never reach it.
const AVATAR = "__avatar";
const BLANK = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
async function avatarUri(dir) {
  const file = path.resolve(dir, "..", "..", "avatar.jpg");
  return fs.readFile(file).then((b) => `data:image/jpeg;base64,${b.toString("base64")}`, () => undefined);
}

async function dataUri(dir, name) {
  const type = /\.png$/i.test(name) ? "image/png" : "image/jpeg";
  return `data:${type};base64,${(await fs.readFile(path.join(dir, name))).toString("base64")}`;
}

/**
 * Render every slide to dir as 01.jpg, 02.mp4... in posting order. Screenshots carry no metadata.
 * A video slide also leaves NN.poster.jpg and NN.frames.jpg beside it. Returns the slide file names.
 */
export async function renderCarousel(spec, dir) {
  const problems = validateCarousel(spec);
  if (problems.length) throw new Error(problems.join("; "));
  await fs.mkdir(dir, { recursive: true });
  const logos = await loadLogos(spec);
  logos[AVATAR] = await avatarUri(dir);

  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1, javaScriptEnabled: false });
    // Fonts are the only thing a slide may fetch. Logos arrive already inlined.
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return /^(https:\/\/fonts\.(googleapis|gstatic)\.com\/|data:)/.test(url) ? route.continue() : route.abort();
    });
    const names = [];
    for (const [i, slide] of spec.slides.entries()) {
      const num = String(i + 1).padStart(2, "0");
      if (slide.kind === "clip") {
        // Already cut to the slide spec by add_artifact. Copied, so slides stay numbered in posting order.
        const name = `${num}.mp4`;
        const src = path.join(dir, path.basename(slide.clip));
        await fs.copyFile(src, path.join(dir, name)).catch(() => {
          throw new Error(`slide ${i + 1}: no clip called ${slide.clip}. Add it with add_artifact first`);
        });
        await stills(path.join(dir, name));
        names.push(name);
        continue;
      }
      const media = slide.image ? await dataUri(dir, slide.image) : undefined;
      const html = slideHtml(slide, { index: i + 1, total: spec.slides.length, footer: spec.footer, media, logos });
      await page.setContent(html, { waitUntil: "networkidle" });
      let seconds = slide.kind === "art" && slide.video !== undefined ? clampSeconds(slide.video.seconds) : 0;
      if (seconds) {
        const { end, words } = await page.evaluate(() => {
          let end = 0;
          for (const a of document.getAnimations()) {
            const t = a.effect?.getComputedTiming?.();
            if (t && Number.isFinite(t.endTime)) end = Math.max(end, t.endTime);
          }
          return { end, words: (document.querySelector(".art")?.innerText ?? "").split(/\s+/).filter(Boolean).length };
        });
        seconds = slideSeconds(slide.video.seconds, end, words);
      }
      // A moving slide is checked as it ends, once everything has animated into place.
      if (seconds) await seek(page, seconds * 1000);
      const check = await page.evaluate(async ({ min, margin, width, height, SOFT_MAX }) => {
        // Browsers only fetch weights a page uses, so ask for the ones the check below looks at.
        await Promise.all([document.fonts.load('600 70px "Poppins"'), document.fonts.load('400 19px "JetBrains Mono"')]);
        await document.fonts.ready;
        const zone = document.querySelector(".body, .src");
        const hook = document.querySelector(".hook");
        // On a slide Maker designed, check every piece of text is readable on a phone and on the slide.
        const small = [];
        const off = [];
        const art = document.querySelector(".art");
        if (art) {
          const walker = document.createTreeWalker(art, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const text = n.textContent.trim();
            const style = getComputedStyle(n.parentElement);
            if (!text || style.visibility === "hidden" || style.display === "none" || n.parentElement.closest("[data-decor]")) continue;
            const range = document.createRange();
            range.selectNodeContents(n);
            const box = range.getBoundingClientRect();
            if (parseFloat(style.fontSize) < min) small.push(text.slice(0, 30));
            if (box.left < margin || box.top < margin || box.right > width - margin || box.bottom > height - margin) off.push(text.slice(0, 30));
          }
        }
        // A picture blown up past its own pixels reads as blurry on a phone. Slides render at 1x, so a
        // picture needs at least as many pixels as it fills; small ones (logos, the avatar) are left out.
        const soft = [];
        for (const img of document.images) {
          const r = img.getBoundingClientRect();
          if (!img.naturalWidth || Math.max(r.width, r.height) < 240) continue;
          const sx = r.width / img.naturalWidth, sy = r.height / img.naturalHeight;
          const fit = getComputedStyle(img).objectFit;
          const scale = fit === "contain" || fit === "scale-down" ? Math.min(sx, sy) : fit === "none" ? 1 : Math.max(sx, sy);
          if (scale > SOFT_MAX) soft.push({ natural: img.naturalWidth, shown: Math.round(r.width), scale: Math.round(scale * 10) / 10 });
        }
        const paper = document.querySelector(".paper");
        const out = (e) => !!e && (e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1);
        return {
          fonts: document.fonts.check('600 70px "Poppins"') && document.fonts.check('400 19px "JetBrains Mono"'),
          // A cover's headline must stay below the wordmark and clear of the face.
          overflow: out(zone) || out(paper) || (!!hook && hook.getBoundingClientRect().top < 640),
          broken: [...document.images].filter((i) => !i.complete || !i.naturalWidth).length,
          small,
          off,
          soft,
        };
      }, { min: ART_MIN_FONT, margin: ART_MARGIN, width: W, height: H, SOFT_MAX });
      if (!check.fonts && slide.kind !== "art") throw new Error(`slide ${i + 1}: brand fonts didn't load`);
      if (check.small.length) throw new Error(`slide ${i + 1}: text under ${ART_MIN_FONT}px won't read on a phone: "${check.small[0]}". Mark purely decorative text with data-decor`);
      if (check.off.length) throw new Error(`slide ${i + 1}: text too close to the edge or off the slide: "${check.off[0]}"`);
      if (check.overflow) throw new Error(`slide ${i + 1}: content doesn't fit, so shorten it`);
      if (check.broken) throw new Error(`slide ${i + 1}: an image didn't load`);
      if (check.soft.length) {
        const { natural, shown, scale } = check.soft[0];
        throw new Error(`slide ${i + 1}: a picture ${natural}px wide is shown ${shown}px wide (${scale}x), so it will look blurry. Capture it sharper with capture_page, find a bigger copy, or show it smaller (imageHeight)`);
      }
      if (seconds) {
        const name = `${num}.mp4`;
        await recordSlide(page, seconds, path.join(dir, name));
        names.push(name);
        continue;
      }
      const name = `${num}.jpg`;
      await page.screenshot({ path: path.join(dir, name), type: "jpeg", quality: 92 });
      names.push(name);
    }
    return names;
  } finally {
    await browser.close();
  }
}

/** For src/captures.mjs and src/dump.mjs, which cut the owner's own recordings rather than render slides. */
export { ffmpeg as runTool, stills, encodeMp4 };
