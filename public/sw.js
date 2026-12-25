const CACHE = 'veilchat-shell-v2';
const ASSETS = [
  '/',
  '/css/app.css',
  '/js/app.js',
  '/js/avatars.js',
  '/js/call.js',
  '/js/crypto.js',
  '/js/features.js',
  '/js/ml.js',
  '/js/safety.js',
  '/js/socket.js',
  '/js/webrtc.js',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  // Network-first for HTML/JS/CSS so updates appear immediately
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res.ok && url.origin === self.location.origin) {
          const clone = res.clone();
          caches.open(CACHE).then((cache) => cache.put(request, clone));
        }
        return res;
      })
      .catch(() => caches.match(request))
  );
});
