// Photoshop "image resource blocks" (JPEG APP13 "Photoshop 3.0") and the IPTC
// IIM records stored inside them (resource 0x0404). IPTC often carries the
// photographer's name, contact details, captions and place names.

import { ascii, cleanText, decodeLatin1, decodeUtf8, inRange, u16be, u32be } from './bytes.ts';

export interface PhotoshopResource {
  id: number;
  name: string;
  data: Uint8Array;
}

const RESOURCE_SIGNATURES = new Set(['8BIM', 'MeSa', 'PHUT', 'AgHg', 'DCSR']);
const MAX_RESOURCES = 2000;
const MAX_DATASETS = 5000;

export const PS_RESOURCE = {
  IptcNaa: 0x0404,
  ThumbnailOld: 0x0409,
  Thumbnail: 0x040c,
  IccProfile: 0x040f,
  Exif1: 0x0422,
  Exif3: 0x0423,
  Xmp: 0x0424,
} as const;

/** Parses a sequence of Photoshop image resource blocks. Never throws. */
export function parsePhotoshopResources(b: Uint8Array): { resources: PhotoshopResource[]; warnings: string[] } {
  const resources: PhotoshopResource[] = [];
  const warnings: string[] = [];
  let o = 0;
  while (o + 12 <= b.length && resources.length < MAX_RESOURCES) {
    const sig = ascii(b, o, 4);
    if (!RESOURCE_SIGNATURES.has(sig)) {
      // Trailing zero padding is common; anything else is unexpected.
      if (b.subarray(o).some((x) => x !== 0)) warnings.push('unexpected data in Photoshop resources');
      break;
    }
    const id = u16be(b, o + 4);
    const nameLen = b[o + 6]!;
    let nameField = 1 + nameLen;
    if (nameField % 2 === 1) nameField++;
    const sizeOff = o + 6 + nameField;
    if (!inRange(b, sizeOff, 4)) {
      warnings.push('Photoshop resource header is cut off');
      break;
    }
    const name = inRange(b, o + 7, nameLen) ? decodeLatin1(b.subarray(o + 7, o + 7 + nameLen)) : '';
    const size = u32be(b, sizeOff);
    const dataOff = sizeOff + 4;
    if (!inRange(b, dataOff, size)) {
      warnings.push(`Photoshop resource 0x${id.toString(16)} runs past the end`);
      break;
    }
    resources.push({ id, name, data: b.subarray(dataOff, dataOff + size) });
    o = dataOff + size + (size % 2);
  }
  return { resources, warnings };
}

export interface IptcRecord {
  byteLength: number;
  datasetCount: number;
  byLine: string[];
  byLineTitle?: string;
  objectName?: string;
  headline?: string;
  caption?: string;
  keywords: string[];
  city?: string;
  sublocation?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  copyright?: string;
  contact: string[];
  credit?: string;
  source?: string;
  writer?: string;
  dateCreated?: string;
  timeCreated?: string;
  specialInstructions?: string;
  warnings: string[];
}

function decodeIptcText(v: Uint8Array, utf8: boolean): string {
  if (utf8) return decodeUtf8(v);
  // Undeclared charset: prefer UTF-8 when the bytes are valid UTF-8.
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(v);
  } catch {
    return decodeLatin1(v);
  }
}

/** Parses IPTC IIM datasets (as found in Photoshop resource 0x0404). Never throws. */
export function parseIptc(b: Uint8Array): IptcRecord {
  const rec: IptcRecord = { byteLength: b.length, datasetCount: 0, byLine: [], keywords: [], contact: [], warnings: [] };
  const datasets: { record: number; dataset: number; value: Uint8Array }[] = [];
  let o = 0;
  while (o + 5 <= b.length && datasets.length < MAX_DATASETS) {
    if (b[o] !== 0x1c) {
      if (b.subarray(o).some((x) => x !== 0)) rec.warnings.push('unexpected data in IPTC block');
      break;
    }
    const record = b[o + 1]!;
    const dataset = b[o + 2]!;
    let size = u16be(b, o + 3);
    let dataOff = o + 5;
    if (size & 0x8000) {
      const n = size & 0x7fff;
      if (n === 0 || n > 4 || !inRange(b, dataOff, n)) {
        rec.warnings.push('IPTC extended length is invalid');
        break;
      }
      size = 0;
      for (let k = 0; k < n; k++) size = size * 256 + b[dataOff + k]!;
      dataOff += n;
    }
    if (!inRange(b, dataOff, size)) {
      rec.warnings.push('IPTC dataset runs past the end');
      break;
    }
    datasets.push({ record, dataset, value: b.subarray(dataOff, dataOff + size) });
    o = dataOff + size;
  }
  rec.datasetCount = datasets.length;
  const charset = datasets.find((d) => d.record === 1 && d.dataset === 90);
  const utf8 =
    charset !== undefined && charset.value.length >= 3 && charset.value[0] === 0x1b && charset.value[1] === 0x25 && charset.value[2] === 0x47;
  for (const d of datasets) {
    if (d.record !== 2) continue;
    const text = cleanText(decodeIptcText(d.value, utf8), 300);
    if (text.length === 0) continue;
    switch (d.dataset) {
      case 5:
        rec.objectName = text;
        break;
      case 25:
        if (rec.keywords.length < 100) rec.keywords.push(text);
        break;
      case 40:
        rec.specialInstructions = text;
        break;
      case 55:
        rec.dateCreated = text;
        break;
      case 60:
        rec.timeCreated = text;
        break;
      case 80:
        if (rec.byLine.length < 20) rec.byLine.push(text);
        break;
      case 85:
        rec.byLineTitle = text;
        break;
      case 90:
        rec.city = text;
        break;
      case 92:
        rec.sublocation = text;
        break;
      case 95:
        rec.state = text;
        break;
      case 100:
        rec.countryCode = text;
        break;
      case 101:
        rec.country = text;
        break;
      case 105:
        rec.headline = text;
        break;
      case 110:
        rec.credit = text;
        break;
      case 115:
        rec.source = text;
        break;
      case 116:
        rec.copyright = text;
        break;
      case 118:
        if (rec.contact.length < 20) rec.contact.push(text);
        break;
      case 120:
        rec.caption = text;
        break;
      case 122:
        rec.writer = text;
        break;
      default:
        break;
    }
  }
  return rec;
}
