// Two jobs: a clear screen when KeepOS can't be reached (usually Tailscale is off on this device),
// and Rook's push notifications (src/push.ts), including "Rook is calling".
// Nothing is cached on purpose. The dashboard shows live state, and old data that looks current
// is worse than an honest error. API and asset requests pass straight through.
const OFFLINE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>KeepOS</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100dvh; display: grid; place-content: center; gap: 8px; padding: 24px; text-align: center;
    font: 16px/1.45 -apple-system, system-ui, sans-serif; background: #f0efeb; color: #1e1b16; }
  h1 { margin: 0; font-size: 20px; }
  p { margin: 0 0 12px; opacity: .7; }
  button { justify-self: center; font: inherit; font-weight: 600; padding: 10px 20px; border: 0; border-radius: 10px; background: #1f5fd6; color: #fff; }
  @media (prefers-color-scheme: dark) { body { background: #0e0f11; color: #ecebe8; } }
</style>
<h1>Can't reach KeepOS</h1>
<p>Check that Tailscale is on, then try again.</p>
<button onclick="location.reload()">Try again</button>
</html>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { "content-type": "text/html; charset=utf-8" } })));
});

self.addEventListener("push", (e) => {
  let m = {};
  try {
    m = e.data ? e.data.json() : {};
  } catch {
    m = { body: e.data ? e.data.text() : "" };
  }
  e.waitUntil(
    self.registration.showNotification(m.title || "Rook", {
      body: m.body || "",
      tag: m.tag || "rook",
      // A newer message from the same source replaces the old one, but should still buzz.
      renotify: Boolean(m.tag),
      requireInteraction: Boolean(m.call),
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      data: { url: m.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/", self.location.origin).href;
  e.waitUntil(
    (async () => {
      // Reuse the open app if there is one, so a call doesn't start a second copy of the dashboard.
      for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
        if ("focus" in c) {
          await c.focus();
          if ("navigate" in c) return c.navigate(url);
          return c.postMessage({ type: "open", url });
        }
      }
      return self.clients.openWindow(url);
    })(),
  );
});
