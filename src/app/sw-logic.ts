// Request policy of the service worker, kept pure so it can be unit-tested.
// The app never talks to any other server: every cross-origin request (and
// every non-GET request) is refused, as a second layer behind the CSP.

export type RequestDecision = 'block' | 'navigate' | 'cache-first';

export function classifyRequest(url: string, appOrigin: string, method: string, mode: string): RequestDecision {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'block';
  }
  if (u.origin !== appOrigin) return 'block';
  if (method !== 'GET') return 'block';
  if (mode === 'navigate') return 'navigate';
  return 'cache-first';
}

export const CACHE_PREFIX = 'ag-photo-';

export function cacheName(version: string): string {
  return `${CACHE_PREFIX}${version}`;
}

/** Caches from older versions of this app (to delete on activation). */
export function staleCaches(keys: readonly string[], current: string): string[] {
  return keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== current);
}
