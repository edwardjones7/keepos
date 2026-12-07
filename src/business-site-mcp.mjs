#!/usr/bin/env node
// example.com's numbers as an MCP server for Claude ("mcp__businessweb__*"): visits, booked calls, leads,
// contact messages and sales. Read-only: it holds only the key to the site's /api/rook/ route, which
// can't change anything. Registered by src/claude.ts when BUSINESS_SITE_KEY is set. See src/business-site.mjs.
import readline from "node:readline";
import { bookingsText, fetchSite, leadsText, overviewText, salesText } from "./business-site.mjs";

const TZ = process.env.TZ || "America/New_York";
const DAYS = (d) => ({ type: "number", description: `How far back in days, 1 to 365, or 0 for all time. Default ${d}.` });

const TOOLS = [
  {
    name: "site_overview",
    description: "example.com traffic and results for a window: visitors, page views, CTA and book clicks, top pages, traffic sources, countries, who's on the site right now, calls booked, leads, subscribers, contact messages and sales. Start here for any question about how the site or the business is doing.",
    inputSchema: { type: "object", properties: { days: DAYS(7) } },
  },
  {
    name: "bookings",
    description: "Discovery calls booked on example.com: every upcoming call (time, name, company, email, their note, Meet link) and the ones booked in the window, including cancellations.",
    inputSchema: { type: "object", properties: { days: DAYS(30) } },
  },
  {
    name: "leads",
    description: "People who reached out on example.com: contact-form messages with what they asked for, guide downloads with where they came from (page, UTM), and newsletter signups.",
    inputSchema: { type: "object", properties: { days: DAYS(30) } },
  },
  {
    name: "sales",
    description: "Stripe purchases on example.com (the course and other products): what, how much, who, and refund status.",
    inputSchema: { type: "object", properties: { days: DAYS(30) } },
  },
];

const FORMAT = { site_overview: [7, overviewText], bookings: [30, bookingsText], leads: [30, leadsText], sales: [30, salesText] };

async function call(name, a = {}) {
  const f = FORMAT[name];
  if (!f) throw new Error(`Unknown tool ${name}`);
  const days = a.days === undefined ? f[0] : Number(a.days);
  return f[1](await fetchSite(days), TZ);
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "businessweb", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    try {
      const out = await call(params.name, params.arguments);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: out }] } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `example.com error: ${err.message || err}` }], isError: true } });
    }
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
