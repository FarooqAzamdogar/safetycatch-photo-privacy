// XMP parser. XMP is RDF/XML; we do not need a full XML parser, only the
// property names and values. This is a small, linear-time, non-validating
// tokenizer that resolves namespace prefixes (XMP allows any prefix), records
// every property as (namespace URI, local name, value) and never backtracks,
// so hostile input cannot make it slow. Input size and counts are capped.

import { cleanText, decodeUtf8 } from './bytes.ts';
import type { GpsInfo } from './types.ts';

export const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  x: 'adobe:ns:meta/',
  exif: 'http://ns.adobe.com/exif/1.0/',
  exifEX: 'http://cipa.jp/exif/1.0/',
  tiff: 'http://ns.adobe.com/tiff/1.0/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  xmpMM: 'http://ns.adobe.com/xap/1.0/mm/',
  stEvt: 'http://ns.adobe.com/xap/1.0/sType/ResourceEvent#',
  xmpRights: 'http://ns.adobe.com/xap/1.0/rights/',
  xmpNote: 'http://ns.adobe.com/xmp/note/',
  xmpGImg: 'http://ns.adobe.com/xap/1.0/g/img/',
  dc: 'http://purl.org/dc/elements/1.1/',
  photoshop: 'http://ns.adobe.com/photoshop/1.0/',
  aux: 'http://ns.adobe.com/exif/1.0/aux/',
  crs: 'http://ns.adobe.com/camera-raw-settings/1.0/',
  lr: 'http://ns.adobe.com/lightroom/1.0/',
  Iptc4xmpCore: 'http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/',
  Iptc4xmpExt: 'http://iptc.org/std/Iptc4xmpExt/2008-02-29/',
  mwgRs: 'http://www.metadataworkinggroup.com/schemas/regions/',
  MPReg: 'http://ns.microsoft.com/photo/1.2/t/Region#',
  MicrosoftPhoto: 'http://ns.microsoft.com/photo/1.0/',
  digiKam: 'http://www.digikam.org/ns/1.0/',
  GCamera: 'http://ns.google.com/photos/1.0/camera/',
  GContainer: 'http://ns.google.com/photos/1.0/container/',
  GDepth: 'http://ns.google.com/photos/1.0/depthmap/',
  GImage: 'http://ns.google.com/photos/1.0/image/',
  GPano: 'http://ns.google.com/photos/1.0/panorama/',
  dcterms: 'http://purl.org/dc/terms/',
  plus: 'http://ns.useplus.org/ldf/xmp/1.0/',
} as const;

export interface XmpProperty {
  ns: string;
  name: string;
  value: string;
  /** Local name of the enclosing property, for struct fields (e.g. "LocationCreated"). */
  parent?: string;
}

export interface XmpData {
  byteLength: number;
  properties: XmpProperty[];
  /** True when the packet was larger than the scan limit and only partly read. */
  truncated: boolean;
  warnings: string[];
}

const MAX_CHARS = 2_000_000;
const MAX_PROPERTIES = 5000;
const MAX_VALUE = 1000;
const MAX_DEPTH = 64;
const MAX_ITEMS_PER_PROPERTY = 200;

interface Frame {
  ns: string;
  local: string;
  prefixes: Map<string, string> | null;
  /** True for rdf:*, x:xmpmeta and other structural elements. */
  structural: boolean;
  text: string;
  items: string[];
  hasChildElements: boolean;
}

function decodeEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const amp = s.indexOf('&', i);
    if (amp < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, amp);
    // Entities are short; only look a few characters ahead so the scan stays linear.
    let semi = -1;
    const stop = Math.min(s.length, amp + 13);
    for (let k = amp + 1; k < stop; k++) {
      if (s.charCodeAt(k) === 59) {
        semi = k;
        break;
      }
    }
    if (semi < 0) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const ent = s.slice(amp + 1, semi);
    let rep: string | null = null;
    if (ent === 'lt') rep = '<';
    else if (ent === 'gt') rep = '>';
    else if (ent === 'amp') rep = '&';
    else if (ent === 'quot') rep = '"';
    else if (ent === 'apos') rep = "'";
    else if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = Number.parseInt(ent.slice(2), 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) rep = String.fromCodePoint(cp);
    } else if (ent.startsWith('#')) {
      const cp = Number.parseInt(ent.slice(1), 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) rep = String.fromCodePoint(cp);
    }
    if (rep === null) {
      out += '&';
      i = amp + 1;
    } else {
      out += rep;
      i = semi + 1;
    }
  }
  return out;
}

function isNameStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58 || c > 127;
}

