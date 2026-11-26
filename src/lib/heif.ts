// HEIC / AVIF (ISO base media file format) reader. Used to *explain* what an
// iPhone or Android HEIC/AVIF photo reveals (EXIF and XMP "items" and C2PA
// boxes). Cleaning these formats needs conversion, so there is no strip here.

import { ParseError, ascii, decodeLatin1, inRange, indexOfZero, toHex, u16be, u32be, u64be, concatBytes } from './bytes.ts';
import { addBlock, addC2pa, addExif, addXmp, warn } from './collect.ts';
import type { CollectedMetadata } from './types.ts';

interface Box {
  type: string;
  offset: number;
  payload: number;
  end: number;
}

const C2PA_UUID = 'd8fec3d61b0e483c92975828877ec481';
const MAX_BOXES = 5000;
const MAX_ITEMS = 10_000;
const MAX_EXTENTS = 1000;
const MAX_ITEM_BYTES = 16 << 20;

export function readBoxes(b: Uint8Array, start: number, end: number): Box[] {
  const out: Box[] = [];
  let o = start;
  while (o + 8 <= end) {
    if (out.length >= MAX_BOXES) throw new ParseError('too many boxes', o);
    let size = u32be(b, o);
    const type = ascii(b, o + 4, 4);
    let header = 8;
    if (size === 1) {
      size = u64be(b, o + 8);
      header = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < header || o + size > end) throw new ParseError(`a "${type.replace(/[^\x20-\x7e]/g, '?')}" box has an invalid size`, o);
    out.push({ type, offset: o, payload: o + header, end: o + size });
    o += size;
  }
  return out;
}

interface ItemLocation {
  method: number;
  base: number;
  extents: { offset: number; length: number }[];
}

function readN(b: Uint8Array, p: number, n: number): number {
  if (n === 0) return 0;
  if (n === 4) return u32be(b, p);
  if (n === 8) return u64be(b, p);
  throw new ParseError('unsupported field size in item locations', p);
}

function parseIinf(b: Uint8Array, iinf: Box): Map<number, { type: string; contentType?: string }> {
  const items = new Map<number, { type: string; contentType?: string }>();
  const version = b[iinf.payload]!;
  let p = iinf.payload + 4;
  p += version === 0 ? 2 : 4; // entry count (we read the boxes instead)
  for (const infe of readBoxes(b, p, iinf.end)) {
    if (infe.type !== 'infe' || items.size >= MAX_ITEMS) continue;
    const v = b[infe.payload]!;
    if (v < 2) continue;
    let q = infe.payload + 4;
    const id = v === 2 ? u16be(b, q) : u32be(b, q);
    q += v === 2 ? 2 : 4;
    q += 2; // protection index
    if (!inRange(b, q, 4)) continue;
    const type = ascii(b, q, 4);
    q += 4;
    const nameEnd = indexOfZero(b, q, infe.end);
    const entry: { type: string; contentType?: string } = { type };
    if (type === 'mime' && nameEnd >= 0) {
      const ctEnd = indexOfZero(b, nameEnd + 1, infe.end);
      entry.contentType = decodeLatin1(b.subarray(nameEnd + 1, ctEnd < 0 ? infe.end : ctEnd));
    }
    items.set(id, entry);
  }
  return items;
}

function parseIloc(b: Uint8Array, iloc: Box): Map<number, ItemLocation> {
  const locs = new Map<number, ItemLocation>();
  const version = b[iloc.payload]!;
  let p = iloc.payload + 4;
  const s1 = b[p]!;
  const s2 = b[p + 1]!;
  p += 2;
  const offsetSize = s1 >> 4;
  const lengthSize = s1 & 15;
  const baseOffsetSize = s2 >> 4;
  const indexSize = version === 1 || version === 2 ? s2 & 15 : 0;
  const count = version < 2 ? u16be(b, p) : u32be(b, p);
  p += version < 2 ? 2 : 4;
  for (let i = 0; i < Math.min(count, MAX_ITEMS); i++) {
    const id = version < 2 ? u16be(b, p) : u32be(b, p);
    p += version < 2 ? 2 : 4;
    let method = 0;
    if (version === 1 || version === 2) {
      method = u16be(b, p) & 0x0f;
      p += 2;
    }
    p += 2; // data reference index
    const base = readN(b, p, baseOffsetSize);
    p += baseOffsetSize;
    const extentCount = u16be(b, p);
    p += 2;
    const extents: { offset: number; length: number }[] = [];
    for (let e = 0; e < extentCount; e++) {
      if (e >= MAX_EXTENTS) throw new ParseError('too many item extents', p);
      if (indexSize > 0) p += indexSize;
      const offset = readN(b, p, offsetSize);
      p += offsetSize;
      const length = readN(b, p, lengthSize);
      p += lengthSize;
      extents.push({ offset, length });
    }
    if (p > iloc.end) throw new ParseError('item locations run past their box', p);
    locs.set(id, { method, base, extents });
  }
  return locs;
}

