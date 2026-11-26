// Produces a synthetic JPEG genuinely signed with Content Credentials, using
// the CAI WebAssembly SDK and a throwaway test certificate (see sign.ts).

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildJpeg } from './jpeg.ts';
import { MemoryBlob, installFileReaderSyncShim, makeTestSigner } from './sign.ts';

interface Builder {
  setIntent(intent: unknown): void;
  sign(signer: unknown, identity: unknown[], format: string, source: Blob): Promise<Uint8Array>;
  free(): void;
}

export async function makeSignedJpeg(org = 'SafetyCatch Test Signer', width = 64, height = 48): Promise<Uint8Array> {
  installFileReaderSyncShim();
  const require = createRequire(import.meta.url);
  const glue = (await import('@contentauth/c2pa-wasm')) as unknown as {
    initSync(o: { module: Uint8Array }): void;
    WasmBuilder: { fromJson(json: string): Builder };
  };
  glue.initSync({ module: readFileSync(require.resolve('@contentauth/c2pa-wasm/c2pa.wasm')) });
  const signer = await makeTestSigner(org);
  const builder = glue.WasmBuilder.fromJson(
    JSON.stringify({ claim_generator_info: [{ name: 'SafetyCatch Photo tests', version: '0.1.0' }], title: 'synthetic.jpg', format: 'image/jpeg' }),
  );
  builder.setIntent({ create: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' });
  const signed = await builder.sign(signer.definition, [], 'image/jpeg', new MemoryBlob(buildJpeg({ width, height })));
  builder.free();
  return new Uint8Array(signed);
}
