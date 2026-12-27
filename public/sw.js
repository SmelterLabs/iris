// Service worker of the Iris web app. It keeps no cache of its own. Besides making the app
// installable, its one job is to load the page itself fresh:
//
// - A page load (navigation) always asks the server whether the page changed, whatever the
//   browser's HTTP cache holds. An installed web app has no reload button, and a browser that
//   once stored the page without caching rules could otherwise keep showing an old build.
// - When a newer worker replaces an existing one, open windows reload once on
//   `controllerchange` (see `src/lib/serviceWorker.ts`), so a window running an old build picks
//   up the current one without forcing a double load on a browser's first visit.
//
// Everything else (scripts, styles, API calls, event streams) goes straight to the network.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function freshPage(request) {
  try {
    const response = await fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' });
    // A redirected response may not answer a navigation; let the browser follow it itself.
    if (!response.redirected) return response;
  } catch {
    // Offline or blocked: fall through to the browser's own handling.
  }
  return fetch(request);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.mode !== 'navigate' || request.method !== 'GET') return;
  event.respondWith(freshPage(request));
});
