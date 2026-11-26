// Decoding photos and re-encoding them through a canvas.
//
// Browsers apply the EXIF Orientation when they decode an <img> and when they
// draw it onto a canvas, so a re-encoded photo has the rotation "baked in" and
// needs no EXIF at all. Canvas encoders also write no location or camera data.

import { redactImage, type Rect, type RedactStyle } from '../lib/redact.ts';

/** iOS Safari refuses canvases larger than about 16.7 megapixels. */
export const MAX_CANVAS_PIXELS = 16_777_216;

export interface LoadedImage {
  img: HTMLImageElement;
  url: string;
  /** Size after orientation is applied (what the user sees). */
  width: number;
  height: number;
}

export async function loadImage(blob: Blob): Promise<LoadedImage> {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  try {
    await img.decode();
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  return { img, url, width: img.naturalWidth, height: img.naturalHeight };
}

export function fitWithin(width: number, height: number, maxPixels = MAX_CANVAS_PIXELS): { width: number; height: number; scale: number } {
  const pixels = width * height;
  if (pixels <= maxPixels) return { width, height, scale: 1 };
  const scale = Math.sqrt(maxPixels / pixels);
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), scale };
}

function secureRandom(n: number): Uint8Array {
  const out = new Uint8Array(n);
  // getRandomValues is limited to 65536 bytes per call.
  for (let o = 0; o < n; o += 65536) crypto.getRandomValues(out.subarray(o, Math.min(n, o + 65536)));
  return out;
}

export interface EncodedImage {
  blob: Blob;
  width: number;
  height: number;
  downscaled: boolean;
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Draws the photo (rotation applied), covers the boxes irreversibly, and
 * encodes the result. Boxes are in the coordinates of the loaded image.
 */
export async function renderClean(
  loaded: LoadedImage,
  boxes: readonly Rect[],
  style: RedactStyle,
  mime: 'image/jpeg' | 'image/png' | 'image/webp',
): Promise<EncodedImage> {
  const fit = fitWithin(loaded.width, loaded.height);
  const canvas = document.createElement('canvas');
  canvas.width = fit.width;
  canvas.height = fit.height;
  const ctx = canvas.getContext('2d', { alpha: mime !== 'image/jpeg' });
  if (!ctx) throw new Error('canvas is not available');
  if (mime === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, fit.width, fit.height);
  }
  ctx.drawImage(loaded.img, 0, 0, fit.width, fit.height);
  for (const b of boxes) {
    const r = {
      x: Math.floor(b.x * fit.scale),
      y: Math.floor(b.y * fit.scale),
      width: Math.ceil(b.width * fit.scale) + 1,
      height: Math.ceil(b.height * fit.scale) + 1,
    };
    const x = Math.max(0, r.x);
    const y = Math.max(0, r.y);
    const w = Math.min(fit.width - x, r.width);
    const h = Math.min(fit.height - y, r.height);
    if (w <= 0 || h <= 0) continue;
    const data = ctx.getImageData(x, y, w, h);
    redactImage({ data: data.data, width: w, height: h }, [{ x: 0, y: 0, width: w, height: h }], style, secureRandom);
    ctx.putImageData(data, x, y);
  }
  let blob = await toBlob(canvas, mime, 0.92);
  if (!blob || blob.type !== mime) {
    // Some browsers cannot encode WebP: fall back to PNG (lossless).
    blob = await toBlob(canvas, 'image/png', 1);
  }
  if (!blob) throw new Error('could not encode the picture');
  return { blob, width: fit.width, height: fit.height, downscaled: fit.scale < 1 };
}

export async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}
