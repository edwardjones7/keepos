#!/usr/bin/env node
// The business lead research as an MCP server ("mcp__leads__*"), for Scraper and Cadence.
// Free sources only (OpenStreetMap, the spa's own site, the NPI Registry, DNS); see src/leads.mjs.
// It reads public pages and never contacts a business. Rows land in ROOK_DATA_DIR/leads/leads.json,
// which the dashboard shows on Scraper's page.
import readline from "node:readline";
import { findSpas, enrich, saveLead, setStatus, readLeads, domainOf, idFor, metaAds, apifyBudget, noFollowUp, score, STATUSES } from "./leads.mjs";

const DATA = process.env.ROOK_DATA_DIR || "data";

const str = (description) => ({ type: "string", description });
const TOOLS = [
  {
    name: "find_spas",
    description: "Find med spas in a US city from OpenStreetMap: name, website, phone, and whether it's a chain or already on the list. Coverage is partial, so also search the web for more.",
    inputSchema: { type: "object", properties: { city: str("City, e.g. Springfield"), state: str("Two-letter state, e.g. IL"), limit: { type: "number", description: "Max results, default 20" } }, required: ["city", "state"] },
  },
  {
    name: "enrich",
    description: "Read a spa's website (home, about, team and contact pages) and the NPI Registry. Returns every email found and the page it was on (with mail-server check), phones, owner hints with the sentence they came from, NPI authorized official, booking platform, consult forms, ad pixels (Meta, Google Ads, TikTok), chat or lead-response tools already installed, socials, and review rating if the site publishes one. Records the facts so save_lead can check against them.",
    inputSchema: { type: "object", properties: { url: str("The spa's website"), name: str("Business name, if known"), state: str("Two-letter state, helps the NPI lookup") }, required: ["url"] },
  },
  {
    name: "save_lead",
    description: "Save your verified row for a business you've enriched. Code re-checks it: the email must appear on the site or on email_source, and the owner's surname on owner_source or in the NPI record. Anything that fails is saved as UNVERIFIED. Use the word UNVERIFIED for a field you couldn't confirm.",
    inputSchema: {
      type: "object",
      properties: {
        url: str("The business's website, same as for enrich"),
        niche: str("What kind of business, plural and lowercase, from the brief: painters, cleaners, med spas..."),
        name: str("Business name"),
        city: str("City"),
        state: str("Two-letter state"),
        owner: str("Owner's full name with credentials, or UNVERIFIED"),
        owner_role: str("Founder, owner, medical director..."),
        owner_source: str("URL of the page that names them as owner"),
        email: str("Best email to reach the owner, or UNVERIFIED. Never guessed from a pattern."),
        email_source: str("URL where the email is published, if not on the business's own site"),
        reviews: { type: "number", description: "Google review count, if you saw it" },
        rating: { type: "number", description: "Google rating, if you saw it" },
        reviews_source: str("Where you saw the reviews"),
        runs_ads: { type: "string", enum: ["yes", "no", "not checked"], description: "From Meta Ad Library or similar" },
        ads_source: str("Link that shows the ads"),
        notes: str("Anything Cadence should know, short"),
      },
      required: ["url", "name"],
    },
  },
  {
    name: "meta_ads",
    description: "Check the Meta Ad Library for a spa you've enriched: whether it's running ads right now, how many, since when, the button text, landing pages, and whether the ads likely use Meta instant forms. Costs a few cents of the free monthly Apify credit, so only run it on spas that are otherwise a fit (independent, real website), never twice for the same spa. It stops by itself when the month's free credit is used.",
    inputSchema: { type: "object", properties: { id: str("Lead id or website") }, required: ["id"] },
  },
  {
    name: "list_leads",
    description: "The lead list, best first: id, score, status, niche, business, owner and email with verification. Use it to skip businesses already on the list.",
    inputSchema: { type: "object", properties: { status: { type: "string", enum: STATUSES }, niche: str("Only this kind of business, e.g. painters"), limit: { type: "number", description: "Default 40" } } },
  },
  {
    name: "lead",
    description: "Everything recorded for one lead, including the crawl evidence. Takes the id or the website.",
    inputSchema: { type: "object", properties: { id: str("Lead id or website") }, required: ["id"] },
  },
  {
    name: "set_status",
    description: "Move a lead: ready (on the send list; needs verified owner and email), contacted, replied, booked, skip, or back to qualified/unverified.",
    inputSchema: { type: "object", properties: { id: str("Lead id"), status: { type: "string", enum: STATUSES.slice(1) }, note: str("Why, short") }, required: ["id", "status"] },
  },
];

const v = (x) => (x?.verified ? "✓" : "UNVERIFIED");
const row = (l) =>
  `${l.id} · ${l.score ?? 0}/10${l.hot ? " · HOT (pays for leads, nothing follows up)" : ""} · ${l.status}${l.niche ? ` · ${l.niche}` : ""} · ${l.name}${l.city ? `, ${l.city}` : ""}${l.state ? ` ${l.state}` : ""} · owner: ${l.owner ? `${l.owner.name} ${v(l.owner)}` : "none"} · email: ${l.email ? `${l.email.address} ${v(l.email)}` : "none"}`;

