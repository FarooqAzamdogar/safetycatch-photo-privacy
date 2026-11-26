import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { readC2pa, signerDisplayName } from '../src/lib/c2pa.ts';
import { interpretReaderJson, validateWithWasm, type C2paWasmModule } from '../src/lib/c2pa-validation.ts';
import { inspect } from '../src/lib/inspect.ts';
import { parseJumbfBoxes, reassembleApp11 } from '../src/lib/jumbf.ts';
import { c2paText } from '../src/lib/messages.ts';
import { strip } from '../src/lib/strip.ts';
import { ECS, parseJpeg } from '../src/lib/jpeg.ts';
import { box, c2paStore } from './helpers/c2pa.ts';
import { app11Jumbf, buildJpeg, concat } from './helpers/jpeg.ts';
import { buildPng, chunk } from './helpers/png.ts';
import { MemoryBlob, installFileReaderSyncShim, makeTestSigner } from './helpers/sign.ts';

const AI = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const CAPTURE = 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture';

describe('Content Credentials (structure)', () => {
  it('reads the signer, generator, title and actions of the active manifest', () => {
    const store = c2paStore({
      generator: 'Example Camera App/2.1',
      title: 'beach.jpg',
      signer: { O: 'Example Phone Maker', CN: 'Camera Signing' },
      actions: [{ action: 'c2pa.created', digitalSourceType: CAPTURE, softwareAgent: 'Example Camera App' }],
    });
    const { summary } = readC2pa(store, 'jpeg-app11');
    assert.deepEqual(summary.problems, []);
    assert.equal(summary.manifestCount, 1);
    assert.equal(summary.claimGenerator, 'Example Camera App/2.1');
    assert.equal(summary.title, 'beach.jpg');
    assert.equal(signerDisplayName(summary), 'Example Phone Maker');
    assert.equal(summary.signer?.issuer.organization, 'Example CA Org');
    assert.equal(summary.cameraCapture, true);
    assert.equal(summary.aiGenerated, false);
    assert.equal(summary.actions[0]?.softwareAgent, 'Example Camera App');
  });

  it('flags AI generation, thumbnails, location, identity and ingredients', () => {
    const { summary, thumbnails, gps } = readC2pa(
      c2paStore({
        actions: [{ action: 'c2pa.created', digitalSourceType: AI }],
        thumbnail: buildJpeg({ width: 8, height: 8 }),
        gps: { lat: '39,21.102N', lon: '74,26.5737W' },
        identity: true,
        ingredients: 2,
        generatorInfo: true,
      }),
      'png-cabx',
    );
    assert.equal(summary.aiGenerated, true);
    assert.equal(summary.hasThumbnail, true);
    assert.equal(thumbnails.length, 1);
    assert.equal(thumbnails[0]!.mime, 'image/jpeg');
    assert.equal(summary.hasLocation, true);
    assert.ok(gps && Math.abs(gps.latitude - 39.3517) < 1e-3 && gps.longitude < 0);
    assert.equal(summary.hasIdentity, true);
    assert.equal(summary.ingredientCount, 2);
    assert.equal(summary.claimGenerator, 'Example App 1.0');
  });

  it('uses the last manifest as the active one and reads older-style certificates', () => {
    const { summary } = readC2pa(c2paStore({ previousManifests: 2, generator: 'Newest App', unprotectedCert: true }), 'jpeg-app11');
    assert.equal(summary.manifestCount, 3);
    assert.equal(summary.claimGenerator, 'Newest App');
    assert.equal(summary.activeManifestLabel, 'urn:c2pa:active-0001');
    assert.equal(signerDisplayName(summary), 'Example Signing Org');
  });

  it('reassembles a manifest split over many JPEG APP11 segments', async () => {
    const store = c2paStore({ thumbnail: new Uint8Array(5000).fill(3), signer: { O: 'Split Signer' } });
    const segs = app11Jumbf(store, 700);
    assert.ok(segs.length > 5);
    const payloads = segs.map((s) => s.subarray(4));
    const { boxes } = reassembleApp11(payloads.reverse()); // order must not matter
    assert.deepEqual(boxes[0], store);
    const r = await inspect(buildJpeg({ meta: segs }));
    assert.equal(r.contentCredentials ? signerDisplayName(r.contentCredentials) : undefined, 'Split Signer');
  });

  it('reports damaged stores as problems, never throws', () => {
    assert.ok(readC2pa(new Uint8Array([0, 0, 0, 9, 1, 2, 3, 4, 5]), 'png-cabx').summary.problems.length > 0);
    assert.ok(readC2pa(box('jumb', new Uint8Array(4)), 'png-cabx').summary.problems.length > 0);
    const store = c2paStore();
    for (let cut = 1; cut < store.length; cut += 37) {
      const r = readC2pa(store.subarray(0, cut), 'jpeg-app11');
      assert.ok(Array.isArray(r.summary.problems));
    }
    assert.throws(() => parseJumbfBoxes(concat([box('jumb', new Uint8Array(0))])));
  });

  it('shows Content Credentials in the report and removes them on strip', async () => {
    const png = buildPng({ before: [chunk('caBX', c2paStore({ signer: { O: 'PNG Signer' } }))] });
    const r = await inspect(png);
    const f = r.findings.find((x) => x.id === 'content-credentials');
    assert.ok(f);
    assert.ok(f.values.some((v) => v.value === 'PNG Signer'));
    assert.ok(f.detail.includes(c2paText.removedOnClean));
    const cleaned = strip(png);
    assert.ok(cleaned.removed.some((x) => x.kind === 'c2pa'));
    assert.equal((await inspect(cleaned.bytes)).contentCredentials, null);
  });
});

