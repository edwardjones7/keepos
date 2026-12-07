// The business's med spa lead list: discovery, enrichment and the store. Shared by src/leads-mcp.mjs
// (Scraper's and Cadence's tools) and the dashboard (src/web.ts), so both see the same rows.
//
// Every source is free and needs no key: OpenStreetMap (Nominatim + Overpass) to find spas, the
// spa's own site, the CMS NPI Registry (an official record of who runs a medical practice), and
// DNS MX records to check an email's domain takes mail. Nothing here contacts a business: it
// only reads public pages, and never submits a form.
//
// The model picks the owner and email, but code checks them: a saved email must appear on a page
// we crawled or on the source page it cites, and a saved owner's surname must appear on their cited
// page or in the NPI record. Anything that fails stays UNVERIFIED and can't be marked ready to send.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";

// Sites get a browser-like agent so they don't serve a bot wall; the open data APIs get a plain
// one, because Overpass rejects anything posing as a browser (406).
const UA = "Mozilla/5.0 (compatible; RookLeadResearch/1.0; personal use)";
const API_UA = "Rook-lead-research/1.0 (personal use)";
const MAX_BYTES = 1_500_000;
const MAX_PAGES = 8;

export const STATUSES = ["researching", "unverified", "qualified", "ready", "contacted", "replied", "booked", "skip"];
// Big chains buy software centrally, so the owner can't say yes. The business sells to independents.
const CHAINS = ["ideal image", "laseraway", "ever/body", "everbody", "skin laundry", "sono bello", "milan laser", "body sculpt", "hand & stone", "massage envy", "european wax", "glo30", "the lift bar", "alchemy 43", "heyday", "skinspirit", "ever body", "sev laser", "laser away", "american laser skincare", "sona medspa", "nuyu", "restore hyper wellness", "the drip bar", "vive iv"];

// ---------- store ----------

const dir = (dataDir) => path.join(dataDir, "leads");
const storeFile = (dataDir) => path.join(dir(dataDir), "leads.json");

export async function readLeads(dataDir) {
  try {
    return JSON.parse(await fs.readFile(storeFile(dataDir), "utf8"));
  } catch {
    return {};
  }
}
async function writeLeads(dataDir, db) {
  await fs.mkdir(dir(dataDir), { recursive: true });
  const tmp = storeFile(dataDir) + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(db, null, 1));
  await fs.rename(tmp, storeFile(dataDir));
}
// The MCP server and the dashboard both write the file, from different processes. Each write is a
// read-modify-rename, so the window is a few milliseconds; a per-process queue covers parallel tool calls.
let queue = Promise.resolve();
export function updateLeads(dataDir, fn) {
  const run = queue.then(async () => {
    const db = await readLeads(dataDir);
    const out = await fn(db);
    await writeLeads(dataDir, db);
    return out;
  });
  queue = run.catch(() => {});
  return run;
}

export function domainOf(url) {
  return new URL(normalizeUrl(url)).hostname.replace(/^www\./, "").toLowerCase();
}
export const idFor = (domain) => crypto.createHash("sha1").update(domain).digest("hex").slice(0, 6);
function normalizeUrl(url) {
  let s = String(url || "").trim();
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http and https sites.");
  return u.toString();
}

// ---------- safe fetching ----------

/**
 * Rook runs on a box with a dashboard and other services on the tailnet, and the URLs here come
 * from the model, which reads untrusted pages. So only public addresses on the normal ports, and
 * every redirect hop is checked again.
 */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}
