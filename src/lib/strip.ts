// strip(): removes hidden information without re-encoding the picture.
//
// Orientation decision (see docs/ARCHITECTURE.md): many phone photos are stored
// sideways with an EXIF "Orientation" tag telling viewers to rotate them.
// Rotating JPEG pixels losslessly is not possible in general, so by default we
// keep a minimal EXIF block that contains ONLY that one tag. It reveals nothing
// about the person, and the photo keeps displaying the right way up. The PWA's
// redaction path re-encodes with the rotation applied, so it writes no EXIF.

import { stripText } from './messages.ts';
import { detectFormat } from './format.ts';
import { stripJpeg } from './jpeg.ts';
import { stripPng } from './png.ts';
import type { ImageFormat, StripOptions, StripResult } from './types.ts';
import { stripWebp } from './webp.ts';

export class UnsupportedFormatError extends Error {
  readonly format: ImageFormat;
  constructor(format: ImageFormat) {
    super(format === 'heic' || format === 'avif' ? stripText.unsupportedHeic : stripText.unsupportedFormat);
    this.name = 'UnsupportedFormatError';
    this.format = format;
  }
}

/**
 * Returns a cleaned copy of the photo. Throws UnsupportedFormatError for
 * formats that need conversion, and ParseError for damaged files (a damaged
 * file is never "half cleaned").
 */
export function strip(bytes: Uint8Array, options: StripOptions = {}): StripResult {
  const format = detectFormat(bytes);
  switch (format) {
    case 'jpeg':
      return stripJpeg(bytes, options);
    case 'png':
      return stripPng(bytes, options);
    case 'webp':
      return stripWebp(bytes, options);
    default:
      throw new UnsupportedFormatError(format);
  }
}
