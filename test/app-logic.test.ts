import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CSP_DIRECTIVES, CSP_HEADER, CSP_META } from '../src/app/csp.ts';
import { addOnCacheFor, addOnCaches, cacheName, classifyRequest, staleCaches } from '../src/app/sw-logic.ts';
import { fromTile, iou, mergeDetections, padFace, supportsWasmSimd, tileGrid, tilePlan } from '../src/lib/faces.ts';
import { appText, cliText, findingText, fmt } from '../src/lib/messages.ts';
import { centerBox, hitTest, keepInside, keyToAction, keyboardStep, moveRect, rectFromPoints, resizeRect, MIN_BOX } from '../src/lib/rects.ts';
import { clampRect, defaultBlockSize, expandRect, fillRegion, pixelateRegion, redactImage, type RgbaImage } from '../src/lib/redact.ts';
import { formatDate } from '../src/lib/text.ts';
import type { FindingId } from '../src/lib/types.ts';

const ROOT = path.join(import.meta.dirname, '..');

function gradient(width: number, height: number): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = (x * 7) % 256;
      data[o + 1] = (y * 11) % 256;
      data[o + 2] = (x * y) % 256;
      data[o + 3] = 200;
    }
  }
  return { data, width, height };
}

const px = (img: RgbaImage, x: number, y: number): number[] => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

describe('irreversible redaction', () => {
  it('solid fill replaces every pixel in the box and nothing outside it', () => {
    const img = gradient(40, 30);
    const before = px(img, 0, 0);
    fillRegion(img, { x: 10, y: 5, width: 12, height: 8 });
    for (let y = 5; y < 13; y++) for (let x = 10; x < 22; x++) assert.deepEqual(px(img, x, y), [0, 0, 0, 255]);
    assert.deepEqual(px(img, 0, 0), before);
    assert.notDeepEqual(px(img, 22, 5), [0, 0, 0, 255]);
  });

  it('pixelation makes each block one flat color (detail is destroyed)', () => {
    const img = gradient(60, 60);
    const r = { x: 0, y: 0, width: 60, height: 60 };
    pixelateRegion(img, r, 12, (n) => new Uint8Array(n).fill(128));
    for (let by = 0; by < 5; by++) {
      for (let bx = 0; bx < 5; bx++) {
        const first = px(img, bx * 12, by * 12);
        for (let y = by * 12; y < by * 12 + 12; y++) for (let x = bx * 12; x < bx * 12 + 12; x++) assert.deepEqual(px(img, x, y), first);
      }
    }
  });

  it('pixelation adds random noise so the averages cannot be recovered exactly', () => {
    const a = gradient(48, 48);
    const b = gradient(48, 48);
    pixelateRegion(a, { x: 0, y: 0, width: 48, height: 48 }, 12, (n) => new Uint8Array(n).fill(0));
    pixelateRegion(b, { x: 0, y: 0, width: 48, height: 48 }, 12, (n) => new Uint8Array(n).fill(255));
    assert.notDeepEqual(px(a, 0, 0), px(b, 0, 0));
    const diff = Math.abs(px(a, 0, 0)[0]! - px(b, 0, 0)[0]!);
    assert.ok(diff >= 90 || px(a, 0, 0)[0] === 0 || px(b, 0, 0)[0] === 255, `noise range too small: ${diff}`);
  });

  it('chooses blocks large enough that a face is at most ~6 blocks wide', () => {
    assert.equal(defaultBlockSize({ x: 0, y: 0, width: 600, height: 300 }), 50);
    assert.equal(defaultBlockSize({ x: 0, y: 0, width: 20, height: 20 }), 12);
    const img = gradient(120, 120);
    let requested = 0;
    redactImage(img, [{ x: 0, y: 0, width: 120, height: 120 }], 'pixelate', (n) => {
      requested += n;
      return new Uint8Array(n);
    });
    assert.equal(requested, 6 * 6 * 3);
  });

  it('clamps and expands rectangles safely', () => {
    assert.deepEqual(clampRect({ x: -5, y: -5, width: 10, height: 10 }, 100, 100), { x: 0, y: 0, width: 5, height: 5 });
    assert.equal(clampRect({ x: 200, y: 0, width: 10, height: 10 }, 100, 100), null);
    assert.equal(clampRect({ x: Number.NaN, y: 0, width: 10, height: 10 }, 100, 100), null);
    assert.deepEqual(clampRect({ x: 10, y: 10, width: -5, height: -5 }, 100, 100), { x: 5, y: 5, width: 5, height: 5 });
    assert.deepEqual(expandRect({ x: 10, y: 10, width: 10, height: 10 }, 0.5, 100, 100), { x: 5, y: 5, width: 20, height: 20 });
  });
});

