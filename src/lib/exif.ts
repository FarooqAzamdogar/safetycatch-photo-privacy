// EXIF (TIFF-structured) parser. Decodes the image file directories (IFDs) that
// matter for privacy: IFD0, the Exif sub-IFD, the GPS sub-IFD, the interop IFD
// and IFD1 (which holds the embedded thumbnail). Hostile-input safe: every
// offset is bounds-checked, IFD loops are detected and counts are capped.

import {
  ParseError,
  cleanText,
  decodeLatin1,
  decodeUtf16,
  decodeUtf8,
  inRange,
  u16be,
  u16le,
  u32be,
  u32le,
} from './bytes.ts';
import type { GpsInfo } from './types.ts';

export type IfdName = 'IFD0' | 'IFD1' | 'EXIF' | 'GPS' | 'INTEROP' | 'IFD2+';

export type ExifValue =
  | { kind: 'text'; text: string }
  | { kind: 'numbers'; values: number[] }
  | { kind: 'rationals'; values: [number, number][] }
  | { kind: 'bytes'; bytes: Uint8Array };

export interface ExifEntry {
  ifd: IfdName;
  tag: number;
  type: number;
  count: number;
  value: ExifValue;
  /** Offset of the value data, relative to the start of the TIFF header. */
  dataOffset: number;
  byteLength: number;
}

export interface TiffParseResult {
  littleEndian: boolean;
  entries: ExifEntry[];
  ifds: IfdName[];
  thumbnail: { offset: number; length: number; compressed: boolean } | null;
  warnings: string[];
}

// Byte size of each TIFF field type (index = type code).
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
const MAX_IFDS = 16;
const MAX_ENTRIES_TOTAL = 4096;
const MAX_ENTRIES_PER_IFD = 1000;
const MAX_VALUES = 1024;
const MAX_TEXT_BYTES = 4096;

export const TAG = {
  ImageDescription: 0x010e,
  Make: 0x010f,
  Model: 0x0110,
  StripOffsets: 0x0111,
  Orientation: 0x0112,
  StripByteCounts: 0x0117,
  Software: 0x0131,
  DateTime: 0x0132,
  Artist: 0x013b,
  HostComputer: 0x013c,
  JpegIfOffset: 0x0201,
  JpegIfByteCount: 0x0202,
  Copyright: 0x8298,
  ExifIfd: 0x8769,
  GpsIfd: 0x8825,
  DateTimeOriginal: 0x9003,
  DateTimeDigitized: 0x9004,
  OffsetTime: 0x9010,
  OffsetTimeOriginal: 0x9011,
  MakerNote: 0x927c,
  UserComment: 0x9286,
  XPTitle: 0x9c9b,
  XPComment: 0x9c9c,
  XPAuthor: 0x9c9d,
  XPKeywords: 0x9c9e,
  XPSubject: 0x9c9f,
  InteropIfd: 0xa005,
  ImageUniqueID: 0xa420,
  CameraOwnerName: 0xa430,
  BodySerialNumber: 0xa431,
  LensMake: 0xa433,
  LensModel: 0xa434,
  LensSerialNumber: 0xa435,
  ImageTitle: 0xa436,
  Photographer: 0xa437,
  ImageEditor: 0xa438,
  CameraFirmware: 0xa439,
  RawDevelopingSoftware: 0xa43a,
  ImageEditingSoftware: 0xa43b,
  MetadataEditingSoftware: 0xa43c,
  DngCameraSerialNumber: 0xc62f,
} as const;

export const GPS_TAG = {
  LatitudeRef: 1,
  Latitude: 2,
  LongitudeRef: 3,
  Longitude: 4,
  AltitudeRef: 5,
  Altitude: 6,
  TimeStamp: 7,
  SpeedRef: 12,
  Speed: 13,
  ImgDirectionRef: 16,
  ImgDirection: 17,
  DateStamp: 29,
} as const;