function isNameChar(c: number): boolean {
  return isNameStart(c) || (c >= 48 && c <= 57) || c === 45 || c === 46;
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/** Parses an XMP packet (UTF-8 bytes). Never throws; problems are reported in `warnings`. */
export function parseXmp(bytes: Uint8Array): XmpData {
  const warnings: string[] = [];
  let truncated = false;
  let raw = bytes;
  if (raw.length > MAX_CHARS) {
    raw = raw.subarray(0, MAX_CHARS);
    truncated = true;
    warnings.push('XMP packet is very large; only the first part was read');
  }
  let text = decodeUtf8(raw);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const props: XmpProperty[] = [];
  const stack: Frame[] = [];

  const lookup = (prefix: string): string => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const m = stack[i]!.prefixes;
      if (m && m.has(prefix)) return m.get(prefix)!;
    }
    if (prefix === 'xml') return 'http://www.w3.org/XML/1998/namespace';
    return '';
  };

  const nearestProperty = (): Frame | undefined => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (!stack[i]!.structural) return stack[i];
    }
    return undefined;
  };

  const addProp = (ns: string, name: string, value: string, parent?: string): void => {
    if (props.length >= MAX_PROPERTIES) {
      truncated = true;
      return;
    }
    const v = cleanText(value, MAX_VALUE);
    const p: XmpProperty = { ns, name, value: v };
    if (parent !== undefined) p.parent = parent;
    props.push(p);
  };

  const n = text.length;
  let i = 0;
  while (i < n) {
    const lt = text.indexOf('<', i);
    const chunkEnd = lt < 0 ? n : lt;
    if (chunkEnd > i && stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.text.length < MAX_VALUE * 2) top.text += text.slice(i, Math.min(chunkEnd, i + MAX_VALUE * 2));
    }
    if (lt < 0) break;
    i = lt;
    // Processing instruction or XML declaration
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      if (end < 0) break;
      if (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        if (top.text.length < MAX_VALUE * 2) top.text += text.slice(i + 9, Math.min(end, i + 9 + MAX_VALUE * 2));
      }
      i = end + 3;
      continue;
    }
    if (text.startsWith('<!', i)) {
      const end = text.indexOf('>', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (text.startsWith('</', i)) {
      const end = text.indexOf('>', i + 2);
      if (end < 0) break;
      i = end + 1;
      const frame = stack.pop();
      if (frame) closeFrame(frame);
      continue;
    }
    // Start tag
    let j = i + 1;
    if (j >= n || !isNameStart(text.charCodeAt(j))) {
      // A stray "<" in text: treat as text.
      if (stack.length > 0) stack[stack.length - 1]!.text += '<';
      i = j;
      continue;
    }
    const nameStart = j;
    while (j < n && isNameChar(text.charCodeAt(j))) j++;
    const qname = text.slice(nameStart, j);
    // Attributes
    const attrs: [string, string][] = [];
    let selfClosing = false;
    let ok = false;
    while (j < n) {
      while (j < n && isSpace(text.charCodeAt(j))) j++;
      if (j >= n) break;
      const c = text.charCodeAt(j);
      if (c === 62) {
        // '>'
        j++;
        ok = true;
        break;
      }
      if (c === 47 && text.charCodeAt(j + 1) === 62) {
        // '/>'
        j += 2;
        selfClosing = true;
        ok = true;
        break;
      }
      if (!isNameStart(c)) {
        j++;
        continue;
      }
      const aStart = j;
      while (j < n && isNameChar(text.charCodeAt(j))) j++;
      const aName = text.slice(aStart, j);
      while (j < n && isSpace(text.charCodeAt(j))) j++;
      if (text.charCodeAt(j) !== 61) continue; // no '=': ignore
      j++;
      while (j < n && isSpace(text.charCodeAt(j))) j++;
      const q = text.charCodeAt(j);
      if (q !== 34 && q !== 39) continue;
      const close = text.indexOf(q === 34 ? '"' : "'", j + 1);
      if (close < 0) {
        j = n;
        break;
      }
      if (attrs.length < 512) attrs.push([aName, decodeEntities(text.slice(j + 1, Math.min(close, j + 1 + 4 * MAX_VALUE)))]);
      j = close + 1;
    }
    if (!ok) {
      truncated = true;
      warnings.push('XMP ends in the middle of a tag');
      break;
    }
    i = j;
    if (stack.length >= MAX_DEPTH) {
      truncated = true;
      warnings.push('XMP is nested too deeply; stopped reading');
      break;
    }
    // Namespace declarations
    let prefixes: Map<string, string> | null = null;
    for (const [a, v] of attrs) {
      if (a.startsWith('xmlns:')) {
        prefixes ??= new Map();
        prefixes.set(a.slice(6), v);
      } else if (a === 'xmlns') {
        prefixes ??= new Map();
        prefixes.set('', v);
      }
    }
    const colon = qname.indexOf(':');
    const prefix = colon >= 0 ? qname.slice(0, colon) : '';
    const local = colon >= 0 ? qname.slice(colon + 1) : qname;
    const frame: Frame = {
      ns: '',
      local,
      prefixes,
      structural: false,
      text: '',
      items: [],
      hasChildElements: false,
    };
    stack.push(frame);
    frame.ns = lookup(prefix);
    frame.structural = frame.ns === NS.rdf || frame.ns === NS.x || local === 'xmpmeta' || local === 'xapmeta';
    if (stack.length > 1) stack[stack.length - 2]!.hasChildElements = true;
    const owner = nearestProperty();
    // Attributes that are properties (rdf:Description shorthand and struct fields).
    for (const [a, v] of attrs) {
      if (a === 'xmlns' || a.startsWith('xmlns:') || a.startsWith('xml:')) continue;
      const c2 = a.indexOf(':');
      if (c2 < 0) continue;
      const ans = lookup(a.slice(0, c2));
      if (ans === NS.rdf || ans === '') continue;
      const parentName = frame.structural ? owner?.local : local;
      addProp(ans, a.slice(c2 + 1), v, parentName);
    }
    if (selfClosing) {
      stack.pop();
      closeFrame(frame);
    }
  }
  if (stack.length > 0 && !truncated) {
    // Unclosed elements: record what we have.
    while (stack.length > 0) closeFrame(stack.pop()!);
  }

  function closeFrame(frame: Frame): void {
    const value = decodeEntities(frame.text).trim();
    if (frame.structural) {
      if (frame.ns === NS.rdf && frame.local === 'li') {
        const owner = nearestProperty();
        if (owner && value.length > 0 && !frame.hasChildElements && owner.items.length < MAX_ITEMS_PER_PROPERTY) {
          owner.items.push(value);
        }
      }
      return;
    }
    const parentFrame = nearestProperty();
    const parentName = parentFrame?.local;
    if (frame.items.length > 0) {
      addProp(frame.ns, frame.local, frame.items.join(', '), parentName);
    } else if (!frame.hasChildElements && value.length > 0) {
      addProp(frame.ns, frame.local, value, parentName);
    }
  }

  return { byteLength: bytes.length, properties: props, truncated, warnings };
}