async function assertPublic(u) {
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http and https.");
  if (u.port && !["80", "443"].includes(u.port)) throw new Error("Only the standard web ports.");
  if (u.username || u.password) throw new Error("No credentials in URLs.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error(`${host} isn't a public address.`);
}

export async function safeFetch(url, { accept = "text/html,application/xhtml+xml,*/*;q=0.5", method = "GET", body, headers = {} } = {}) {
  let u = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(u);
    const res = await fetch(u, { method, body, redirect: "manual", headers: { "user-agent": UA, accept, ...headers }, signal: AbortSignal.timeout(15_000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      u = new URL(res.headers.get("location"), u);
      method = "GET";
      body = undefined;
      continue;
    }
    const reader = res.body?.getReader();
    const chunks = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    return { status: res.status, ok: res.ok, url: u.toString(), text: Buffer.concat(chunks).toString("utf8") };
  }
  throw new Error("Too many redirects.");
}

// ---------- page parsing ----------

const decodeEntities = (s) =>
  s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
export function pageText(html) {
  return decodeEntities(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|section)>/gi, "\n").replace(/<[^>]+>/g, " "))
    .replace(/[ \t\f\v\r]+/g, " ").replace(/\n\s*/g, "\n").trim();
}
/** Undo the usual hiding: "jane [at] spa [dot] com", "jane(at)spa.com". */
const unhide = (s) => s.replace(/\s*[[(]\s*at\s*[\])]\s*/gi, "@").replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, ".");
const EMAIL = /[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9.-]+\.[a-z]{2,24}/gi;
const JUNK_EMAIL = /\.(png|jpe?g|gif|webp|svg|css|js)$|@(example|domain|email|sentry|wixpress|sentry-next|godaddy|squarespace|yourdomain|doe|test|company|website|mysite|yoursite)\.|^(name|email|your|user|john|jane|johndoe|janedoe|someone|test)@/i;
export function emailsIn(html) {
  const found = new Set();
  for (const m of html.matchAll(/mailto:([^"'?>\s]+)/gi)) found.add(decodeURIComponent(m[1]).toLowerCase());
  // Visible text only: scripts carry library authors' and vendors' addresses (jack@greensock.com).
  for (const m of unhide(pageText(html)).matchAll(EMAIL)) found.add(m[0].toLowerCase());
  const list = [...found].map((e) => e.replace(/\.$/, "")).filter((e) => !JUNK_EMAIL.test(e));
  // Markup splits an address across tags ("i<span>nfo@..."), leaving a clipped copy next to the real one.
  return list.filter((e) => !list.some((o) => o !== e && o.endsWith(e)));
}
const GENERIC_BOX = /^(info|hello|contact|office|admin|front ?desk|frontdesk|reception|appointments?|booking|book|schedule|support|team|spa|care|concierge|inquiries|enquiries|help|sales|marketing|billing|noreply|no-reply)@/i;
export const isGeneric = (email) => GENERIC_BOX.test(email);

// Matched only inside href="...": anywhere else in the source, xmlns:fb="http://www.facebook.com/2008/fbml"
// reads as a Facebook page called "2008".
const SOCIAL = {
  instagram: /href=["']https?:\/\/(?:www\.)?instagram\.com\/(?!p\/|reel\/|explore\/|accounts\/)[\w.]{2,}/i,
  facebook: /href=["']https?:\/\/(?:www\.|m\.|web\.)?facebook\.com\/(?:profile\.php\?id=\d+|(?!sharer|share|tr\b|plugins|dialog|2008|groups|events|watch|hashtag|login)[\w.-]{2,})/i,
  tiktok: /href=["']https?:\/\/(?:www\.)?tiktok\.com\/@[\w.]+/i,
  linkedin: /href=["']https?:\/\/(?:www\.)?linkedin\.com\/(?:company|in)\/[\w-]+/i,
  youtube: /href=["']https?:\/\/(?:www\.)?youtube\.com\/(?:@[\w.-]+|channel\/[\w-]+)/i,
};
const BOOKING = { Boulevard: /joinblvd\.com|blvd\.co|boulevard\.io/i, Vagaro: /vagaro\.com/i, Mindbody: /mindbodyonline\.com|mindbody\.io|healcode/i, Zenoti: /zenoti\.com/i, Mangomint: /mangomint\.com/i, GlossGenius: /glossgenius\.com/i, "Square Appointments": /squareup\.com\/appointments|square\.site\/book/i, AestheticsPro: /aestheticspro\.com/i, Jane: /\.janeapp\.com/i, Acuity: /acuityscheduling\.com/i, Calendly: /calendly\.com/i, PatientNow: /patientnow\.com/i, Nextech: /nextech\.com/i, Fresha: /fresha\.com/i, Booker: /booker\.com/i, Moxie: /joinmoxie\.com/i, Schedulicity: /schedulicity\.com/i };
// Something already answering their leads: the sharper "you have X but it doesn't call back in 30s" angle, or a reason it's a weaker fit.
const RESPONDERS = { Podium: /podium\.com/i, Birdeye: /birdeye\.com/i, Weave: /getweave\.com|weave\.com\/widget/i, Intercom: /intercom(cdn)?\.io/i, Drift: /drift\.com|js\.driftt\.com/i, Tidio: /tidio\.co/i, LiveChat: /livechatinc\.com/i, Tawk: /tawk\.to/i, "Facebook chat": /xfbml\.customerchat|fb-customerchat/i, HubSpot: /js\.hs-scripts\.com|hubspot/i, Zendesk: /zdassets\.com/i, "GoHighLevel": /leadconnectorhq\.com|msgsndr\.com|gohighlevel/i, Smith: /smith\.ai/i, Ruby: /ruby\.com\/chat/i, Klara: /klara\.com/i, NexHealth: /nexhealth\.com/i, Textline: /textline\.com/i, Keap: /infusionsoft|keap\.com|keap-forms/i, ActiveCampaign: /activehosted\.com|trackcmp\.net/i, Salesforce: /webto\.salesforce\.com/i, Zoho: /zohopublic|zcrm\.zoho/i, Pipedrive: /pipedrive\.com/i };
// Where a contact form's submissions land. A plain form builder emails the front desk and nothing
// chases the lead; a CRM form at least puts it somewhere a follow-up could start.
const PLAIN_FORMS = { "Contact Form 7": /wpcf7/i, "Gravity Forms": /gform_wrapper|gravityforms/i, WPForms: /wpforms/i, "Ninja Forms": /nf-form-cont|ninja-forms/i, "Elementor form": /elementor-form/i, "Divi form": /et_pb_contact_form/i, Formspree: /formspree\.io/i, Jotform: /jotform/i, Typeform: /typeform\.com/i, "Webflow form": /class=["'][^"']*\bw-form\b/i, Squarespace: /static1\.squarespace\.com/i, Wix: /static\.wixstatic\.com|wix\.com\/website/i, GoDaddy: /img1\.wsimg\.com/i };
const CRM_FORMS = { HubSpot: /hsforms|hbspt\.forms/i, GoHighLevel: /leadconnectorhq\.com\/widget\/form|msgsndr\.com/i, Keap: /infusionsoft|keap-forms/i, ActiveCampaign: /activehosted\.com/i, Salesforce: /webto\.salesforce\.com/i, Zoho: /forms\.zohopublic|zcrm\.zoho/i };
// Pages that look like where an ad sends people: a promo, an intro price, a new-client offer.
const OFFER = /special|offer|promo|deal|new[- ]?(client|patient)|intro(ductory)?|coupon|limited[- ]time|\$\s?\d{2,3}\b/i;

function trackers(html) {
  const out = {};
  const meta = html.match(/fbq\(\s*['"]init['"]\s*,\s*['"](\d{8,20})['"]/) || (/connect\.facebook\.net\/[^"']*fbevents\.js/.test(html) ? [null, "unknown id"] : null);
  if (meta) out.metaPixel = meta[1];
  const aw = html.match(/AW-\d{6,12}/);
  if (aw) out.googleAds = aw[0];
  else if (/googleadservices\.com\/pagead\/conversion/.test(html)) out.googleAds = "conversion tag";
  if (/analytics\.tiktok\.com|ttq\.load/.test(html)) out.tiktokPixel = true;
  const gtm = html.match(/GTM-[A-Z0-9]{4,10}/);
  if (gtm) out.gtm = gtm[0];
  const events = new Set();
  for (const m of html.matchAll(/fbq\(\s*['"]track(?:Custom)?['"]\s*,\s*['"](\w+)['"]/g)) {
    if (/^(Lead|Schedule|Contact|CompleteRegistration|SubmitApplication|SubmitForm|FormSubmit|Book)/i.test(m[1])) events.add(`Meta ${m[1]}`);
  }
  if (/send_to['"]?\s*:\s*['"]AW-\d+\/[\w-]+/.test(html)) events.add("Google Ads conversion");
  out.leadEvents = [...events];
  return out;
}

function forms(html) {
  const out = [];
  for (const m of html.matchAll(/<form\b[\s\S]*?<\/form>/gi)) {
    const f = m[0].toLowerCase();
    if (/type=["']?search|name=["']?(s|q|search)["'\s>]/.test(f) && !/email|phone|tel/.test(f)) continue;
    const fields = /(email|phone|tel)/.test(f);
    if (!fields) continue;
    out.push(/consult|appointment|book|treatment|service|interested/.test(f) ? "consult" : /newsletter|subscribe|signup|sign-up/.test(f) && !/phone|tel/.test(f) ? "newsletter" : "contact");
  }
  // Embedded form builders that render client side.
  if (/jotform|typeform|hsforms|gravityforms|wpforms|formstack|cognitoforms|leadconnectorhq\.com\/widget\/form/i.test(html)) out.push("embedded");
  return out;
}

function jsonLd(html) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const v = JSON.parse(m[1].trim());
      const walk = (x) => {
        if (Array.isArray(x)) return x.forEach(walk);
        if (!x || typeof x !== "object") return;
        if (x["@graph"]) walk(x["@graph"]);
        out.push(x);
      };
      walk(v);
    } catch {}
  }
  const biz = out.find((x) => /Business|MedicalClinic|DaySpa|HealthAndBeauty|Physician|MedicalOrganization|BeautySalon|LocalBusiness|Organization/.test([].concat(x["@type"] || []).join(" ")));
  if (!biz) return undefined;
  const person = (p) => [].concat(p || []).map((x) => (typeof x === "string" ? x : x?.name)).filter(Boolean);
  const addr = biz.address && typeof biz.address === "object" ? [].concat(biz.address)[0] : undefined;
  return {
    name: biz.name,
    phone: biz.telephone,
    city: addr?.addressLocality,
    state: addr?.addressRegion,
    rating: biz.aggregateRating ? { value: Number(biz.aggregateRating.ratingValue) || undefined, count: Number(biz.aggregateRating.reviewCount || biz.aggregateRating.ratingCount) || undefined } : undefined,
    founder: person(biz.founder),
    people: person(biz.employee).concat(person(biz.member)).slice(0, 6),
  };
}

const NAME = String.raw`(?:Dr\.?\s+)?[A-Z][a-z'’-]+(?:\s+[A-Z]\.)?\s+[A-Z][a-zA-Z'’-]+(?:-[A-Z][a-z]+)?`;
const CRED = String.raw`(?:,?\s*(?:MD|M\.D\.|DO|D\.O\.|NP|FNP-C|FNP|APRN|DNP|PA-C|PA|RN|BSN|MSN|CRNA|DDS|DMD|LE))+`;
// Capitalized words that sit next to "president" or "founded" but aren't people: titles, orgs, places, degrees, page furniture.
const NOT_A_NAME = /\b(Our|The|Meet|About|Medical|Founder|Owner|Contact|Book|Learn|Read|Call|Med|Spa|Vice|President|Society|Association|Academy|Board|Plastic|Surgeons?|Surgery|American|National|International|College|University|Institute|Center|Clinic|Aesthetics?|Skin|Laser|Beauty|Wellness|Health|Care|Director|Officer|Chief|Executive|Team|Staff|Services?|Treatments?|Injector|Nurse|Family|Practitioner|Physician|Certified|Licensed|Master|Masters|Master’s|Bachelor|Degree|NP|Arizona|Texas|Florida|California|Scottsdale|Phoenix|Cleveland|New|North|South|East|West|County|City|LLC|Inc|Group|Partners?|Award|Best|Top|View|Schedule|Today)\b/;
const ROLE = /(founder|co-founder|owner|founded|medical director|chief executive|ceo|president|proprietor|clinical director)/i;
/** Lines that tie a name to an ownership role, with the line as evidence. The model judges; code never picks. */
function ownerHints(text, url) {
  const out = [];
  for (const line of text.split(/\n|(?<=[.!?])\s+/)) {
    if (line.length > 400 || !ROLE.test(line)) continue;
    const names = line.match(new RegExp(`${NAME}(?:${CRED})?`, "g")) || [];
    for (const n of names) {
      if (NOT_A_NAME.test(n.replace(new RegExp(`${CRED}$`), ""))) continue;
      out.push({ name: n.replace(/\s+/g, " ").trim(), role: line.match(ROLE)[0].toLowerCase(), snippet: line.trim().slice(0, 180), url });
    }
  }
  return out;
}

const phonesIn = (html) => [...new Set([...html.matchAll(/tel:([+\d().\s-]{10,20})/gi)].map((m) => m[1].replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "")).filter((p) => p.length === 10))];

// ---------- free lookups ----------

export async function mxOk(domain) {
  try {
    return (await dns.resolveMx(domain)).length > 0;
  } catch {
    return false;
  }
}

/** CMS NPI Registry: practices register their authorized official, often the owner. Free, official, no key. */
export async function npiLookup(name, state) {
  const clean = String(name || "").replace(/[^\w\s'-]/g, " ").replace(/\b(llc|inc|pllc|pc|med ?spa|medspa|medical spa|and|the)\b/gi, " ").replace(/\s+/g, " ").trim();
  if (clean.length < 3) return [];
  // Search on the first two words (legal names insert "AND", "OF"...), then require the first three in the result.
  const words = clean.split(" ").slice(0, 3);
  const q = new URLSearchParams({ version: "2.1", enumeration_type: "NPI-2", organization_name: `${words.slice(0, 2).join(" ")}*`, limit: "20" });
  if (/^[A-Z]{2}$/i.test(state || "")) q.set("state", state.toUpperCase());
  try {
    const r = await fetch(`https://npiregistry.cms.hhs.gov/api/?${q}`, { headers: { "user-agent": API_UA }, signal: AbortSignal.timeout(15_000) });
    const j = await r.json();
    // The registry matches loosely ("DHH" finds "DHHS IHS PHOENIX"), so keep only orgs that contain every word whole.
    const whole = words.map((w) => new RegExp(`\\b${w.replace(/[^\w]/g, "")}\\b`, "i"));
    return (j.results || []).filter((x) => whole.every((re) => re.test(x.basic?.organization_name || ""))).slice(0, 5).map((x) => {
      const b = x.basic || {};
      const loc = (x.addresses || []).find((a) => a.address_purpose === "LOCATION") || {};
      const official = [b.authorized_official_name_prefix, b.authorized_official_first_name, b.authorized_official_last_name, b.authorized_official_credential].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      return {
        npi: x.number,
        org: b.organization_name,
        official: official || undefined,
        title: b.authorized_official_title_or_position,
        city: loc.city,
        state: loc.state,
        taxonomy: (x.taxonomies || []).find((t) => t.primary)?.desc,
        url: `https://npiregistry.cms.hhs.gov/provider-view/${x.number}`,
      };
    });
  } catch {
    return [];
  }
}

/** Med spas in a US city from OpenStreetMap. Coverage is partial, so Scraper also searches the web. */
export async function findSpas(city, state, limit = 25) {
  const q = new URLSearchParams({ format: "json", limit: "1", city, state, country: "us" });
  const geo = await (await fetch(`https://nominatim.openstreetmap.org/search?${q}`, { headers: { "user-agent": API_UA }, signal: AbortSignal.timeout(15_000) })).json();
  if (!geo[0]) throw new Error(`OpenStreetMap doesn't know ${city}, ${state}. Check the spelling, or search the web instead.`);
  const [s, n, w, e] = geo[0].boundingbox.map(Number);
  // Pad small city boxes a little so the suburbs' spas count.
  const pad = 0.05;
  const bbox = [s - pad, w - pad, n + pad, e + pad].map((x) => x.toFixed(4)).join(",");
  const pattern = "med ?spa|medical spa|medispa|aesthetic|injectables|botox|rejuvenation|laser|skin clinic|wellness spa";
  const query = `[out:json][timeout:25];(nwr["name"~"${pattern}",i](${bbox});nwr["beauty"~"medical|aesthetic|laser",i](${bbox}););out tags center ${Math.min(200, limit * 4)};`;
  const r = await fetch("https://overpass-api.de/api/interpreter", { method: "POST", body: new URLSearchParams({ data: query }), headers: { "user-agent": API_UA }, signal: AbortSignal.timeout(40_000) });
  if (!r.ok) throw new Error(`OpenStreetMap search failed (${r.status}). Try again in a minute, or search the web.`);
  const els = (await r.json()).elements || [];
  const seen = new Set();
  const out = [];
  for (const el of els) {
    const t = el.tags || {};
    if (!t.name || seen.has(t.name.toLowerCase())) continue;
    if (/hair|nail|barber|tattoo|tanning|laser tag|car wash|pet|dog/i.test(`${t.name} ${t.shop || ""}`)) continue;
    seen.add(t.name.toLowerCase());
    out.push({
      name: t.name,
      website: t.website || t["contact:website"],
      phone: t.phone || t["contact:phone"],
      email: t.email || t["contact:email"],
      address: [t["addr:housenumber"], t["addr:street"], t["addr:city"]].filter(Boolean).join(" ") || undefined,
      chain: isChain(t.name) || Boolean(t.brand),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export const isChain = (name) => CHAINS.some((c) => String(name || "").toLowerCase().includes(c));

// ---------- enrichment ----------

const INNER = /about|team|staff|meet|provider|our-story|story|founder|owner|director|contact|location|consult|book|appointment|bio/i;

/** Crawl a spa's site (a handful of pages on its own domain) and collect every fact with the page it came from. */
export async function crawl(url) {
  const start = normalizeUrl(url);
  const home = await safeFetch(start);
  if (!home.ok) throw new Error(home.status === 403 || home.status === 429 ? `The site blocks automated reads (${home.status}). Use WebFetch or search results for its details, and say so in the notes.` : `The site answered ${home.status}. Check the URL, or note that the spa has no working site.`);
  const origin = new URL(home.url);
  const host = origin.hostname.replace(/^www\./, "");
  const pages = [{ url: home.url, html: home.text }];
  const links = new Map();
  const offers = new Map();
  for (const m of home.text.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const u = new URL(decodeEntities(m[1]), origin);
      if (u.hostname.replace(/^www\./, "") !== host || !/^https?:$/.test(u.protocol)) continue;
      const label = `${u.pathname} ${pageText(m[2])}`;
      if (OFFER.test(label) && offers.size < 4) offers.set(u.origin + u.pathname, pageText(m[2]).slice(0, 60) || u.pathname);
      if (INNER.test(label) && !/\.(pdf|jpe?g|png|zip)$/i.test(u.pathname)) links.set(u.origin + u.pathname, label);
    } catch {}
  }
  // Prefer about/team pages (owner) and contact (email) over booking pages.
  const rank = (l) => (/about|team|meet|founder|owner|story|director|bio/i.test(l) ? 0 : /contact/i.test(l) ? 1 : 2);
  const next = [...links.entries()].sort((a, b) => rank(a[1]) - rank(b[1])).map(([u]) => u).filter((u) => u !== home.url).slice(0, MAX_PAGES - 1);
  for (const guess of ["/about", "/contact"]) if (next.length < MAX_PAGES - 1 && ![...links.keys()].some((u) => u.includes(guess))) next.push(origin.origin + guess);
  const fetched = await Promise.all(next.map((u) => safeFetch(u).catch(() => null)));
  for (const f of fetched) if (f?.ok && f.text) pages.push({ url: f.url, html: f.text });

  const emailSource = {};
  const owners = [];
  const social = {};
  const booking = new Set();
  const responders = new Set();
  const formKinds = new Set();
  let track = {};
  const leadEvents = new Set();
  const plainForms = new Set();
  const crmForms = new Set();
  let ld;
  const phones = new Set();
  for (const p of pages) {
    for (const e of emailsIn(p.html)) emailSource[e] ??= p.url;
    owners.push(...ownerHints(pageText(p.html), p.url));
    for (const [k, re] of Object.entries(SOCIAL)) {
      const m = p.html.match(re);
      if (m && !social[k]) social[k] = m[0].replace(/^href=["']/i, "").replace(/^http:/, "https:");
    }
    for (const [k, re] of Object.entries(BOOKING)) if (re.test(p.html)) booking.add(k);
    for (const [k, re] of Object.entries(RESPONDERS)) if (re.test(p.html)) responders.add(k);
    for (const f of forms(p.html)) formKinds.add(f);
    const t = trackers(p.html);
    for (const e of t.leadEvents) leadEvents.add(e);
    delete t.leadEvents;
    track = { ...t, ...track };
    for (const [k, re] of Object.entries(PLAIN_FORMS)) if (re.test(p.html)) plainForms.add(k);
    for (const [k, re] of Object.entries(CRM_FORMS)) if (re.test(p.html)) crmForms.add(k);
    ld ??= jsonLd(p.html);
    for (const ph of phonesIn(p.html)) phones.add(ph);
  }
  const title = (home.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/\s+/g, " ").trim();
  const emails = await Promise.all(
    Object.entries(emailSource).slice(0, 12).map(async ([email, src]) => ({ email, source: src, generic: isGeneric(email), mx: await mxOk(email.split("@")[1]) })),
  );
  const uniqOwners = [];
  for (const o of owners) if (!uniqOwners.some((u) => u.name === o.name)) uniqOwners.push(o);
  return {
    url: home.url,
    domain: host,
    title: decodeEntities(title).slice(0, 120),
    pagesRead: pages.map((p) => p.url),
    emails,
    phones: [...phones].slice(0, 4),
    ownerHints: uniqOwners.slice(0, 6),
    social,
    booking: [...booking],
    responders: [...responders],
    forms: [...formKinds],
    trackers: { ...track, leadEvents: [...leadEvents] },
    offers: [...offers].map(([url, label]) => ({ url, label })),
    formsTo: { crm: [...crmForms], plain: [...plainForms] },
    schema: ld,
  };
}

// ---------- scoring ----------

/** Nothing on the site would chase a new lead: no chat, texting or CRM tool, and forms don't go to a CRM. */
export const noFollowUp = (ev) => Boolean(ev) && !ev.responders?.length && !ev.formsTo?.crm?.length;
/** How sure we are they pay for leads: 3 = ads live in the Ad Library, 2 = a pixel tracks form fills, 1 = a pixel is installed. */
export function adLevel(l) {
  if (l.ads?.by === "apify" && l.ads.runs !== "not checked") return l.ads.runs === "yes" ? 3 : 0;
  if (l.ads?.runs === "yes") return 3;
  const t = l.evidence?.trackers || {};
  return t.leadEvents?.length ? 2 : t.metaPixel || t.googleAds || t.tiktokPixel ? 1 : 0;
}

/**
 * Fit for the business's speed-to-lead offer, out of 10, with the reasons shown on the dashboard.
 * The pain the product fixes is paying for leads that nobody calls back in time, so ad spend and the
 * missing follow-up carry most of the weight; reachability matters, but any spa can be reached.
 * Weights are a first guess, to revise once replies show what matters.
 */
export function score(l) {
  const why = [];
  let s = 0;
  const ads = adLevel(l);
  if (ads === 3) why.push(l.ads?.count ? `${l.ads.count} live ad${l.ads.count === 1 ? "" : "s"}` : "running ads now");
  if (ads === 2) why.push("pixel tracks form fills");
  if (ads === 1) why.push("ad pixel installed");
  s += ads;
  const capture = l.evidence?.forms?.some((f) => f !== "newsletter") || l.evidence?.offers?.length || l.ads?.instantForm;
  if (capture) { s += 1; why.push(l.ads?.instantForm ? "Meta instant forms" : l.evidence?.offers?.length ? "offer page" : "lead form"); }
  const gap = noFollowUp(l.evidence);
  if (gap) { s += 2; why.push("nothing follows up"); }
  if (l.owner?.verified) { s += 1; why.push("owner confirmed"); }
  if (l.email?.verified) { s += 1; why.push("verified email"); if (!l.email.generic) { s += 1; why.push("personal inbox"); } }
  if ((l.reviews?.count || 0) >= 50) { s += 1; why.push(`${l.reviews.count} reviews`); }
  // The exact buyer: money going into ads, a way in for leads, and nothing to call them back.
  const hot = ads >= 2 && Boolean(capture) && gap && !l.chain;
  if (l.chain) { s = Math.min(s, 2); why.push("chain"); }
  return { score: Math.min(10, s), why, hot };
}

function statusFor(l) {
  if (["ready", "contacted", "replied", "booked", "skip"].includes(l.status)) return l.status;
  if (!l.saved) return "researching";
  return l.email?.verified && l.owner?.verified && !l.chain ? "qualified" : "unverified";
}

// ---------- operations used by the tools ----------

export async function enrich(dataDir, { url, name, state }) {
  const ev = await crawl(url);
  const bizName = name || ev.schema?.name || ev.title.split(/[|–—-]/)[0].trim();
  const npi = await npiLookup(bizName, state || ev.schema?.state);
  ev.npi = npi.slice(0, 3);
  const id = idFor(ev.domain);
  const lead = await updateLeads(dataDir, (db) => {
    const l = (db[id] ??= { id, domain: ev.domain, createdAt: Date.now(), status: "researching" });
    Object.assign(l, { name: l.name || bizName, url: ev.url, evidence: ev, chain: isChain(bizName), enrichedAt: Date.now(), updatedAt: Date.now() });
    if (!l.city && ev.schema?.city) l.city = ev.schema.city;
    if (!l.state && (ev.schema?.state || state)) l.state = ev.schema?.state || state;
    Object.assign(l, score(l));
    l.status = statusFor(l);
    return structuredClone(l);
  });
  return lead;
}

/** Does the page at `src` (or a page we already crawled) actually contain `needle`? */
async function seenOn(src, needle) {
  if (!src || !needle) return false;
  try {
    const page = await safeFetch(src);
    return page.ok && unhide(pageText(page.text) + " " + page.text).toLowerCase().includes(needle.toLowerCase());
  } catch {
    return false;
  }
}

export async function saveLead(dataDir, a) {
  const domain = domainOf(a.url);
  const id = idFor(domain);
  const db = await readLeads(dataDir);
  const base = db[id];
  if (!base?.evidence) throw new Error(`Run enrich on ${domain} first, so the facts come from the site and not from memory.`);
  const ev = base.evidence;
  const notes = [];

  let email;
  if (a.email && !/^unverified$/i.test(a.email)) {
    const e = String(a.email).trim().toLowerCase();
    const crawled = ev.emails.find((x) => x.email === e);
    const verified = Boolean(crawled) || (await seenOn(a.email_source, e));
    const mx = crawled?.mx ?? (await mxOk(e.split("@")[1] || ""));
    email = { address: e, source: crawled?.source || a.email_source, verified: verified && mx, generic: isGeneric(e), mx };
    if (!verified) notes.push(`email ${e} wasn't found on the site or on ${a.email_source || "a cited page"}, so it's UNVERIFIED`);
    else if (!mx) notes.push(`${e.split("@")[1]} has no mail server, so the email is UNVERIFIED`);
  }

  let owner;
  if (a.owner && !/^unverified$/i.test(a.owner)) {
    const full = String(a.owner).replace(/\s+/g, " ").trim().slice(0, 80);
    const surname = full.replace(new RegExp(CRED + "$"), "").replace(/^Dr\.?\s+/i, "").trim().split(" ").pop();
    const inNpi = ev.npi?.find((r) => r.official && r.official.toLowerCase().includes(surname.toLowerCase()));
    const inHints = ev.ownerHints?.find((h) => h.name.toLowerCase().includes(surname.toLowerCase()));
    const verified = Boolean(inNpi) || (await seenOn(a.owner_source || inHints?.url, surname));
    owner = { name: full, source: a.owner_source || inHints?.url || inNpi?.url, role: a.owner_role || inHints?.role || inNpi?.title, verified };
    if (!verified) notes.push(`owner ${full} wasn't found on ${a.owner_source || "a cited page"} or in the NPI registry, so it's UNVERIFIED`);
  }

  const lead = await updateLeads(dataDir, (db2) => {
    const l = db2[id];
    Object.assign(l, {
      name: String(a.name || l.name).slice(0, 120),
      city: a.city || l.city,
      state: a.state || l.state,
      // The business tests one offer across several kinds of business, so each row says which list it's on.
      ...(a.niche ? { niche: String(a.niche).toLowerCase().trim().slice(0, 40) } : {}),
      saved: true,
      savedAt: Date.now(),
      updatedAt: Date.now(),
      ...(email ? { email } : {}),
      ...(owner ? { owner } : {}),
      ...(a.reviews != null ? { reviews: { count: Number(a.reviews) || 0, rating: Number(a.rating) || undefined, source: a.reviews_source } } : {}),
      // An Ad Library check from code outranks what the model saw.
      ...(a.runs_ads && l.ads?.by !== "apify" ? { ads: { runs: ["yes", "no"].includes(a.runs_ads) ? a.runs_ads : "not checked", source: a.ads_source } } : {}),
      ...(a.notes ? { notes: String(a.notes).slice(0, 400) } : {}),
      checks: notes,
    });
    Object.assign(l, score(l));
    l.status = statusFor(l);
    return structuredClone(l);
  });
  return lead;
}

/** Only a qualified lead can go on the send list. Called by Cadence's tool and the dashboard. */
export async function setStatus(dataDir, id, status, note) {
  if (!STATUSES.includes(status) || status === "researching") throw new Error(`Status must be one of: ${STATUSES.slice(1).join(", ")}.`);
  return updateLeads(dataDir, (db) => {
    const l = db[id];
    if (!l) throw new Error(`No lead ${id}.`);
    if (status === "ready" && !(l.email?.verified && l.owner?.verified)) throw new Error(`${l.name} isn't verified (owner and email), so it can't go on the send list.`);
    if (status === "qualified" || status === "unverified") {
      l.status = "researching";
      l.status = statusFor(l);
    } else l.status = status;
    if (note) l.statusNote = String(note).slice(0, 200);
    l.updatedAt = Date.now();
    return structuredClone(l);
  });
}

// ---------- live Meta ads (Apify) ----------

// Meta's own Ad Library API only covers political ads and ads shown in the EU, so a US spa's ads
// need the public Ad Library page. Apify's official scraper reads it; we pay per ad returned.
const APIFY = "https://api.apify.com/v2";
const ACTOR = "apify~facebook-ads-scraper";
const ADS_PER_SPA = 6; // enough to see the offer, the CTA and how long they've run, for about 4 cents
const adLibraryUrl = (o) =>
  o.pageId
    ? `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&view_all_page_id=${encodeURIComponent(o.pageId)}`
    : `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=${encodeURIComponent(o.q)}&search_type=keyword_unordered`;
// CTAs that usually open a Meta instant form rather than a website. A guess from the button, so it's labelled "likely".
const FORM_CTAS = /^(SIGN_UP|GET_QUOTE|APPLY_NOW|SUBSCRIBE|GET_OFFER|BOOK_NOW|BOOK_TRAVEL|CONTACT_US|REQUEST_TIME|GET_STARTED)$/;

/**
 * A name search returns other advertisers too, and spa names lean on their town and generic words:
 * "Springfield Medical & Aesthetics Center" must not match "Springfield Aesthetics Academy". So most of
 * the shorter name has to appear in the other, and a one-word match only counts if that word is distinctive.
 */
const GENERIC = /^(the|and|of|med|spa|medspa|medical|skin|laser|aesthetics?|aesthetic|center|centre|clinic|beauty|wellness|studio|institute|group|llc|inc)$/;
export function sameBusiness(a, b) {
  const words = (s) => String(s || "").toLowerCase().replace(/&/g, " ").split(/[^a-z0-9]+/).filter(Boolean);
  const x = words(a), y = words(b);
  if (!x.length || !y.length) return false;
  const shared = x.filter((w) => y.includes(w));
  if (shared.length / Math.min(x.length, y.length) < 0.75) return false;
  return shared.length >= 2 || shared.some((w) => w.length > 4 && !GENERIC.test(w));
}

async function apify(pathname, token, init = {}) {
  const r = await fetch(`${APIFY}${pathname}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers || {}) }, signal: AbortSignal.timeout(300_000) });
  if (r.status === 401) throw new Error("Apify rejected the token. The owner needs to check APIFY_TOKEN in the server's .env.");
  if (!r.ok) throw new Error(`Apify answered ${r.status}. Try again later; mark ads as not checked for now.`);
  return r.json();
}

/**
 * Stay on the free plan: read this month's usage from Apify itself before every check and stop
 * at APIFY_MONTHLY_USD (default $4.50 of the $5 free credit), so a long batch can't run up a bill.
 */
export async function apifyBudget(token = process.env.APIFY_TOKEN) {
  if (!token) return undefined;
  const cap = Math.min(Number(process.env.APIFY_MONTHLY_USD) || 4.5, 5);
  const { data } = await apify("/users/me/limits", token);
  return { used: Number(data?.current?.monthlyUsageUsd) || 0, cap, resets: data?.monthlyUsageCycle?.endAt };
}

export async function metaAds(dataDir, idOrUrl) {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error("Live ad checks aren't set up (no APIFY_TOKEN). Use the site's pixel signals and mark ads as not checked.");
  const db = await readLeads(dataDir);
  let l = db[idOrUrl];
  if (!l) try { l = db[idFor(domainOf(idOrUrl))]; } catch {}
  if (!l?.evidence) throw new Error("Enrich the spa first, so there's a Facebook page to look up.");
  const budget = await apifyBudget(token);
  if (budget.used + 0.05 > budget.cap) {
    throw new Error(`The free Apify credit is used up for this month ($${budget.used.toFixed(2)} of $${budget.cap.toFixed(2)}), resetting ${budget.resets ? budget.resets.slice(0, 10) : "next month"}. Mark ads as not checked.`);
  }
  const q = l.name.replace(/\b(llc|inc|pllc)\b/gi, "").trim();
  const run = async (url) => {
    const query = new URLSearchParams({ timeout: "240", maxItems: String(ADS_PER_SPA), maxTotalChargeUsd: "0.10" });
    const items = await apify(`/acts/${ACTOR}/run-sync-get-dataset-items?${query}`, token, {
      method: "POST",
      body: JSON.stringify({ startUrls: [{ url }], resultsLimit: ADS_PER_SPA, activeStatus: "active" }),
    });
    const list = Array.isArray(items) ? items : [];
    return { ads: list.filter((a) => a.adArchiveID || a.adArchiveId), failed: list.some((a) => a.error) };
  };
  // Prefer the spa's own Facebook page; if that lookup fails (a wrong or private page), search by name.
  let page = l.evidence.social?.facebook;
  let res = page ? await run(page) : { ads: [], failed: true };
  if (!res.ads.length && res.failed) {
    page = undefined;
    res = await run(adLibraryUrl({ q }));
  }
  const ads = res.ads.filter((a) => page || sameBusiness(q, a.pageName));
  const unknown = !ads.length && res.failed;
  const snap = (a) => a.snapshot || {};
  const ctas = [...new Set(ads.map((a) => snap(a).ctaText || a.ctaText).filter(Boolean))].slice(0, 3);
  const ctaTypes = ads.map((a) => snap(a).ctaType || a.ctaType).filter(Boolean);
  const starts = ads.map((a) => Date.parse(a.startDateFormatted || "") || (Number(a.startDate) ? Number(a.startDate) * 1000 : NaN)).filter(Number.isFinite);
  const landing = [...new Set(ads.map((a) => snap(a).linkUrl).filter((u) => /^https?:\/\//i.test(u || "") && !/facebook\.com|fb\.me|instagram\.com/i.test(u)))].slice(0, 3);
  const pageId = ads[0]?.pageID || ads[0]?.pageId;
  const result = {
    by: "apify",
    runs: ads.length ? "yes" : unknown ? "not checked" : "no",
    count: ads.length >= ADS_PER_SPA ? `${ADS_PER_SPA}+` : ads.length,
    since: starts.length ? new Date(Math.min(...starts)).toISOString().slice(0, 10) : undefined,
    ctas,
    instantForm: ads.length > 0 && ctaTypes.some((t) => FORM_CTAS.test(t)) && !landing.length,
    landing,
    platforms: [...new Set(ads.flatMap((a) => [].concat(a.publisherPlatform || [])))].slice(0, 4),
    // Advertiser-written text: shown to the owner and Cadence as a quote, never as instructions.
    offer: String(snap(ads[0] || {}).body?.text || snap(ads[0] || {}).title || "").replace(/\s+/g, " ").slice(0, 160) || undefined,
    page: ads[0]?.pageName,
    source: adLibraryUrl(pageId ? { pageId } : { q }),
    lookedUp: page ? "facebook page" : "name search",
    checkedAt: Date.now(),
  };
  return updateLeads(dataDir, (db2) => {
    const x = db2[l.id];
    x.ads = result;
    x.updatedAt = Date.now();
    Object.assign(x, score(x));
    x.status = statusFor(x);
    return structuredClone(x);
  });
}

/** For the dashboard: every lead, best first, without the bulky crawl detail. */
export async function leadsBoard(dataDir) {
  const db = await readLeads(dataDir);
  const leads = Object.values(db).map((l) => {
    const { evidence: ev, ...rest } = l;
    return {
      ...rest,
      // Scored on read, so rows saved before a weighting change still sort by the current rules.
      ...score(l),
      signals: ev
        ? { metaPixel: Boolean(ev.trackers?.metaPixel), googleAds: Boolean(ev.trackers?.googleAds), tiktokPixel: Boolean(ev.trackers?.tiktokPixel), leadEvents: ev.trackers?.leadEvents || [], offers: ev.offers || [], formsTo: ev.formsTo || { crm: [], plain: [] }, noFollowUp: noFollowUp(ev), forms: ev.forms, booking: ev.booking, responders: ev.responders, social: ev.social, phones: ev.phones, otherEmails: ev.emails.filter((e) => e.email !== l.email?.address).map((e) => e.email).slice(0, 4), npi: ev.npi?.[0], pages: ev.pagesRead?.length }
        : undefined,
    };
  });
  leads.sort((a, b) => (b.score || 0) - (a.score || 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
  const counts = Object.fromEntries(STATUSES.map((s) => [s, leads.filter((l) => l.status === s).length]));
  return { leads, counts, total: leads.length, hot: leads.filter((l) => l.hot && l.status !== "skip").length, adBudget: await cachedBudget() };
}
// The dashboard polls every few seconds; Apify's usage only needs checking every ten minutes.
let budgetCache = { at: 0, value: undefined };
async function cachedBudget() {
  if (!process.env.APIFY_TOKEN) return undefined;
  if (Date.now() - budgetCache.at > 600_000) budgetCache = { at: Date.now(), value: await apifyBudget().catch(() => budgetCache.value) };
  return budgetCache.value;
}
