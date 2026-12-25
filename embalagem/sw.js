// Desativa o antigo aplicativo independente de embalagem.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith("printtech-embalagem-"))
      .map(key => caches.delete(key)));

    await self.clients.claim();
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const destination = new URL("/PrintTech-3D/", self.location.origin).href;
    await self.registration.unregister();

    await Promise.all(windows
      .filter(client => new URL(client.url).pathname.startsWith("/PrintTech-3D/embalagem"))
      .map(client => client.navigate(destination)));
  })());
});

self.addEventListener("fetch", event => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(Response.redirect(new URL("/PrintTech-3D/", self.location.origin).href, 302));
});
