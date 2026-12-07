import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The dashboard from this checkout, with live data from the real server, for trying a UI change
 * in a browser before deploying it. Rook itself can't run here (only one process may poll the
 * Telegram bot), so the page comes from local files and every other request (the API, avatars,
 * the PIN) is passed through to the server over Tailscale. Anything done on the page is real.
 *
 *   npm run preview                         http://localhost:8790, data from your-server:8787
 *   npm run preview -- http://host:port     data from somewhere else
 *   PREVIEW_PORT=9000 npm run preview
 */

const target = new URL(process.argv[2] || process.env.PREVIEW_TARGET || "http://your-server:8787");
const port = Number(process.env.PREVIEW_PORT) || 8790;
const dashDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "dashboard");
// Read on every request, so a saved edit shows on the next reload.
const LOCAL: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
  "/fonts/instrument-serif.woff2": ["fonts/instrument-serif.woff2", "font/woff2"],
};

http
  .createServer(async (req, res) => {
    const local = req.method === "GET" ? LOCAL[new URL(req.url ?? "/", "http://x").pathname] : undefined;
    if (local) {
      res.writeHead(200, { "content-type": local[1], "cache-control": "no-store" });
      return res.end(await fs.readFile(path.join(dashDir, local[0])));
    }
    // The server only answers to its own names, so the request goes out as if addressed to it.
    const up = http.request(
      { host: target.hostname, port: target.port || 80, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res); // pipe, not buffer: chat replies stream
      },
    );
    up.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Can't reach ${target.host}: ${err.message}` }));
    });
    req.pipe(up);
  })
  .listen(port, "127.0.0.1", () => console.log(`Dashboard preview on http://localhost:${port} (data from ${target.host})`));
