// inspect(): reads a photo and explains, in plain language, what it reveals.
// Never throws for bad input: problems become a "damaged" finding and the
// result is never reported as "safe" unless the whole file was read.

import { newCollected } from './collect.ts';
import { buildFindings } from './findings.ts';
import { LOSSLESS_FORMATS, detectFormat } from './format.ts';
import { collectHeif } from './heif.ts';
import { collectJpeg } from './jpeg.ts';
import { collectPng } from './png.ts';
import { maxSeverity, type InspectReport, type Severity } from './types.ts';
import { collectWebp } from './webp.ts';

export async function inspect(bytes: Uint8Array): Promise<InspectReport> {
  const format = detectFormat(bytes);
  const c = newCollected();
  try {
    switch (format) {
      case 'jpeg':
        collectJpeg(bytes, c);
        break;
      case 'png':
        await collectPng(bytes, c);
        break;
      case 'webp':
        collectWebp(bytes, c);
        break;
      case 'heic':
      case 'avif':
        collectHeif(bytes, c);
        break;
      default:
        break;
    }
  } catch (e) {
    // Defensive: parsers should not throw, but if one does, fail safe.
    c.errors.push(e instanceof Error ? e.message : String(e));
  }
  const findings = buildFindings(format, c);
  let risk: Severity = 'safe';
  for (const f of findings) risk = maxSeverity(risk, f.severity);
  const complete = c.errors.length === 0 && format !== 'unknown' && format !== 'gif' && format !== 'tiff';
  if (!complete) risk = maxSeverity(risk, 'medium');
  return {
    format,
    canStripLosslessly: LOSSLESS_FORMATS.includes(format),
    fileSize: bytes.length,
    dimensions: c.dimensions,
    orientation: c.orientation,
    risk,
    complete,
    findings,
    gps: c.gps[0] ?? null,
    embeddedImages: c.embeddedImages,
    contentCredentials: c.c2pa,
    blocks: c.blocks,
    warnings: c.warnings,
    errors: c.errors,
  };
}
