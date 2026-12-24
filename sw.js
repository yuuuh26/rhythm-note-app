// Service Worker for かさね (rhythm-note-app) v1.0.0
// Scope: /rhythm-note-app/
// Caches ONLY versioned static shell assets on the same origin.
// NEVER caches API responses, cross-origin requests, or authenticated responses.

const CACHE_PREFIX = 'rhythm-note-app-shell-';
const CACHE_NAME = `${CACHE_PREFIX}v1.0.0`;

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './views.js',
  './config.js',
  './records.js',
  './calendar.js',
  './backup.js',
  './crypto.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-192.png',
  './icons/maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Never intercept non-GET, authenticated, or cross-origin requests (including Backup Worker API)
  if (req.method !== 'GET') return;
  if (req.headers.has('Authorization')) return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/api/')) return;

  // Navigation requests return cached app shell entry
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached =
          (await cache.match('./index.html')) || (await cache.match('./'));
        if (cached) return cached;
        return fetch(req);
      })
    );
    return;
  }

  // Static shell GET requests only
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: false });
      if (cached) return cached;
      return fetch(req);
    })
  );
});
