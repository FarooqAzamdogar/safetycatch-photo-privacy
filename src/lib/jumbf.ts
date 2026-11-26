// JUMBF (ISO/IEC 19566-5) box parser. C2PA manifest stores are JUMBF
// superboxes; in JPEG they are split across APP11 segments.

import { ParseError, ascii, decodeUtf8, inRange, indexOfZero, toHex, u16be, u32be, u64be } from './bytes.ts';

export interface JumbfBox {
  type: string;
  offset: number;
  end: number;
  payloadOffset: number;
  /** Description box fields, for superboxes ("jumb"). */
  label?: string;
  /** Hex of the 16-byte content type UUID from the description box. */
  typeUuid?: string;
  children?: JumbfBox[];
}

const MAX_BOXES = 10_000;
const MAX_DEPTH = 16;

export const JUMBF_TYPES = {
  // C2PA manifest store and parts (first four bytes spell the type; common suffix).
  manifestStore: '6332706100110010800000aa00389b71',
  manifest: '63326d6100110010800000aa00389b71',
  updateManifest: '6332756d00110010800000aa00389b71',
  assertionStore: '6332617300110010800000aa00389b71',
  claim: '6332636c00110010800000aa00389b71',
  claimSignature: '6332637300110010800000aa00389b71',
  credentialStore: '6332766300110010800000aa00389b71',
  // Content types
  cbor: '63626f7200110010800000aa00389b71',
  json: '6a736f6e00110010800000aa00389b71',
  embeddedFile: '40cb0c32bb8a489da70b2ad6f47f4369',
} as const;

interface Budget {
  count: number;
}

/** Parses the boxes in b[start, end). Throws ParseError on structural problems. */
export function parseJumbfBoxes(b: Uint8Array, start = 0, end = b.length, depth = 0, budget: Budget = { count: 0 }): JumbfBox[] {
  if (depth > MAX_DEPTH) throw new ParseError('JUMBF is nested too deeply', start);
  const out: JumbfBox[] = [];
  let o = start;
  while (o + 8 <= end) {
    if (++budget.count > MAX_BOXES) throw new ParseError('JUMBF has too many boxes', o);
    let size = u32be(b, o);
    const type = ascii(b, o + 4, 4);
    let header = 8;
    if (size === 1) {
      size = u64be(b, o + 8);
      header = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < header || o + size > end) throw new ParseError(`JUMBF box "${printable(type)}" has an invalid size`, o);
    const box: JumbfBox = { type, offset: o, end: o + size, payloadOffset: o + header };
    if (type === 'jumb') {
      // First child must be the description box.
      const dOff = box.payloadOffset;
      if (dOff + 8 > box.end) throw new ParseError('JUMBF superbox has no description', dOff);
      const dSize = u32be(b, dOff);
      const dType = ascii(b, dOff + 4, 4);
      if (dType !== 'jumd' || dSize < 8 + 17 || dOff + dSize > box.end) {
        throw new ParseError('JUMBF superbox description is invalid', dOff);
      }
      const p = dOff + 8;
      box.typeUuid = toHex(b.subarray(p, p + 16), 16);
      const toggles = b[p + 16]!;
      let q = p + 17;
      const dEnd = dOff + dSize;
      if (toggles & 0x02) {
        const z = indexOfZero(b, q, dEnd);
        if (z < 0) throw new ParseError('JUMBF label is not terminated', q);
        box.label = decodeUtf8(b.subarray(q, Math.min(z, q + 512)));
        q = z + 1;
      }
      box.children = parseJumbfBoxes(b, dEnd, box.end, depth + 1, budget);
    }
    out.push(box);
    o += size;
  }
  return out;
}

function printable(s: string): string {
  return s.replace(/[^\x20-\x7e]/g, '?');
}

/** Payload bytes of a (non-superbox) content box. */
export function boxPayload(b: Uint8Array, box: JumbfBox): Uint8Array {
  return b.subarray(box.payloadOffset, box.end);
}

/**
 * Reassembles JUMBF superboxes from JPEG APP11 segment payloads
 * ("JP" + box instance + packet sequence + box data). Returns one buffer per box instance.
 */
export function reassembleApp11(payloads: readonly Uint8Array[]): { boxes: Uint8Array[]; warnings: string[] } {
  const warnings: string[] = [];
  const groups = new Map<number, { seq: number; data: Uint8Array }[]>();
  for (const p of payloads) {
    if (p.length < 8 || p[0] !== 0x4a || p[1] !== 0x50) continue; // "JP"
    const instance = u16be(p, 2);
    const seq = u32be(p, 4);
    const list = groups.get(instance) ?? [];
    list.push({ seq, data: p.subarray(8) });
    groups.set(instance, list);
  }
  const boxes: Uint8Array[] = [];
  for (const [instance, list] of groups) {
    list.sort((a, b) => a.seq - b.seq);
    const parts: Uint8Array[] = [];
    let total = 0;
    let ok = true;
    for (let i = 0; i < list.length; i++) {
      const { data } = list[i]!;
      if (i === 0) {
        parts.push(data);
        total += data.length;
        continue;
      }
      // Continuation packets repeat the box header (LBox + TBox [+ XLBox]).
      if (!inRange(data, 0, 8)) {
        ok = false;
        break;
      }
      const lbox = u32be(data, 0);
      const skip = lbox === 1 ? 16 : 8;
      if (data.length < skip) {
        ok = false;
        break;
      }
      const rest = data.subarray(skip);
      parts.push(rest);
      total += rest.length;
    }
    if (!ok) {
      warnings.push(`JUMBF box ${instance} has a damaged continuation segment`);
      continue;
    }
    const joined = new Uint8Array(total);
    let o = 0;
    for (const part of parts) {
      joined.set(part, o);
      o += part.length;
    }
    boxes.push(joined);
  }
  return { boxes, warnings };
}
