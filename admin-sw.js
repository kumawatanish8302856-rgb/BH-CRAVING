const CACHE_NAME = "hc-admin-v4";
const SHELL_URLS = [
  "/admin",
  "/admin.html",
  "/admin-manifest.webmanifest",
  "/admin-icon-192.png",
  "/admin-icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && SHELL_URLS.includes(url.pathname)) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match("/admin")))
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try { payload = event.data.json(); }
    catch { payload = { title: "🔔 New Order Alert", body: event.data.text() }; }
  }
  const title = payload.title || "🛎️ HOSTEL CRAVING — New Order";
  const body = payload.body || "Naya order aaya hai! Admin panel kholkar verify karein.";
  const targetUrl = payload.url || "/admin#orders";
  const tag = payload.tag || "hc-new-order";

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, {
        body,
        icon: "/admin-icon-192.png",
        badge: "/admin-icon-192.png",
        tag,
        silent: false,
        renotify: true,
        requireInteraction: true,
        vibrate: [300, 120, 300, 120, 400],
        actions: [{ action: "open", title: "🛎️ View Order" }],
        data: { url: targetUrl, orderId: payload.orderId || "" }
      }),
      self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
        clients.forEach((client) => {
          try {
            client.postMessage({ type: "push_order", orderId: payload.orderId || "" });
          } catch {}
        });
      })
    ])
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/admin#orders";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.includes("/admin")) {
          if ("focus" in client) return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
