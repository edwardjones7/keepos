#!/usr/bin/env node
// The owner's Expert TA homework as an MCP server for Claude ("mcp__expertta__*"). Read-only:
// it logs in, reads the class assignment list and the grade sheet, and logs out. It never opens
// an assignment, so it can't start or submit work.
// Expert TA has no API, and its login hands off to a second host through a script-built form that
// fails when replayed with plain fetch, so this drives headless Chromium. playwright comes with
// @playwright/mcp, already installed for ROOK_BROWSER.
// Each read is a real login that takes ~20s, so results are cached in ROOK_DATA_DIR. A failed login
// is remembered too: retrying a bad password from a scheduled job could lock the owner's account.
// Registered by src/claude.ts only when EXPERTTA_USER and EXPERTTA_PASSWORD are set.
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { owner } from "./owner.mjs";

const USER = process.env.EXPERTTA_USER || "";
const PASS = process.env.EXPERTTA_PASSWORD || "";
const TZ = process.env.TZ || "America/New_York";
const CACHE = process.env.ROOK_DATA_DIR ? path.join(process.env.ROOK_DATA_DIR, "expertta.json") : "";
const FRESH_MS = 30 * 60_000;
const LOGIN_BACKOFF_MS = 6 * 3600_000;

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

async function readCache() {
  if (!CACHE) return {};
  try {
    return JSON.parse(await fs.readFile(CACHE, "utf8"));
  } catch {
    return {};
  }
}
async function writeCache(c) {
  if (CACHE) await fs.writeFile(CACHE, JSON.stringify(c), { mode: 0o600 }).catch(() => {});
}

