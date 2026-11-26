// Draws the app icon (a simple camera on a teal tile) and encodes PNG files,
// so no image files need to be checked in. Pure Node, no dependencies.

import { deflateSync } from 'node:zlib';
import { crc32 } from '../src/lib/crc32.ts';

export const BRAND = { r: 0x0b, g: 0x5d, b: 0x5b };

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" rx="22" fill="#0b5d5b"/>
<rect x="19" y="35" width="62" height="42" rx="8" fill="#ffffff"/>
<rect x="34" y="28" width="18" height="10" rx="3" fill="#ffffff"/>
<circle cx="50" cy="57" r="15" fill="#0b5d5b"/>
<circle cx="50" cy="57" r="10" fill="#ffffff"/>
<circle cx="50" cy="57" r="5.5" fill="#0b5d5b"/>
<circle cx="70" cy="45" r="2.5" fill="#0b5d5b"/>
</svg>
`;

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', new Uint8Array(deflateSync(raw, { level: 9 }))),
    chunk('IEND', new Uint8Array(0)),
  ];
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function inRoundRect(x: number, y: number, x0: number, y0: number, x1: number, y1: number, r: number): boolean {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inCircle(x: number, y: number, cx: number, cy: number, r: number): boolean {
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** Color of the icon at a point in 0..1 coordinates; null = transparent. */
function sample(u: number, v: number, maskable: boolean): [number, number, number] | null {
  const teal: [number, number, number] = [BRAND.r, BRAND.g, BRAND.b];
  const white: [number, number, number] = [255, 255, 255];
  if (!maskable && !inRoundRect(u, v, 0, 0, 1, 1, 0.22)) return null;
  // Maskable icons keep their content inside the central safe zone.
  const k = maskable ? 0.8 : 1;
  const x = (u - 0.5) / k + 0.5;
  const y = (v - 0.5) / k + 0.5;
  let c = teal;
  if (inRoundRect(x, y, 0.19, 0.35, 0.81, 0.77, 0.08) || inRoundRect(x, y, 0.34, 0.28, 0.52, 0.38, 0.03)) c = white;
  if (inCircle(x, y, 0.5, 0.57, 0.15)) c = teal;
  if (inCircle(x, y, 0.5, 0.57, 0.1)) c = white;
  if (inCircle(x, y, 0.5, 0.57, 0.055)) c = teal;
  if (inCircle(x, y, 0.7, 0.45, 0.025)) c = teal;
  return c;
}

export function renderIcon(size: number, maskable: boolean): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const ss = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size, maskable);
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            a += 1;
          }
        }
      }
      const o = (py * size + px) * 4;
      if (a > 0) {
        rgba[o] = Math.round(r / a);
        rgba[o + 1] = Math.round(g / a);
        rgba[o + 2] = Math.round(b / a);
      }
      rgba[o + 3] = Math.round((a / (ss * ss)) * 255);
    }
  }
  return encodePng(size, size, rgba);
}
