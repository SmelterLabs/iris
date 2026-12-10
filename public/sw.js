// Minimal pass-through service worker for Iris PWA installability.
// Always fetches live assets from the server so updates apply immediately on reload.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', () => {
  // Pass-through to network; no stale asset caching.
});
