// WebP (RIFF container): chunk parser, metadata collection and lossless stripping.
//
// Metadata lives in the EXIF, "XMP " and ICCP chunks (and C2PA). The VP8X
// header has flag bits announcing which of these exist; after stripping, the
// flags and the RIFF size are rewritten so the file stays valid.

import { ParseError, ascii, asciiAt, concatBytes, put32le, u16le, u24le, u32le } from './bytes.ts';
import { addBlock, addC2pa, addExif, addIcc, addTrailing, addXmp, classifyTrailing, warn } from './collect.ts';
import { buildOrientationTiff, summarizeExif } from './exif.ts';
import { fmt, stripText } from './messages.ts';
import { describeTrailing, formatBytes } from './text.ts';
import type { BlockKind, CollectedMetadata, RemovedItem, StripOptions, StripResult } from './types.ts';

export interface RiffChunk {
  fourcc: string;
  offset: number;
  dataOffset: number;
  size: number;
  /** End including the padding byte (when present). */
  end: number;
}

export interface WebpStructure {
  chunks: RiffChunk[];
  /** Offset just after the RIFF container. */
  riffEnd: number;
  error: string | null;
  warnings: string[];
}

export const VP8X_FLAGS = {
  icc: 0x20,
  alpha: 0x10,
  exif: 0x08,
  xmp: 0x04,
  animation: 0x02,
} as const;

/** Chunks needed to display the picture. */
export const WEBP_IMAGE_CHUNKS: ReadonlySet<string> = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF']);

const MAX_CHUNKS = 100_000;

/** Splits a WebP file into chunks. Never throws; problems are reported in `error`. */
export function parseWebp(b: Uint8Array): WebpStructure {
  const chunks: RiffChunk[] = [];
  const warnings: string[] = [];
  if (!asciiAt(b, 0, 'RIFF') || !asciiAt(b, 8, 'WEBP')) {
    return { chunks, riffEnd: 0, error: 'not a WebP file', warnings };
  }
  let error: string | null = null;
  let riffEnd = 8 + u32le(b, 4);
  if (riffEnd > b.length) {
    // Cut-off files are treated as damaged (never cleaned half way).
    error = 'the file is shorter than its header says; it may be cut off';
    riffEnd = b.length;
  }
  let o = 12;
  try {
    while (o + 8 <= riffEnd) {
      if (chunks.length >= MAX_CHUNKS) throw new ParseError('too many WebP chunks', o);
      const fourcc = ascii(b, o, 4);
      const size = u32le(b, o + 4);
      const dataOffset = o + 8;
      if (dataOffset + size > riffEnd) throw new ParseError(`the WebP chunk "${fourcc.trim()}" runs past the end`, o);
      const end = Math.min(dataOffset + size + (size % 2), riffEnd);
      chunks.push({ fourcc, offset: o, dataOffset, size, end });
      o = end;
    }
    if (o < riffEnd && riffEnd - o >= 1) warnings.push('the WebP file has a few stray bytes at the end of its container');
    if (!chunks.some((c) => c.fourcc === 'VP8 ' || c.fourcc === 'VP8L' || c.fourcc === 'ANMF')) {
      throw new ParseError('the WebP file has no picture data', 12);
    }
  } catch (e) {
    error ??= e instanceof Error ? e.message : String(e);
  }
  return { chunks, riffEnd, error, warnings };
}

export function classifyWebpChunk(fourcc: string): BlockKind | 'image' {
  if (WEBP_IMAGE_CHUNKS.has(fourcc)) return 'image';
  switch (fourcc) {
    case 'EXIF':
      return 'exif';
    case 'XMP ':
      return 'xmp';
    case 'ICCP':
      return 'icc';
    case 'C2PA':
      return 'c2pa';
    default:
      return 'unknown';
  }
}

