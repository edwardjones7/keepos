#!/usr/bin/env node
// The owner's Google Calendar as Rook sees it ("mcp__calendar__*"). Read-only.
// It reads only the calendars the owner has ticked in Google Calendar's sidebar (calendarList
// `selected`). The claude.ai connector and the gcal MCP both read every calendar on the
// account, so hidden ones (e.g. a planning calendar he keeps unticked) leaked into the brief
// as if they were appointments. Neither exposes the tick, so this server asks Google itself.
// Reuses the OAuth client and gcal refresh token in GOOGLE_DIR (same files as src/google.ts).
// Registered by src/claude.ts only when those files exist. No dependencies (plain fetch).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const DIR = process.env.GOOGLE_DIR || path.join(os.homedir(), ".gmail-mcp");
const TZ = process.env.TZ || "America/New_York";
const API = "https://www.googleapis.com/calendar/v3";

let token = { value: "", expires: 0 };
async function accessToken() {
  if (token.expires > Date.now() + 60_000) return token.value;
  const read = async (f) => JSON.parse(await fs.readFile(path.join(DIR, f), "utf8"));
  const keys = await read("gcp-oauth.keys.json");
  const c = keys.installed ?? keys.web;
  const t = await read("gcal-tokens.json");
  const refresh = (t.normal ?? Object.values(t)[0]).refresh_token;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Google sign-in failed (${j.error ?? res.status}). The gcal login on the server may need redoing.`);
  token = { value: j.access_token, expires: Date.now() + j.expires_in * 1000 };
  return token.value;
}

async function get(url) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${await accessToken()}` } });
  const j = await res.json();
  if (!res.ok) throw new Error(`Google Calendar ${res.status}: ${j.error?.message ?? ""}`);
  return j;
}

async function calendars() {
  const out = [];
  let page = "";
  do {
    const j = await get(`${API}/users/me/calendarList?maxResults=250${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    out.push(...(j.items ?? []));
    page = j.nextPageToken ?? "";
  } while (page);
  return out;
}

const todayYmd = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
/** UTC ms of local midnight on `ymd` in TZ. */
function midnight(ymd) {
  const guess = Date.parse(`${ymd}T00:00:00Z`);
  const asTz = (zone) => Date.parse(new Date(guess).toLocaleString("en-US", { timeZone: zone }));
  return guess - (asTz(TZ) - asTz("UTC"));
}
const fmtDay = (ms) => new Date(ms).toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" });
const fmtTime = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
const plain = (html, n) =>
  (html || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim().slice(0, n);

async function schedule({ from, days } = {}) {
  const start = typeof from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : todayYmd();
  const n = Math.min(Math.max(Math.round(Number(days) || 1), 1), 14);
  // Calendar-day arithmetic on the date string, so a DST change inside the range can't shift the end.
  const end = midnight(new Date(Date.parse(`${start}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10));
  const timeMin = new Date(midnight(start)).toISOString();
  const timeMax = new Date(end).toISOString();

  const all = await calendars();
  const shown = all.filter((c) => c.selected);
  const hidden = all.filter((c) => !c.selected).map((c) => c.summaryOverride || c.summary);

  const rows = [];
  for (const c of shown) {
    const q = new URLSearchParams({ timeMin, timeMax, singleEvents: "true", orderBy: "startTime", maxResults: "250" });
    const j = await get(`${API}/calendars/${encodeURIComponent(c.id)}/events?${q}`);
    for (const e of j.items ?? []) {
      if (e.status === "cancelled") continue;
      if ((e.attendees ?? []).some((a) => a.self && a.responseStatus === "declined")) continue;
      const allDay = !e.start?.dateTime;
      const s = allDay ? midnight(e.start.date) : Date.parse(e.start.dateTime);
      const f = allDay ? midnight(e.end.date) : Date.parse(e.end.dateTime);
      const others = (e.attendees ?? []).filter((a) => !a.self && !a.resource).map((a) => a.displayName || a.email);
      // Holiday calendars put boilerplate ("To hide observances...") in every description.
      const where = e.location || (c.id.includes("#holiday@") ? "" : plain(e.description, 120));
      rows.push({
        s,
        day: fmtDay(Math.max(s, midnight(start))),
        line:
          `${allDay ? "all day" : `${fmtTime(s)}-${fmtTime(f)}`}  ${e.summary ?? "(no title)"}` +
          `${where ? ` · ${where}` : ""}${others.length ? ` · with ${others.slice(0, 6).join(", ")}` : ""}  [${c.summaryOverride || c.summary}]`,
      });
    }
  }
  rows.sort((a, b) => a.s - b.s);

  const out = [`Calendars read (ticked in Google Calendar): ${shown.map((c) => c.summaryOverride || c.summary).join(", ") || "none"}.`];
  if (hidden.length) out.push(`Not read (unticked, the owner keeps these hidden): ${hidden.join(", ")}.`);
  let day = "";
  for (const r of rows) {
    if (r.day !== day) out.push("", (day = r.day));
    out.push(`  ${r.line}`);
  }
  if (!rows.length) out.push("", `Nothing on the ticked calendars ${n === 1 ? `on ${fmtDay(midnight(start))}` : `in the ${n} days from ${fmtDay(midnight(start))}`}.`);
  return out.join("\n");
}

const TOOLS = [
  {
    name: "schedule",
    description:
      "The owner's events from the Google calendars he has ticked (visible) in Google Calendar. This is his real schedule: use it whenever you need to know what is on his calendar. Calendars he has unticked are deliberately left out; don't go looking in them with other calendar tools. Times are in his time zone.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "First day, YYYY-MM-DD. Default today." },
        days: { type: "number", description: "How many days, 1-14. Default 1." },
      },
    },
  },
];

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
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "calendar", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    try {
      if (params.name !== "schedule") throw new Error(`Unknown tool ${params.name}`);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: await schedule(params.arguments) }] } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Calendar error: ${err.message || err}` }], isError: true } });
    }
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
