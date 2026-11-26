// Builds small but valid baseline JPEG files for tests: a gray picture made of
// 8x8 blocks, plus any metadata segments we want to test.

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function ascii(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

export function segment(marker: number, payload: Uint8Array): Uint8Array {
  const len = payload.length + 2;
  if (len > 0xffff) throw new Error('segment too large');
  return concat([new Uint8Array([0xff, marker, len >> 8, len & 0xff]), payload]);
}

export const SOI = new Uint8Array([0xff, 0xd8]);
export const EOI = new Uint8Array([0xff, 0xd9]);

/**
 * DQT + SOF0 + DHT + SOS + scan data for a uniform gray grayscale picture.
 * Huffman tables have a single 1-bit code: DC category 0 and AC end-of-block,
 * so each 8x8 block is encoded as the two bits "00".
 */
export function grayPicture(width = 16, height = 8, restartInterval = 0): Uint8Array[] {
  const dqt = segment(0xdb, concat([new Uint8Array([0x00]), new Uint8Array(64).fill(1)]));
  const sof = segment(0xc0, new Uint8Array([8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]));
  const counts = new Uint8Array(16);
  counts[0] = 1; // one code of length 1
  const dhtDc = segment(0xc4, concat([new Uint8Array([0x00]), counts, new Uint8Array([0x00])]));
  const dhtAc = segment(0xc4, concat([new Uint8Array([0x10]), counts, new Uint8Array([0x00])]));
  const parts: Uint8Array[] = [dqt, sof, dhtDc, dhtAc];
  if (restartInterval > 0) parts.push(segment(0xdd, new Uint8Array([restartInterval >> 8, restartInterval & 0xff])));
  const sos = segment(0xda, new Uint8Array([1, 1, 0x00, 0, 63, 0]));
  parts.push(sos);
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  if (restartInterval > 0) {
    // Each restart interval is byte-aligned and followed by an RSTn marker.
    const data: number[] = [];
    let rst = 0;
    for (let b = 0; b < blocks; b += restartInterval) {
      const n = Math.min(restartInterval, blocks - b);
      const bits = n * 2;
      const bytes = Math.ceil(bits / 8);
      for (let i = 0; i < bytes; i++) {
        const used = Math.min(8, bits - i * 8);
        data.push((0xff >> used) & 0xff); // zeros for used bits, ones padding
      }
      if (b + restartInterval < blocks) {
        data.push(0xff, 0xd0 + (rst & 7));
        rst++;
      }
    }
    parts.push(Uint8Array.from(data));
  } else {
    const bits = blocks * 2;
    const bytes = Math.ceil(bits / 8);
    const data = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i++) {
      const used = Math.min(8, bits - i * 8);
      data[i] = (0xff >> used) & 0xff;
    }
    parts.push(data);
  }
  return parts;
}

export interface JpegSpec {
  /** Segments placed right after SOI (metadata). */
  meta?: Uint8Array[];
  /** Segments placed between the picture header and the scan (e.g. comments). */
  middle?: Uint8Array[];
  width?: number;
  height?: number;
  restartInterval?: number;
  trailing?: Uint8Array;
  jfif?: boolean;
}

export function jfifApp0(thumbW = 0, thumbH = 0): Uint8Array {
  const thumb = new Uint8Array(thumbW * thumbH * 3).fill(200);
  return segment(0xe0, concat([ascii('JFIF\0'), new Uint8Array([1, 2, 1, 0, 72, 0, 72, thumbW, thumbH]), thumb]));
}

export function buildJpeg(spec: JpegSpec = {}): Uint8Array {
  const pic = grayPicture(spec.width ?? 16, spec.height ?? 8, spec.restartInterval ?? 0);
  const sos = pic.slice(-2);
  const head = pic.slice(0, -2);
  return concat([
    SOI,
    ...(spec.jfif === false ? [] : [jfifApp0()]),
    ...(spec.meta ?? []),
    ...head,
    ...(spec.middle ?? []),
    ...sos,
    EOI,
    ...(spec.trailing ? [spec.trailing] : []),
  ]);
}

export function app1Exif(tiff: Uint8Array): Uint8Array {
  return segment(0xe1, concat([ascii('Exif\0\0'), tiff]));
}

