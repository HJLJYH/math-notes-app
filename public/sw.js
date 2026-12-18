// Early builds cached the app here, which kept showing the old version after an update.
// The app now ships all of its own files, so this worker only removes what an earlier one left behind.
self.addEventListener('install', event => self.skipWaiting());

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) await caches.delete(name);
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) client.navigate(client.url).catch(() => {});
  })());
});
