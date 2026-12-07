import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { config } from "./config.ts";
import { chromiumPath } from "./live.ts";
import { scriptSession } from "./web-auth.ts";

/**
 * Screenshots of the running dashboard, so an agent changing the UI can see it, not just read it.
 * Run it where the dashboard runs (the server): it signs its own short session instead of typing
 * the PIN, and only looks. It never clicks anything, so no chat, job or kill can be set off.
 *
 *   npm run shots                     every page, phone and desktop, light
 *   npm run shots -- system chat      just those pages
 *   npm run shots -- agents/herald/<card id>   a deep link, the same as the page's own #hash
 *   npm run shots -- --dark           dark as well as light
 *   npm run shots -- --phone          phone only (or --desktop)
 *   npm run shots -- --html=path      show this copy of index.html instead of the deployed one
 *   npm run shots -- --view           just the window, as on screen (sticky panels and the chat's end)
 *                                     (the data still comes from the live server), to see a change before deploying
 *
 * Writes data/shots/<page>-<phone|desktop>[-dark].png and prints the paths.
 */

const PAGES = ["home", "chat", "agents", "calendar", "jobs", "apps", "memory", "brain", "habits", "presence", "library", "activity", "system"];
const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } } as const;
// The dashboard fills in from several API calls and polls; give it time to settle before the picture.
const SETTLE_MS = 3000;
const MAX_HEIGHT = 4000;

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const pages = args.filter((a) => !a.startsWith("--"));
const htmlFile = args.find((a) => a.startsWith("--html="))?.slice("--html=".length);
const html = htmlFile ? await fs.readFile(htmlFile, "utf8") : undefined;
const unknown = pages.filter((p) => !PAGES.includes(p.split("/")[0]));
if (unknown.length) {
  console.error(`No page called ${unknown.join(", ")}. Pages: ${PAGES.join(", ")}`);
  process.exit(1);
}
const sizes = (Object.keys(SIZES) as Array<keyof typeof SIZES>).filter((s) => !(flags.has("--phone") || flags.has("--desktop")) || flags.has(`--${s}`));
const schemes: Array<"light" | "dark"> = flags.has("--dark") ? ["light", "dark"] : ["light"];

if (!config.webHost) throw new Error("The dashboard is off (WEB_HOST is empty), so there's nothing to screenshot.");
const host = config.webHost === "0.0.0.0" ? "127.0.0.1" : config.webHost;
const base = `http://${host}:${config.webPort}`;
const outDir = path.join(config.dataDir, "shots");
await fs.mkdir(outDir, { recursive: true });
for (const f of await fs.readdir(outDir)) if (f.endsWith(".png")) await fs.unlink(path.join(outDir, f));

const session = await scriptSession();
// A page served from page.route() has no address of its own, so Chrome counts it as public and blocks its
// calls to the dashboard's private Tailscale address. Only for --html, where the page is our own file.
const previewArgs = html ? ["--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,LocalNetworkAccessChecks"] : [];
const browser = await chromium.launch({ executablePath: await chromiumPath(), headless: true, args: previewArgs });
try {
  for (const size of sizes) {
    for (const scheme of schemes) {
      const ctx = await browser.newContext({
        viewport: SIZES[size],
        deviceScaleFactor: size === "phone" ? 2 : 1,
        isMobile: size === "phone",
        hasTouch: size === "phone",
        colorScheme: scheme,
        serviceWorkers: "block",
      });
      await ctx.addCookies([{ ...session, url: base }]);
      const page = await ctx.newPage();
      if (html) await page.route(`${base}/`, (r) => r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html }));
      for (const name of pages.length ? pages : PAGES) {
        await page.goto(`${base}/#${name}`, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(SETTLE_MS);
        if (await page.$("#lock")) throw new Error("The dashboard asked for the PIN: the session wasn't accepted.");
        const file = path.join(outDir, `${name.replace(/\//g, "-")}-${size}${scheme === "dark" ? "-dark" : ""}.png`);
        // Whole page, but capped: a long chat runs to 35,000px, which is unreadable once scaled down.
        // --view takes just the window, the way it looks on screen: full-page capture loses sticky panels.
        if (flags.has("--view")) await page.screenshot({ path: file, animations: "disabled" });
        else {
          const height = Math.min(MAX_HEIGHT, await page.evaluate(() => document.documentElement.scrollHeight));
          await page.screenshot({ path: file, fullPage: true, clip: { x: 0, y: 0, width: SIZES[size].width, height }, animations: "disabled" });
        }
        console.log(file);
      }
      await ctx.close();
    }
  }
} finally {
  await browser.close();
}
