// Builds synthetic EXIF/TIFF blocks for tests. No real photo data is used.

export type TiffType = 1 | 2 | 3 | 4 | 5 | 7 | 9 | 10;

export interface TiffEntry {
  tag: number;
  type: TiffType;
  value: string | number[] | [number, number][] | Uint8Array;
}

export interface TiffSpec {
  littleEndian?: boolean;
  ifd0?: TiffEntry[];
  exif?: TiffEntry[];
  gps?: TiffEntry[];
  /** Extra IFD1 entries (thumbnail pointers are added automatically). */
  ifd1?: TiffEntry[];
  thumbnail?: Uint8Array;
}

const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function encodeValue(e: TiffEntry, le: boolean): Uint8Array {
  const v = e.value;
  if (e.type === 2) {
    const s = typeof v === 'string' ? v : '';
    const out = new Uint8Array(s.length + 1);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }
  if (e.type === 1 || e.type === 7) {
    if (v instanceof Uint8Array) return v;
    if (typeof v === 'string') return new TextEncoder().encode(v);
    return Uint8Array.from(v as number[]);
  }
  const nums = v as number[] | [number, number][];
  const size = SIZE[e.type]!;
  const out = new Uint8Array(nums.length * size);
  const dv = new DataView(out.buffer);
  nums.forEach((n, i) => {
    if (e.type === 3) dv.setUint16(i * 2, n as number, le);
    else if (e.type === 4) dv.setUint32(i * 4, n as number, le);
    else if (e.type === 9) dv.setInt32(i * 4, n as number, le);
    else if (e.type === 5) {
      const [a, b] = n as [number, number];
      dv.setUint32(i * 8, a, le);
      dv.setUint32(i * 8 + 4, b, le);
    } else if (e.type === 10) {
      const [a, b] = n as [number, number];
      dv.setInt32(i * 8, a, le);
      dv.setInt32(i * 8 + 4, b, le);
    }
  });
  return out;
}

function countOf(e: TiffEntry, encoded: Uint8Array): number {
  return encoded.length / SIZE[e.type]!;
}

/** Builds a TIFF structure (as stored in EXIF) from a declarative spec. */
export function buildTiff(spec: TiffSpec): Uint8Array {
  const le = spec.littleEndian ?? false;
  const ifd0 = [...(spec.ifd0 ?? [])];
  const exif = spec.exif ? [...spec.exif] : null;
  const gps = spec.gps ? [...spec.gps] : null;
  const ifd1 = spec.ifd1 || spec.thumbnail ? [...(spec.ifd1 ?? [])] : null;
  // Pointer placeholders (values patched below).
  if (exif) ifd0.push({ tag: 0x8769, type: 4, value: [0] });
  if (gps) ifd0.push({ tag: 0x8825, type: 4, value: [0] });
  if (ifd1 && spec.thumbnail) {
    ifd1.push({ tag: 0x0103, type: 3, value: [6] });
    ifd1.push({ tag: 0x0201, type: 4, value: [0] });
    ifd1.push({ tag: 0x0202, type: 4, value: [spec.thumbnail.length] });
  }
  const ifds: { name: string; entries: TiffEntry[] }[] = [{ name: 'ifd0', entries: ifd0 }];
  if (exif) ifds.push({ name: 'exif', entries: exif });
  if (gps) ifds.push({ name: 'gps', entries: gps });
  if (ifd1) ifds.push({ name: 'ifd1', entries: ifd1 });
  for (const ifd of ifds) ifd.entries.sort((a, b) => a.tag - b.tag);
  // Offsets
  const offsets: Record<string, number> = {};
  let o = 8;
  for (const ifd of ifds) {
    offsets[ifd.name] = o;
    o += 2 + ifd.entries.length * 12 + 4;
  }
  let dataStart = o;
  let thumbOffset = 0;
  // Patch pointers
  for (const e of ifd0) {
    if (e.tag === 0x8769) e.value = [offsets['exif']!];
    if (e.tag === 0x8825) e.value = [offsets['gps']!];
  }
  // Allocate data
  const encodedAll = ifds.map((ifd) => ifd.entries.map((e) => encodeValue(e, le)));
  let dataSize = 0;
  for (const list of encodedAll) for (const enc of list) if (enc.length > 4) dataSize += enc.length + (enc.length % 2);
  if (spec.thumbnail) {
    thumbOffset = dataStart + dataSize;
    for (const e of ifd1 ?? []) if (e.tag === 0x0201) e.value = [thumbOffset];
    dataSize += spec.thumbnail.length;
  }
  // Re-encode (pointer values changed)
  const encoded = ifds.map((ifd) => ifd.entries.map((e) => encodeValue(e, le)));
  const out = new Uint8Array(dataStart + dataSize);
  const dv = new DataView(out.buffer);
  if (le) out.set([0x49, 0x49, 0x2a, 0x00]);
  else out.set([0x4d, 0x4d, 0x00, 0x2a]);
  dv.setUint32(4, 8, le);
  let dataPtr = dataStart;
  ifds.forEach((ifd, k) => {
    const base = offsets[ifd.name]!;
    dv.setUint16(base, ifd.entries.length, le);
    ifd.entries.forEach((e, i) => {
      const enc = encoded[k]![i]!;
      const p = base + 2 + i * 12;
      dv.setUint16(p, e.tag, le);
      dv.setUint16(p + 2, e.type, le);
      dv.setUint32(p + 4, countOf(e, enc), le);
      if (enc.length <= 4) {
        out.set(enc, p + 8);
      } else {
        dv.setUint32(p + 8, dataPtr, le);
        out.set(enc, dataPtr);
        dataPtr += enc.length + (enc.length % 2);
      }
    });
    // next IFD: IFD0 -> IFD1
    const next = ifd.name === 'ifd0' && ifd1 ? offsets['ifd1']! : 0;
    dv.setUint32(base + 2 + ifd.entries.length * 12, next, le);
  });
  if (spec.thumbnail) out.set(spec.thumbnail, thumbOffset);
  return out;
}

