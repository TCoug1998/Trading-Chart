// Service worker: shows alert notifications. No caching, no data collection.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "Alerte 200 SMA", {
    body: d.body || "",
    icon: "icons/icon-192.png",
    badge: "icons/badge-96.png",
    tag: d.title || "alerte",
    renotify: true,
    data: { url: d.url || "./" },
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data.url, self.registration.scope).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) if (c.url.startsWith(self.registration.scope)) { await c.focus(); return; }
    await self.clients.openWindow(url);
  })());
});
// The browser can replace a push subscription on its own (Chrome, Firefox). The new one is unknown to GitHub,
// so alerts would stop silently: subscribe again with the same key and tell the user to copy the new code.
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    try {
      const key = e.oldSubscription && e.oldSubscription.options && e.oldSubscription.options.applicationServerKey;
      if (key && !e.newSubscription && !(await self.registration.pushManager.getSubscription()))
        await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    } catch (err) { /* the app shows how to reactivate */ }
    await self.registration.showNotification("Notifications : code à mettre à jour", {
      body: "Ton téléphone a changé d'abonnement. Ouvre l'app, onglet Alertes, et copie le nouveau code dans GitHub.",
      icon: "icons/icon-192.png",
      badge: "icons/badge-96.png",
      tag: "push-renew",
      data: { url: "./#alertes" },
    });
  })());
});
