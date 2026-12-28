const CACHE_NAME = 'leafread-shell-v8';

// Strictly core shell + offline parsers (excludes ./samples/* to keep install tiny)
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './js/app.js',
  './js/state.js',
  './js/cloud-loader.js',
  './js/renderers/fixed-renderer.js',
  './js/renderers/reflow-renderer.js',
  './js/parsers/zip-reader.js',
  './js/parsers/pdf-adapter.js',
  './js/parsers/cbz-adapter.js',
  './js/parsers/image-adapter.js',
  './js/parsers/docx-parser.js',
  './js/parsers/epub-parser.js',
  './js/parsers/text-parser.js',
  './vendor/pdf.min.js',
  './vendor/pdf.worker.min.js',
  './vendor/fflate.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache sw.js, demo samples, or zero-storage cloud/intent streams
  if (
    url.pathname.endsWith('/sw.js') ||
    url.pathname.includes('/samples/') ||
    url.pathname.includes('/__leafread_')
  ) {
    return;
  }

  // Cache-first with background refresh for instant offline loads
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((resp) => {
          if (resp && resp.ok && resp.type === 'basic') {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return resp;
        })
        .catch(() => cached);

      return cached || networkFetch;
    }),
  );
});