/** Names for common tags, used in detailed (JSON) output. */
export const TAG_NAMES: Readonly<Record<number, string>> = {
  0x0100: 'ImageWidth',
  0x0101: 'ImageLength',
  0x0103: 'Compression',
  0x010e: 'ImageDescription',
  0x010f: 'Make',
  0x0110: 'Model',
  0x0111: 'StripOffsets',
  0x0112: 'Orientation',
  0x0117: 'StripByteCounts',
  0x011a: 'XResolution',
  0x011b: 'YResolution',
  0x0128: 'ResolutionUnit',
  0x0131: 'Software',
  0x0132: 'DateTime',
  0x013b: 'Artist',
  0x013c: 'HostComputer',
  0x0201: 'JPEGInterchangeFormat',
  0x0202: 'JPEGInterchangeFormatLength',
  0x0213: 'YCbCrPositioning',
  0x8298: 'Copyright',
  0x829a: 'ExposureTime',
  0x829d: 'FNumber',
  0x8769: 'ExifIFDPointer',
  0x8822: 'ExposureProgram',
  0x8825: 'GPSInfoIFDPointer',
  0x8827: 'ISOSpeedRatings',
  0x9000: 'ExifVersion',
  0x9003: 'DateTimeOriginal',
  0x9004: 'DateTimeDigitized',
  0x9010: 'OffsetTime',
  0x9011: 'OffsetTimeOriginal',
  0x9012: 'OffsetTimeDigitized',
  0x9201: 'ShutterSpeedValue',
  0x9202: 'ApertureValue',
  0x9209: 'Flash',
  0x920a: 'FocalLength',
  0x927c: 'MakerNote',
  0x9286: 'UserComment',
  0x9290: 'SubSecTime',
  0x9291: 'SubSecTimeOriginal',
  0x9292: 'SubSecTimeDigitized',
  0x9c9b: 'XPTitle',
  0x9c9c: 'XPComment',
  0x9c9d: 'XPAuthor',
  0x9c9e: 'XPKeywords',
  0x9c9f: 'XPSubject',
  0xa000: 'FlashpixVersion',
  0xa001: 'ColorSpace',
  0xa002: 'PixelXDimension',
  0xa003: 'PixelYDimension',
  0xa005: 'InteropIFDPointer',
  0xa420: 'ImageUniqueID',
  0xa430: 'CameraOwnerName',
  0xa431: 'BodySerialNumber',
  0xa432: 'LensSpecification',
  0xa433: 'LensMake',
  0xa434: 'LensModel',
  0xa435: 'LensSerialNumber',
  0xa436: 'ImageTitle',
  0xa437: 'Photographer',
  0xa438: 'ImageEditor',
  0xa439: 'CameraFirmware',
  0xa43a: 'RAWDevelopingSoftware',
  0xa43b: 'ImageEditingSoftware',
  0xa43c: 'MetadataEditingSoftware',
  0xc62f: 'CameraSerialNumber',
};

export const GPS_TAG_NAMES: Readonly<Record<number, string>> = {
  0: 'GPSVersionID',
  1: 'GPSLatitudeRef',
  2: 'GPSLatitude',
  3: 'GPSLongitudeRef',
  4: 'GPSLongitude',
  5: 'GPSAltitudeRef',
  6: 'GPSAltitude',
  7: 'GPSTimeStamp',
  8: 'GPSSatellites',
  9: 'GPSStatus',
  10: 'GPSMeasureMode',
  11: 'GPSDOP',
  12: 'GPSSpeedRef',
  13: 'GPSSpeed',
  14: 'GPSTrackRef',
  15: 'GPSTrack',
  16: 'GPSImgDirectionRef',
  17: 'GPSImgDirection',
  18: 'GPSMapDatum',
  27: 'GPSProcessingMethod',
  28: 'GPSAreaInformation',
  29: 'GPSDateStamp',
  31: 'GPSHPositioningError',
};

