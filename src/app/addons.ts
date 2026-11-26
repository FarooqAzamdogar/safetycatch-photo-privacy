// The face finder and the Content Credentials checker are large, so they are
// not stored when the app is installed. Each is downloaded from this app's own
// server the first time it is needed and then kept for offline use by the
// service worker (see sw.ts). Their sizes are measured at build time.

declare const __AG_FACES_MB__: number;
declare const __AG_C2PA_MB__: number;

/** Download size of each add-on in megabytes (rounded), for the "only once" notice. */
export function addOnMegabytes(name: 'faces' | 'c2pa'): number {
  return name === 'faces' ? __AG_FACES_MB__ : __AG_C2PA_MB__;
}

/** True when a file of this app is already stored for offline use. */
export async function isStored(file: string): Promise<boolean> {
  try {
    return 'caches' in globalThis && (await caches.match(new URL(file, document.baseURI).href)) !== undefined;
  } catch {
    return false;
  }
}
