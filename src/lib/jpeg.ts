// JPEG: segment parser, metadata collection and lossless stripping.
//
// A JPEG is a list of marker segments. Metadata lives in APPn segments (EXIF,
// XMP, ICC, IPTC, MPF, C2PA/JUMBF...) and COM segments; the picture lives in
// DQT/DHT/SOF/SOS segments plus the entropy-coded scan data. Stripping copies
// the picture segments byte-for-byte, so the picture is never re-compressed.

import { ParseError, ascii, asciiAt, cleanText, concatBytes, decodeUtf8, inRange, u16be, u32be, u32le } from './bytes.ts';
import {
  addBlock,
  addC2pa,
  addExif,
  addIcc,
  addPhotoshop,
  addTrailing,
  addXmp,
  classifyTrailing,
  warn,
} from './collect.ts';
import { buildOrientationTiff, parseTiff, summarizeExif } from './exif.ts';
import { reassembleApp11 } from './jumbf.ts';
import { fmt, stripText } from './messages.ts';
import { describeTrailing, formatBytes } from './text.ts';
import type { BlockKind, CollectedMetadata, EmbeddedImage, RemovedItem, StripOptions, StripResult } from './types.ts';

/** Pseudo-marker used for entropy-coded scan data between segments. */
export const ECS = -1;

export interface JpegSegment {
  marker: number;
  /** Offset of the 0xFF before the marker (or the start of scan data). */
  offset: number;
  end: number;
  /** Offset of the payload, after the 2-byte length. */
  dataOffset: number;
}

export interface JpegStructure {
  segments: JpegSegment[];
  /** Offset just after the end-of-image marker (or the file length when it is missing). */
  imageEnd: number;
  hasEoi: boolean;
  /** Set when the structure could not be fully read. */
  error: string | null;
  warnings: string[];
}

export const XMP_SIGNATURE = 'http://ns.adobe.com/xap/1.0/\0';
export const XMP_EXT_SIGNATURE = 'http://ns.adobe.com/xmp/extension/\0';
const ICC_SIGNATURE = 'ICC_PROFILE\0';
const PHOTOSHOP_SIGNATURE = 'Photoshop 3.0\0';
const MAX_SEGMENTS = 100_000;
const MAX_EXTENDED_XMP = 16 << 20;

function isSof(m: number): boolean {
  return m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
}