describe('Content Credentials (validation via the CAI WebAssembly SDK)', () => {
  it('interprets a valid result honestly (intact, but signer not trust-checked)', () => {
    const v = interpretReaderJson(
      JSON.stringify({
        active_manifest: 'm1',
        manifests: { m1: { signature_info: { issuer: 'Example Org', time: '2026-11-20T10:00:00Z' } } },
        validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [{ code: 'signingCredential.untrusted' }] } },
        validation_state: 'Invalid',
      }),
    );
    assert.equal(v.state, 'valid');
    assert.equal(v.signer, 'Example Org');
    assert.equal(v.trustChecked, false);
    assert.ok(v.messages.includes(c2paText.validNoTrustList));
    assert.ok(v.messages.includes(c2paText.doesNotProve));
  });

  it('says "changed after signing" on a hash mismatch, and "broken" on other failures', () => {
    const changed = interpretReaderJson(
      JSON.stringify({ active_manifest: 'm', manifests: { m: {} }, validation_status: [{ code: 'assertion.dataHash.mismatch' }] }),
    );
    assert.equal(changed.state, 'changed');
    assert.equal(changed.messages[0], c2paText.changed);
    const broken = interpretReaderJson(
      JSON.stringify({ active_manifest: 'm', manifests: { m: {} }, validation_results: { activeManifest: { failure: [{ code: 'claimSignature.mismatch' }] } } }),
    );
    assert.equal(broken.state, 'invalid');
    assert.equal(interpretReaderJson('not json').state, 'error');
    assert.equal(interpretReaderJson('{}').state, 'invalid');
  });

  it('never claims a photo is real or fake', () => {
    const all = Object.values(c2paText).join(' ').toLowerCase();
    assert.ok(!/\bis real\b|\bis fake\b|\bauthentic\b|\bgenuine\b/.test(all.replace('is not fake', '')));
  });

  it('runs the real SDK offline: no credentials in a plain JPEG', async () => {
    const glue = await loadSdk();
    const v = await validateWithWasm(glue, 'image/jpeg', buildJpeg());
    assert.equal(v.state, 'none');
    // A synthetic (unsigned) manifest must not be reported as valid.
    const fake = buildJpeg({ meta: app11Jumbf(c2paStore()) });
    const v2 = await validateWithWasm(glue, 'image/jpeg', fake);
    assert.notEqual(v2.state, 'valid');
    assert.notEqual(v2.state, 'none');
  });

  it('end to end: a photo genuinely signed with a throwaway test certificate checks out as intact', async () => {
    const { signed } = await signedPhoto();
    const v = await validateWithWasm(await loadSdk(), 'image/jpeg', signed);
    assert.equal(v.state, 'valid', v.codes.join(', '));
    assert.equal(v.signer, 'SafetyCatch Test Signer');
    assert.ok(v.messages.includes(c2paText.validIntact));
    assert.ok(v.messages.includes(c2paText.validNoTrustList), 'must say the signer was not trust-checked');
  });

  it('end to end: changing one byte of the picture after signing is detected', async () => {
    const { signed } = await signedPhoto();
    const s = parseJpeg(signed);
    const scan = s.segments.find((x) => x.marker === ECS)!;
    const tampered = new Uint8Array(signed);
    const at = scan.offset;
    tampered[at] = tampered[at] === 0x00 ? 0x01 : 0x00;
    const v = await validateWithWasm(await loadSdk(), 'image/jpeg', tampered);
    assert.equal(v.state, 'changed', v.codes.join(', '));
    assert.equal(v.messages[0], c2paText.changed);
  });

  it('our own reader agrees with the official SDK about a real manifest', async () => {
    const { signed } = await signedPhoto();
    const r = await inspect(signed);
    const cc = r.contentCredentials;
    assert.ok(cc);
    assert.deepEqual(cc.problems, []);
    assert.equal(signerDisplayName(cc), 'SafetyCatch Test Signer');
    assert.equal(cc.signer?.issuer.organization, 'SafetyCatch Test CA');
    assert.equal(cc.claimGenerator, 'SafetyCatch Photo tests 0.1.0');
    assert.equal(cc.title, 'synthetic.jpg');
    assert.equal(cc.cameraCapture, true);
    assert.equal(cc.aiGenerated, false);
    // Cleaning removes the credentials, and the result verifies.
    const cleaned = strip(signed);
    assert.ok(cleaned.removed.some((x) => x.kind === 'c2pa'));
    assert.equal((await inspect(cleaned.bytes)).contentCredentials, null);
  });
});

