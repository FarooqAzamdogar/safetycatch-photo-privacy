// Irreversible redaction on raw RGBA pixels (used by the PWA on canvas data,
// and testable in Node). Two styles:
//   - "fill": solid color. Nothing of the original survives. Safest.
//   - "pixelate": very large blocks (at most ~6 across the shorter side), each
//     set to its average color plus strong random noise from a secure random
//     source. Fine detail is destroyed and the noise cannot be subtracted.
// A light Gaussian blur is deliberately NOT offered: blurred text and faces
// can sometimes be recovered or recognized.

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type RedactStyle = 'fill' | 'pixelate';

export interface RgbaImage {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

export type RandomBytes = (n: number) => Uint8Array;

/** Makes width/height positive. */
export function normalizeRect(r: Rect): Rect {
  const x = r.width < 0 ? r.x + r.width : r.x;
  const y = r.height < 0 ? r.y + r.height : r.y;
  return { x, y, width: Math.abs(r.width), height: Math.abs(r.height) };
}

/** Intersects with the image and rounds outward to whole pixels. Null when empty. */
export function clampRect(r: Rect, width: number, height: number): Rect | null {
  const n = normalizeRect(r);
  if (![n.x, n.y, n.width, n.height].every(Number.isFinite)) return null;
  const x0 = Math.max(0, Math.floor(n.x));
  const y0 = Math.max(0, Math.floor(n.y));
  const x1 = Math.min(width, Math.ceil(n.x + n.width));
  const y1 = Math.min(height, Math.ceil(n.y + n.height));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Grows a rectangle by `fraction` of its size on every side (then clamps). */
export function expandRect(r: Rect, fraction: number, width: number, height: number): Rect {
  const n = normalizeRect(r);
  const dx = n.width * fraction;
  const dy = n.height * fraction;
  return clampRect({ x: n.x - dx, y: n.y - dy, width: n.width + 2 * dx, height: n.height + 2 * dy }, width, height) ?? n;
}

export function fillRegion(img: RgbaImage, r: Rect, rgb: readonly [number, number, number] = [0, 0, 0]): void {
  const c = clampRect(r, img.width, img.height);
  if (!c) return;
  const d = img.data;
  for (let y = c.y; y < c.y + c.height; y++) {
    let p = (y * img.width + c.x) * 4;
    for (let x = 0; x < c.width; x++, p += 4) {
      d[p] = rgb[0];
      d[p + 1] = rgb[1];
      d[p + 2] = rgb[2];
      d[p + 3] = 255;
    }
  }
}

/** Block size so the shorter side of the region is covered by at most ~6 blocks. */
export function defaultBlockSize(r: Rect): number {
  return Math.max(12, Math.ceil(Math.min(Math.abs(r.width), Math.abs(r.height)) / 6));
}

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/**
 * Replaces each block with its average color shifted by random noise of up to
 * ±`noise` per channel. `random` must be a secure source (crypto.getRandomValues).
 */
export function pixelateRegion(img: RgbaImage, r: Rect, blockSize: number, random: RandomBytes, noise = 48): void {
  const c = clampRect(r, img.width, img.height);
  if (!c) return;
  const bs = Math.max(2, Math.floor(blockSize));
  const d = img.data;
  const cols = Math.ceil(c.width / bs);
  const rows = Math.ceil(c.height / bs);
  const rnd = random(cols * rows * 3);
  let k = 0;
  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < cols; bx++) {
      const x0 = c.x + bx * bs;
      const y0 = c.y + by * bs;
      const x1 = Math.min(x0 + bs, c.x + c.width);
      const y1 = Math.min(y0 + bs, c.y + c.height);
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * img.width + x0) * 4;
        for (let x = x0; x < x1; x++, p += 4) {
          sr += d[p]!;
          sg += d[p + 1]!;
          sb += d[p + 2]!;
          n++;
        }
      }
      const jitter = (byte: number): number => ((byte - 127.5) / 127.5) * noise;
      const vr = clamp255(sr / n + jitter(rnd[k++] ?? 0));
      const vg = clamp255(sg / n + jitter(rnd[k++] ?? 0));
      const vb = clamp255(sb / n + jitter(rnd[k++] ?? 0));
      for (let y = y0; y < y1; y++) {
        let p = (y * img.width + x0) * 4;
        for (let x = x0; x < x1; x++, p += 4) {
          d[p] = vr;
          d[p + 1] = vg;
          d[p + 2] = vb;
          d[p + 3] = 255;
        }
      }
    }
  }
}

/** Applies every rectangle with the chosen style. */
export function redactImage(img: RgbaImage, rects: readonly Rect[], style: RedactStyle, random: RandomBytes): void {
  for (const r of rects) {
    if (style === 'fill') fillRegion(img, r);
    else pixelateRegion(img, r, defaultBlockSize(r), random);
  }
}