function webpDimensions(b: Uint8Array, s: WebpStructure): { width: number; height: number } | null {
  for (const ch of s.chunks) {
    const d = ch.dataOffset;
    if (ch.fourcc === 'VP8X' && ch.size >= 10) {
      return { width: u24le(b, d + 4) + 1, height: u24le(b, d + 7) + 1 };
    }
    if (ch.fourcc === 'VP8 ' && ch.size >= 10 && b[d + 3] === 0x9d && b[d + 4] === 0x01 && b[d + 5] === 0x2a) {
      return { width: u16le(b, d + 6) & 0x3fff, height: u16le(b, d + 8) & 0x3fff };
    }
    if (ch.fourcc === 'VP8L' && ch.size >= 5 && b[d] === 0x2f) {
      const bits = u32le(b, d + 1);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/** Finds and decodes all metadata in a WebP file. */
export function collectWebp(b: Uint8Array, c: CollectedMetadata): void {
  const s = parseWebp(b);
  if (s.error !== null) c.errors.push(s.error);
  for (const w of s.warnings) warn(c, w);
  c.dimensions = webpDimensions(b, s);
  for (const ch of s.chunks) {
    const kind = classifyWebpChunk(ch.fourcc);
    if (kind === 'image') continue;
    addBlock(c, kind, ch.fourcc.trim(), ch.offset, ch.end - ch.offset);
    const data = b.subarray(ch.dataOffset, ch.dataOffset + ch.size);
    switch (kind) {
      case 'exif':
        addExif(c, data, 'WebP EXIF');
        break;
      case 'xmp':
        addXmp(c, data, 'WebP XMP');
        break;
      case 'icc':
        addIcc(c, data);
        break;
      case 'c2pa':
        addC2pa(c, data, 'webp-c2pa');
        break;
      default:
        if (c.unknownBlocks.length < 50) c.unknownBlocks.push(`WebP "${ch.fourcc.trim()}" chunk`);
        break;
    }
  }
  if (s.riffEnd < b.length) addTrailing(c, b, s.riffEnd);
}

export function webpOrientation(b: Uint8Array, s: WebpStructure): number | null {
  for (const ch of s.chunks) {
    if (ch.fourcc !== 'EXIF') continue;
    let data = b.subarray(ch.dataOffset, ch.dataOffset + ch.size);
    if (asciiAt(data, 0, 'Exif\0')) data = data.subarray(6);
    try {
      const o = summarizeExif(data).orientation;
      if (o !== null) return o;
    } catch {
      /* unreadable EXIF */
    }
  }
  return null;
}

function riffChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.length % 2;
  const out = new Uint8Array(8 + data.length + pad);
  for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i);
  put32le(out, 4, data.length);
  out.set(data, 8);
  return out;
}

/** Removes all metadata from a WebP file without re-encoding. Throws ParseError for damaged files. */
export function stripWebp(b: Uint8Array, opts: StripOptions = {}): StripResult {
  const s = parseWebp(b);
  if (s.error !== null) throw new ParseError(s.error);
  const keepIcc = opts.keepIcc === true;
  const keepOrientation = opts.keepOrientation !== false;
  const removed: RemovedItem[] = [];
  const notes: string[] = [];
  const orientation = webpOrientation(b, s);
  const hasVp8x = s.chunks.some((c) => c.fourcc === 'VP8X');
  // EXIF requires the extended (VP8X) format; plain WebP files cannot hold it.
  const writeOrientation = keepOrientation && hasVp8x && orientation !== null && orientation !== 1;
  if (orientation !== null && orientation !== 1) {
    notes.push(writeOrientation ? fmt(stripText.keptOrientation, { value: orientation }) : stripText.droppedOrientation);
  }
  const body: Uint8Array[] = [];
  let iccKept = false;
  let vp8xIndex = -1;
  for (const ch of s.chunks) {
    const kind = classifyWebpChunk(ch.fourcc);
    const bytes = b.subarray(ch.offset, ch.end);
    if (kind === 'image') {
      if (ch.fourcc === 'VP8X') vp8xIndex = body.length;
      body.push(bytes.length === 8 + ch.size + (ch.size % 2) ? bytes : riffChunk(ch.fourcc, b.subarray(ch.dataOffset, ch.dataOffset + ch.size)));
    } else if (kind === 'icc' && keepIcc) {
      body.push(bytes.length === 8 + ch.size + (ch.size % 2) ? bytes : riffChunk(ch.fourcc, b.subarray(ch.dataOffset, ch.dataOffset + ch.size)));
      iccKept = true;
    } else {
      removed.push({ kind, container: ch.fourcc.trim(), bytes: ch.end - ch.offset });
    }
  }
  if (writeOrientation) body.push(riffChunk('EXIF', buildOrientationTiff(orientation)));
  if (vp8xIndex >= 0) {
    const vp8x = new Uint8Array(body[vp8xIndex]!);
    const old = vp8x[8]!;
    vp8x[8] =
      (old & (VP8X_FLAGS.alpha | VP8X_FLAGS.animation)) |
      (iccKept ? VP8X_FLAGS.icc : 0) |
      (writeOrientation ? VP8X_FLAGS.exif : 0);
    body[vp8xIndex] = vp8x;
  }
  let size = 4;
  for (const part of body) size += part.length;
  const header = new Uint8Array(12);
  header.set([0x52, 0x49, 0x46, 0x46]); // RIFF
  put32le(header, 4, size);
  header.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  if (s.riffEnd < b.length) {
    const len = b.length - s.riffEnd;
    removed.push({ kind: 'trailing', container: 'after end of image', bytes: len });
    notes.push(fmt(stripText.removedTrailing, { size: formatBytes(len), kind: describeTrailing(classifyTrailing(b, s.riffEnd)) }));
  }
  if (iccKept) notes.push(stripText.keptIcc);
  return { format: 'webp', bytes: concatBytes([header, ...body]), removed, orientation, orientationKept: writeOrientation, iccKept, notes };
}

