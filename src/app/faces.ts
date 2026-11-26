// On-device face detection with MediaPipe Tasks Vision (Apache-2.0) and the
// BlazeFace short-range model (Apache-2.0), both served from this app's own
// files: nothing is downloaded from a CDN. MediaPipe's built-in usage logging
// is neutralized at build time (see scripts/build.ts) and is also blocked by
// the Content Security Policy and the service worker. The first time, the
// face finder (about 15 MB) is downloaded and stored for offline use.

import type { FaceDetector } from '@mediapipe/tasks-vision';
import { fromTile, mergeDetections, padFace, supportsWasmSimd, tileGrid, tilePlan, type Detection } from '../lib/faces.ts';
import type { Rect } from '../lib/redact.ts';
import { isStored } from './addons.ts';

const FACE_WASM = 'vendor/mediapipe/vision_wasm_internal.wasm';

let loading: Promise<FaceDetector | null> | null = null;

/** True when finding faces will first download the face finder. */
export async function faceFinderNeedsDownload(): Promise<boolean> {
  return loading === null && supportsWasmSimd() && !(await isStored(FACE_WASM));
}

function loadFaceDetector(): Promise<FaceDetector | null> {
  loading ??= (async () => {
    // Without WebAssembly SIMD the face finder cannot run: do not download it.
    if (!supportsWasmSimd()) return null;
    try {
      const { FilesetResolver, FaceDetector: Detector } = await import('@mediapipe/tasks-vision');
      const base = new URL('vendor/mediapipe', document.baseURI).href;
      const fileset = await FilesetResolver.forVisionTasks(base);
      return await Detector.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: new URL('models/blaze_face_short_range.tflite', document.baseURI).href,
          delegate: 'CPU',
        },
        runningMode: 'IMAGE',
        minDetectionConfidence: 0.5,
        minSuppressionThreshold: 0.3,
      });
    } catch (e) {
      console.warn('Face detection is unavailable:', e);
      loading = null; // allow a retry later
      return null;
    }
  })();
  return loading;
}

const WORK_MAX_SIDE = 2048;
const TILE_MAX_SIDE = 640;

/**
 * Finds faces in the (already oriented) image. Returns boxes in image
 * coordinates, padded to cover hair and chin, or null when the detector
 * cannot run on this device.
 */
export async function findFaces(source: CanvasImageSource, width: number, height: number): Promise<Rect[] | null> {
  const detector = await loadFaceDetector();
  if (!detector) return null;
  const workScale = Math.min(1, WORK_MAX_SIDE / Math.max(width, height));
  const ww = Math.max(1, Math.round(width * workScale));
  const wh = Math.max(1, Math.round(height * workScale));
  const work = document.createElement('canvas');
  work.width = ww;
  work.height = wh;
  const wctx = work.getContext('2d');
  if (!wctx) return null;
  wctx.drawImage(source, 0, 0, ww, wh);
  const found: Detection[] = [];
  const tileCanvas = document.createElement('canvas');
  const tctx = tileCanvas.getContext('2d');
  if (!tctx) return null;
  for (const n of tilePlan(ww, wh)) {
    for (const tile of tileGrid(ww, wh, n)) {
      const tScale = Math.min(1, TILE_MAX_SIDE / Math.max(tile.width, tile.height));
      tileCanvas.width = Math.max(1, Math.round(tile.width * tScale));
      tileCanvas.height = Math.max(1, Math.round(tile.height * tScale));
      tctx.drawImage(work, tile.x, tile.y, tile.width, tile.height, 0, 0, tileCanvas.width, tileCanvas.height);
      let result;
      try {
        result = detector.detect(tileCanvas);
      } catch (e) {
        console.warn('Face detection failed on a tile:', e);
        continue;
      }
      for (const d of result.detections) {
        const bb = d.boundingBox;
        if (!bb) continue;
        const det: Detection = { x: bb.originX, y: bb.originY, width: bb.width, height: bb.height, score: d.categories[0]?.score ?? 0 };
        found.push(fromTile(det, tile, tScale));
      }
    }
  }
  return mergeDetections(found).map((d) =>
    padFace({ x: d.x / workScale, y: d.y / workScale, width: d.width / workScale, height: d.height / workScale }, width, height),
  );
}
