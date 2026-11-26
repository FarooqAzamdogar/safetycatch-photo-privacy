// Draws a simple synthetic cartoon face (no real person) as RGBA pixels, for
// the browser smoke test of automatic face detection.

export function drawFace(size = 256, background: [number, number, number] = [150, 185, 215]): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const s = size / 256;
  const set = (x: number, y: number, c: readonly number[], a = 1): void => {
    const o = (y * size + x) * 4;
    rgba[o] = Math.round(rgba[o]! * (1 - a) + c[0]! * a);
    rgba[o + 1] = Math.round(rgba[o + 1]! * (1 - a) + c[1]! * a);
    rgba[o + 2] = Math.round(rgba[o + 2]! * (1 - a) + c[2]! * a);
    rgba[o + 3] = 255;
  };
  const ellipse = (cx: number, cy: number, rx: number, ry: number, color: (dx: number, dy: number) => readonly number[], soft = 1.5): void => {
    for (let y = Math.max(0, Math.floor((cy - ry - 2) * s)); y < Math.min(size, Math.ceil((cy + ry + 2) * s)); y++) {
      for (let x = Math.max(0, Math.floor((cx - rx - 2) * s)); x < Math.min(size, Math.ceil((cx + rx + 2) * s)); x++) {
        const dx = (x / s - cx) / rx;
        const dy = (y / s - cy) / ry;
        const d = Math.sqrt(dx * dx + dy * dy);
        const edge = (1 - d) * Math.min(rx, ry);
        if (edge > -soft) set(x, y, color(dx, dy), Math.min(1, Math.max(0, (edge + soft) / (2 * soft))));
      }
    }
  };
  for (let i = 0; i < size * size; i++) rgba.set([...background, 255], i * 4);
  // hair, face with soft shading, ears
  ellipse(128, 108, 82, 78, () => [70, 45, 30]);
  ellipse(58, 140, 12, 20, () => [214, 160, 125]);
  ellipse(198, 140, 12, 20, () => [214, 160, 125]);
  ellipse(128, 145, 68, 86, (dx, dy) => {
    const shade = 1 - 0.18 * (dx * dx + dy * dy);
    return [232 * shade, 180 * shade, 145 * shade];
  });
  ellipse(128, 70, 70, 26, () => [70, 45, 30]); // fringe
  // eyebrows
  ellipse(100, 112, 16, 4, () => [60, 40, 28]);
  ellipse(156, 112, 16, 4, () => [60, 40, 28]);
  // eyes
  for (const cx of [100, 156]) {
    ellipse(cx, 128, 14, 8, () => [250, 250, 250]);
    ellipse(cx, 128, 7, 7, () => [80, 55, 35]);
    ellipse(cx, 128, 3.5, 3.5, () => [10, 10, 10]);
  }
  // nose
  ellipse(128, 160, 9, 16, (dx) => [205 - 20 * Math.abs(dx), 150 - 15 * Math.abs(dx), 118]);
  ellipse(121, 171, 3, 2, () => [120, 70, 60]);
  ellipse(135, 171, 3, 2, () => [120, 70, 60]);
  // mouth
  ellipse(128, 192, 22, 7, () => [170, 70, 70]);
  ellipse(128, 190, 18, 2.5, () => [110, 40, 40]);
  return rgba;
}
