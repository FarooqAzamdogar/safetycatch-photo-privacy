// Loads the CAI WebAssembly SDK (@contentauth/c2pa-wasm, MIT) from this app's
// own files, only when a photo actually carries Content Credentials.

import type { C2paWasmModule } from '../lib/c2pa-validation.ts';

let loading: Promise<C2paWasmModule | null> | null = null;

export function loadC2pa(): Promise<C2paWasmModule | null> {
  loading ??= (async () => {
    try {
      const glue = await import('@contentauth/c2pa-wasm');
      await glue.default({ module_or_path: new URL('vendor/c2pa/c2pa_bg.wasm', document.baseURI) });
      return glue as unknown as C2paWasmModule;
    } catch (e) {
      console.warn('Content Credentials checking is unavailable:', e);
      loading = null;
      return null;
    }
  })();
  return loading;
}
