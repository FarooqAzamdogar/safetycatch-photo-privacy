// Small formatting helpers for user-facing values. Strings come from messages.ts.

import { fmt, words } from './messages.ts';
import type { EmbeddedImageSource, TrailingKind } from './types.ts';

export function formatBytes(n: number): string {
  if (n < 1024) return fmt(words.bytes, { value: n });
  if (n < 1024 * 1024) return fmt(words.kilobytes, { value: (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) });
  return fmt(words.megabytes, { value: (n / (1024 * 1024)).toFixed(1) });
}

/**
 * Shows EXIF ("2026:11:20 10:11:12") and XMP ("2026-11-20T10:11:12+01:00")
 * dates the same way ("2026-11-20 10:11:12 +01:00"), so duplicates collapse.
 */
export function formatDate(value: string): string {
  const s = value.trim();
  if (s.length > 40) return s;
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (!m) return s;
  let out = `${m[1]}-${m[2]}-${m[3]}`;
  if (m[4] !== undefined) out += ` ${m[4]}:${m[5]}${m[6] !== undefined ? `:${m[6]}` : ''}`;
  if (m[7] !== undefined) out += ` ${m[7] === 'Z' ? 'UTC' : m[7]}`;
  return out;
}

/** "48.85837, 2.29448" (5 decimals is about 1 m). */
export function formatCoordinates(lat: number, lon: number): string {
  return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

export function describeTrailing(kind: TrailingKind): string {
  switch (kind) {
    case 'jpeg':
      return words.trailingJpeg;
    case 'video':
      return words.trailingVideo;
    case 'samsung':
      return words.trailingSamsung;
    case 'zeros':
      return words.trailingZeros;
    default:
      return words.trailingUnknown;
  }
}

export function describeEmbedded(source: EmbeddedImageSource): string {
  switch (source) {
    case 'exif-thumbnail':
      return words.embeddedExif;
    case 'photoshop-thumbnail':
      return words.embeddedPhotoshop;
    case 'jfif-thumbnail':
      return words.embeddedJfif;
    case 'xmp-thumbnail':
    case 'xmp-depth':
    case 'xmp-original':
      return words.embeddedXmp;
    case 'mpf-image':
      return words.embeddedMpf;
    case 'c2pa-thumbnail':
      return words.embeddedC2pa;
    case 'trailing-image':
    case 'trailing-video':
      return words.embeddedTrailing;
    default:
      return words.trailingUnknown;
  }
}