/** GPS entries for decimal degrees (stored as degrees, minutes, seconds*1000). */
export function gpsEntries(lat: number, lon: number, extra: TiffEntry[] = []): TiffEntry[] {
  const dms = (v: number): [number, number][] => {
    const a = Math.abs(v);
    const d = Math.floor(a);
    const mFloat = (a - d) * 60;
    const m = Math.floor(mFloat);
    const s = Math.round((mFloat - m) * 60 * 1000);
    return [
      [d, 1],
      [m, 1],
      [s, 1000],
    ];
  };
  return [
    { tag: 0, type: 1, value: [2, 3, 0, 0] },
    { tag: 1, type: 2, value: lat >= 0 ? 'N' : 'S' },
    { tag: 2, type: 5, value: dms(lat) },
    { tag: 3, type: 2, value: lon >= 0 ? 'E' : 'W' },
    { tag: 4, type: 5, value: dms(lon) },
    ...extra,
  ];
}

/** A typical "phone photo" EXIF block with location, serial numbers, owner and a thumbnail. */
export function richExif(options: { orientation?: number; thumbnail?: Uint8Array; littleEndian?: boolean } = {}): Uint8Array {
  return buildTiff({
    littleEndian: options.littleEndian ?? false,
    ifd0: [
      { tag: 0x010f, type: 2, value: 'ExampleCam' },
      { tag: 0x0110, type: 2, value: 'Model Z 100' },
      { tag: 0x0112, type: 3, value: [options.orientation ?? 1] },
      { tag: 0x0131, type: 2, value: 'Example Editor 2.0' },
      { tag: 0x0132, type: 2, value: '2026:11:20 10:11:12' },
      { tag: 0x013b, type: 2, value: 'Alex Example' },
      { tag: 0x8298, type: 2, value: 'Copyright Alex Example' },
    ],
    exif: [
      { tag: 0x9003, type: 2, value: '2026:11:20 10:11:12' },
      { tag: 0x9011, type: 2, value: '+01:00' },
      { tag: 0xa430, type: 2, value: 'Alex Example' },
      { tag: 0xa431, type: 2, value: 'SN-0042-TEST' },
      { tag: 0xa435, type: 2, value: 'LENS-7788' },
      { tag: 0xa420, type: 2, value: 'UNIQUE-ID-123' },
      { tag: 0x927c, type: 7, value: new Uint8Array(40).fill(7) },
    ],
    gps: gpsEntries(48.85837, 2.29448, [
      { tag: 5, type: 1, value: [0] },
      { tag: 6, type: 5, value: [[3550, 100]] },
      { tag: 7, type: 5, value: [[9, 1], [10, 1], [11, 1]] },
      { tag: 16, type: 2, value: 'T' },
      { tag: 17, type: 5, value: [[12345, 100]] },
      { tag: 29, type: 2, value: '2026:11:20' },
    ]),
    ...(options.thumbnail ? { thumbnail: options.thumbnail } : {}),
  });
}