describe('box editor geometry (pointer and keyboard)', () => {
  it('normalizes drags in any direction and keeps boxes inside the picture', () => {
    assert.deepEqual(rectFromPoints(50, 40, 10, 20), { x: 10, y: 20, width: 40, height: 20 });
    assert.deepEqual(keepInside({ x: 95, y: -3, width: 20, height: 2 }, 100, 80), { x: 80, y: 0, width: 20, height: MIN_BOX });
    assert.deepEqual(moveRect({ x: 10, y: 10, width: 20, height: 20 }, -50, 500, 100, 100), { x: 0, y: 80, width: 20, height: 20 });
    assert.deepEqual(resizeRect({ x: 90, y: 90, width: 5, height: 5 }, 100, -100, 100, 100), { x: 90, y: 90, width: 10, height: MIN_BOX });
  });

  it('hit-tests the resize corner before the body, top-most box first', () => {
    const boxes = [
      { x: 0, y: 0, width: 50, height: 50 },
      { x: 30, y: 30, width: 50, height: 50 },
    ];
    assert.deepEqual(hitTest(boxes, 40, 40, 5), { index: 1, mode: 'move' });
    assert.deepEqual(hitTest(boxes, 79, 81, 5), { index: 1, mode: 'resize' });
    assert.deepEqual(hitTest(boxes, 10, 10, 5), { index: 0, mode: 'move' });
    assert.equal(hitTest(boxes, 95, 5, 5), null);
  });

  it('maps keys to move, resize and delete', () => {
    assert.deepEqual(keyToAction('ArrowLeft', false, 4), { kind: 'move', dx: -4, dy: 0 });
    assert.deepEqual(keyToAction('ArrowDown', true, 4), { kind: 'resize', dx: 0, dy: 4 });
    assert.equal(keyToAction('Delete', false, 4).kind, 'delete');
    assert.equal(keyToAction('Backspace', false, 4).kind, 'delete');
    assert.equal(keyToAction('a', false, 4).kind, 'none');
    assert.equal(keyboardStep(4000, 3000), 30);
    assert.equal(keyboardStep(4000, 3000, true), 300);
    assert.equal(keyboardStep(50, 50), 1);
    assert.deepEqual(centerBox(1000, 500), { x: 450, y: 200, width: 100, height: 100 });
  });
});

describe('face detection helpers', () => {
  it('tiles cover the whole image with overlap', () => {
    for (const n of [1, 2, 3]) {
      const tiles = tileGrid(1000, 700, n);
      assert.equal(tiles.length, n * n);
      for (const [x, y] of [
        [0, 0],
        [999, 699],
        [500, 350],
        [999, 0],
      ] as const) {
        assert.ok(tiles.some((t) => x >= t.x && x < t.x + t.width && y >= t.y && y < t.y + t.height), `n=${n} misses ${x},${y}`);
      }
    }
    assert.deepEqual(tilePlan(300, 300), [1]);
    assert.deepEqual(tilePlan(1200, 900), [1, 2, 3]);
  });

  it('merges overlapping detections into their union and keeps separate faces apart', () => {
    const merged = mergeDetections([
      { x: 10, y: 10, width: 20, height: 20, score: 0.9 },
      { x: 14, y: 12, width: 20, height: 20, score: 0.7 },
      { x: 100, y: 100, width: 20, height: 20, score: 0.8 },
    ]);
    assert.equal(merged.length, 2);
    assert.deepEqual(merged[0], { x: 10, y: 10, width: 24, height: 22, score: 0.9 });
    assert.ok(iou({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 10, height: 10 }) === 1);
  });

  it('pads tight face boxes to cover hair and chin, and maps tiles back', () => {
    const p = padFace({ x: 100, y: 100, width: 40, height: 40 }, 1000, 1000);
    assert.ok(p.x < 100 && p.y < 100 && p.width > 40 && p.height > 40);
    assert.deepEqual(padFace({ x: 0, y: 0, width: 40, height: 40 }, 50, 50).x, 0);
    assert.deepEqual(fromTile({ x: 10, y: 20, width: 30, height: 40, score: 1 }, { x: 100, y: 200, width: 500, height: 500 }, 0.5), {
      x: 120,
      y: 240,
      width: 60,
      height: 80,
      score: 1,
    });
  });
});

