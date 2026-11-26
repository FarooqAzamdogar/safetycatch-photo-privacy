// Service worker: makes the app work fully offline and refuses any network
// request to other servers. The file lists and versions are injected at build.
//
// Installing stores only the core app (about 0.3 MB). The face finder and the
// Content Credentials checker (WebAssembly, about 15 MB and 9 MB) are stored
// the first time they are used, each in its own cache, so they keep working
// offline afterwards and survive app updates that do not change them.

import { addOnCacheFor, addOnCaches, cacheName, classifyRequest, staleCaches, type AddOn } from './sw-logic.ts';

declare const self: ServiceWorkerGlobalScope;
declare const __AG_VERSION__: string;
declare const __AG_CORE__: string[];
declare const __AG_ADDONS__: Record<string, AddOn>;

const CACHE = cacheName(__AG_VERSION__);
const ADDON_CACHES = addOnCaches(__AG_ADDONS__, self.location.href);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(__AG_CORE__);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = [CACHE, ...ADDON_CACHES.values()];
      for (const key of staleCaches(await caches.keys(), keep)) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

/** Answers from the cache, or fetches from this app's server and stores a copy
 * while the page reads the response (large files are not held in memory twice). */
async function cacheFirst(event: FetchEvent, cacheKey: string): Promise<Response> {
  const cache = await caches.open(cacheKey);
  const hit = await cache.match(event.request, { ignoreSearch: true });
  if (hit) return hit;
  const response = await fetch(event.request);
  if (response.ok && response.type === 'basic') event.waitUntil(cache.put(event.request, response.clone()));
  return response;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const decision = classifyRequest(req.url, self.location.origin, req.method, req.mode);
  if (decision === 'block') {
    event.respondWith(Response.error());
    return;
  }
  if (decision === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        return (await cache.match('./index.html')) ?? (await cache.match(req, { ignoreSearch: true })) ?? fetch(req);
      })(),
    );
    return;
  }
  event.respondWith(cacheFirst(event, addOnCacheFor(ADDON_CACHES, req.url) ?? CACHE));
});