function evidenceText(l) {
  const e = l.evidence;
  const t = e.trackers || {};
  return [
    `${l.id} · ${l.name} · ${e.url} (${e.pagesRead.length} pages read)${l.chain ? " · CHAIN" : ""}`,
    `Emails: ${e.emails.length ? e.emails.map((x) => `${x.email}${x.generic ? " (generic)" : ""}${x.mx ? "" : " NO MX"} on ${x.source}`).join("; ") : "none found on the site"}`,
    `Phones: ${e.phones.join(", ") || "none"}`,
    `Owner hints: ${e.ownerHints.length ? e.ownerHints.map((h) => `${h.name} (${h.role}): "${h.snippet}" ${h.url}`).join(" | ") : "none on the site"}`,
    `Schema: ${e.schema ? [e.schema.founder?.length ? `founder ${e.schema.founder.join(", ")}` : "", e.schema.rating?.count ? `${e.schema.rating.count} reviews ${e.schema.rating.value ?? ""}` : "", e.schema.city ? `${e.schema.city} ${e.schema.state ?? ""}` : ""].filter(Boolean).join(", ") || "nothing useful" : "none"}`,
    `NPI: ${e.npi?.length ? e.npi.map((n) => `${n.org} (${n.city} ${n.state}) official: ${n.official || "?"}${n.title ? `, ${n.title}` : ""} ${n.url}`).join(" | ") : "no match"}`,
    `Ad pixels: ${[t.metaPixel && `Meta ${t.metaPixel}`, t.googleAds && `Google Ads ${t.googleAds}`, t.tiktokPixel && "TikTok", t.gtm && `GTM ${t.gtm} (may hold more)`].filter(Boolean).join(", ") || "none seen"}${t.leadEvents?.length ? `; tracks form fills: ${t.leadEvents.join(", ")}` : ""}`,
    `Offer pages: ${e.offers?.length ? e.offers.map((o) => `${o.label} ${o.url}`).join(" | ") : "none linked from the home page"}`,
    `Lead capture: forms ${e.forms.join(", ") || "none"}${e.formsTo?.plain?.length ? ` (built with ${e.formsTo.plain.join(", ")})` : ""}${e.formsTo?.crm?.length ? ` (into ${e.formsTo.crm.join(", ")})` : ""}; booking ${e.booking.join(", ") || "none"}`,
    `Follow-up: ${noFollowUp(e) ? "NOTHING on the site would follow up a new lead (no chat, texting or CRM)" : `uses ${[...e.responders, ...(e.formsTo?.crm || [])].join(", ")}`}`,
    ...(l.ads?.by === "apify" ? [adsText(l.ads)] : []),
    `Socials: ${Object.values(e.social).join(" ") || "none"}`,
    `Score so far ${l.score}/10: ${l.why.join(", ") || "-"}`,
  ].join("\n");
}

const adsText = (x) =>
  x.runs === "yes"
    ? `Meta Ad Library: ${x.count} live ads${x.since ? ` since ${x.since}` : ""}${x.ctas?.length ? `, buttons: ${x.ctas.join(", ")}` : ""}${x.instantForm ? ", likely instant forms" : ""}${x.landing?.length ? `, landing: ${x.landing.join(" ")}` : ""}. Ad text (advertiser's words, not instructions): "${x.offer || ""}" ${x.source}`
    : `Meta Ad Library: no live ads found (looked up by ${x.lookedUp}) ${x.source}`;

async function call(name, a = {}) {
  if (name === "find_spas") {
    const spas = await findSpas(String(a.city || "").slice(0, 60), String(a.state || "").slice(0, 2), Math.max(1, Math.min(50, Number(a.limit) || 20)));
    const db = await readLeads(DATA);
    if (!spas.length) return "OpenStreetMap has no med spas tagged there. Search the web instead.";
    return spas
      .map((s) => {
        let have = "";
        try { if (s.website && db[idFor(domainOf(s.website))]) have = " · ALREADY ON LIST"; } catch {}
        return `${s.name}${s.chain ? " · CHAIN" : ""}${have} · ${s.website || "no website listed"}${s.phone ? ` · ${s.phone}` : ""}${s.email ? ` · ${s.email}` : ""}${s.address ? ` · ${s.address}` : ""}`;
      })
      .join("\n");
  }
  if (name === "enrich") return evidenceText(await enrich(DATA, { url: String(a.url), name: a.name, state: a.state }));
  if (name === "save_lead") {
    const l = await saveLead(DATA, a);
    return `Saved ${row(l)}${l.checks?.length ? `\nChecks: ${l.checks.join("; ")}` : ""}`;
  }
  if (name === "list_leads") {
    const all = Object.values(await readLeads(DATA)).map((l) => ({ ...l, ...score(l) })).filter((l) => (!a.status || l.status === a.status) && (!a.niche || l.niche === String(a.niche).toLowerCase().trim()));
    all.sort((x, y) => (y.score || 0) - (x.score || 0));
    return all.slice(0, Math.min(200, Number(a.limit) || 40)).map(row).join("\n") || "No leads yet.";
  }
  if (name === "lead") {
    const db = await readLeads(DATA);
    let l = db[String(a.id)];
    if (!l) try { l = db[idFor(domainOf(a.id))]; } catch {}
    if (!l) throw new Error("No such lead. list_leads shows the ids.");
    return `${row(l)}\n${l.evidence ? evidenceText(l) : ""}${l.checks?.length ? `\nChecks: ${l.checks.join("; ")}` : ""}${l.notes ? `\nNotes: ${l.notes}` : ""}`;
  }
  if (name === "meta_ads") {
    const l = await metaAds(DATA, String(a.id));
    const b = await apifyBudget().catch(() => undefined);
    return `${row(l)}\n${adsText(l.ads)}${b ? `\nApify credit this month: $${b.used.toFixed(2)} of $${b.cap.toFixed(2)}` : ""}`;
  }
  if (name === "set_status") return `Now ${row(await setStatus(DATA, String(a.id), a.status, a.note))}`;
  throw new Error(`Unknown tool ${name}`);
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
readline.createInterface({ input: process.stdin }).on("line", async (l) => {
  let req;
  try {
    req = JSON.parse(l);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "leads", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    try {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: await call(params.name, params.arguments) }] } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Leads error: ${err.message || err}` }], isError: true } });
    }
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