describe('service worker policy and CSP', () => {
  it('blocks every request to another origin or with a non-GET method', () => {
    const o = 'https://app.example';
    assert.equal(classifyRequest('https://app.example/app.js', o, 'GET', 'no-cors'), 'cache-first');
    assert.equal(classifyRequest('https://app.example/', o, 'GET', 'navigate'), 'navigate');
    assert.equal(classifyRequest('https://odml.pa.googleapis.example/v1/log', o, 'POST', 'cors'), 'block');
    assert.equal(classifyRequest('https://cdn.example/lib.js', o, 'GET', 'no-cors'), 'block');
    assert.equal(classifyRequest('https://app.example/upload', o, 'POST', 'cors'), 'block');
    assert.equal(classifyRequest('not a url', o, 'GET', 'cors'), 'block');
    assert.deepEqual(staleCaches(['safetycatch-photo-1', 'safetycatch-photo-2', 'other'], [cacheName('2')]), ['safetycatch-photo-1']);
  });

  it('keeps large add-ons in their own caches, stored on first use and kept across app updates', () => {
    const addOns = {
      faces: { version: 'f1', files: ['./vendor/mediapipe/vision_wasm_internal.wasm', './models/blaze_face_short_range.tflite'] },
      c2pa: { version: 'c1', files: ['./vendor/c2pa/c2pa_bg.wasm'] },
    };
    const map = addOnCaches(addOns, 'https://app.example/photo/sw.js');
    assert.equal(addOnCacheFor(map, 'https://app.example/photo/vendor/mediapipe/vision_wasm_internal.wasm?v=2#x'), 'safetycatch-photo-faces-f1');
    assert.equal(addOnCacheFor(map, 'https://app.example/photo/vendor/c2pa/c2pa_bg.wasm'), 'safetycatch-photo-c2pa-c1');
    assert.equal(addOnCacheFor(map, 'https://app.example/photo/app.js'), undefined);
    assert.equal(addOnCacheFor(map, 'https://app.example/vendor/c2pa/c2pa_bg.wasm'), undefined, 'outside the app scope');
    // An app update keeps add-on caches whose files did not change and drops the rest.
    const keep = [cacheName('0.1.0-new'), ...map.values()];
    const keys = ['safetycatch-photo-0.1.0-old', 'safetycatch-photo-0.1.0-new', 'safetycatch-photo-faces-f1', 'safetycatch-photo-faces-f0', 'safetycatch-photo-c2pa-c1', 'other-app'];
    assert.deepEqual(staleCaches(keys, keep), ['safetycatch-photo-0.1.0-old', 'safetycatch-photo-faces-f0']);
  });

  it('checks for WebAssembly SIMD before downloading the face finder', () => {
    assert.equal(supportsWasmSimd(), true, 'Node 22+ has WebAssembly SIMD');
    assert.equal(supportsWasmSimd({ validate: () => false }), false);
    assert.equal(supportsWasmSimd({ validate: () => { throw new Error('no'); } }), false);
  });

  it('the CSP allows no other origins, no inline code and no eval', () => {
    assert.ok(CSP_DIRECTIVES.includes("default-src 'none'"));
    assert.ok(CSP_DIRECTIVES.includes("connect-src 'self'"));
    assert.ok(!CSP_META.includes('unsafe-inline'));
    assert.ok(!/'unsafe-eval'/.test(CSP_META), 'only wasm-unsafe-eval is allowed');
    assert.ok(!/https?:/.test(CSP_HEADER));
    assert.ok(CSP_HEADER.includes("frame-ancestors 'none'"));
    assert.ok(!CSP_META.includes('frame-ancestors'), 'frame-ancestors is ignored in <meta>');
  });
});