function readItem(b: Uint8Array, loc: ItemLocation, idat: Box | undefined): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const ext of loc.extents) {
    let start: number;
    if (loc.method === 0) start = loc.base + ext.offset;
    else if (loc.method === 1 && idat) start = idat.payload + loc.base + ext.offset;
    else return null;
    const length = ext.length === 0 ? (loc.method === 1 && idat ? idat.end - start : 0) : ext.length;
    if (length <= 0 || !inRange(b, start, length)) return null;
    total += length;
    if (total > MAX_ITEM_BYTES) return null;
    parts.push(b.subarray(start, start + length));
  }
  return parts.length === 1 ? parts[0]! : concatBytes(parts);
}

function collectMeta(b: Uint8Array, meta: Box, c: CollectedMetadata): void {
  const children = readBoxes(b, meta.payload + 4, meta.end); // meta is a full box
  const iinf = children.find((x) => x.type === 'iinf');
  const iloc = children.find((x) => x.type === 'iloc');
  const idat = children.find((x) => x.type === 'idat');
  const iprp = children.find((x) => x.type === 'iprp');
  if (iprp && c.dimensions === null) {
    const ipco = readBoxes(b, iprp.payload, iprp.end).find((x) => x.type === 'ipco');
    const ispe = ipco ? readBoxes(b, ipco.payload, ipco.end).find((x) => x.type === 'ispe') : undefined;
    if (ispe && inRange(b, ispe.payload + 4, 8)) {
      c.dimensions = { width: u32be(b, ispe.payload + 4), height: u32be(b, ispe.payload + 8) };
    }
  }
  if (!iinf || !iloc) return;
  const items = parseIinf(b, iinf);
  const locs = parseIloc(b, iloc);
  for (const [id, item] of items) {
    const isExif = item.type === 'Exif';
    const isXmp = item.type === 'mime' && (item.contentType ?? '').toLowerCase().includes('rdf+xml');
    if (!isExif && !isXmp) continue;
    const loc = locs.get(id);
    if (!loc) continue;
    const data = readItem(b, loc, idat);
    const first = loc.extents[0];
    const offset = first ? loc.base + first.offset : 0;
    addBlock(c, isExif ? 'exif' : 'xmp', isExif ? 'HEIF Exif item' : 'HEIF XMP item', offset, data?.length ?? 0);
    if (!data) {
      warn(c, `HEIF ${isExif ? 'Exif' : 'XMP'} item could not be located`);
      continue;
    }
    if (isExif) {
      if (data.length < 4) continue;
      const tiffStart = 4 + u32be(data, 0);
      if (tiffStart >= data.length) {
        warn(c, 'HEIF Exif item header is invalid');
        continue;
      }
      addExif(c, data.subarray(tiffStart), 'HEIF Exif item');
    } else {
      addXmp(c, data, 'HEIF XMP item');
    }
  }
}

/** Finds and decodes the metadata in a HEIC/AVIF file. */
export function collectHeif(b: Uint8Array, c: CollectedMetadata): void {
  try {
    for (const box of readBoxes(b, 0, b.length)) {
      if (box.type === 'meta') {
        collectMeta(b, box, c);
      } else if (box.type === 'uuid' && inRange(b, box.payload, 16) && toHex(b.subarray(box.payload, box.payload + 16), 16) === C2PA_UUID) {
        addBlock(c, 'c2pa', 'uuid box', box.offset, box.end - box.offset);
        let p = box.payload + 16 + 4; // UUID, version and flags
        const z = indexOfZero(b, p, box.end);
        if (z < 0) continue;
        const purpose = decodeLatin1(b.subarray(p, z));
        p = z + 1;
        if (purpose === 'manifest') addC2pa(c, b.subarray(p + 8, box.end), 'heif-uuid');
      }
    }
  } catch (e) {
    c.errors.push(e instanceof Error ? e.message : String(e));
  }
}
