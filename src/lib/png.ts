// PNG: chunk parser, metadata collection and lossless stripping.
//
// Text chunks (tEXt/zTXt/iTXt), eXIf, tIME, iCCP and caBX (C2PA) can hide
// information. Stripping keeps only the chunks needed to draw the picture
// (and its transparency, gamma, color space and animation), copied unchanged.

import { ParseError, ascii, concatBytes, decodeLatin1, decodeUtf8, indexOfZero, put32be, u16be, u32be } from './bytes.ts';
import { addBlock, addC2pa, addExif, addIcc, addTrailing, addXmp, classifyTrailing, decodeRawProfile, warn } from './collect.ts';
import { crc32 } from './crc32.ts';
import { buildOrientationTiff, summarizeExif } from './exif.ts';
import { PNG_SIGNATURE } from './format.ts';
import { inflateBounded } from './inflate.ts';
import { parseIptc, parsePhotoshopResources } from './iptc.ts';
import { fmt, stripText } from './messages.ts';
import { describeTrailing, formatBytes } from './text.ts';
import type { BlockKind, CollectedMetadata, RemovedItem, StripOptions, StripResult } from './types.ts';

export interface PngChunk {
  type: string;
  offset: number;
  dataOffset: number;
  length: number;
  end: number;
  /** CRC check result; null when not checked (picture data is not checked, for speed). */
  crcOk: boolean | null;
}

export interface PngStructure {
  chunks: PngChunk[];
  imageEnd: number;
  hasIend: boolean;
  error: string | null;
  warnings: string[];
}

/** Chunks needed to display the picture correctly. Everything else is removed. */
export const PNG_IMAGE_CHUNKS: ReadonlySet<string> = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'gAMA',
  'cHRM',
  'sRGB',
  'sBIT',
  'bKGD',
  'pHYs',
  'cICP',
  'mDCv',
  'cLLi',
  'acTL',
  'fcTL',
  'fdAT',
  'sTER',
]);

const MAX_CHUNKS = 200_000;
const MAX_TEXT_INFLATE = 1 << 20;
const MAX_ICC_INFLATE = 4 << 20;