export function tagName(ifd: IfdName, tag: number): string {
  const name = ifd === 'GPS' ? GPS_TAG_NAMES[tag] : TAG_NAMES[tag];
  return name ?? `0x${tag.toString(16).padStart(4, '0')}`;
}

/** Parses TIFF-structured EXIF data (starting at the "II"/"MM" byte-order mark). */
export function parseTiff(b: Uint8Array): TiffParseResult {
  if (b.length < 8) throw new ParseError('EXIF data is too short', 0);
  let le: boolean;
  if (b[0] === 0x49 && b[1] === 0x49) le = true;
  else if (b[0] === 0x4d && b[1] === 0x4d) le = false;
  else throw new ParseError('EXIF data has no valid byte-order mark', 0);
  const rd16 = le ? u16le : u16be;
  const rd32 = le ? u32le : u32be;
  if (rd16(b, 2) !== 42) throw new ParseError('EXIF data has a bad TIFF header', 2);

  const entries: ExifEntry[] = [];
  const ifds: IfdName[] = [];
  const warnings: string[] = [];
  const visited = new Set<number>();
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);

  const warn = (w: string): void => {
    if (warnings.length < 50) warnings.push(w);
  };

  const decodeValue = (type: number, count: number, off: number, len: number): ExifValue => {
    switch (type) {
      case 2: {
        const raw = b.subarray(off, off + Math.min(len, MAX_TEXT_BYTES));
        let end = raw.indexOf(0);
        if (end < 0) end = raw.length;
        return { kind: 'text', text: decodeUtf8(raw.subarray(0, end)).trim() };
      }
      case 1:
      case 6:
      case 7:
        return { kind: 'bytes', bytes: b.subarray(off, off + len) };
      case 3:
      case 8: {
        const n = Math.min(count, MAX_VALUES);
        const values: number[] = [];
        for (let i = 0; i < n; i++) {
          const v = rd16(b, off + i * 2);
          values.push(type === 8 && v > 0x7fff ? v - 0x10000 : v);
        }
        return { kind: 'numbers', values };
      }
      case 4:
      case 9:
      case 13: {
        const n = Math.min(count, MAX_VALUES);
        const values: number[] = [];
        for (let i = 0; i < n; i++) {
          const v = rd32(b, off + i * 4);
          values.push(type === 9 && v > 0x7fffffff ? v - 0x100000000 : v);
        }
        return { kind: 'numbers', values };
      }
      case 5:
      case 10: {
        const n = Math.min(count, MAX_VALUES);
        const values: [number, number][] = [];
        for (let i = 0; i < n; i++) {
          let num = rd32(b, off + i * 8);
          let den = rd32(b, off + i * 8 + 4);
          if (type === 10) {
            if (num > 0x7fffffff) num -= 0x100000000;
            if (den > 0x7fffffff) den -= 0x100000000;
          }
          values.push([num, den]);
        }
        return { kind: 'rationals', values };
      }
      case 11: {
        const n = Math.min(count, MAX_VALUES);
        const values: number[] = [];
        for (let i = 0; i < n; i++) values.push(dv.getFloat32(off + i * 4, le));
        return { kind: 'numbers', values };
      }
      case 12: {
        const n = Math.min(count, MAX_VALUES);
        const values: number[] = [];
        for (let i = 0; i < n; i++) values.push(dv.getFloat64(off + i * 8, le));
        return { kind: 'numbers', values };
      }
      default:
        return { kind: 'bytes', bytes: new Uint8Array(0) };
    }
  };

  /** Reads one IFD; returns the offset of the next IFD in the chain (0 = none). */
  const readIfd = (offset: number, name: IfdName): number => {
    if (ifds.length >= MAX_IFDS) {
      warn('too many directories; stopped reading');
      return 0;
    }
    if (visited.has(offset)) {
      warn(`${name} points back to an earlier directory (loop)`);
      return 0;
    }
    if (offset < 8 || !inRange(b, offset, 2)) {
      warn(`${name} starts outside the EXIF data`);
      return 0;
    }
    visited.add(offset);
    ifds.push(name);
    let count = rd16(b, offset);
    const fit = Math.floor((b.length - offset - 2) / 12);
    if (count > fit) {
      warn(`${name} claims more entries than fit in the data`);
      count = fit;
    }
    if (count > MAX_ENTRIES_PER_IFD) {
      warn(`${name} has too many entries; only the first ${MAX_ENTRIES_PER_IFD} were read`);
      count = MAX_ENTRIES_PER_IFD;
    }
    const subIfds: [number, IfdName][] = [];
    for (let i = 0; i < count; i++) {
      if (entries.length >= MAX_ENTRIES_TOTAL) {
        warn('too many EXIF entries; stopped reading');
        break;
      }
      const e = offset + 2 + i * 12;
      const tag = rd16(b, e);
      const type = rd16(b, e + 2);
      const cnt = rd32(b, e + 4);
      const size = TYPE_SIZE[type] ?? 0;
      if (size === 0) {
        warn(`${name} tag 0x${tag.toString(16)} has an unknown type`);
        continue;
      }
      const byteLength = size * cnt;
      const dataOffset = byteLength <= 4 ? e + 8 : rd32(b, e + 8);
      if (!inRange(b, dataOffset, byteLength)) {
        warn(`${name} tag 0x${tag.toString(16)} points outside the EXIF data`);
        continue;
      }
      const value = decodeValue(type, cnt, dataOffset, byteLength);
      entries.push({ ifd: name, tag, type, count: cnt, value, dataOffset, byteLength });
      if (value.kind === 'numbers' && value.values.length > 0) {
        const target = value.values[0]!;
        if (tag === TAG.ExifIfd && name !== 'GPS') subIfds.push([target, 'EXIF']);
        else if (tag === TAG.GpsIfd && name !== 'GPS') subIfds.push([target, 'GPS']);
        else if (tag === TAG.InteropIfd && name === 'EXIF') subIfds.push([target, 'INTEROP']);
      }
    }
    const nextPtr = offset + 2 + count * 12;
    const next = inRange(b, nextPtr, 4) ? rd32(b, nextPtr) : 0;
    for (const [off, sub] of subIfds) readIfd(off, sub);
    return next;
  };

  const ifd0 = rd32(b, 4);
  let next = readIfd(ifd0, 'IFD0');
  if (next !== 0) {
    next = readIfd(next, 'IFD1');
    let extra = 0;
    while (next !== 0 && extra < 4) {
      next = readIfd(next, 'IFD2+');
      extra++;
    }
  }

  // Embedded thumbnail (IFD1).
  let thumbnail: TiffParseResult['thumbnail'] = null;
  const firstNum = (ifd: IfdName, tag: number): number | null => {
    const e = entries.find((x) => x.ifd === ifd && x.tag === tag);
    return e && e.value.kind === 'numbers' && e.value.values.length > 0 ? e.value.values[0]! : null;
  };
  const jOff = firstNum('IFD1', TAG.JpegIfOffset);
  const jLen = firstNum('IFD1', TAG.JpegIfByteCount);
  if (jOff !== null && jLen !== null && jLen > 0) {
    if (inRange(b, jOff, jLen)) thumbnail = { offset: jOff, length: jLen, compressed: true };
    else warn('the embedded thumbnail points outside the EXIF data');
  } else {
    const so = entries.find((x) => x.ifd === 'IFD1' && x.tag === TAG.StripOffsets);
    const sc = entries.find((x) => x.ifd === 'IFD1' && x.tag === TAG.StripByteCounts);
    if (so && sc && so.value.kind === 'numbers' && sc.value.kind === 'numbers' && so.value.values.length > 0) {
      const start = Math.min(...so.value.values);
      const total = sc.value.values.reduce((a, c) => a + c, 0);
      if (total > 0 && inRange(b, start, total)) thumbnail = { offset: start, length: total, compressed: false };
    }
  }

  return { littleEndian: le, entries, ifds, thumbnail, warnings };
}

