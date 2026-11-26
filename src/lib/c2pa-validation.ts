// Cryptographic checking of Content Credentials using the official CAI
// WebAssembly SDK (@contentauth/c2pa-wasm, MIT). The wasm module is injected by
// the caller (the CLI loads it from node_modules, the PWA from its own files),
// so this file stays pure and testable.
//
// Network: all c2pa-rs network features (remote manifests, OCSP) are switched
// off in the settings below, and both front ends additionally block network
// access (CLI: fetch is replaced; PWA: CSP + service worker).

import { c2paText } from './messages.ts';

export type C2paValidationState =
  /** Signature and hashes check out (signer not checked against a trust list). */
  | 'valid'
  /** The picture changed after signing (hash mismatch). */
  | 'changed'
  /** Signature or structure is broken. */
  | 'invalid'
  /** No credentials found by the SDK. */
  | 'none'
  /** The SDK could not run or failed. */
  | 'error';

export interface C2paValidation {
  state: C2paValidationState;
  /** Plain-language explanation, most important first. */
  messages: string[];
  /** Issuer name reported by the SDK (from the signing certificate). */
  signer?: string;
  /** Signing time reported by the SDK (from a trusted timestamp, if any). */
  signedAt?: string;
  /** Always false for now: no trust list is bundled. */
  trustChecked: boolean;
  /** Failure codes from the SDK, for experts. */
  codes: string[];
}

export interface C2paWasmReader {
  json(): string;
  free(): void;
}

export interface C2paWasmModule {
  WasmReader: {
    fromBytes(format: string, bytes: Uint8Array, settings?: string | null): Promise<C2paWasmReader>;
  };
}

/** Read-only, offline settings for c2pa-rs. */
export const C2PA_READ_SETTINGS = JSON.stringify({
  verify: {
    verify_trust: false,
    verify_timestamp_trust: false,
    remote_manifest_fetch: false,
    ocsp_fetch: false,
  },
});

const HASH_MISMATCH = ['dataHash.mismatch', 'bmffHash.mismatch', 'boxesHash.mismatch', 'collectionHash.mismatch', 'hashedURI.mismatch'];
const IGNORED_CODES = new Set(['signingCredential.untrusted', 'timeStamp.untrusted']);

interface StatusEntry {
  code?: unknown;
}

function codesOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const e of list as StatusEntry[]) {
    if (e && typeof e.code === 'string') out.push(e.code);
  }
  return out;
}

/** Interprets the JSON produced by c2pa-rs Reader.json(). Never throws. */
export function interpretReaderJson(json: string): C2paValidation {
  let store: Record<string, unknown>;
  try {
    store = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { state: 'error', messages: [c2paText.couldNotCheck], trustChecked: false, codes: [] };
  }
  const result: C2paValidation = { state: 'valid', messages: [], trustChecked: false, codes: [] };
  const active = typeof store['active_manifest'] === 'string' ? (store['active_manifest'] as string) : undefined;
  const manifests = store['manifests'] as Record<string, Record<string, unknown>> | undefined;
  const manifest = active && manifests && typeof manifests === 'object' ? manifests[active] : undefined;
  const sig = manifest?.['signature_info'] as Record<string, unknown> | undefined;
  if (sig) {
    const issuer = sig['issuer'] ?? sig['common_name'];
    if (typeof issuer === 'string') result.signer = issuer.slice(0, 200);
    if (typeof sig['time'] === 'string') result.signedAt = (sig['time'] as string).slice(0, 60);
  }
  const results = store['validation_results'] as Record<string, unknown> | undefined;
  const activeResults = results?.['activeManifest'] as Record<string, unknown> | undefined;
  const failures = [...codesOf(activeResults?.['failure']), ...codesOf(store['validation_status'])];
  const ingredientDeltas = results?.['ingredientDeltas'];
  if (Array.isArray(ingredientDeltas)) {
    for (const d of ingredientDeltas as Record<string, unknown>[]) {
      const vd = d?.['validationDeltas'] as Record<string, unknown> | undefined;
      failures.push(...codesOf(vd?.['failure']));
    }
  }
  result.codes = [...new Set(failures.filter((c) => !IGNORED_CODES.has(c)))];
  const state = typeof store['validation_state'] === 'string' ? (store['validation_state'] as string) : undefined;
  if (result.codes.some((c) => HASH_MISMATCH.some((h) => c.includes(h)))) {
    result.state = 'changed';
    result.messages.push(c2paText.changed);
  } else if (result.codes.length > 0 || (state === 'Invalid' && failures.length === 0)) {
    // Real failures, or "Invalid" with no reason given. Failures that only say
    // the signer is not on a trust list are ignored: we do not check trust.
    result.state = 'invalid';
    result.messages.push(c2paText.invalid);
  } else if (manifest === undefined) {
    result.state = 'invalid';
    result.messages.push(c2paText.invalid);
  } else {
    result.state = 'valid';
    result.messages.push(c2paText.validIntact, c2paText.validNoTrustList);
  }
  result.messages.push(c2paText.proves, c2paText.doesNotProve);
  return result;
}

/** Runs the SDK on a file. Never throws. */
export async function validateWithWasm(mod: C2paWasmModule, mime: string, bytes: Uint8Array): Promise<C2paValidation> {
  let reader: C2paWasmReader;
  try {
    reader = await mod.WasmReader.fromBytes(mime, bytes, C2PA_READ_SETTINGS);
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    if (/JumbfNotFound|ManifestNotFound|ProvenanceMissing/.test(msg)) {
      return { state: 'none', messages: [], trustChecked: false, codes: [] };
    }
    return {
      state: 'error',
      messages: [c2paText.couldNotCheck, c2paText.proves, c2paText.doesNotProve],
      trustChecked: false,
      codes: [msg.slice(0, 120)],
    };
  }
  try {
    return interpretReaderJson(reader.json());
  } catch {
    return { state: 'error', messages: [c2paText.couldNotCheck], trustChecked: false, codes: [] };
  } finally {
    try {
      reader.free();
    } catch {
      /* already freed */
    }
  }
}
