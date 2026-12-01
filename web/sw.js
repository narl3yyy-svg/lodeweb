// Offline support: keeps a copy of Lode Web so it opens without a connection.
// Files you open or create are never cached or sent anywhere.
const CACHE = 'lodeweb-0.6.2-2';
const SHELL = [
  './', 'index.html', 'css/app.css', 'js/app.js', 'js/engine.js', 'js/wasi.js', 'js/thread.js', 'js/threads.js',
  'lode.wasm', 'lode-mt.wasm', 'lode.json', 'icon.svg', 'icon-192.png', 'icon-512.png', 'manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Network first, so a new version shows up at once; the cache covers offline use.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || Response.error()))
  );
});