/** Builds the smallest valid EXIF/TIFF block holding only an Orientation tag. */
export function buildOrientationTiff(orientation: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(orientation) || orientation < 1 || orientation > 8) {
    throw new RangeError('orientation must be 1-8');
  }
  return new Uint8Array([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF header, IFD0 at 8
    0x00, 0x01, // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // Orientation SHORT
    0x00, 0x00, 0x00, 0x00, // no next IFD
  ]);
}

export interface ExifSummary {
  byteLength: number;
  littleEndian: boolean;
  orientation: number | null;
  make?: string;
  model?: string;
  software?: string;
  dateTimeOriginal?: string;
  dateTimeDigitized?: string;
  dateTime?: string;
  offsetTime?: string;
  artist?: string;
  copyright?: string;
  ownerName?: string;
  photographer?: string;
  imageEditor?: string;
  bodySerialNumber?: string;
  lensSerialNumber?: string;
  lensMake?: string;
  lensModel?: string;
  imageUniqueId?: string;
  imageTitle?: string;
  imageDescription?: string;
  userComment?: string;
  hostComputer?: string;
  cameraFirmware?: string;
  editingSoftware?: string;
  xpAuthor?: string;
  xpComment?: string;
  xpKeywords?: string;
  xpSubject?: string;
  xpTitle?: string;
  gps: GpsInfo | null;
  /** A GPS directory exists (even if it holds no usable position). */
  gpsPresent: boolean;
  makerNoteLength: number;
  thumbnail: { offset: number; length: number; compressed: boolean } | null;
  /** View of the thumbnail bytes (only for JPEG-compressed thumbnails). */
  thumbnailData?: Uint8Array;
  entryCount: number;
  ifds: IfdName[];
  /** The block holds nothing but an Orientation tag (what `strip` writes). */
  orientationOnly: boolean;
  entries: ExifEntry[];
  warnings: string[];
}

