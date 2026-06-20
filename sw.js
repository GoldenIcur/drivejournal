/* ==========================================================================
   DriveJournal — sw.js (Service Worker)

   Job: make the app shell load instantly offline. It deliberately does
   NOT touch requests to Google (accounts.google.com / *.googleapis.com) —
   those must always hit the live network with their Authorization header
   intact, never be served from cache.

   Note: Background Sync (the `sync` event) is NOT used here because
   Safari/WebKit on iOS has never implemented the Background Sync API —
   relying on it would silently no-op there. Sync instead runs whenever the
   page itself is open and online (on load, on reconnect, and on demand),
   which works identically across every browser this app targets.
   ========================================================================== */

var CACHE_NAME = 'drivejournal-v1';

var SHELL_ASSETS = [
  './',
  './index.html',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      // Cache each asset individually — cache.addAll() fails atomically if
      // any single request errors, which would abort the whole install.
      return Promise.all(SHELL_ASSETS.map(function (url) {
        return cache.add(url).catch(function (err) {
          console.warn('[sw] could not precache', url, err);
        });
      }));
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.map(function (name) {
        if (name !== CACHE_NAME) return caches.delete(name);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

function isGoogleRequest(url) {
  return url.hostname === 'accounts.google.com' ||
    url.hostname.indexOf('googleapis.com') !== -1;
}

self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;

  var url = new URL(event.request.url);

  // Always go straight to the network for Google OAuth/Drive traffic —
  // never intercept, never cache, never serve stale.
  if (isGoogleRequest(url)) return;

  event.respondWith(
    caches.match(event.request).then(function (cached) {
      var networkFetch = fetch(event.request).then(function (response) {
        // A same-origin hit is a normal Response (response.ok is reliable).
        // A cross-origin asset fetched without the `crossorigin` attribute
        // (e.g. the Google Fonts stylesheet) comes back as an opaque
        // response — status is always 0 there, so we cache it too rather
        // than discarding it on a response.ok check that can never be true.
        var cacheable = response && (response.ok || response.type === 'opaque');
        if (cacheable) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(event.request, copy).catch(function () {});
          });
        }
        return response;
      }).catch(function () {
        return cached;
      });

      // Cache-first for an instant offline-capable shell; refresh the
      // cache in the background so it stays current when online
      // (stale-while-revalidate).
      if (cached) {
        networkFetch.catch(function () {});
        return cached;
      }
      return networkFetch;
    })
  );
});
