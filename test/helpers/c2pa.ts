// Builds synthetic C2PA-like manifest stores (JUMBF boxes containing CBOR
// claims, assertions and a COSE_Sign1 structure with a synthetic certificate).
// The signature bytes are fake: these fixtures test reading and explaining,
// not cryptographic validation.

import { ascii, concat, utf8 } from './jpeg.ts';

// ---------- CBOR encoder (test only) ----------

export interface Tagged {
  tag: number;
  value: unknown;
}

function head(major: number, n: number): Uint8Array {
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 0x100) return new Uint8Array([(major << 5) | 24, n]);
  if (n < 0x10000) return new Uint8Array([(major << 5) | 25, n >> 8, n & 0xff]);
  const b = new Uint8Array(5);
  b[0] = (major << 5) | 26;
  new DataView(b.buffer).setUint32(1, n);
  return b;
}

export function cbor(v: unknown): Uint8Array {
  if (v === null) return new Uint8Array([0xf6]);
  if (v === undefined) return new Uint8Array([0xf7]);
  if (v === true) return new Uint8Array([0xf5]);
  if (v === false) return new Uint8Array([0xf4]);
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return v >= 0 ? head(0, v) : head(1, -1 - v);
    const b = new Uint8Array(9);
    b[0] = 0xfb;
    new DataView(b.buffer).setFloat64(1, v);
    return b;
  }
  if (typeof v === 'string') {
    const s = utf8(v);
    return concat([head(3, s.length), s]);
  }
  if (v instanceof Uint8Array) return concat([head(2, v.length), v]);
  if (Array.isArray(v)) return concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) {
    const parts: Uint8Array[] = [head(5, v.size)];
    for (const [k, val] of v) parts.push(cbor(k), cbor(val));
    return concat(parts);
  }
  if (typeof v === 'object' && v !== null && 'tag' in v && 'value' in v) {
    const t = v as Tagged;
    return concat([head(6, t.tag), cbor(t.value)]);
  }
  if (typeof v === 'object' && v !== null) {
    const entries = Object.entries(v);
    return concat([head(5, entries.length), ...entries.flatMap(([k, val]) => [cbor(k), cbor(val)])]);
  }
  throw new Error('cannot encode');
}

// ---------- DER / X.509 (structure only) ----------

export function tlv(tag: number, content: Uint8Array): Uint8Array {
  const n = content.length;
  let len: Uint8Array;
  if (n < 0x80) len = new Uint8Array([n]);
  else if (n < 0x100) len = new Uint8Array([0x81, n]);
  else len = new Uint8Array([0x82, n >> 8, n & 0xff]);
  return concat([new Uint8Array([tag]), len, content]);
}

const seq = (...parts: Uint8Array[]): Uint8Array => tlv(0x30, concat(parts));
const set = (...parts: Uint8Array[]): Uint8Array => tlv(0x31, concat(parts));

export function oid(s: string): Uint8Array {
  const arcs = s.split('.').map(Number);
  const out: number[] = [40 * arcs[0]! + arcs[1]!];
  for (const a of arcs.slice(2)) {
    const bytes: number[] = [a & 0x7f];
    let v = Math.floor(a / 128);
    while (v > 0) {
      bytes.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...bytes);
  }
  return tlv(0x06, Uint8Array.from(out));
}

export function derName(n: { CN?: string; O?: string; C?: string }): Uint8Array {
  const rdns: Uint8Array[] = [];
  if (n.C) rdns.push(set(seq(oid('2.5.4.6'), tlv(0x13, ascii(n.C)))));
  if (n.O) rdns.push(set(seq(oid('2.5.4.10'), tlv(0x0c, utf8(n.O)))));
  if (n.CN) rdns.push(set(seq(oid('2.5.4.3'), tlv(0x0c, utf8(n.CN)))));
  return seq(...rdns);
}

export function derCertificate(opts: {
  subject: { CN?: string; O?: string; C?: string };
  issuer: { CN?: string; O?: string; C?: string };
  notBefore?: string;
  notAfter?: string;
}): Uint8Array {
  const spki = seq(seq(oid('1.2.840.10045.2.1'), oid('1.2.840.10045.3.1.7')), tlv(0x03, concat([new Uint8Array([0, 4]), new Uint8Array(64).fill(1)])));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, new Uint8Array([2]))),
    tlv(0x02, new Uint8Array([0x01, 0x23])),
    seq(oid('1.2.840.10045.4.3.2')),
    derName(opts.issuer),
    seq(tlv(0x17, ascii(opts.notBefore ?? '260101000000Z')), tlv(0x17, ascii(opts.notAfter ?? '271231235959Z'))),
    derName(opts.subject),
    spki,
  );
  return seq(tbs, seq(oid('1.2.840.10045.4.3.2')), tlv(0x03, concat([new Uint8Array([0]), new Uint8Array(70).fill(2)])));
}

// ---------- JUMBF ----------

const SUFFIX = '00110010800000aa00389b71';
export const UUID = {
  store: '63327061' + SUFFIX,
  manifest: '63326d61' + SUFFIX,
  assertions: '63326173' + SUFFIX,
  claim: '6332636c' + SUFFIX,
  signature: '63326373' + SUFFIX,
  cbor: '63626f72' + SUFFIX,
  json: '6a736f6e' + SUFFIX,
  embeddedFile: '40cb0c32bb8a489da70b2ad6f47f4369',
};

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function box(type: string, payload: Uint8Array): Uint8Array {
  const h = new Uint8Array(8);
  new DataView(h.buffer).setUint32(0, 8 + payload.length);
  h.set(ascii(type), 4);
  return concat([h, payload]);
}