function textOf(entries: ExifEntry[], ifd: IfdName | null, tag: number): string | undefined {
  const e = entries.find((x) => x.tag === tag && (ifd === null || x.ifd === ifd));
  if (!e || e.value.kind !== 'text') return undefined;
  const t = cleanText(e.value.text, 200);
  return t.length > 0 ? t : undefined;
}

function xpTextOf(entries: ExifEntry[], tag: number): string | undefined {
  const e = entries.find((x) => x.ifd === 'IFD0' && x.tag === tag);
  if (!e || e.value.kind !== 'bytes') return undefined;
  const t = cleanText(decodeUtf16(e.value.bytes, true), 200);
  return t.length > 0 ? t : undefined;
}

function userCommentOf(entries: ExifEntry[], le: boolean): string | undefined {
  const e = entries.find((x) => x.tag === TAG.UserComment);
  if (!e || e.value.kind !== 'bytes' || e.value.bytes.length <= 8) return undefined;
  const header = decodeLatin1(e.value.bytes.subarray(0, 8)).replace(/\0+$/, '');
  const body = e.value.bytes.subarray(8);
  let text: string;
  if (header === 'UNICODE') {
    const bomLe = body[0] === 0xff && body[1] === 0xfe;
    const bomBe = body[0] === 0xfe && body[1] === 0xff;
    text = decodeUtf16(bomLe || bomBe ? body.subarray(2) : body, bomBe ? false : bomLe ? true : le);
  } else if (header === 'ASCII' || header === '') {
    text = decodeUtf8(body);
  } else {
    text = decodeLatin1(body);
  }
  const t = cleanText(text.replace(/\0/g, ' '), 200);
  return t.length > 0 ? t : undefined;
}

function ratio(r: [number, number] | undefined): number {
  if (!r || r[1] === 0) return Number.NaN;
  return r[0] / r[1];
}