/** Splits a JPEG into segments. Never throws; problems are reported in `error`. */
export function parseJpeg(b: Uint8Array): JpegStructure {
  const segments: JpegSegment[] = [];
  const warnings: string[] = [];
  if (!(b[0] === 0xff && b[1] === 0xd8)) {
    return { segments, imageEnd: 0, hasEoi: false, error: 'not a JPEG file', warnings };
  }
  const n = b.length;
  let o = 2;
  let hasEoi = false;
  let error: string | null = null;
  try {
    while (o < n) {
      if (segments.length >= MAX_SEGMENTS) throw new ParseError('too many JPEG segments', o);
      if (b[o] !== 0xff) throw new ParseError('expected a JPEG marker', o);
      let m = o + 1;
      while (m < n && b[m] === 0xff) m++; // fill bytes
      if (m >= n) throw new ParseError('the file ends inside a marker', o);
      const marker = b[m]!;
      const start = m - 1;
      const afterMarker = m + 1;
      if (marker === 0xd9) {
        segments.push({ marker, offset: start, end: afterMarker, dataOffset: afterMarker });
        hasEoi = true;
        o = afterMarker;
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        segments.push({ marker, offset: start, end: afterMarker, dataOffset: afterMarker });
        o = afterMarker;
        continue;
      }
      if (marker === 0x00 || marker === 0xd8) {
        throw new ParseError(`unexpected JPEG marker 0x${marker.toString(16)}`, start);
      }
      const len = u16be(b, afterMarker);
      if (len < 2) throw new ParseError('a JPEG segment has an invalid length', start);
      const end = afterMarker + len;
      if (end > n) throw new ParseError('a JPEG segment runs past the end of the file', start);
      segments.push({ marker, offset: start, end, dataOffset: afterMarker + 2 });
      o = end;
      if (marker === 0xda) {
        // Entropy-coded data runs until the next marker that is not a
        // stuffed byte (FF 00) or a restart marker (FF D0-D7).
        let i = o;
        let found = -1;
        while (i < n) {
          const ff = b.indexOf(0xff, i);
          if (ff < 0 || ff + 1 >= n) break;
          const nb = b[ff + 1]!;
          if (nb === 0x00 || (nb >= 0xd0 && nb <= 0xd7)) {
            i = ff + 2;
            continue;
          }
          if (nb === 0xff) {
            i = ff + 1;
            continue;
          }
          found = ff;
          break;
        }
        const ecsEnd = found < 0 ? n : found;
        if (ecsEnd > o) segments.push({ marker: ECS, offset: o, end: ecsEnd, dataOffset: o });
        o = ecsEnd;
        if (found < 0) break;
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  // A file that is cut off is treated as damaged: we cannot promise what the
  // missing part held, and a damaged file is never cleaned "half way".
  if (!hasEoi && error === null) error = 'the file has no end-of-image marker; it may be cut off';
  return { segments, imageEnd: hasEoi ? o : n, hasEoi, error, warnings };
}

export interface SegmentInfo {
  kind: BlockKind | 'image';
  container: string;
}

export function containerName(marker: number): string {
  if (marker === ECS) return 'picture data';
  if (marker >= 0xe0 && marker <= 0xef) return `APP${marker - 0xe0}`;
  if (marker === 0xfe) return 'COM';
  return `0x${marker.toString(16).toUpperCase()}`;
}

/** Decides what a segment holds. */
export function classifySegment(b: Uint8Array, s: JpegSegment): SegmentInfo {
  const m = s.marker;
  const container = containerName(m);
  const d = s.dataOffset;
  switch (m) {
    case 0xe0:
      if (asciiAt(b, d, 'JFIF\0')) {
        const tw = s.end - d >= 14 ? b[d + 12]! : 0;
        const th = s.end - d >= 14 ? b[d + 13]! : 0;
        return { kind: tw > 0 && th > 0 ? 'jfif-thumbnail' : 'jfif', container };
      }
      if (asciiAt(b, d, 'JFXX\0')) return { kind: 'jfxx', container };
      return { kind: 'app', container };
    case 0xe1:
      if (asciiAt(b, d, 'Exif\0')) return { kind: 'exif', container };
      if (asciiAt(b, d, XMP_SIGNATURE)) return { kind: 'xmp', container };
      if (asciiAt(b, d, XMP_EXT_SIGNATURE)) return { kind: 'xmp-extended', container };
      return { kind: 'app', container };
    case 0xe2:
      if (asciiAt(b, d, ICC_SIGNATURE)) return { kind: 'icc', container };
      if (asciiAt(b, d, 'MPF\0')) return { kind: 'mpf', container };
      if (asciiAt(b, d, 'FPXR\0')) return { kind: 'flashpix', container };
      return { kind: 'app', container };
    case 0xeb:
      if (b[d] === 0x4a && b[d + 1] === 0x50) return { kind: 'c2pa', container };
      return { kind: 'app', container };
    case 0xec:
      if (asciiAt(b, d, 'Ducky')) return { kind: 'ducky', container };
      return { kind: 'app', container };
    case 0xed:
      if (asciiAt(b, d, PHOTOSHOP_SIGNATURE)) return { kind: 'photoshop', container };
      return { kind: 'app', container };
    case 0xee:
      if (asciiAt(b, d, 'Adobe')) return { kind: 'adobe', container };
      return { kind: 'app', container };
    case 0xfe:
      return { kind: 'comment', container };
    default:
      if (m >= 0xe0 && m <= 0xef) return { kind: 'app', container };
      return { kind: 'image', container };
  }
}

function describeApp(b: Uint8Array, s: JpegSegment): string {
  let id = '';
  for (let i = s.dataOffset; i < Math.min(s.end, s.dataOffset + 16); i++) {
    const c = b[i]!;
    if (c === 0) break;
    id += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '?';
  }
  return id.length > 0 ? `${containerName(s.marker)} "${id}"` : containerName(s.marker);
}

function collectMpf(b: Uint8Array, s: JpegSegment, c: CollectedMetadata, out: EmbeddedImage[]): void {
  const base = s.dataOffset + 4; // after "MPF\0"
  try {
    const parsed = parseTiff(b.subarray(base, s.end));
    const entry = parsed.entries.find((e) => e.ifd === 'IFD0' && e.tag === 0xb002);
    if (!entry || entry.value.kind !== 'bytes') return;
    const v = entry.value.bytes;
    const rd32 = parsed.littleEndian ? u32le : u32be;
    const count = Math.min(Math.floor(v.length / 16), 16);
    for (let i = 1; i < count; i++) {
      const size = rd32(v, i * 16 + 4);
      const off = rd32(v, i * 16 + 8);
      const abs = base + off;
      if (size > 0 && off > 0 && inRange(b, abs, size)) {
        out.push({ source: 'mpf-image', mime: 'image/jpeg', byteLength: size, data: b.subarray(abs, abs + size) });
      }
    }
  } catch {
    warn(c, 'multi-picture (MPF) data could not be read');
  }
}

/** Finds and decodes all metadata in a JPEG. */
export function collectJpeg(b: Uint8Array, c: CollectedMetadata): void {
  const s = parseJpeg(b);
  if (s.error !== null) c.errors.push(s.error);
  for (const w of s.warnings) warn(c, w);
  const iccChunks: { seq: number; data: Uint8Array }[] = [];
  const extended = new Map<string, { total: number; parts: { offset: number; data: Uint8Array }[] }>();
  const app11: Uint8Array[] = [];
  const mpfImages: EmbeddedImage[] = [];
  for (const seg of s.segments) {
    if (isSof(seg.marker) && c.dimensions === null && inRange(b, seg.dataOffset, 5)) {
      c.dimensions = { height: u16be(b, seg.dataOffset + 1), width: u16be(b, seg.dataOffset + 3) };
    }
    const info = classifySegment(b, seg);
    if (info.kind === 'image') continue;
    addBlock(c, info.kind, info.container, seg.offset, seg.end - seg.offset);
    const payload = b.subarray(seg.dataOffset, seg.end);
    switch (info.kind) {
      case 'exif':
        addExif(c, payload, 'JPEG APP1');
        break;
      case 'xmp':
        addXmp(c, payload.subarray(XMP_SIGNATURE.length), 'JPEG APP1');
        break;
      case 'xmp-extended': {
        const h = XMP_EXT_SIGNATURE.length;
        if (payload.length > h + 40) {
          const guid = ascii(payload, h, 32);
          const total = u32be(payload, h + 32);
          const offset = u32be(payload, h + 36);
          const group = extended.get(guid) ?? { total, parts: [] };
          if (group.parts.length < 4096) group.parts.push({ offset, data: payload.subarray(h + 40) });
          extended.set(guid, group);
        }
        break;
      }
      case 'icc':
        if (payload.length > 14) iccChunks.push({ seq: payload[12]!, data: payload.subarray(14) });
        break;
      case 'mpf':
        collectMpf(b, seg, c, mpfImages);
        break;
      case 'photoshop':
        addPhotoshop(c, payload.subarray(PHOTOSHOP_SIGNATURE.length), 'JPEG APP13');
        break;
      case 'jfif-thumbnail':
        c.embeddedImages.push({
          source: 'jfif-thumbnail',
          mime: 'application/octet-stream',
          byteLength: payload[12]! * payload[13]! * 3,
        });
        break;
      case 'jfxx':
        if (payload[5] === 0x10 && payload.length > 6) {
          c.embeddedImages.push({ source: 'jfif-thumbnail', mime: 'image/jpeg', byteLength: payload.length - 6, data: payload.subarray(6) });
        } else {
          c.embeddedImages.push({ source: 'jfif-thumbnail', mime: 'application/octet-stream', byteLength: Math.max(0, payload.length - 6) });
        }
        break;
      case 'c2pa':
        app11.push(payload);
        break;
      case 'comment': {
        const t = cleanText(decodeUtf8(payload), 300);
        if (t.length > 0 && c.comments.length < 50) c.comments.push(t);
        break;
      }
      case 'app':
      case 'ducky':
      case 'flashpix':
        if (c.unknownBlocks.length < 50) c.unknownBlocks.push(describeApp(b, seg));
        break;
      default:
        break; // jfif, adobe: harmless
    }
  }
  if (iccChunks.length > 0) {
    iccChunks.sort((x, y) => x.seq - y.seq);
    addIcc(c, concatBytes(iccChunks.map((x) => x.data)));
  }
  for (const group of extended.values()) {
    const size = Math.min(group.total, MAX_EXTENDED_XMP);
    const buf = new Uint8Array(size);
    for (const p of group.parts) {
      if (p.offset < size) buf.set(p.data.subarray(0, size - p.offset), p.offset);
    }
    addXmp(c, buf, 'JPEG extended XMP');
  }
  if (app11.length > 0) {
    const { boxes, warnings } = reassembleApp11(app11);
    for (const w of warnings) warn(c, w);
    for (const box of boxes) addC2pa(c, box, 'jpeg-app11');
  }
  if (s.hasEoi && s.imageEnd < b.length) {
    addTrailing(c, b, s.imageEnd);
    if (mpfImages.length > 0) {
      c.embeddedImages = c.embeddedImages.filter((e) => e.source !== 'trailing-image');
    }
  }
  c.embeddedImages.push(...mpfImages);
}

function minimalJfif(orig: Uint8Array | null): Uint8Array {
  const out = new Uint8Array([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  if (orig && orig.length >= 12) {
    for (let i = 0; i < 7; i++) out[9 + i] = orig[5 + i]!;
  }
  return out;
}

function exifApp1(tiff: Uint8Array): Uint8Array {
  const len = 2 + 6 + tiff.length;
  const head = new Uint8Array([0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  return concatBytes([head, tiff]);
}

/** Orientation (1-8) from the first readable EXIF block, or null. */
export function jpegOrientation(b: Uint8Array, s: JpegStructure): number | null {
  for (const seg of s.segments) {
    if (classifySegment(b, seg).kind !== 'exif') continue;
    try {
      const o = summarizeExif(b.subarray(seg.dataOffset + 6, seg.end)).orientation;
      if (o !== null) return o;
    } catch {
      /* unreadable EXIF: try the next one */
    }
  }
  return null;
}

/** Removes all metadata from a JPEG without re-encoding. Throws ParseError for damaged files. */
export function stripJpeg(b: Uint8Array, opts: StripOptions = {}): StripResult {
  const s = parseJpeg(b);
  if (s.error !== null) throw new ParseError(s.error);
  const keepIcc = opts.keepIcc === true;
  const keepOrientation = opts.keepOrientation !== false;
  const removed: RemovedItem[] = [];
  const notes: string[] = [];
  const orientation = jpegOrientation(b, s);
  let jfif: Uint8Array | null = null;
  let hadJfif = false;
  for (const seg of s.segments) {
    const k = classifySegment(b, seg).kind;
    if ((k === 'jfif' || k === 'jfif-thumbnail') && !hadJfif) {
      hadJfif = true;
      jfif = b.subarray(seg.dataOffset, seg.end);
    }
  }
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  if (hadJfif) parts.push(minimalJfif(jfif));
  let orientationKept = false;
  if (orientation !== null && orientation !== 1) {
    if (keepOrientation) {
      parts.push(exifApp1(buildOrientationTiff(orientation)));
      orientationKept = true;
      notes.push(fmt(stripText.keptOrientation, { value: orientation }));
    } else {
      notes.push(stripText.droppedOrientation);
    }
  }
  let iccKept = false;
  for (const seg of s.segments) {
    if (seg.marker === 0xd9) continue;
    const info = classifySegment(b, seg);
    const keep = info.kind === 'image' || info.kind === 'adobe' || (info.kind === 'icc' && keepIcc);
    if (keep) {
      parts.push(b.subarray(seg.offset, seg.end));
      if (info.kind === 'icc') iccKept = true;
    } else if (info.kind !== 'jfif') {
      // A plain JFIF header is replaced by an equivalent minimal one, so it is not listed.
      removed.push({ kind: info.kind as BlockKind, container: info.container, bytes: seg.end - seg.offset });
    }
  }
  parts.push(new Uint8Array([0xff, 0xd9]));
  if (s.imageEnd < b.length) {
    const len = b.length - s.imageEnd;
    removed.push({ kind: 'trailing', container: 'after end of image', bytes: len });
    notes.push(fmt(stripText.removedTrailing, { size: formatBytes(len), kind: describeTrailing(classifyTrailing(b, s.imageEnd)) }));
  }
  if (iccKept) notes.push(stripText.keptIcc);
  return { format: 'jpeg', bytes: concatBytes(parts), removed, orientation, orientationKept, iccKept, notes };
}
