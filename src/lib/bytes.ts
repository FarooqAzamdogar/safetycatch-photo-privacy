// Bounds-checked byte helpers. Every parser in this library reads through these
// functions so that hostile or truncated files raise a ParseError instead of
// reading garbage or throwing an unexpected RangeError.

/** Raised when a file's structure is invalid or would require reading outside the data. */
export class ParseError extends Error {
  readonly offset: number;
  constructor(message: string, offset = -1) {
    super(offset >= 0 ? `${message} (at byte ${offset})` : message);
    this.name = 'ParseError';
    this.offset = offset;
  }
}

/** Throws unless [offset, offset + length) lies inside `b`. */
export function checkRange(b: Uint8Array, offset: number, length: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > b.length
  ) {
    throw new ParseError('read outside the file', offset);
  }
}

/** True when [offset, offset + length) lies inside `b` (never throws). */
export function inRange(b: Uint8Array, offset: number, length: number): boolean {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(length) &&
    offset >= 0 &&
    length >= 0 &&
    offset + length <= b.length
  );
}

export function u8(b: Uint8Array, o: number): number {
  checkRange(b, o, 1);
  return b[o]!;
}

export function u16be(b: Uint8Array, o: number): number {
  checkRange(b, o, 2);
  return (b[o]! << 8) | b[o + 1]!;
}

export function u16le(b: Uint8Array, o: number): number {
  checkRange(b, o, 2);
  return b[o]! | (b[o + 1]! << 8);
}

export function u24le(b: Uint8Array, o: number): number {
  checkRange(b, o, 3);
  return b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);
}

export function u32be(b: Uint8Array, o: number): number {
  checkRange(b, o, 4);
  return b[o]! * 0x1000000 + ((b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!);
}

export function u32le(b: Uint8Array, o: number): number {
  checkRange(b, o, 4);
  return b[o + 3]! * 0x1000000 + ((b[o + 2]! << 16) | (b[o + 1]! << 8) | b[o]!);
}

/**
 * Reads an unsigned 64-bit big-endian value. Values above 2^53 cannot be
 * represented exactly and are rejected; no real image needs them.
 */
export function u64be(b: Uint8Array, o: number): number {
  const hi = u32be(b, o);
  const lo = u32be(b, o + 4);
  if (hi > 0x1fffff) throw new ParseError('64-bit size too large', o);
  return hi * 0x100000000 + lo;
}

/** Reads `len` bytes as ASCII/Latin-1 characters. */
export function ascii(b: Uint8Array, o: number, len: number): string {
  checkRange(b, o, len);
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[o + i]!);
  return s;
}

/** True when the bytes at `o` equal `sig` (never throws). */
export function bytesAt(b: Uint8Array, o: number, sig: ArrayLike<number>): boolean {
  if (!inRange(b, o, sig.length)) return false;
  for (let i = 0; i < sig.length; i++) {
    if (b[o + i] !== sig[i]) return false;
  }
  return true;
}

/** True when the bytes at `o` spell the ASCII string `s` (never throws). */
export function asciiAt(b: Uint8Array, o: number, s: string): boolean {
  if (!inRange(b, o, s.length)) return false;
  for (let i = 0; i < s.length; i++) {
    if (b[o + i] !== s.charCodeAt(i)) return false;
  }
  return true;
}

/** Bounds-checked view (no copy). */
export function view(b: Uint8Array, o: number, len: number): Uint8Array {
  checkRange(b, o, len);
  return b.subarray(o, o + len);
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const latin1Decoder = new TextDecoder('latin1');

export function decodeUtf8(b: Uint8Array): string {
  return utf8Decoder.decode(b);
}

export function decodeLatin1(b: Uint8Array): string {
  return latin1Decoder.decode(b);
}

/** Decodes UTF-16 (little- or big-endian) without a BOM requirement. */
export function decodeUtf16(b: Uint8Array, littleEndian: boolean): string {
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) {
    const code = littleEndian ? b[i]! | (b[i + 1]! << 8) : (b[i]! << 8) | b[i + 1]!;
    if (code === 0) break;
    s += String.fromCharCode(code);
  }
  return s;
}

export function encodeUtf8(s: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(s);
}

/** Index of the first zero byte at or after `start`, or -1 if none before `end`. */
export function indexOfZero(b: Uint8Array, start: number, end = b.length): number {
  const stop = Math.min(end, b.length);
  for (let i = Math.max(0, start); i < stop; i++) {
    if (b[i] === 0) return i;
  }
  return -1;
}

export function toHex(b: Uint8Array, max = 64): string {
  let s = '';
  const n = Math.min(b.length, max);
  for (let i = 0; i < n; i++) s += b[i]!.toString(16).padStart(2, '0');
  return b.length > max ? `${s}…` : s;
}

/** Collapses whitespace and control characters, and caps the length for display. */
export function cleanText(s: string, max = 200): string {
  // Replace control characters (except none) with spaces, then collapse runs.
  let out = '';
  let lastSpace = false;
  for (let i = 0; i < s.length && out.length <= max; i++) {
    const c = s.charCodeAt(i);
    const isSpace = c <= 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || c === 0x2028 || c === 0x2029;
    if (isSpace) {
      if (!lastSpace && out.length > 0) out += ' ';
      lastSpace = true;
    } else {
      out += s[i];
      lastSpace = false;
    }
  }
  out = out.trimEnd();
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

/** Writes a 16-bit big-endian value. */
export function put16be(out: Uint8Array, o: number, v: number): void {
  out[o] = (v >>> 8) & 0xff;
  out[o + 1] = v & 0xff;
}

export function put32be(out: Uint8Array, o: number, v: number): void {
  out[o] = (v >>> 24) & 0xff;
  out[o + 1] = (v >>> 16) & 0xff;
  out[o + 2] = (v >>> 8) & 0xff;
  out[o + 3] = v & 0xff;
}

export function put32le(out: Uint8Array, o: number, v: number): void {
  out[o] = v & 0xff;
  out[o + 1] = (v >>> 8) & 0xff;
  out[o + 2] = (v >>> 16) & 0xff;
  out[o + 3] = (v >>> 24) & 0xff;
}