/** All values of a property (namespace URI + local name). */
export function xmpValues(x: XmpData, ns: string, name: string): string[] {
  const out: string[] = [];
  for (const p of x.properties) if (p.ns === ns && p.name === name && p.value.length > 0) out.push(p.value);
  return out;
}

export function xmpFirst(x: XmpData, ns: string, name: string): string | undefined {
  for (const p of x.properties) if (p.ns === ns && p.name === name && p.value.length > 0) return p.value;
  return undefined;
}

export function xmpHas(x: XmpData, ns: string, name?: string): boolean {
  return x.properties.some((p) => p.ns === ns && (name === undefined || p.name === name));
}

/**
 * Parses an XMP GPS coordinate such as "48,51.502N" or "48,51,30.12N"
 * (degrees, minutes[, seconds], hemisphere letter).
 */
export function parseXmpCoordinate(value: string, isLatitude: boolean): number {
  const v = value.trim();
  if (v.length < 2 || v.length > 40) return Number.NaN;
  const hemi = v.charAt(v.length - 1).toUpperCase();
  const valid = isLatitude ? hemi === 'N' || hemi === 'S' : hemi === 'E' || hemi === 'W';
  if (!valid) return Number.NaN;
  const parts = v.slice(0, -1).split(',');
  if (parts.length < 2 || parts.length > 3) return Number.NaN;
  const nums = parts.map((p) => Number(p.trim()));
  if (!nums.every((x) => Number.isFinite(x) && x >= 0)) return Number.NaN;
  const deg = nums[0]! + nums[1]! / 60 + (nums[2] ?? 0) / 3600;
  const max = isLatitude ? 90 : 180;
  if (deg > max) return Number.NaN;
  return hemi === 'S' || hemi === 'W' ? -deg : deg;
}

/** GPS position from XMP exif:GPSLatitude/GPSLongitude, when present and valid. */
export function xmpGps(x: XmpData): GpsInfo | null {
  const latS = xmpFirst(x, NS.exif, 'GPSLatitude');
  const lonS = xmpFirst(x, NS.exif, 'GPSLongitude');
  if (latS === undefined || lonS === undefined) return null;
  const lat = parseXmpCoordinate(latS, true);
  const lon = parseXmpCoordinate(lonS, false);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  const gps: GpsInfo = { latitude: lat, longitude: lon, source: 'xmp' };
  const altS = xmpFirst(x, NS.exif, 'GPSAltitude');
  if (altS !== undefined) {
    const slash = altS.indexOf('/');
    const alt = slash > 0 ? Number(altS.slice(0, slash)) / Number(altS.slice(slash + 1)) : Number(altS);
    if (Number.isFinite(alt) && Math.abs(alt) < 100000) {
      gps.altitude = xmpFirst(x, NS.exif, 'GPSAltitudeRef') === '1' ? -alt : alt;
    }
  }
  return gps;
}
