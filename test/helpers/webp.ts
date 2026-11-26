// Builds small WebP files for tests. The picture is a 1x1 lossless (VP8L)
// bitstream; metadata chunks are added around it.

import { ascii, concat } from './jpeg.ts';

/** VP8L payload for a 1x1 image (13 bytes). */
export const VP8L_1X1 = new Uint8Array([0x2f, 0x00, 0x00, 0x00, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07]);

export function riffChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.length % 2;
  const out = new Uint8Array(8 + data.length + pad);
  out.set(ascii(fourcc));
  new DataView(out.buffer).setUint32(4, data.length, true);
  out.set(data, 8);
  return out;
}

export function vp8x(flags: number, width = 1, height = 1): Uint8Array {
  const d = new Uint8Array(10);
  d[0] = flags;
  const w = width - 1;
  const h = height - 1;
  d[4] = w & 0xff;
  d[5] = (w >> 8) & 0xff;
  d[6] = (w >> 16) & 0xff;
  d[7] = h & 0xff;
  d[8] = (h >> 8) & 0xff;
  d[9] = (h >> 16) & 0xff;
  return riffChunk('VP8X', d);
}

export interface WebpSpec {
  /** When set, a VP8X chunk with these flags is written first. */
  flags?: number;
  /** Chunks before the image data (e.g. ICCP). */
  before?: Uint8Array[];
  /** Chunks after the image data (e.g. EXIF, XMP). */
  after?: Uint8Array[];
  trailing?: Uint8Array;
}

export function buildWebp(spec: WebpSpec = {}): Uint8Array {
  const body = concat([
    ...(spec.flags !== undefined ? [vp8x(spec.flags)] : []),
    ...(spec.before ?? []),
    riffChunk('VP8L', VP8L_1X1),
    ...(spec.after ?? []),
  ]);
  const head = new Uint8Array(12);
  head.set(ascii('RIFF'));
  new DataView(head.buffer).setUint32(4, 4 + body.length, true);
  head.set(ascii('WEBP'), 8);
  return concat([head, body, ...(spec.trailing ? [spec.trailing] : [])]);
}