export function app1Xmp(xml: string): Uint8Array {
  return segment(0xe1, concat([ascii('http://ns.adobe.com/xap/1.0/\0'), utf8(xml)]));
}

export function app1XmpExtended(guid: string, full: Uint8Array, chunk = 1000): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let off = 0; off < full.length; off += chunk) {
    const part = full.subarray(off, off + chunk);
    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(0, full.length);
    new DataView(header.buffer).setUint32(4, off);
    out.push(segment(0xe1, concat([ascii('http://ns.adobe.com/xmp/extension/\0'), ascii(guid), header, part])));
  }
  return out;
}

export function app2Icc(profile: Uint8Array, chunkSize = 60000): Uint8Array[] {
  const count = Math.ceil(profile.length / chunkSize);
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    out.push(segment(0xe2, concat([ascii('ICC_PROFILE\0'), new Uint8Array([i + 1, count]), profile.subarray(i * chunkSize, (i + 1) * chunkSize)])));
  }
  return out;
}

export function app13Photoshop(resources: { id: number; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [ascii('Photoshop 3.0\0')];
  for (const r of resources) {
    const head = new Uint8Array(4 + 2 + 2 + 4);
    head.set(ascii('8BIM'));
    new DataView(head.buffer).setUint16(4, r.id);
    // empty Pascal name (length 0) padded to 2 bytes
    head[6] = 0;
    head[7] = 0;
    new DataView(head.buffer).setUint32(8, r.data.length);
    parts.push(head, r.data);
    if (r.data.length % 2) parts.push(new Uint8Array(1));
  }
  return segment(0xed, concat(parts));
}

export function iptcDatasets(entries: { dataset: number; value: string; record?: number }[]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([0x1c, 1, 90, 0, 3, 0x1b, 0x25, 0x47])]; // UTF-8
  for (const e of entries) {
    const v = utf8(e.value);
    parts.push(new Uint8Array([0x1c, e.record ?? 2, e.dataset, v.length >> 8, v.length & 0xff]), v);
  }
  return concat(parts);
}

export function app11Jumbf(store: Uint8Array, maxPayload = 65000, instance = 1): Uint8Array[] {
  // First segment: "JP" + instance + seq 1 + box (starting with its LBox/TBox).
  // Following segments: "JP" + instance + seq n + repeated LBox/TBox + continuation.
  const out: Uint8Array[] = [];
  const lboxTbox = store.subarray(0, 8);
  let off = 0;
  let seq = 1;
  while (off < store.length) {
    const room = maxPayload - 8 - (seq === 1 ? 0 : 8);
    const part = store.subarray(off, off + room);
    const head = new Uint8Array(8);
    head[0] = 0x4a;
    head[1] = 0x50;
    new DataView(head.buffer).setUint16(2, instance);
    new DataView(head.buffer).setUint32(4, seq);
    out.push(segment(0xeb, seq === 1 ? concat([head, part]) : concat([head, lboxTbox, part])));
    off += part.length;
    seq++;
  }
  return out;
}

export function comment(text: string): Uint8Array {
  return segment(0xfe, utf8(text));
}

/** A minimal ICC profile with a 'desc' tag. */
export function iccProfile(description = 'Example RGB Profile', deviceClass = 'mntr'): Uint8Array {
  const desc = ascii(description + '\0');
  const descTag = new Uint8Array(12 + desc.length);
  descTag.set(ascii('desc'));
  new DataView(descTag.buffer).setUint32(8, desc.length);
  descTag.set(desc, 12);
  const tagTableOff = 128;
  const dataOff = tagTableOff + 4 + 12;
  const total = dataOff + descTag.length;
  const p = new Uint8Array(total);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, total);
  p.set(ascii('none'), 4);
  dv.setUint32(8, 0x02100000);
  p.set(ascii(deviceClass), 12);
  p.set(ascii('RGB '), 16);
  p.set(ascii('XYZ '), 20);
  dv.setUint16(24, 2026);
  dv.setUint16(26, 11);
  dv.setUint16(28, 20);
  p.set(ascii('acsp'), 36);
  p.set(ascii('TEST'), 80);
  dv.setUint32(128, 1);
  p.set(ascii('desc'), 132);
  dv.setUint32(136, dataOff);
  dv.setUint32(140, descTag.length);
  p.set(descTag, dataOff);
  return p;
}
