// Creates a throwaway signing identity at test time (nothing is stored in the
// repository): a P-256 test CA and a leaf certificate built with WebCrypto,
// plus a COSE_Sign1 signer callback for the CAI WebAssembly SDK. Used to make
// a genuinely signed C2PA test photo, so validation can be tested end to end.

import { cbor, derName, oid, tlv } from './c2pa.ts';
import { ascii, concat } from './jpeg.ts';

const subtle = globalThis.crypto.subtle;
const ECDSA_SHA256 = '1.2.840.10045.4.3.2';

const seq = (...parts: Uint8Array[]): Uint8Array => tlv(0x30, concat(parts));

function derInt(bytes: Uint8Array): Uint8Array {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  let v = bytes.subarray(i);
  if (v[0]! & 0x80) v = concat([new Uint8Array([0]), v]);
  return tlv(0x02, v);
}

/** WebCrypto ECDSA signatures are r||s; X.509 wants DER SEQUENCE { r, s }. */
function p1363ToDer(sig: Uint8Array): Uint8Array {
  return seq(derInt(sig.subarray(0, 32)), derInt(sig.subarray(32, 64)));
}

function extension(id: string, critical: boolean, value: Uint8Array): Uint8Array {
  return seq(oid(id), ...(critical ? [tlv(0x01, new Uint8Array([0xff]))] : []), tlv(0x04, value));
}

const utc = (s: string): Uint8Array => tlv(0x17, ascii(s));

interface CertSpec {
  subject: { CN: string; O: string; C?: string };
  issuer: { CN: string; O: string; C?: string };
  spki: Uint8Array;
  signWith: CryptoKey;
  serial: number;
  isCa: boolean;
  ski: Uint8Array;
  aki?: Uint8Array;
}

async function makeCert(c: CertSpec): Promise<Uint8Array> {
  const exts: Uint8Array[] = [
    extension('2.5.29.19', true, c.isCa ? seq(tlv(0x01, new Uint8Array([0xff]))) : seq()),
    extension('2.5.29.15', true, c.isCa ? tlv(0x03, new Uint8Array([1, 0x06])) : tlv(0x03, new Uint8Array([7, 0x80]))),
    extension('2.5.29.14', false, tlv(0x04, c.ski)),
  ];
  if (!c.isCa) exts.push(extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.4'))));
  if (c.aki) exts.push(extension('2.5.29.35', false, seq(tlv(0x80, c.aki))));
  const serial = new Uint8Array([0x10, (c.serial >> 16) & 0xff, (c.serial >> 8) & 0xff, c.serial & 0xff]);
  const tbs = seq(
    tlv(0xa0, tlv(0x02, new Uint8Array([2]))),
    derInt(serial),
    seq(oid(ECDSA_SHA256)),
    derName(c.issuer),
    seq(utc('260101000000Z'), utc('301231235959Z')),
    derName(c.subject),
    c.spki,
    tlv(0xa3, seq(...exts)),
  );
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, c.signWith, new Uint8Array(tbs)));
  return seq(tbs, seq(oid(ECDSA_SHA256)), tlv(0x03, concat([new Uint8Array([0]), p1363ToDer(sig)])));
}

/** A Blob whose bytes can be read synchronously (see the FileReaderSync shim). */
export class MemoryBlob extends Blob {
  readonly data: Uint8Array;
  constructor(data: Uint8Array) {
    super([new Uint8Array(data)]);
    this.data = data;
  }
  override slice(start?: number, end?: number): MemoryBlob {
    return new MemoryBlob(this.data.slice(start, end));
  }
}

/**
 * The SDK's Builder reads Blobs with FileReaderSync, which only exists in Web
 * Workers. Tests run in Node, so provide a minimal synchronous stand-in.
 */
export function installFileReaderSyncShim(): void {
  class FileReaderSyncShim {
    readAsArrayBuffer(blob: Blob): ArrayBuffer {
      if (blob instanceof MemoryBlob) return new Uint8Array(blob.data).buffer;
      throw new Error('FileReaderSync shim only supports MemoryBlob');
    }
  }
  (globalThis as Record<string, unknown>)['FileReaderSync'] = FileReaderSyncShim;
}

export interface TestSigner {
  /** Matches the SDK's SignerDefinition. */
  definition: { sign: (bytes: Uint8Array) => Promise<Uint8Array>; reserveSize: number; alg: string };
  leaf: Uint8Array;
  ca: Uint8Array;
}

export async function makeTestSigner(org = 'ActionGuard Test Signer'): Promise<TestSigner> {
  const params = { name: 'ECDSA', namedCurve: 'P-256' } as const;
  const caKeys = (await subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
  const leafKeys = (await subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
  const caSpki = new Uint8Array(await subtle.exportKey('spki', caKeys.publicKey));
  const leafSpki = new Uint8Array(await subtle.exportKey('spki', leafKeys.publicKey));
  const caSki = new Uint8Array(await subtle.digest('SHA-1', caSpki));
  const leafSki = new Uint8Array(await subtle.digest('SHA-1', leafSpki));
  const caName = { CN: 'ActionGuard Test Root CA', O: 'ActionGuard Test CA', C: 'XX' };
  const ca = await makeCert({ subject: caName, issuer: caName, spki: caSpki, signWith: caKeys.privateKey, serial: 1, isCa: true, ski: caSki });
  const leaf = await makeCert({
    subject: { CN: 'ActionGuard Test Signing Cert', O: org, C: 'XX' },
    issuer: caName,
    spki: leafSpki,
    signWith: caKeys.privateKey,
    serial: 2,
    isCa: false,
    ski: leafSki,
    aki: caSki,
  });
  const reserveSize = 20000;
  const definition = {
    alg: 'es256',
    reserveSize,
    sign: async (claim: Uint8Array): Promise<Uint8Array> => {
      const protectedHeader = cbor(new Map<unknown, unknown>([[1, -7], [33, [leaf, ca]]]));
      const toBeSigned = cbor(['Signature1', protectedHeader, new Uint8Array(0), new Uint8Array(claim)]);
      const signature = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, leafKeys.privateKey, new Uint8Array(toBeSigned)));
      const unprotected = new Map<unknown, unknown>([['pad', new Uint8Array(0)]]);
      const draft = cbor({ tag: 18, value: [protectedHeader, unprotected, null, signature] });
      // The SDK reserved exactly `reserveSize` bytes for the signature while
      // hashing the file, so the signature must fill that space exactly.
      // A pad of n >= 256 bytes costs n + 3 bytes instead of the 1 byte of
      // the empty pad above.
      const pad = reserveSize - draft.length - 2;
      unprotected.set('pad', new Uint8Array(pad));
      const out = cbor({ tag: 18, value: [protectedHeader, unprotected, null, signature] });
      if (out.length !== reserveSize) throw new Error(`signature is ${out.length} bytes, expected ${reserveSize}`);
      return out;
    },
  };
  return { definition, leaf, ca };
}
