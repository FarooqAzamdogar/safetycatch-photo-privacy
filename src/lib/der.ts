// Minimal DER reader for X.509 certificates: enough to show who a Content
// Credentials signing certificate was issued to. This does NOT verify anything;
// cryptographic validation is done separately (see c2pa-validation.ts).

import { ParseError, decodeLatin1, decodeUtf16, decodeUtf8, inRange } from './bytes.ts';
import type { CertificateName } from './types.ts';

export interface Tlv {
  tag: number;
  constructed: boolean;
  /** Offset of the tag byte. */
  offset: number;
  valueOffset: number;
  length: number;
  end: number;
}

export function readTlv(b: Uint8Array, o: number, limit = b.length): Tlv {
  if (o + 2 > limit || !inRange(b, o, 2)) throw new ParseError('DER element is cut off', o);
  const tag = b[o]!;
  if ((tag & 0x1f) === 0x1f) throw new ParseError('DER multi-byte tags are not supported', o);
  let len = b[o + 1]!;
  let p = o + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new ParseError('DER length is invalid', o);
    if (p + n > limit) throw new ParseError('DER length is cut off', o);
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[p + i]!;
    p += n;
  }
  if (p + len > limit) throw new ParseError('DER element runs past its container', o);
  return { tag, constructed: (tag & 0x20) !== 0, offset: o, valueOffset: p, length: len, end: p + len };
}

export function children(b: Uint8Array, parent: Tlv, max = 256): Tlv[] {
  const out: Tlv[] = [];
  let o = parent.valueOffset;
  while (o < parent.end) {
    if (out.length >= max) throw new ParseError('DER has too many elements', o);
    const t = readTlv(b, o, parent.end);
    out.push(t);
    o = t.end;
  }
  return out;
}

export function decodeOid(b: Uint8Array, t: Tlv): string {
  const v = b.subarray(t.valueOffset, t.end);
  if (v.length === 0 || v.length > 64) return '';
  const first = v[0]!;
  const parts: number[] = [Math.min(2, Math.floor(first / 40)), first - Math.min(2, Math.floor(first / 40)) * 40];
  let acc = 0;
  for (let i = 1; i < v.length; i++) {
    acc = acc * 128 + (v[i]! & 0x7f);
    if (acc > Number.MAX_SAFE_INTEGER / 256) return '';
    if ((v[i]! & 0x80) === 0) {
      parts.push(acc);
      acc = 0;
    }
  }
  return parts.join('.');
}

function decodeDerString(b: Uint8Array, t: Tlv): string | undefined {
  const v = b.subarray(t.valueOffset, t.end);
  switch (t.tag) {
    case 0x0c: // UTF8String
      return decodeUtf8(v);
    case 0x13: // PrintableString
    case 0x16: // IA5String
    case 0x14: // TeletexString
    case 0x1a: // VisibleString
      return decodeLatin1(v);
    case 0x1e: // BMPString
      return decodeUtf16(v, false);
    default:
      return undefined;
  }
}

const NAME_OIDS: Readonly<Record<string, keyof CertificateName>> = {
  '2.5.4.3': 'commonName',
  '2.5.4.10': 'organization',
  '2.5.4.11': 'organizationalUnit',
  '2.5.4.6': 'country',
};

function parseName(b: Uint8Array, name: Tlv): CertificateName {
  const out: CertificateName = {};
  for (const rdn of children(b, name)) {
    if (rdn.tag !== 0x31) continue;
    for (const atv of children(b, rdn)) {
      if (atv.tag !== 0x30) continue;
      const parts = children(b, atv);
      if (parts.length < 2 || parts[0]!.tag !== 0x06) continue;
      const key = NAME_OIDS[decodeOid(b, parts[0]!)];
      const value = decodeDerString(b, parts[1]!);
      if (key && value !== undefined && out[key] === undefined) out[key] = value.slice(0, 200);
    }
  }
  return out;
}

function parseTime(b: Uint8Array, t: Tlv): string | undefined {
  const s = decodeLatin1(b.subarray(t.valueOffset, t.end));
  let m: RegExpExecArray | null;
  if (t.tag === 0x17) {
    m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/.exec(s);
    if (!m) return undefined;
    const yy = Number(m[1]);
    return `${yy >= 50 ? 1900 + yy : 2000 + yy}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}Z`;
  }
  if (t.tag === 0x18) {
    m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d{1,9})?Z$/.exec(s);
    if (!m) return undefined;
    return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  }
  return undefined;
}

export interface CertificateInfo {
  subject: CertificateName;
  issuer: CertificateName;
  notBefore?: string;
  notAfter?: string;
}

/** Extracts subject, issuer and validity from a DER X.509 certificate. Throws ParseError. */
export function parseCertificate(der: Uint8Array): CertificateInfo {
  const cert = readTlv(der, 0);
  if (cert.tag !== 0x30) throw new ParseError('certificate is not a DER sequence', 0);
  const certParts = children(der, cert);
  const tbs = certParts[0];
  if (!tbs || tbs.tag !== 0x30) throw new ParseError('certificate has no TBSCertificate', 0);
  const f = children(der, tbs);
  let i = 0;
  if (f[0] && f[0].tag === 0xa0) i++; // [0] version
  // serialNumber, signature, issuer, validity, subject
  const issuer = f[i + 2];
  const validity = f[i + 3];
  const subject = f[i + 4];
  if (!issuer || !subject || issuer.tag !== 0x30 || subject.tag !== 0x30) {
    throw new ParseError('certificate is missing issuer or subject', tbs.offset);
  }
  const info: CertificateInfo = { subject: parseName(der, subject), issuer: parseName(der, issuer) };
  if (validity && validity.tag === 0x30) {
    const v = children(der, validity);
    const nb = v[0] ? parseTime(der, v[0]) : undefined;
    const na = v[1] ? parseTime(der, v[1]) : undefined;
    if (nb) info.notBefore = nb;
    if (na) info.notAfter = na;
  }
  return info;
}
