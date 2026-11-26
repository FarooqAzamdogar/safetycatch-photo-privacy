// Helpers that feed parsed metadata into a CollectedMetadata record. Each
// format module (jpeg.ts, png.ts, webp.ts, heif.ts) finds the blocks; these
// helpers decode them. Decoding problems become warnings, never exceptions.

import { asciiAt } from './bytes.ts';
import { readC2pa } from './c2pa.ts';
import { summarizeExif } from './exif.ts';
import { parseIcc } from './icc.ts';
import { PS_RESOURCE, parseIptc, parsePhotoshopResources } from './iptc.ts';
import type { BlockKind, C2paSummary, CollectedMetadata, TrailingKind } from './types.ts';
import { NS, parseXmp, xmpFirst, xmpGps, xmpHas } from './xmp.ts';

export function newCollected(): CollectedMetadata {
  return {
    blocks: [],
    exif: [],
    xmp: [],
    iptc: [],
    icc: [],
    c2pa: null,
    gps: [],
    comments: [],
    texts: [],
    embeddedImages: [],
    trailing: null,
    unknownBlocks: [],
    dimensions: null,
    orientation: null,
    errors: [],
    warnings: [],
  };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function addBlock(c: CollectedMetadata, kind: BlockKind, container: string, offset: number, length: number): void {
  if (c.blocks.length < 2000) c.blocks.push({ kind, container, offset, length });
}

export function warn(c: CollectedMetadata, w: string): void {
  if (c.warnings.length < 100) c.warnings.push(w);
}

/** Adds EXIF data. Accepts data with or without the "Exif\0\0" prefix. */
export function addExif(c: CollectedMetadata, data: Uint8Array, where: string): void {
  let tiff = data;
  if (asciiAt(tiff, 0, 'Exif\0')) tiff = tiff.subarray(6);
  try {
    const s = summarizeExif(tiff);
    c.exif.push(s);
    if (s.gps) c.gps.push(s.gps);
    if (s.orientation !== null && c.orientation === null) c.orientation = s.orientation;
    if (s.thumbnail) {
      c.embeddedImages.push({
        source: 'exif-thumbnail',
        mime: s.thumbnail.compressed ? 'image/jpeg' : 'application/octet-stream',
        byteLength: s.thumbnail.length,
        ...(s.thumbnailData ? { data: s.thumbnailData } : {}),
      });
    }
    for (const w of s.warnings.slice(0, 10)) warn(c, `EXIF (${where}): ${w}`);
  } catch (e) {
    c.unknownBlocks.push(`unreadable EXIF data (${where})`);
    warn(c, `EXIF data in ${where} could not be read: ${message(e)}`);
  }
}

export function addXmp(c: CollectedMetadata, data: Uint8Array, where: string): void {
  const x = parseXmp(data);
  c.xmp.push(x);
  const g = xmpGps(x);
  if (g) c.gps.push(g);
  for (const w of x.warnings.slice(0, 5)) warn(c, `XMP (${where}): ${w}`);
  if (xmpHas(x, NS.xmpGImg, 'image')) {
    c.embeddedImages.push({ source: 'xmp-thumbnail', mime: 'image/jpeg', byteLength: 0 });
  }
  if (xmpHas(x, NS.GImage, 'Data') || (xmpHas(x, NS.GImage) && xmpFirst(x, NS.GImage, 'Mime') !== undefined)) {
    c.embeddedImages.push({ source: 'xmp-original', mime: xmpFirst(x, NS.GImage, 'Mime') ?? 'image/jpeg', byteLength: 0 });
  }
  if (xmpHas(x, NS.GDepth, 'Data') || xmpHas(x, NS.GDepth, 'Format')) {
    c.embeddedImages.push({ source: 'xmp-depth', mime: xmpFirst(x, NS.GDepth, 'Mime') ?? 'image/jpeg', byteLength: 0 });
  }
}

export function addIcc(c: CollectedMetadata, data: Uint8Array): void {
  c.icc.push(parseIcc(data));
}

/** Adds a Photoshop image-resource block (IPTC, thumbnails, embedded EXIF/XMP/ICC). */
export function addPhotoshop(c: CollectedMetadata, data: Uint8Array, where: string): void {
  const { resources, warnings } = parsePhotoshopResources(data);
  for (const w of warnings) warn(c, `Photoshop data (${where}): ${w}`);
  for (const r of resources) {
    switch (r.id) {
      case PS_RESOURCE.IptcNaa:
        c.iptc.push(parseIptc(r.data));
        break;
      case PS_RESOURCE.Thumbnail:
      case PS_RESOURCE.ThumbnailOld:
        if (r.data.length > 28) {
          c.embeddedImages.push({
            source: 'photoshop-thumbnail',
            mime: 'image/jpeg',
            byteLength: r.data.length - 28,
            data: r.data.subarray(28),
          });
        }
        break;
      case PS_RESOURCE.Exif1:
      case PS_RESOURCE.Exif3:
        addExif(c, r.data, `${where}, Photoshop resource`);
        break;
      case PS_RESOURCE.Xmp:
        addXmp(c, r.data, `${where}, Photoshop resource`);
        break;
      case PS_RESOURCE.IccProfile:
        addIcc(c, r.data);
        break;
      default:
        break;
    }
  }
}

export function addC2pa(c: CollectedMetadata, store: Uint8Array, source: C2paSummary['source']): void {
  const r = readC2pa(store, source);
  if (c.c2pa === null) c.c2pa = r.summary;
  else warn(c, 'more than one Content Credentials store was found; only the first is described');
  for (const t of r.thumbnails) c.embeddedImages.push(t);
  if (r.gps) c.gps.push(r.gps);
}

/** Guesses what extra data after the end of an image is. */
export function classifyTrailing(b: Uint8Array, offset: number): TrailingKind {
  const len = b.length - offset;
  if (len <= 0) return 'unknown';
  const head = b.subarray(offset, offset + Math.min(len, 1 << 20));
  if (head.every((x) => x === 0)) return len === head.length ? 'zeros' : 'unknown';
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpeg';
  // MP4/MOV ("ftyp" box) anywhere near the start: Motion Photo video.
  for (let i = 0; i + 8 <= head.length && i < 65536; i++) {
    if (head[i + 4] === 0x66 && head[i + 5] === 0x74 && head[i + 6] === 0x79 && head[i + 7] === 0x70) return 'video';
  }
  // Samsung appends a "SEFH"/"SEFT" trailer at the very end.
  const tail = b.subarray(Math.max(offset, b.length - 65536));
  for (let i = 0; i + 4 <= tail.length; i++) {
    if (tail[i] === 0x53 && tail[i + 1] === 0x45 && tail[i + 2] === 0x46 && (tail[i + 3] === 0x48 || tail[i + 3] === 0x54)) {
      return 'samsung';
    }
  }
  return 'unknown';
}

export function addTrailing(c: CollectedMetadata, b: Uint8Array, offset: number): void {
  if (offset >= b.length) return;
  const length = b.length - offset;
  const looksLike = classifyTrailing(b, offset);
  c.trailing = { offset, length, looksLike };
  addBlock(c, 'trailing', 'after end of image', offset, length);
  if (looksLike === 'jpeg') {
    c.embeddedImages.push({ source: 'trailing-image', mime: 'image/jpeg', byteLength: length, data: b.subarray(offset) });
  } else if (looksLike === 'video') {
    c.embeddedImages.push({ source: 'trailing-video', mime: 'video/mp4', byteLength: length });
  }
}

/** Decodes ImageMagick-style "Raw profile type ..." hex text from PNG text chunks. */
export function decodeRawProfile(text: string, maxBytes = 4 << 20): Uint8Array | null {
  // Format: "\n<type>\n   <length>\n<hex digits, wrapped>"
  let nl = 0;
  let start = -1;
  for (let i = 0; i < text.length && i < 256; i++) {
    if (text.charCodeAt(i) === 10) {
      nl++;
      if (nl === 3) {
        start = i + 1;
        break;
      }
    }
  }
  if (start < 0) return null;
  const header = text.slice(0, start).trim().split(/\s+/);
  const declared = Number(header[header.length - 1]);
  if (!Number.isInteger(declared) || declared <= 0) return null;
  const size = Math.min(declared, maxBytes);
  const out = new Uint8Array(size);
  let n = 0;
  let hi = -1;
  for (let i = start; i < text.length && n < size; i++) {
    const ch = text.charCodeAt(i);
    let v = -1;
    if (ch >= 48 && ch <= 57) v = ch - 48;
    else if (ch >= 97 && ch <= 102) v = ch - 87;
    else if (ch >= 65 && ch <= 70) v = ch - 55;
    else continue;
    if (hi < 0) hi = v;
    else {
      out[n++] = (hi << 4) | v;
      hi = -1;
    }
  }
  return out.subarray(0, n);
}

