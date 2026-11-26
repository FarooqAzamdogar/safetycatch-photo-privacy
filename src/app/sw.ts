// Service worker: makes the app work fully offline and refuses any network
// request to other servers. The file list and version are injected at build.

import { cacheName, classifyRequest, staleCaches } from './sw-logic.ts';

declare const self: ServiceWorkerGlobalScope;
declare const __AG_VERSION__: string;
declare const __AG_CORE__: string[];
declare const __AG_OPTIONAL__: string[];

const CACHE = cacheName(__AG_VERSION__);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(__AG_CORE__);
      // Face detection and credential checking files are large; if storing
      // them fails now they are cached the first time they are used.
      await Promise.allSettled(__AG_OPTIONAL__.map((u) => cache.add(u)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of staleCaches(await caches.keys(), CACHE)) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

async function cacheFirst(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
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
  event.respondWith(cacheFirst(req));
});
