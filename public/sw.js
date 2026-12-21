// Offline support for the website. The app shell and catalog are network-first with a cached
// fallback; sermon texts opened online are kept so they can be read again offline.
const name = 'spurgeon-shell-v34';
const texts = 'spurgeon-texts-v1';
const shell = ['/', '/app.js', '/store.js', '/player.js', '/data.js', '/i18n.js', '/config.js', '/theme.js', '/styles.css', '/manifest.webmanifest', '/assets/icon.png', '/assets/icon-512.png'];
self.addEventListener('install', event => event.waitUntil(caches.open(name).then(cache => cache.addAll(shell)).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if ((key.startsWith('spurgeon-shell-') && key !== name)) await caches.delete(key);
  await self.clients.claim();
})()));

async function networkFirst(request, cacheName, key, timeout = 4000) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(key);
  try {
    const live = await fetch(request, { signal: AbortSignal.timeout(cached ? timeout : 30000) });
    if (live.ok) await cache.put(key, live.clone());
    return live.ok || !cached ? live : cached;
  } catch {
    return cached || Response.error();
  }
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/narration/') || /^\/(admin\/?|podcast\.(xml|csv))$/.test(url.pathname)) return;
  if (url.pathname.startsWith('/api/translation/') && !/^\/api\/translation\/(languages|titles\/[a-z]{3})$/.test(url.pathname)) return;
  if (event.request.mode === 'navigate') return event.respondWith(networkFirst(event.request, name, '/'));
  if (shell.includes(url.pathname) || url.pathname === '/library/catalog.json' || url.pathname === '/api/audio-index' || url.pathname.startsWith('/api/translation/')) {
    return event.respondWith(networkFirst(event.request, name, url.pathname));
  }
  if (/^\/library\/(sermons|texts\/[a-z]{3})\/[a-z0-9-]+\.json$/.test(url.pathname) || /^\/audio\/[a-z0-9-]+\.json$/.test(url.pathname)) {
    event.respondWith((async () => {
      const response = await networkFirst(event.request, texts, url.pathname);
      // Keep the text cache to a reasonable size.
      const cache = await caches.open(texts);
      const keys = await cache.keys();
      for (const old of keys.slice(0, Math.max(0, keys.length - 300))) await cache.delete(old);
      return response;
    })());
  }
});
