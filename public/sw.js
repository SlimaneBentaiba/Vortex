// VORTEX service worker: makes the app shell available offline.
//
// Strategy: network-first for same-origin GET requests, falling back to the
// cache when offline. API calls are never cached or touched.
//
// When you change any file listed below, bump CACHE_VERSION so clients refresh.

const CACHE_VERSION = 'v9';
const CACHE = `vortex-shell-${CACHE_VERSION}`;

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/base.css',
  'css/layout.css',
  'css/components.css',
  'js/main.js',
  'js/auth/auth.js',
  'js/config.js',
  'js/api/client.js',
  'js/ui/chat.js',
  'js/ui/composer.js',
  'js/ui/conversations.js',
  'js/ui/memory.js',
  'js/ui/planner.js',
  'js/ui/settings.js',
  'js/ui/sidebar.js',
  'js/voice/mic-placeholder.js',
  'icons/icon.svg',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith('vortex-shell-') && key !== CACHE)
          .map((key) => caches.delete(key)),
      ),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;   // e.g. the Worker API
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(networkFirst(request));
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const fresh = await fetch(request);
    if (fresh.ok) cache.put(request, fresh.clone());
    return fresh;
  } catch (error) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    // Offline navigation to any route falls back to the app shell.
    if (request.mode === 'navigate') return cache.match('./index.html');
    throw error;
  }
}
