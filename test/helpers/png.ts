// Builds small, valid PNG files for tests (real zlib-compressed pixel data).

import { deflateSync } from 'node:zlib';
import { ascii, concat, utf8 } from './jpeg.ts';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(ascii(type), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
}

export function ihdr(width: number, height: number, colorType = 6): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8;
  d[9] = colorType;
  return chunk('IHDR', d);
}

export function idat(width: number, height: number, rgba: [number, number, number, number] = [10, 120, 200, 255]): Uint8Array {
  const row = new Uint8Array(1 + width * 4);
  for (let x = 0; x < width; x++) row.set(rgba, 1 + x * 4);
  const raw = new Uint8Array(row.length * height);
  for (let y = 0; y < height; y++) raw.set(row, y * row.length);
  return chunk('IDAT', new Uint8Array(deflateSync(raw)));
}

export const iend = (): Uint8Array => chunk('IEND', new Uint8Array(0));

export function textChunk(keyword: string, text: string): Uint8Array {
  return chunk('tEXt', concat([ascii(keyword), new Uint8Array([0]), ascii(text)]));
}

export function ztxtChunk(keyword: string, text: string): Uint8Array {
  return chunk('zTXt', concat([ascii(keyword), new Uint8Array([0, 0]), new Uint8Array(deflateSync(ascii(text)))]));
}

export function itxtChunk(keyword: string, text: string, compressed = false): Uint8Array {
  const body = compressed ? new Uint8Array(deflateSync(utf8(text))) : utf8(text);
  return chunk('iTXt', concat([ascii(keyword), new Uint8Array([0, compressed ? 1 : 0, 0]), ascii('en\0'), new Uint8Array([0]), body]));
}

export function timeChunk(y: number, mo: number, d: number, h: number, mi: number, s: number): Uint8Array {
  return chunk('tIME', new Uint8Array([y >> 8, y & 0xff, mo, d, h, mi, s]));
}

export function iccpChunk(name: string, profile: Uint8Array): Uint8Array {
  return chunk('iCCP', concat([ascii(name), new Uint8Array([0, 0]), new Uint8Array(deflateSync(profile))]));
}

export interface PngSpec {
  width?: number;
  height?: number;
  /** Chunks after IHDR, before IDAT. */
  before?: Uint8Array[];
  /** Chunks after IDAT, before IEND. */
  after?: Uint8Array[];
  trailing?: Uint8Array;
  noIend?: boolean;
}

export function buildPng(spec: PngSpec = {}): Uint8Array {
  const w = spec.width ?? 4;
  const h = spec.height ?? 3;
  return concat([
    PNG_SIG,
    ihdr(w, h),
    ...(spec.before ?? []),
    idat(w, h),
    ...(spec.after ?? []),
    ...(spec.noIend ? [] : [iend()]),
    ...(spec.trailing ? [spec.trailing] : []),
  ]);
}

/** ImageMagick-style hex "Raw profile type exif" text. */
export function rawProfileText(type: string, data: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < data.length; i++) {
    hex += data[i]!.toString(16).padStart(2, '0');
    if (i % 36 === 35) hex += '\n';
  }
  return `\n${type}\n${String(data.length).padStart(8, ' ')}\n${hex}\n`;
}
