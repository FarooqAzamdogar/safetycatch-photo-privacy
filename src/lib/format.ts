// File type detection by content ("magic bytes"), never by file name.

import { ascii, asciiAt, bytesAt, inRange, u32be } from './bytes.ts';
import type { ImageFormat } from './types.ts';

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const HEIF_GENERIC = new Set(['mif1', 'msf1', 'mif2', 'miaf']);

export const MIME_TYPES: Readonly<Record<ImageFormat, string>> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  avif: 'image/avif',
  gif: 'image/gif',
  tiff: 'image/tiff',
  unknown: 'application/octet-stream',
};

export const EXTENSIONS: Readonly<Record<ImageFormat, string>> = {
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
  heic: 'heic',
  avif: 'avif',
  gif: 'gif',
  tiff: 'tif',
  unknown: 'bin',
};

/** Formats this tool can clean without re-encoding the picture. */
export const LOSSLESS_FORMATS: readonly ImageFormat[] = ['jpeg', 'png', 'webp'];

/** Brands listed in an ISO-BMFF "ftyp" box (major brand first). */
export function isoBrands(b: Uint8Array): string[] {
  if (!asciiAt(b, 4, 'ftyp') || !inRange(b, 0, 16)) return [];
  const size = Math.min(u32be(b, 0), b.length, 4096);
  const brands = [ascii(b, 8, 4)];
  for (let o = 16; o + 4 <= size; o += 4) brands.push(ascii(b, o, 4));
  return brands;
}

export function detectFormat(b: Uint8Array): ImageFormat {
  if (bytesAt(b, 0, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (bytesAt(b, 0, PNG_SIGNATURE)) return 'png';
  if (asciiAt(b, 0, 'RIFF') && asciiAt(b, 8, 'WEBP')) return 'webp';
  if (asciiAt(b, 4, 'ftyp')) {
    const brands = isoBrands(b);
    if (brands.some((x) => AVIF_BRANDS.has(x))) return 'avif';
    if (brands.some((x) => HEIC_BRANDS.has(x))) return 'heic';
    if (brands.some((x) => HEIF_GENERIC.has(x))) return 'heic';
    return 'unknown';
  }
  if (asciiAt(b, 0, 'GIF87a') || asciiAt(b, 0, 'GIF89a')) return 'gif';
  if (bytesAt(b, 0, [0x49, 0x49, 0x2a, 0x00]) || bytesAt(b, 0, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff';
  return 'unknown';
}
