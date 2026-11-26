// Geometry for the redaction box editor (pointer and keyboard), kept pure so
// it can be tested without a browser. All coordinates are image pixels.

import { normalizeRect, type Rect } from './redact.ts';

export interface EditorBox extends Rect {
  id: number;
  /** Added by automatic face detection (the user should still check it). */
  auto: boolean;
}

export const MIN_BOX = 8;

export function rectFromPoints(x0: number, y0: number, x1: number, y1: number): Rect {
  return normalizeRect({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
}

/** Keeps a rectangle inside the image, preserving its size where possible. */
export function keepInside(r: Rect, width: number, height: number): Rect {
  const w = Math.min(Math.max(r.width, MIN_BOX), width);
  const h = Math.min(Math.max(r.height, MIN_BOX), height);
  const x = Math.min(Math.max(r.x, 0), width - w);
  const y = Math.min(Math.max(r.y, 0), height - h);
  return { x, y, width: w, height: h };
}

export function moveRect(r: Rect, dx: number, dy: number, width: number, height: number): Rect {
  return keepInside({ x: r.x + dx, y: r.y + dy, width: r.width, height: r.height }, width, height);
}

export function resizeRect(r: Rect, dw: number, dh: number, width: number, height: number): Rect {
  const w = Math.min(Math.max(r.width + dw, MIN_BOX), width - r.x);
  const h = Math.min(Math.max(r.height + dh, MIN_BOX), height - r.y);
  return { x: r.x, y: r.y, width: Math.max(MIN_BOX, w), height: Math.max(MIN_BOX, h) };
}

/** Keyboard step: about 1% of the shorter image side (at least 1 pixel). */
export function keyboardStep(width: number, height: number, large = false): number {
  const base = Math.max(1, Math.round(Math.min(width, height) / 100));
  return large ? base * 10 : base;
}

/** A new box in the middle of the image, a fifth of the shorter side. */
export function centerBox(width: number, height: number): Rect {
  const s = Math.max(MIN_BOX, Math.round(Math.min(width, height) / 5));
  return { x: Math.round((width - s) / 2), y: Math.round((height - s) / 2), width: s, height: s };
}

export type HitMode = 'move' | 'resize';

/**
 * Finds the top-most box under a point. The bottom-right corner (within
 * `handle` pixels) resizes; anywhere else inside moves.
 */
export function hitTest(boxes: readonly Rect[], x: number, y: number, handle: number): { index: number; mode: HitMode } | null {
  for (let i = boxes.length - 1; i >= 0; i--) {
    const b = boxes[i]!;
    const nearCorner = Math.abs(x - (b.x + b.width)) <= handle && Math.abs(y - (b.y + b.height)) <= handle;
    if (nearCorner) return { index: i, mode: 'resize' };
    if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) return { index: i, mode: 'move' };
  }
  return null;
}

export interface KeyAction {
  kind: 'move' | 'resize' | 'delete' | 'none';
  dx: number;
  dy: number;
}

/** Maps a key press to an editor action. */
export function keyToAction(key: string, shift: boolean, step: number): KeyAction {
  const d: Record<string, [number, number]> = {
    ArrowLeft: [-step, 0],
    ArrowRight: [step, 0],
    ArrowUp: [0, -step],
    ArrowDown: [0, step],
  };
  const v = d[key];
  if (v) return { kind: shift ? 'resize' : 'move', dx: v[0], dy: v[1] };
  if (key === 'Delete' || key === 'Backspace') return { kind: 'delete', dx: 0, dy: 0 };
  return { kind: 'none', dx: 0, dy: 0 };
}