function dmsToDegrees(v: ExifValue | undefined): number {
  if (!v || v.kind !== 'rationals' || v.values.length === 0) return Number.NaN;
  const d = ratio(v.values[0]);
  const m = v.values.length > 1 ? ratio(v.values[1]) : 0;
  const s = v.values.length > 2 ? ratio(v.values[2]) : 0;
  if (![d, m, s].every(Number.isFinite)) return Number.NaN;
  return d + m / 60 + s / 3600;
}

function gpsEntry(entries: ExifEntry[], tag: number): ExifValue | undefined {
  return entries.find((x) => x.ifd === 'GPS' && x.tag === tag)?.value;
}

function refLetter(v: ExifValue | undefined): string {
  if (!v) return '';
  if (v.kind === 'text') return v.text.trim().toUpperCase().slice(0, 1);
  if (v.kind === 'bytes' && v.bytes.length > 0) return String.fromCharCode(v.bytes[0]!).toUpperCase();
  return '';
}

export interface GpsDecodeResult {
  gps: GpsInfo | null;
  present: boolean;
  /** GPS fields exist but hold no usable position (for example all zeros). */
  empty: boolean;
}

export function decodeGps(entries: ExifEntry[]): GpsDecodeResult {
  const present = entries.some((x) => x.ifd === 'GPS');
  if (!present) return { gps: null, present: false, empty: false };
  let lat = dmsToDegrees(gpsEntry(entries, GPS_TAG.Latitude));
  let lon = dmsToDegrees(gpsEntry(entries, GPS_TAG.Longitude));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat > 90 || lon > 180 || lat < 0 || lon < 0) {
    return { gps: null, present: true, empty: true };
  }
  if (lat === 0 && lon === 0) return { gps: null, present: true, empty: true };
  if (refLetter(gpsEntry(entries, GPS_TAG.LatitudeRef)) === 'S') lat = -lat;
  if (refLetter(gpsEntry(entries, GPS_TAG.LongitudeRef)) === 'W') lon = -lon;
  const gps: GpsInfo = { latitude: lat, longitude: lon, source: 'exif' };
  const altV = gpsEntry(entries, GPS_TAG.Altitude);
  if (altV && altV.kind === 'rationals') {
    let alt = ratio(altV.values[0]);
    const altRef = gpsEntry(entries, GPS_TAG.AltitudeRef);
    if (altRef && altRef.kind === 'bytes' && altRef.bytes[0] === 1) alt = -alt;
    if (Number.isFinite(alt) && Math.abs(alt) < 100000) gps.altitude = alt;
  }
  const t = gpsEntry(entries, GPS_TAG.TimeStamp);
  if (t && t.kind === 'rationals' && t.values.length >= 3) {
    const [h, m, s] = [ratio(t.values[0]), ratio(t.values[1]), ratio(t.values[2])];
    if ([h, m, s].every((x) => Number.isFinite(x) && x >= 0 && x < 61)) {
      gps.time = [h, m, Math.floor(s)].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':');
    }
  }
  const d = gpsEntry(entries, GPS_TAG.DateStamp);
  if (d && d.kind === 'text' && d.text.length > 0) gps.date = cleanText(d.text, 20);
  const dir = gpsEntry(entries, GPS_TAG.ImgDirection);
  if (dir && dir.kind === 'rationals') {
    const v = ratio(dir.values[0]);
    if (Number.isFinite(v) && v >= 0 && v <= 360) gps.direction = v;
  }
  const sp = gpsEntry(entries, GPS_TAG.Speed);
  if (sp && sp.kind === 'rationals') {
    const v = ratio(sp.values[0]);
    const unit = refLetter(gpsEntry(entries, GPS_TAG.SpeedRef));
    const factor = unit === 'M' ? 1.609344 : unit === 'N' ? 1.852 : 1;
    if (Number.isFinite(v) && v >= 0 && v < 100000) gps.speedKmh = v * factor;
  }
  return { gps, present: true, empty: false };
}

