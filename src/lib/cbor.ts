// Minimal CBOR (RFC 8949) decoder for reading C2PA claims and COSE signatures.
// Hostile-input safe: depth and item counts are capped, and every length is
// checked against the remaining bytes before anything is allocated.

import { ParseError, decodeUtf8 } from './bytes.ts';

export interface CborTagged {
  tag: number;
  value: CborValue;
}

export type CborValue =
  | number
  | bigint
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | CborValue[]
  | Map<CborKey, CborValue>
  | CborTagged;

export type CborKey = string | number | bigint | boolean | null | undefined;

export interface CborOptions {
  maxDepth?: number;
  maxItems?: number;
}

const BREAK = Symbol('break');

function halfToFloat(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >> 10) & 0x1f;
  const frac = h & 0x3ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return frac ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

/** Decodes one CBOR data item starting at `offset`. Returns the value and the offset after it. */
export function decodeCborAt(
  b: Uint8Array,
  offset: number,
  options: CborOptions = {},
): { value: CborValue; end: number } {
  const maxDepth = options.maxDepth ?? 32;
  const maxItems = options.maxItems ?? 100_000;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let pos = offset;
  let items = 0;

  const need = (n: number): void => {
    if (n < 0 || pos + n > b.length) throw new ParseError('CBOR data is cut off', pos);
  };

  const readLength = (info: number): number | bigint | null => {
    if (info < 24) return info;
    if (info === 24) {
      need(1);
      return b[pos++]!;
    }
    if (info === 25) {
      need(2);
      const v = dv.getUint16(pos);
      pos += 2;
      return v;
    }
    if (info === 26) {
      need(4);
      const v = dv.getUint32(pos);
      pos += 4;
      return v;
    }
    if (info === 27) {
      need(8);
      const v = dv.getBigUint64(pos);
      pos += 8;
      return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
    }
    if (info === 31) return null; // indefinite
    throw new ParseError('CBOR uses a reserved length code', pos);
  };

  const asCount = (len: number | bigint | null, what: string): number => {
    if (typeof len === 'bigint' || len === null) throw new ParseError(`CBOR ${what} length is not supported`, pos);
    return len;
  };

  const item = (depth: number): CborValue | typeof BREAK => {
    if (depth > maxDepth) throw new ParseError('CBOR is nested too deeply', pos);
    if (++items > maxItems) throw new ParseError('CBOR has too many items', pos);
    need(1);
    const ib = b[pos++]!;
    const major = ib >> 5;
    const info = ib & 0x1f;
    switch (major) {
      case 0: {
        const v = readLength(info);
        if (v === null) throw new ParseError('CBOR integer cannot be indefinite', pos);
        return v;
      }
      case 1: {
        const v = readLength(info);
        if (v === null) throw new ParseError('CBOR integer cannot be indefinite', pos);
        return typeof v === 'bigint' ? -1n - v : -1 - v;
      }
      case 2:
      case 3: {
        const len = readLength(info);
        if (len === null) {
          // Indefinite-length string: concatenate definite chunks.
          const parts: Uint8Array[] = [];
          let total = 0;
          for (;;) {
            need(1);
            if (b[pos] === 0xff) {
              pos++;
              break;
            }
            const chunkHead = b[pos++]!;
            if (chunkHead >> 5 !== major) throw new ParseError('CBOR string chunk has the wrong type', pos);
            const cl = asCount(readLength(chunkHead & 0x1f), 'string');
            need(cl);
            parts.push(b.subarray(pos, pos + cl));
            pos += cl;
            total += cl;
            if (++items > maxItems) throw new ParseError('CBOR has too many items', pos);
          }
          const joined = new Uint8Array(total);
          let o = 0;
          for (const p of parts) {
            joined.set(p, o);
            o += p.length;
          }
          return major === 2 ? joined : decodeUtf8(joined);
        }
        const n = asCount(len, 'string');
        need(n);
        const bytes = b.subarray(pos, pos + n);
        pos += n;
        return major === 2 ? bytes : decodeUtf8(bytes);
      }
      case 4: {
        const len = readLength(info);
        const arr: CborValue[] = [];
        if (len === null) {
          for (;;) {
            const v = item(depth + 1);
            if (v === BREAK) break;
            arr.push(v);
          }
          return arr;
        }
        const n = asCount(len, 'array');
        if (n > b.length - pos) throw new ParseError('CBOR array is longer than the data', pos);
        for (let i = 0; i < n; i++) {
          const v = item(depth + 1);
          if (v === BREAK) throw new ParseError('unexpected CBOR break', pos);
          arr.push(v);
        }
        return arr;
      }
      case 5: {
        const len = readLength(info);
        const map = new Map<CborKey, CborValue>();
        const readPair = (): boolean => {
          const k = item(depth + 1);
          if (k === BREAK) return false;
          const v = item(depth + 1);
          if (v === BREAK) throw new ParseError('unexpected CBOR break', pos);
          const key: CborKey =
            typeof k === 'string' || typeof k === 'number' || typeof k === 'bigint' || typeof k === 'boolean' || k === null || k === undefined
              ? k
              : `[complex key ${map.size}]`;
          map.set(key, v);
          return true;
        };
        if (len === null) {
          while (readPair()) {
            /* keep reading */
          }
          return map;
        }
        const n = asCount(len, 'map');
        if (n * 2 > b.length - pos) throw new ParseError('CBOR map is longer than the data', pos);
        for (let i = 0; i < n; i++) {
          if (!readPair()) throw new ParseError('unexpected CBOR break', pos);
        }
        return map;
      }
      case 6: {
        const tag = readLength(info);
        if (tag === null) throw new ParseError('CBOR tag cannot be indefinite', pos);
        const v = item(depth + 1);
        if (v === BREAK) throw new ParseError('unexpected CBOR break', pos);
        return { tag: typeof tag === 'bigint' ? Number.MAX_SAFE_INTEGER : tag, value: v };
      }
      default: {
        // major 7: simple values and floats
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        if (info === 24) {
          need(1);
          pos++;
          return undefined;
        }
        if (info === 25) {
          need(2);
          const v = halfToFloat(dv.getUint16(pos));
          pos += 2;
          return v;
        }
        if (info === 26) {
          need(4);
          const v = dv.getFloat32(pos);
          pos += 4;
          return v;
        }
        if (info === 27) {
          need(8);
          const v = dv.getFloat64(pos);
          pos += 8;
          return v;
        }
        if (info === 31) return BREAK;
        if (info < 20) return undefined;
        throw new ParseError('CBOR uses a reserved simple value', pos);
      }
    }
  };

  const value = item(0);
  if (value === BREAK) throw new ParseError('unexpected CBOR break', pos);
  return { value, end: pos };
}

export function decodeCbor(b: Uint8Array, options?: CborOptions): CborValue {
  return decodeCborAt(b, 0, options).value;
}

export function isCborMap(v: CborValue): v is Map<CborKey, CborValue> {
  return v instanceof Map;
}

export function isTagged(v: CborValue): v is CborTagged {
  return typeof v === 'object' && v !== null && !(v instanceof Map) && !(v instanceof Uint8Array) && !Array.isArray(v);
}

/** Reads a string field from a CBOR map (undefined when absent or not a string). */
export function mapString(m: CborValue, key: CborKey): string | undefined {
  if (!isCborMap(m)) return undefined;
  const v = m.get(key);
  return typeof v === 'string' ? v : undefined;
}

export function mapGet(m: CborValue, key: CborKey): CborValue {
  return isCborMap(m) ? m.get(key) : undefined;
}
