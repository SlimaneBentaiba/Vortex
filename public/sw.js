// VORTEX service worker: makes the app shell available offline and shows
// Web Push notifications (R5).
//
// Strategy: network-first for same-origin GET requests, falling back to the
// cache when offline. API calls are never cached or touched.
//
// When you change any file listed below, bump CACHE_VERSION so clients refresh.

const CACHE_VERSION = 'v14';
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
  'js/ui/notifications.js',
  'js/ui/drive.js',
  'js/ui/planner.js',
  'js/ui/settings.js',
  'js/ui/sidebar.js',
  'js/voice/mic-placeholder.js',
  'js/voice/player.js',
  'js/voice/recorder.js',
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

// ---- R5: Web Push ----

const LISTEN_KINDS = new Set(['briefing', 'weekly_review', 'monthly_review', 'yearly_review']);

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    try { data = { body: event.data ? event.data.text() : '' }; } catch { data = {}; }
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'VORTEX';
  const options = {
    body: typeof data.body === 'string' ? data.body : '',
    data: {
      url: data.data && typeof data.data.url === 'string' ? data.data.url : './',
      kind: data.data && typeof data.data.kind === 'string' ? data.data.kind : '',
    },
  };
  if (typeof data.tag === 'string' && data.tag) options.tag = data.tag;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = typeof data.url === 'string' ? data.url : './';
  // Tap-to-listen only: ask the app to reveal the listen button; never play audio here.
  const listenKind = typeof data.kind === 'string' && LISTEN_KINDS.has(data.kind) ? data.kind : null;
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        await client.focus();
        if (listenKind && typeof client.postMessage === 'function') {
          client.postMessage({ type: 'voice-briefing', kind: listenKind });
        }
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
