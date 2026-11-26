// Loads the CAI WebAssembly SDK (@contentauth/c2pa-wasm, MIT) from this app's
// own files, only when a photo actually carries Content Credentials. The first
// time, its WebAssembly file is downloaded and stored for offline use.

import type { C2paWasmModule } from '../lib/c2pa-validation.ts';
import { isStored } from './addons.ts';

const C2PA_WASM = 'vendor/c2pa/c2pa_bg.wasm';

let loading: Promise<C2paWasmModule | null> | null = null;

/** True when checking credentials will first download the checker. */
export async function c2paNeedsDownload(): Promise<boolean> {
  return loading === null && !(await isStored(C2PA_WASM));
}

export function loadC2pa(): Promise<C2paWasmModule | null> {
  loading ??= (async () => {
    try {
      const glue = await import('@contentauth/c2pa-wasm');
      await glue.default({ module_or_path: new URL(C2PA_WASM, document.baseURI) });
      return glue as unknown as C2paWasmModule;
    } catch (e) {
      console.warn('Content Credentials checking is unavailable:', e);
      loading = null;
      return null;
    }
  })();
  return loading;
}
