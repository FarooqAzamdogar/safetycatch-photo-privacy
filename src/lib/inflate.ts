// Bounded decompression using the platform's DecompressionStream (available in
// modern browsers and in Node.js 18+). Output is capped so that a "zip bomb"
// hidden in a PNG text chunk cannot exhaust memory.

import { concatBytes } from './bytes.ts';

export interface InflateResult {
  bytes: Uint8Array;
  /** True when the output was cut off at the size cap. */
  truncated: boolean;
  /** True when the compressed data was invalid; `bytes` holds what was recovered. */
  failed: boolean;
}

/**
 * Decompresses zlib (`deflate`) or raw deflate data, stopping after `maxOutput`
 * bytes. Returns null when the platform has no DecompressionStream.
 */
export async function inflateBounded(
  data: Uint8Array,
  maxOutput: number,
  format: 'deflate' | 'deflate-raw' = 'deflate',
): Promise<InflateResult | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  // Copy so the stream gets a plain ArrayBuffer-backed view.
  writer.write(new Uint8Array(data)).catch(() => undefined);
  writer.close().catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let failed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value as Uint8Array;
      if (total + chunk.length >= maxOutput) {
        chunks.push(chunk.subarray(0, maxOutput - total));
        total = maxOutput;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } catch {
    failed = true;
  }
  return { bytes: concatBytes(chunks), truncated, failed };
}
