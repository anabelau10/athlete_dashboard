/* Service worker — app shell only.
 *
 * Apps Script requests are NEVER cached. Offline reads come from the parsed
 * copy of the last successful fetch held in localStorage by the app itself,
 * not from an HTTP cache. Caching the endpoint would risk serving a stale
 * response as if it were live data.
 */
const VERSION = 'v1';
const SHELL = 'shell-' + VERSION;

const SHELL_FILES = [
  './',
  './index.html',
  './health-import.html',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png'
];

// Hosts whose responses must always come from the network.
const NEVER_CACHE = ['script.google.com', 'script.googleusercontent.com'];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(SHELL)
      // Individual failures (a missing icon) must not abort the install.
      .then(function (c) { return Promise.allSettled(SHELL_FILES.map(function (f) { return c.add(f); })); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.filter(function (k) { return k !== SHELL; })
                               .map(function (k) { return caches.delete(k); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  const url = new URL(e.request.url);

  if (NEVER_CACHE.indexOf(url.hostname) !== -1) return;          // network only
  if (e.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;

  // Shell: network first so a deploy is picked up, cache as the offline copy.
  e.respondWith(
    fetch(e.request)
      .then(function (res) {
        const copy = res.clone();
        caches.open(SHELL).then(function (c) { c.put(e.request, copy); });
        return res;
      })
      .catch(function () {
        return caches.match(e.request).then(function (hit) {
          return hit || caches.match('./index.html');
        });
      })
  );
});