async function scrape() {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const pg = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await pg.goto("https://login.theexpertta.com/Login.aspx", { waitUntil: "domcontentloaded" });
    await pg.fill("#MainContent_UserName", USER);
    await pg.click("#MainContent_LoginButton");
    await pg.waitForSelector("input[type=password]", { timeout: 20_000 });
    await pg.fill("input[type=password]", PASS);
    await pg.click("#MainContent_LoginButton");
    try {
      await pg.waitForSelector("#MainContent_lbClassLBMenu_lbMenu_I", { timeout: 40_000 });
    } catch {
      const err = new Error("login");
      err.login = true;
      throw err;
    }
    await pg.waitForSelector("[id^=divActionMenu]", { timeout: 20_000 });

    const rows = await pg.evaluate(() =>
      [...document.querySelectorAll("tr")]
        .map((tr) => [...tr.children].map((c) => (c.innerText || "").trim().replace(/\s+/g, " ")))
        .filter((r) => r.length === 7 && /20\d\d/.test(r[4])),
    );
    const seen = new Set();
    const assignments = rows
      .filter((r) => !seen.has(r[1]) && seen.add(r[1]))
      .map((r) => ({ name: r[1], weight: Number(r[2]), due: r[4], closes: r[5], status: r[6] }));
    // The pattern goes in as text: this runs in the page, which can't see our modules.
    const course = await pg.evaluate((src) => (document.body.innerText.match(new RegExp(src)) || [""])[0].trim(), owner.homeworkCourse.source);

    // The dropdown reloads its items by callback just after it opens, which can close it again.
    const item = pg.getByText("View/Manage Class Grades", { exact: true }).first();
    for (let i = 0; i < 4 && !/GradeSheet/i.test(pg.url()); i++) {
      await pg.waitForTimeout(2500);
      if (!(await item.isVisible())) await pg.click("#MainContent_lbClassLBMenu_lbMenu_I");
      await pg.waitForTimeout(2500);
      if (await item.isVisible()) {
        await item.click({ timeout: 5_000 }).catch(() => {});
        await pg.waitForURL(/GradeSheet/i, { timeout: 15_000 }).catch(() => {});
      }
    }
    if (!/GradeSheet/i.test(pg.url())) throw new Error("couldn't open the grade sheet");
    await pg.getByText(/ for \(\d+\) /).first().waitFor({ state: "attached", timeout: 30_000 });
    const sheet = await pg.evaluate(() => document.body.innerText);
    await pg.goto("https://login.theexpertta.com/Logout.aspx").catch(() => {});

    // Each scored cell reads "<score> for (<nn>) <name>"; unscored assignments have no cell.
    const scores = {};
    for (const m of sheet.matchAll(/([\d.]+) for \(\d+\) ([^\n]+)/g)) scores[norm(m[2].replace(/\s+[\d.]+\s*$/, ""))] = Number(m[1]);
    const nums = sheet.split("\n").map((l) => l.trim()).filter((l) => /^[\d.]+$/.test(l));
    for (const a of assignments) a.score = scores[norm(a.name)] ?? null;
    if (assignments.length === 0 || Object.keys(scores).length === 0) throw new Error("the page layout looks different from what this tool expects, so nothing was read");
    return { at: Date.now(), course, overall: Number(nums.at(-1)), assignments };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function data(refresh) {
  const c = await readCache();
  if (c.loginFailedAt && Date.now() - c.loginFailedAt < LOGIN_BACKOFF_MS) {
    throw new Error("Expert TA refused the login recently, so I'm not trying again for a few hours (repeat failures could lock the account). Tell the owner to check EXPERTTA_PASSWORD in .env; delete data/expertta.json to retry sooner.");
  }
  if (!refresh && c.data && Date.now() - c.data.at < FRESH_MS) return c.data;
  try {
    const fresh = await scrape();
    await writeCache({ data: fresh });
    return fresh;
  } catch (err) {
    if (err.login) {
      await writeCache({ ...c, loginFailedAt: Date.now() });
      throw new Error("Expert TA refused the login. Tell the owner to check EXPERTTA_USER and EXPERTTA_PASSWORD in .env. Not retrying for a few hours.");
    }
    if (c.data) return { ...c.data, stale: true };
    throw new Error(String(err.message || err).split("\n")[0]);
  }
}

async function homework(a = {}) {
  const d = await data(a.refresh === true);
  const when = new Date(d.at).toLocaleString("en-US", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });
  const now = Date.now();
  // Due dates carry no time zone, so they parse as server time. The day of slack covers that gap.
  const dueMs = (x) => Date.parse(x.due);
  const list = a.upcoming_only ? d.assignments.filter((x) => dueMs(x) >= now - 86_400_000) : d.assignments;
  const lines = [...list].sort((p, q) => dueMs(p) - dueMs(q)).map((x) => `${x.due} · ${x.name} · ${x.status} · score ${x.score ?? "none yet"} · weight ${x.weight}${x.weight === 0 ? " (doesn't count)" : ""} · closes ${x.closes}`);
  return [
    `${d.course || "Your course"}, read ${when}${d.stale ? " (couldn't refresh, this is the last good read)" : ""}.`,
    `Expert TA overall: ${d.overall}. This is its weighted average of the assignments that have a score, out of 100. It covers Expert TA work only, and is not the course grade.`,
    "",
    ...lines,
  ].join("\n");
}

const TOOLS = [
  {
    name: "homework",
    description:
      "The owner's homework from Expert TA: every assignment with due date, status (No Work, Partial, Complete), score out of 100 and weight, plus Expert TA's overall average. Canvas does not have any of this. Results are cached for 30 minutes.",
    inputSchema: {
      type: "object",
      properties: {
        upcoming_only: { type: "boolean", description: "Only assignments not yet past due." },
        refresh: { type: "boolean", description: "Skip the cache. Costs a real login, so only use it if the owner says he just did work." },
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
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "expertta", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    try {
      if (params.name !== "homework") throw new Error(`Unknown tool ${params.name}`);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: await homework(params.arguments) }] } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Expert TA error: ${err.message || err}` }], isError: true } });
    }
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
