// Helpers around on-device face detection. BlazeFace (short range) only finds
// faces that fill at least ~20% of its input, so bystanders in a wide photo are
// easily missed. We therefore also run it on overlapping tiles (2x2 and 3x3)
// and merge the results. These helpers are pure; the detector itself runs in
// the PWA (src/app/faces.ts).

import { clampRect, type Rect } from './redact.ts';

export interface Detection extends Rect {
  score: number;
}

/**
 * A 31-byte WebAssembly module whose only function returns a SIMD (v128)
 * value. Engines without WebAssembly SIMD reject it. MediaPipe 1.2 ships only
 * SIMD builds of the face finder (Chrome and Edge 91+, Firefox 89+, Safari and
 * iOS 16.4+), so checking first avoids a download that could not run.
 */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

export function supportsWasmSimd(wasm: Pick<typeof WebAssembly, 'validate'> | undefined = globalThis.WebAssembly): boolean {
  try {
    return wasm !== undefined && wasm.validate(SIMD_PROBE);
  } catch {
    return false;
  }
}

/** n × n overlapping tiles covering the image (n = 1 is the whole image). */
export function tileGrid(width: number, height: number, n: number, overlap = 0.25): Rect[] {
  if (n <= 1) return [{ x: 0, y: 0, width, height }];
  const tw = Math.ceil(width / (n - (n - 1) * overlap));
  const th = Math.ceil(height / (n - (n - 1) * overlap));
  const sx = n > 1 ? (width - tw) / (n - 1) : 0;
  const sy = n > 1 ? (height - th) / (n - 1) : 0;
  const tiles: Rect[] = [];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      tiles.push({ x: Math.round(i * sx), y: Math.round(j * sy), width: Math.min(tw, width), height: Math.min(th, height) });
    }
  }
  return tiles;
}

/** Which tile grids to run for an image of this size (tiles below ~200 px add little). */
export function tilePlan(width: number, height: number): number[] {
  const plan = [1];
  const short = Math.min(width, height);
  if (short / 2 >= 200) plan.push(2);
  if (short / 3 >= 200) plan.push(3);
  return plan;
}

function area(r: Rect): number {
  return Math.max(0, r.width) * Math.max(0, r.height);
}

function intersection(a: Rect, b: Rect): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) : 0;
}

export function iou(a: Rect, b: Rect): number {
  const i = intersection(a, b);
  const u = area(a) + area(b) - i;
  return u > 0 ? i / u : 0;
}

/**
 * Merges overlapping detections from several tiles. For redaction it is safer
 * to cover too much than too little, so overlapping boxes are merged into
 * their union rather than discarded.
 */
export function mergeDetections(dets: readonly Detection[], iouThreshold = 0.3): Detection[] {
  const sorted = [...dets].filter((d) => area(d) > 0).sort((a, b) => b.score - a.score);
  const kept: Detection[] = [];
  for (const d of sorted) {
    const hit = kept.find((k) => {
      const inter = intersection(k, d);
      const smaller = Math.min(area(k), area(d));
      return iou(k, d) > iouThreshold || (smaller > 0 && inter / smaller > 0.6);
    });
    if (hit) {
      const x0 = Math.min(hit.x, d.x);
      const y0 = Math.min(hit.y, d.y);
      const x1 = Math.max(hit.x + hit.width, d.x + d.width);
      const y1 = Math.max(hit.y + hit.height, d.y + d.height);
      hit.x = x0;
      hit.y = y0;
      hit.width = x1 - x0;
      hit.height = y1 - y0;
      hit.score = Math.max(hit.score, d.score);
    } else {
      kept.push({ ...d });
    }
  }
  return kept;
}

/**
 * BlazeFace boxes are tight around eyes, nose and mouth. Grow them so the
 * redaction also covers the forehead, hair line, ears and chin.
 */
export function padFace(d: Rect, width: number, height: number, side = 0.25, top = 0.45, bottom = 0.2): Rect {
  const r = { x: d.x - d.width * side, y: d.y - d.height * top, width: d.width * (1 + 2 * side), height: d.height * (1 + top + bottom) };
  return clampRect(r, width, height) ?? d;
}

/** Maps a detection made on a (possibly scaled) tile back to image coordinates. */
export function fromTile(d: Detection, tile: Rect, scale: number): Detection {
  return { x: tile.x + d.x / scale, y: tile.y + d.y / scale, width: d.width / scale, height: d.height / scale, score: d.score };
}
