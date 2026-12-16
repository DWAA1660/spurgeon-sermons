const name = 'spurgeon-shell-v13';
const shell = ['/', '/app.js', '/store.js', '/config.js', '/styles.css', '/manifest.webmanifest', '/assets/spurgeon.jpg', '/assets/icon.png', '/assets/icon-512.png'];
self.addEventListener('install', event => event.waitUntil(caches.open(name).then(cache => cache.addAll(shell)).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('spurgeon-shell-') && key !== name) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  const navigation = event.request.mode === 'navigate';
  if (!navigation && !shell.includes(url.pathname) && url.pathname !== '/library/catalog.json') return;
  event.respondWith((async () => {
    const cache = await caches.open(name);
    const key = navigation ? '/' : url.pathname;
    const cached = await cache.match(key);
    try {
      const live = await fetch(event.request, { signal: AbortSignal.timeout(3500) });
      if (live.ok) await cache.put(key, live.clone());
      return live.ok ? live : cached || live;
    } catch {
      return cached || Response.error();
    }
  })());
});