type SdkGlue = C2paWasmModule & {
  initSync(o: { module: Uint8Array }): void;
  WasmBuilder: {
    fromJson(json: string): {
      setIntent(intent: unknown): void;
      sign(signer: unknown, identity: unknown[], format: string, source: Blob): Promise<Uint8Array>;
      free(): void;
    };
  };
};

let sdk: SdkGlue | null = null;
async function loadSdk(): Promise<SdkGlue> {
  if (sdk) return sdk;
  const require = createRequire(import.meta.url);
  const glue = (await import('@contentauth/c2pa-wasm')) as unknown as SdkGlue;
  glue.initSync({ module: readFileSync(require.resolve('@contentauth/c2pa-wasm/c2pa.wasm')) });
  sdk = glue;
  return glue;
}

let signedCache: { signed: Uint8Array } | null = null;
/** Signs a synthetic gray JPEG with a freshly generated test certificate chain. */
async function signedPhoto(): Promise<{ signed: Uint8Array }> {
  if (signedCache) return signedCache;
  installFileReaderSyncShim();
  const glue = await loadSdk();
  const signer = await makeTestSigner('SafetyCatch Test Signer');
  const builder = glue.WasmBuilder.fromJson(
    JSON.stringify({ claim_generator_info: [{ name: 'SafetyCatch Photo tests', version: '0.1.0' }], title: 'synthetic.jpg', format: 'image/jpeg' }),
  );
  builder.setIntent({ create: CAPTURE });
  const signed = await builder.sign(signer.definition, [], 'image/jpeg', new MemoryBlob(buildJpeg({ width: 64, height: 48 })));
  builder.free();
  signedCache = { signed: new Uint8Array(signed) };
  return signedCache;
}
