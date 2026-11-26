// ICC color profile header and description tags. Most profiles are standard
// (sRGB, Display P3) and harmless, but custom device profiles can name the
// device and the date the profile was made.

import { ascii, cleanText, decodeLatin1, decodeUtf16, inRange, u16be, u32be } from './bytes.ts';

export interface IccInfo {
  byteLength: number;
  description?: string;
  copyright?: string;
  deviceManufacturer?: string;
  deviceModel?: string;
  deviceClass?: string;
  colorSpace?: string;
  created?: string;
  creator?: string;
  warnings: string[];
}

const DEVICE_CLASSES: Readonly<Record<string, string>> = {
  scnr: 'scanner',
  mntr: 'display',
  prtr: 'printer',
  link: 'device link',
  spac: 'color space',
  abst: 'abstract',
  nmcl: 'named color',
};

function printable4(b: Uint8Array, o: number): string | undefined {
  if (!inRange(b, o, 4)) return undefined;
  const s = ascii(b, o, 4);
  if (/^[\x20-\x7e]{4}$/.test(s) && s.trim().length > 0) return s.trim();
  return undefined;
}

function readTextTag(b: Uint8Array, off: number, size: number): string | undefined {
  if (!inRange(b, off, Math.min(size, b.length - off)) || size < 12) return undefined;
  const end = Math.min(b.length, off + size);
  const type = ascii(b, off, 4);
  if (type === 'desc') {
    const count = u32be(b, off + 8);
    const start = off + 12;
    const len = Math.min(count, end - start, 512);
    if (len <= 0) return undefined;
    return cleanText(decodeLatin1(b.subarray(start, start + len)).replace(/\0.*$/s, ''), 200);
  }
  if (type === 'mluc') {
    const records = u32be(b, off + 8);
    const recSize = u32be(b, off + 12);
    if (records === 0 || recSize < 12 || !inRange(b, off + 16, 12)) return undefined;
    const len = u32be(b, off + 16 + 4);
    const strOff = off + u32be(b, off + 16 + 8);
    if (!inRange(b, strOff, Math.min(len, 1024))) return undefined;
    return cleanText(decodeUtf16(b.subarray(strOff, strOff + Math.min(len, 1024)), false), 200);
  }
  if (type === 'text') {
    return cleanText(decodeLatin1(b.subarray(off + 8, Math.min(end, off + 8 + 512))).replace(/\0.*$/s, ''), 200);
  }
  return undefined;
}

/** Parses an ICC profile. Never throws. */
export function parseIcc(b: Uint8Array): IccInfo {
  const info: IccInfo = { byteLength: b.length, warnings: [] };
  if (b.length < 132) {
    info.warnings.push('color profile is too short');
    return info;
  }
  if (ascii(b, 36, 4) !== 'acsp') info.warnings.push('color profile has no "acsp" signature');
  const cls = printable4(b, 12);
  if (cls) info.deviceClass = DEVICE_CLASSES[cls] ?? cls;
  const cs = printable4(b, 16);
  if (cs) info.colorSpace = cs;
  const y = u16be(b, 24);
  const mo = u16be(b, 26);
  const d = u16be(b, 28);
  if (y >= 1900 && y <= 2200 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
    info.created = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const creator = printable4(b, 80);
  if (creator) info.creator = creator;
  const tagCount = Math.min(u32be(b, 128), 200);
  for (let i = 0; i < tagCount; i++) {
    const e = 132 + i * 12;
    if (!inRange(b, e, 12)) break;
    const sig = ascii(b, e, 4);
    const off = u32be(b, e + 4);
    const size = u32be(b, e + 8);
    let text: string | undefined;
    if (sig === 'desc' || sig === 'cprt' || sig === 'dmnd' || sig === 'dmdd') text = readTextTag(b, off, size);
    if (!text) continue;
    if (sig === 'desc') info.description = text;
    else if (sig === 'cprt') info.copyright = text;
    else if (sig === 'dmnd') info.deviceManufacturer = text;
    else if (sig === 'dmdd') info.deviceModel = text;
  }
  return info;
}