/** Parses EXIF/TIFF data and extracts the privacy-relevant fields. Throws ParseError on a bad header. */
export function summarizeExif(tiff: Uint8Array): ExifSummary {
  const parsed = parseTiff(tiff);
  const { entries } = parsed;
  const orientationEntry = entries.find((x) => x.ifd === 'IFD0' && x.tag === TAG.Orientation);
  let orientation: number | null = null;
  if (orientationEntry && orientationEntry.value.kind === 'numbers') {
    const v = orientationEntry.value.values[0];
    if (v !== undefined && v >= 1 && v <= 8) orientation = v;
  }
  const makerNote = entries.find((x) => x.tag === TAG.MakerNote);
  const gpsResult = decodeGps(entries);
  const s: ExifSummary = {
    byteLength: tiff.length,
    littleEndian: parsed.littleEndian,
    orientation,
    gps: gpsResult.gps,
    gpsPresent: gpsResult.present,
    makerNoteLength: makerNote ? makerNote.byteLength : 0,
    thumbnail: parsed.thumbnail,
    entryCount: entries.length,
    ifds: parsed.ifds,
    orientationOnly:
      entries.length === 1 &&
      orientationEntry !== undefined &&
      parsed.ifds.length === 1 &&
      parsed.thumbnail === null,
    entries,
    warnings: parsed.warnings,
  };
  const set = <K extends keyof ExifSummary>(key: K, value: ExifSummary[K] | undefined): void => {
    if (value !== undefined) s[key] = value;
  };
  set('make', textOf(entries, null, TAG.Make));
  set('model', textOf(entries, null, TAG.Model));
  set('software', textOf(entries, null, TAG.Software));
  set('dateTimeOriginal', textOf(entries, null, TAG.DateTimeOriginal));
  set('dateTimeDigitized', textOf(entries, null, TAG.DateTimeDigitized));
  set('dateTime', textOf(entries, 'IFD0', TAG.DateTime));
  set('offsetTime', textOf(entries, null, TAG.OffsetTimeOriginal) ?? textOf(entries, null, TAG.OffsetTime));
  set('artist', textOf(entries, null, TAG.Artist));
  set('copyright', textOf(entries, null, TAG.Copyright));
  set('ownerName', textOf(entries, null, TAG.CameraOwnerName));
  set('photographer', textOf(entries, null, TAG.Photographer));
  set('imageEditor', textOf(entries, null, TAG.ImageEditor));
  set(
    'bodySerialNumber',
    textOf(entries, null, TAG.BodySerialNumber) ?? textOf(entries, null, TAG.DngCameraSerialNumber),
  );
  set('lensSerialNumber', textOf(entries, null, TAG.LensSerialNumber));
  set('lensMake', textOf(entries, null, TAG.LensMake));
  set('lensModel', textOf(entries, null, TAG.LensModel));
  set('imageUniqueId', textOf(entries, null, TAG.ImageUniqueID));
  set('imageTitle', textOf(entries, null, TAG.ImageTitle));
  set('imageDescription', textOf(entries, null, TAG.ImageDescription));
  set('userComment', userCommentOf(entries, parsed.littleEndian));
  set('hostComputer', textOf(entries, null, TAG.HostComputer));
  set('cameraFirmware', textOf(entries, null, TAG.CameraFirmware));
  set(
    'editingSoftware',
    textOf(entries, null, TAG.ImageEditingSoftware) ??
      textOf(entries, null, TAG.RawDevelopingSoftware) ??
      textOf(entries, null, TAG.MetadataEditingSoftware),
  );
  set('xpAuthor', xpTextOf(entries, TAG.XPAuthor));
  set('xpComment', xpTextOf(entries, TAG.XPComment));
  set('xpKeywords', xpTextOf(entries, TAG.XPKeywords));
  set('xpSubject', xpTextOf(entries, TAG.XPSubject));
  set('xpTitle', xpTextOf(entries, TAG.XPTitle));
  if (parsed.thumbnail && parsed.thumbnail.compressed) {
    s.thumbnailData = tiff.subarray(parsed.thumbnail.offset, parsed.thumbnail.offset + parsed.thumbnail.length);
  }
  return s;
}
