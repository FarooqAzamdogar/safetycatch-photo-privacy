// verify(): confirms that a file holds no hidden information. It uses an
// allow-list: only the parts needed to show the picture pass (plus a one-tag
// Orientation EXIF block, and the color profile when allowed). Anything else,
// including data we do not recognize, fails. A file we cannot fully read fails.

import { asciiAt } from './bytes.ts';
import { summarizeExif } from './exif.ts';
import { detectFormat } from './format.ts';
import { classifySegment, parseJpeg } from './jpeg.ts';
import { fmt, kindLabels, verifyText } from './messages.ts';
import { classifyChunk, parsePng } from './png.ts';
import { formatBytes } from './text.ts';
import type { VerifyProblem, VerifyResult } from './types.ts';
import { VP8X_FLAGS, classifyWebpChunk, parseWebp } from './webp.ts';

export interface VerifyOptions {
  /** Accept an ICC color profile as clean. */
  allowIcc?: boolean;
}

function blockProblem(kind: VerifyProblem['kind'], container: string): VerifyProblem {
  return { kind, container, message: fmt(verifyText.problemBlock, { container, kind: kindLabels[kind] ?? kind }) };
}

function trailingProblem(length: number): VerifyProblem {
  return { kind: 'trailing', container: 'after end of image', message: fmt(verifyText.problemTrailing, { size: formatBytes(length) }) };
}

function unreadable(container: string): VerifyProblem {
  return { kind: 'unreadable', container, message: verifyText.unreadable };
}

/** True when the EXIF block holds nothing but an Orientation tag. */
function exifIsOrientationOnly(data: Uint8Array): boolean {
  const tiff = asciiAt(data, 0, 'Exif\0') ? data.subarray(6) : data;
  try {
    return summarizeExif(tiff).orientationOnly;
  } catch {
    return false;
  }
}

function result(format: VerifyResult['format'], problems: VerifyProblem[], notes: Set<string>): VerifyResult {
  return { format, ok: problems.length === 0, problems, notes: [...notes] };
}

function verifyJpeg(b: Uint8Array, opts: VerifyOptions): VerifyResult {
  const s = parseJpeg(b);
  const problems: VerifyProblem[] = [];
  const notes = new Set<string>();
  if (s.error !== null) return result('jpeg', [unreadable('JPEG')], notes);
  if (!s.hasEoi) problems.push(unreadable('JPEG'));
  for (const seg of s.segments) {
    const info = classifySegment(b, seg);
    switch (info.kind) {
      case 'image':
      case 'adobe':
      case 'jfif':
        break;
      case 'exif':
        if (exifIsOrientationOnly(b.subarray(seg.dataOffset, seg.end))) notes.add(verifyText.okWithOrientation);
        else problems.push({ kind: 'exif', container: info.container, message: verifyText.problemExif });
        break;
      case 'icc':
        if (opts.allowIcc) notes.add(verifyText.okWithIcc);
        else problems.push(blockProblem('icc', info.container));
        break;
      default:
        problems.push(blockProblem(info.kind, info.container));
        break;
    }
  }
  if (s.hasEoi && s.imageEnd < b.length) problems.push(trailingProblem(b.length - s.imageEnd));
  return result('jpeg', problems, notes);
}

function verifyPng(b: Uint8Array, opts: VerifyOptions): VerifyResult {
  const s = parsePng(b);
  const problems: VerifyProblem[] = [];
  const notes = new Set<string>();
  if (s.error !== null) return result('png', [unreadable('PNG')], notes);
  if (!s.hasIend) problems.push(unreadable('PNG'));
  for (const ch of s.chunks) {
    const kind = classifyChunk(ch.type);
    if (kind === 'image') continue;
    if (kind === 'exif' && exifIsOrientationOnly(b.subarray(ch.dataOffset, ch.dataOffset + ch.length))) {
      notes.add(verifyText.okWithOrientation);
      continue;
    }
    if (kind === 'icc' && opts.allowIcc) {
      notes.add(verifyText.okWithIcc);
      continue;
    }
    problems.push(kind === 'exif' ? { kind: 'exif', container: ch.type, message: verifyText.problemExif } : blockProblem(kind, ch.type));
  }
  if (s.hasIend && s.imageEnd < b.length) problems.push(trailingProblem(b.length - s.imageEnd));
  return result('png', problems, notes);
}

function verifyWebp(b: Uint8Array, opts: VerifyOptions): VerifyResult {
  const s = parseWebp(b);
  const problems: VerifyProblem[] = [];
  const notes = new Set<string>();
  if (s.error !== null) return result('webp', [unreadable('WebP')], notes);
  let hasExif = false;
  let hasIcc = false;
  let hasXmp = false;
  let flags: number | null = null;
  for (const ch of s.chunks) {
    const kind = classifyWebpChunk(ch.fourcc);
    const name = ch.fourcc.trim();
    if (ch.fourcc === 'VP8X' && ch.size >= 1) flags = b[ch.dataOffset]!;
    if (kind === 'image') continue;
    if (kind === 'exif') {
      hasExif = true;
      if (exifIsOrientationOnly(b.subarray(ch.dataOffset, ch.dataOffset + ch.size))) notes.add(verifyText.okWithOrientation);
      else problems.push({ kind: 'exif', container: name, message: verifyText.problemExif });
      continue;
    }
    if (kind === 'icc') {
      hasIcc = true;
      if (opts.allowIcc) notes.add(verifyText.okWithIcc);
      else problems.push(blockProblem('icc', name));
      continue;
    }
    if (kind === 'xmp') hasXmp = true;
    problems.push(blockProblem(kind, name));
  }
  if (flags !== null) {
    const claimsXmp = (flags & VP8X_FLAGS.xmp) !== 0;
    const claimsExif = (flags & VP8X_FLAGS.exif) !== 0;
    const claimsIcc = (flags & VP8X_FLAGS.icc) !== 0;
    if ((claimsXmp && !hasXmp) || (claimsExif && !hasExif) || (claimsIcc && !hasIcc)) {
      problems.push({ kind: 'flags', container: 'VP8X', message: verifyText.problemFlags });
    }
  }
  if (s.riffEnd < b.length) problems.push(trailingProblem(b.length - s.riffEnd));
  return result('webp', problems, notes);
}

export function verify(bytes: Uint8Array, options: VerifyOptions = {}): VerifyResult {
  const format = detectFormat(bytes);
  try {
    switch (format) {
      case 'jpeg':
        return verifyJpeg(bytes, options);
      case 'png':
        return verifyPng(bytes, options);
      case 'webp':
        return verifyWebp(bytes, options);
      default:
        return result(format, [{ kind: 'unsupported', container: format.toUpperCase(), message: verifyText.unsupported }], new Set());
    }
  } catch {
    return result(format, [unreadable(format.toUpperCase())], new Set());
  }
}