describe('message catalog', () => {
  it('has a title and detail for every finding, and fills placeholders', () => {
    const ids: FindingId[] = ['gps', 'gps-empty', 'place-names', 'people', 'datetime', 'camera', 'serial', 'owner', 'software', 'unique-ids', 'thumbnail', 'description', 'comment', 'ai-parameters', 'makernote', 'motion-photo', 'depth-or-original', 'extra-data', 'color-profile', 'content-credentials', 'other-metadata', 'damaged', 'unsupported', 'needs-conversion'];
    for (const id of ids) {
      assert.ok(findingText[id].title.length > 5, id);
      assert.ok(findingText[id].detail.length > 20, id);
    }
    assert.equal(fmt('Hi {name}, {missing}', { name: 'Sam' }), 'Hi Sam, {missing}');
    assert.match(cliText.usage, /Network use: none/);
  });

  it('index.html only uses placeholders that exist in the catalog', () => {
    const html = readFileSync(path.join(ROOT, 'src', 'app', 'index.html'), 'utf8');
    const keys = [...html.matchAll(/\{\{([A-Za-z0-9.]+)\}\}/g)].map((m) => m[1]!);
    assert.ok(keys.length > 10);
    // Every "{{" must belong to a recognized placeholder.
    assert.equal(keys.length, html.split('{{').length - 1);
    assert.ok(keys.includes('appText.aboutLimits1'));
    for (const k of keys) {
      if (k === 'CSP') continue;
      assert.ok(k.startsWith('appText.') && typeof (appText as Record<string, string>)[k.slice(8)] === 'string', k);
    }
    // No hard-coded user-facing text between tags (only placeholders).
    const textNodes = html.replace(/<script[\s\S]*?<\/script>/g, '').match(/>([^<>{}]*[A-Za-z][^<>{}]*)</g) ?? [];
    assert.deepEqual(textNodes.filter((t) => t.trim().length > 2 && !/^>\s*$/.test(t)), []);
  });

  it('formats EXIF and XMP dates the same way', () => {
    assert.equal(formatDate('2026:11:20 10:11:12'), '2026-11-20 10:11:12');
    assert.equal(formatDate('2026-11-20T10:11:12'), '2026-11-20 10:11:12');
    assert.equal(formatDate('2026-11-20T10:11:12.123+01:00'), '2026-11-20 10:11:12 +01:00');
    assert.equal(formatDate('2026:11:20'), '2026-11-20');
    assert.equal(formatDate('sometime'), 'sometime');
  });
});

describe('code hygiene guards', () => {
  const files = (dir: string): string[] =>
    readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.ts'))
      .map((d) => path.join(d.parentPath, d.name));

  it('the shared library is pure: no Node.js APIs (it must run in browsers)', () => {
    for (const f of files('src/lib')) {
      const code = readFileSync(f, 'utf8');
      assert.ok(!/from ['"]node:/.test(code), f);
      assert.ok(!/\brequire\(/.test(code), f);
      assert.ok(!/\bprocess\./.test(code), f);
      assert.ok(!/\bBuffer\b/.test(code), f);
    }
  });

  /** Removes block and line comments (not "://" inside strings). */
  const code = (f: string): string =>
    readFileSync(f, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');

  it('the app never builds HTML from strings, never evals, and contains no remote URLs', () => {
    for (const f of [...files('src/app'), ...files('src/lib')]) {
      const src = code(f);
      for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function', 'eval(']) {
        assert.ok(!src.includes(bad), `${f} uses ${bad}`);
      }
    }
    for (const f of files('src/app')) {
      assert.ok(!/https?:\/\//.test(code(f)), `${f} contains a URL`);
    }
  });
});
