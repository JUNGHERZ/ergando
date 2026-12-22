/**
 * Ergando's service worker: the user interface as one closed state per version.
 *
 * Cache first, so the interface starts without a round trip for each file, and
 * without ever mixing states (a new app.js against an old ergando.css): on
 * install the worker loads every file of a state, all or nothing, and serves
 * only from that state. The server fills in the version and the file list
 * (src/server/sw.ts), from a checksum over the files themselves; nothing is
 * counted up by hand. A new version waits until the interface offers "Reload"
 * and someone takes it (ui/src/sw-update.ts), or until the interface starts
 * anew.
 *
 * Nothing under /api/ ever goes through the cache, nor the live stream: every
 * figure comes from there, fresh. The interface is therefore not usable
 * offline, only quick to start; without the server it waits for it. Nor does
 * the web app manifest: it comes in the browser's language (src/server/manifest.ts).
 *
 * Without a filled-in list (the template served as it is) the worker does not
 * step in: better everything from the network than a state that never renews.
 *
 * Scope: registered from /ui/ and limited to it.
 */

const VERSION = /* ergando:version */ 'dev';
const PRECACHE = /* ergando:precache */ [];
const CACHE = `ergando-shell-${VERSION}`;
const SHELL = '/ui/index.html';

self.addEventListener('install', (event) => {
  if (PRECACHE.length === 0) return;
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Past the browser's HTTP cache: otherwise the state would take what still lay there
      await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })));
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name.startsWith('ergando-shell-') && name !== CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

// "Reload" in the interface: the waiting state takes over at once.
self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') void self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  if (PRECACHE.length === 0) return;
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Only the interface: the API, the live stream, the CLI bundle, the worker itself and the manifest come from the network
  if (!url.pathname.startsWith('/ui/') || url.pathname === '/ui/sw.js' || url.pathname === '/ui/manifest.webmanifest') return;

  // Page loads: the shell of this state
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const shell = await (await caches.open(CACHE)).match(SHELL, { ignoreVary: true });
        if (shell) return shell;
        try {
          return await fetch(request);
        } catch {
          return new Response(
            '<!doctype html><meta charset="utf-8"><title>Ergando</title>' +
              '<p style="font:16px/1.5 system-ui;padding:2rem">No connection to the server. Ergando loads as soon as it is back.</p>',
            { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
      })(),
    );
    return;
  }

  // Everything else from the state; what is not part of it comes from the network and is kept
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(request, { ignoreVary: true });
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response.ok) void cache.put(request, response.clone());
        return response;
      } catch {
        return Response.error();
      }
    })(),
  );
});