export function superbox(typeUuid: string, label: string, children: Uint8Array[]): Uint8Array {
  const jumd = box('jumd', concat([hexBytes(typeUuid), new Uint8Array([0x03]), utf8(label), new Uint8Array([0])]));
  return box('jumb', concat([jumd, ...children]));
}

export function cborAssertion(label: string, value: unknown): Uint8Array {
  return superbox(UUID.cbor, label, [box('cbor', cbor(value))]);
}

export function jsonAssertion(label: string, value: unknown): Uint8Array {
  return superbox(UUID.json, label, [box('json', utf8(JSON.stringify(value)))]);
}

export function thumbnailAssertion(label: string, bytes: Uint8Array, mime = 'image/jpeg'): Uint8Array {
  const bfdb = box('bfdb', concat([new Uint8Array([0]), ascii(mime), new Uint8Array([0])]));
  return superbox(UUID.embeddedFile, label, [bfdb, box('bidb', bytes)]);
}

export interface StoreSpec {
  generator?: string;
  title?: string;
  signer?: { CN?: string; O?: string };
  issuer?: { CN?: string; O?: string };
  actions?: { action: string; digitalSourceType?: string; softwareAgent?: string }[];
  thumbnail?: Uint8Array;
  gps?: { lat: string; lon: string };
  identity?: boolean;
  ingredients?: number;
  /** Extra manifests placed before the active one. */
  previousManifests?: number;
  /** Put the certificate in the unprotected header (older style). */
  unprotectedCert?: boolean;
  /** Use claim_generator_info instead of claim_generator. */
  generatorInfo?: boolean;
}

function manifest(label: string, spec: StoreSpec): Uint8Array {
  const assertions: Uint8Array[] = [];
  if (spec.actions) assertions.push(cborAssertion('c2pa.actions.v2', { actions: spec.actions }));
  if (spec.thumbnail) assertions.push(thumbnailAssertion('c2pa.thumbnail.claim.jpeg', spec.thumbnail));
  if (spec.gps) assertions.push(jsonAssertion('stds.exif', { '@context': {}, 'exif:GPSLatitude': spec.gps.lat, 'exif:GPSLongitude': spec.gps.lon }));
  if (spec.identity) assertions.push(cborAssertion('cawg.identity', { signer_payload: {}, signature: new Uint8Array(4) }));
  for (let i = 0; i < (spec.ingredients ?? 0); i++) {
    assertions.push(cborAssertion(i === 0 ? 'c2pa.ingredient.v3' : `c2pa.ingredient.v3__${i}`, { title: `ingredient ${i}` }));
  }
  assertions.push(cborAssertion('c2pa.hash.data', { exclusions: [], alg: 'sha256', hash: new Uint8Array(32), pad: new Uint8Array(0) }));
  const claimValue: Record<string, unknown> = {
    'dc:title': spec.title ?? 'image.jpg',
    'dc:format': 'image/jpeg',
    instanceID: 'xmp:iid:test-0001',
    signature: `self#jumbf=/c2pa/${label}/c2pa.signature`,
    assertions: [],
  };
  if (spec.generatorInfo) claimValue['claim_generator_info'] = [{ name: spec.generator ?? 'Example App', version: '1.0' }];
  else claimValue['claim_generator'] = spec.generator ?? 'Example App/1.0';
  const cert = derCertificate({
    subject: spec.signer ?? { CN: 'Example Signer', O: 'Example Signing Org' },
    issuer: spec.issuer ?? { CN: 'Example CA', O: 'Example CA Org' },
  });
  const protectedHeader = spec.unprotectedCert ? cbor(new Map<unknown, unknown>([[1, -7]])) : cbor(new Map<unknown, unknown>([[1, -7], [33, cert]]));
  const unprotectedHeader = spec.unprotectedCert ? new Map<unknown, unknown>([['x5chain', [cert]]]) : new Map<unknown, unknown>([['pad', new Uint8Array(4)]]);
  const cose = { tag: 18, value: [protectedHeader, unprotectedHeader, null, new Uint8Array(64).fill(9)] };
  return superbox(UUID.manifest, label, [
    superbox(UUID.assertions, 'c2pa.assertions', assertions),
    superbox(UUID.claim, 'c2pa.claim.v2', [box('cbor', cbor(claimValue))]),
    superbox(UUID.signature, 'c2pa.signature', [box('cbor', cbor(cose))]),
  ]);
}

/** A complete (synthetic) C2PA manifest store. */
export function c2paStore(spec: StoreSpec = {}): Uint8Array {
  const manifests: Uint8Array[] = [];
  for (let i = 0; i < (spec.previousManifests ?? 0); i++) {
    manifests.push(manifest(`urn:c2pa:previous-${i}`, { generator: 'Older App/0.1', actions: [{ action: 'c2pa.created' }] }));
  }
  manifests.push(manifest('urn:c2pa:active-0001', spec));
  return superbox(UUID.store, 'c2pa', manifests);
}
