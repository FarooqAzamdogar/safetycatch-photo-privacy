// Loads the CAI WebAssembly SDK (@contentauth/c2pa-wasm) in Node.js, from the
// local node_modules folder. Nothing is downloaded. If the package is missing,
// credential checking is reported as unavailable instead of failing.

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { C2paWasmModule } from '../lib/c2pa-validation.ts';

interface WasmGlue {
  initSync(options: { module: Uint8Array }): unknown;
}

let loading: Promise<C2paWasmModule | null> | null = null;

export function loadC2paWasm(): Promise<C2paWasmModule | null> {
  loading ??= (async () => {
    try {
      const glue = (await import('@contentauth/c2pa-wasm')) as unknown as WasmGlue & C2paWasmModule;
      const require = createRequire(import.meta.url);
      const wasmPath = require.resolve('@contentauth/c2pa-wasm/c2pa.wasm');
      glue.initSync({ module: await readFile(wasmPath) });
      return glue;
    } catch {
      return null;
    }
  })();
  return loading;
}