function isChunkType(s: string): boolean {
  for (let i = 0; i < 4; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  return true;
}

/** Critical chunks have an upper-case first letter and must not be dropped. */
export function isCriticalChunk(type: string): boolean {
  const c = type.charCodeAt(0);
  return c >= 65 && c <= 90;
}

/** Splits a PNG into chunks. Never throws; problems are reported in `error`. */
export function parsePng(b: Uint8Array): PngStructure {
  const chunks: PngChunk[] = [];
  const warnings: string[] = [];
  let error: string | null = null;
  let hasIend = false;
  let o = 8;
  for (let i = 0; i < 8; i++) {
    if (b[i] !== PNG_SIGNATURE[i]) return { chunks, imageEnd: 0, hasIend, error: 'not a PNG file', warnings };
  }
  try {
    while (o < b.length) {
      if (chunks.length >= MAX_CHUNKS) throw new ParseError('too many PNG chunks', o);
      const length = u32be(b, o);
      if (length > 0x7fffffff) throw new ParseError('a PNG chunk has an invalid length', o);
      const type = ascii(b, o + 4, 4);
      if (!isChunkType(type)) throw new ParseError('a PNG chunk has an invalid name', o + 4);
      const dataOffset = o + 8;
      const end = dataOffset + length + 4;
      if (end > b.length) throw new ParseError(`the PNG chunk "${type}" runs past the end of the file`, o);
      let crcOk: boolean | null = null;
      if (type !== 'IDAT' && type !== 'fdAT') {
        crcOk = crc32(b.subarray(o + 4, dataOffset + length)) === u32be(b, dataOffset + length);
        if (!crcOk && warnings.length < 20) warnings.push(`the "${type}" chunk has a bad checksum`);
      }
      chunks.push({ type, offset: o, dataOffset, length, end, crcOk });
      o = end;
      if (type === 'IEND') {
        hasIend = true;
        break;
      }
    }
    if (chunks[0]?.type !== 'IHDR') throw new ParseError('the PNG does not start with an IHDR chunk', 8);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  if (!hasIend && error === null) error = 'the PNG has no end chunk; the file may be cut off';
  return { chunks, imageEnd: hasIend ? o : b.length, hasIend, error, warnings };
}

export function classifyChunk(type: string): BlockKind | 'image' {
  if (PNG_IMAGE_CHUNKS.has(type)) return 'image';
  switch (type) {
    case 'tEXt':
    case 'zTXt':
    case 'iTXt':
      return 'text';
    case 'eXIf':
      return 'exif';
    case 'tIME':
      return 'time';
    case 'iCCP':
      return 'icc';
    case 'caBX':
      return 'c2pa';
    default:
      return 'unknown';
  }
}

async function inflateText(data: Uint8Array, c: CollectedMetadata, what: string): Promise<Uint8Array | null> {
  const r = await inflateBounded(data, MAX_TEXT_INFLATE);
  if (r === null) {
    warn(c, `${what}: compressed text could not be read on this platform`);
    return null;
  }
  if (r.failed) warn(c, `${what}: compressed text is damaged`);
  if (r.truncated) warn(c, `${what}: compressed text is very large; only the start was read`);
  return r.bytes;
}

const AI_KEYWORDS = new Set(['parameters', 'prompt', 'workflow', 'dream', 'sd-metadata', 'invokeai_metadata', 'invokeai_graph', 'generation_data', 'negative_prompt']);

export function isAiKeyword(keyword: string): boolean {
  return AI_KEYWORDS.has(keyword.toLowerCase());
}

function handleText(c: CollectedMetadata, keyword: string, text: string): void {
  const k = keyword.trim();
  if (k === 'XML:com.adobe.xmp') {
    addXmp(c, new TextEncoder().encode(text), 'PNG text');
    return;
  }
  if (k.toLowerCase().startsWith('raw profile type ')) {
    const kind = k.slice('raw profile type '.length).toLowerCase();
    const data = decodeRawProfile(text);
    if (data) {
      if (kind === 'exif' || kind === 'app1') addExif(c, data, 'PNG raw profile');
      else if (kind === 'xmp') addXmp(c, data, 'PNG raw profile');
      else if (kind === 'icc' || kind === 'icm') addIcc(c, data);
      else if (kind === 'iptc' || kind === '8bim') {
        const res = parsePhotoshopResources(data);
        const iptcRes = res.resources.find((r) => r.id === 0x0404);
        c.iptc.push(parseIptc(iptcRes ? iptcRes.data : data));
      } else c.unknownBlocks.push(`PNG raw profile "${kind.slice(0, 20)}"`);
      return;
    }
  }
  if (c.texts.length < 100) c.texts.push({ keyword: k.slice(0, 80), value: text });
}

/** Finds and decodes all metadata in a PNG. */
export async function collectPng(b: Uint8Array, c: CollectedMetadata): Promise<void> {
  const s = parsePng(b);
  if (s.error !== null) c.errors.push(s.error);
  for (const w of s.warnings) warn(c, w);
  for (const ch of s.chunks) {
    const data = b.subarray(ch.dataOffset, ch.dataOffset + ch.length);
    if (ch.type === 'IHDR' && data.length >= 8) {
      c.dimensions = { width: u32be(data, 0), height: u32be(data, 4) };
    }
    const kind = classifyChunk(ch.type);
    if (kind === 'image') continue;
    addBlock(c, kind, ch.type, ch.offset, ch.end - ch.offset);
    switch (ch.type) {
      case 'tEXt': {
        const z = indexOfZero(data, 0);
        if (z > 0) handleText(c, decodeLatin1(data.subarray(0, z)), decodeLatin1(data.subarray(z + 1)));
        break;
      }
      case 'zTXt': {
        const z = indexOfZero(data, 0);
        if (z > 0 && z + 2 <= data.length) {
          const keyword = decodeLatin1(data.subarray(0, z));
          const inflated = await inflateText(data.subarray(z + 2), c, `PNG "${keyword.slice(0, 40)}"`);
          if (inflated) handleText(c, keyword, decodeLatin1(inflated));
          else c.texts.push({ keyword, value: '' });
        }
        break;
      }
      case 'iTXt': {
        const z = indexOfZero(data, 0);
        if (z <= 0 || z + 3 > data.length) break;
        const keyword = decodeLatin1(data.subarray(0, z));
        const compressed = data[z + 1] === 1;
        const langEnd = indexOfZero(data, z + 3);
        if (langEnd < 0) break;
        const transEnd = indexOfZero(data, langEnd + 1);
        if (transEnd < 0) break;
        const body = data.subarray(transEnd + 1);
        let textBytes: Uint8Array | null = body;
        if (compressed) textBytes = await inflateText(body, c, `PNG "${keyword.slice(0, 40)}"`);
        if (textBytes) handleText(c, keyword, decodeUtf8(textBytes));
        else c.texts.push({ keyword, value: '' });
        break;
      }
      case 'eXIf':
        addExif(c, data, 'PNG eXIf');
        break;
      case 'tIME':
        if (data.length >= 7) {
          const y = u16be(data, 0);
          const p = (n: number): string => String(n).padStart(2, '0');
          c.texts.push({ keyword: 'tIME', value: `${y}-${p(data[2]!)}-${p(data[3]!)} ${p(data[4]!)}:${p(data[5]!)}:${p(data[6]!)}` });
        }
        break;
      case 'iCCP': {
        const z = indexOfZero(data, 0);
        if (z > 0 && z + 2 <= data.length) {
          const r = await inflateBounded(data.subarray(z + 2), MAX_ICC_INFLATE);
          if (r && r.bytes.length > 0) addIcc(c, r.bytes);
          else c.icc.push({ byteLength: data.length, description: decodeLatin1(data.subarray(0, z)).slice(0, 80), warnings: [] });
        }
        break;
      }
      case 'caBX':
        addC2pa(c, data, 'png-cabx');
        break;
      default:
        if (c.unknownBlocks.length < 50) c.unknownBlocks.push(`PNG "${ch.type}" chunk`);
        break;
    }
  }
  if (s.hasIend && s.imageEnd < b.length) addTrailing(c, b, s.imageEnd);
}

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  put32be(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  put32be(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Orientation (1-8) from an eXIf chunk, or null. */
export function pngOrientation(b: Uint8Array, s: PngStructure): number | null {
  for (const ch of s.chunks) {
    if (ch.type !== 'eXIf') continue;
    let data = b.subarray(ch.dataOffset, ch.dataOffset + ch.length);
    if (data[0] === 0x45 && data[1] === 0x78) data = data.subarray(6); // "Exif\0\0" prefix (non-standard)
    try {
      const o = summarizeExif(data).orientation;
      if (o !== null) return o;
    } catch {
      /* ignore unreadable EXIF */
    }
  }
  return null;
}

/** Removes all metadata from a PNG without re-encoding. Throws ParseError for damaged files. */
export function stripPng(b: Uint8Array, opts: StripOptions = {}): StripResult {
  const s = parsePng(b);
  if (s.error !== null) throw new ParseError(s.error);
  const keepIcc = opts.keepIcc === true;
  const keepOrientation = opts.keepOrientation !== false;
  const removed: RemovedItem[] = [];
  const notes: string[] = [];
  const orientation = pngOrientation(b, s);
  const writeOrientation = keepOrientation && orientation !== null && orientation !== 1;
  if (orientation !== null && orientation !== 1) {
    notes.push(writeOrientation ? fmt(stripText.keptOrientation, { value: orientation }) : stripText.droppedOrientation);
  }
  const parts: Uint8Array[] = [new Uint8Array(PNG_SIGNATURE)];
  let iccKept = false;
  for (const ch of s.chunks) {
    const bytes = b.subarray(ch.offset, ch.end);
    const kind = classifyChunk(ch.type);
    if (kind === 'image') {
      parts.push(bytes);
      if (ch.type === 'IHDR' && writeOrientation) parts.push(chunkBytes('eXIf', buildOrientationTiff(orientation)));
    } else if (kind === 'icc' && keepIcc) {
      parts.push(bytes);
      iccKept = true;
    } else if (kind === 'unknown' && isCriticalChunk(ch.type)) {
      parts.push(bytes);
      notes.push(fmt(stripText.keptUnknownCritical, { chunk: ch.type }));
    } else {
      removed.push({ kind, container: ch.type, bytes: ch.end - ch.offset });
    }
  }
  if (s.imageEnd < b.length) {
    const len = b.length - s.imageEnd;
    removed.push({ kind: 'trailing', container: 'after end of image', bytes: len });
    notes.push(fmt(stripText.removedTrailing, { size: formatBytes(len), kind: describeTrailing(classifyTrailing(b, s.imageEnd)) }));
  }
  if (iccKept) notes.push(stripText.keptIcc);
  return { format: 'png', bytes: concatBytes(parts), removed, orientation, orientationKept: writeOrientation, iccKept, notes };
}
