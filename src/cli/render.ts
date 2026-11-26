// Text and JSON rendering for the CLI. Severity is always shown as a word in
// brackets (never only as a color).

import type { C2paValidation } from '../lib/c2pa-validation.ts';
import { signerDisplayName } from '../lib/c2pa.ts';
import { CLI_NAME, c2paText, cliText, fmt, kindShortLabels, nothingFoundNote, riskSummaries, severityLabels, verifyText } from '../lib/messages.ts';
import { formatBytes } from '../lib/text.ts';
import type { InspectReport, StripResult, VerifyResult } from '../lib/types.ts';

const WIDTH = 78;

function wrap(text: string, indent: string, width = WIDTH): string[] {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    if (line.length > 0 && indent.length + line.length + 1 + w.length > width) {
      lines.push(indent + line);
      line = w;
    } else {
      line = line.length > 0 ? `${line} ${w}` : w;
    }
  }
  if (line.length > 0) lines.push(indent + line);
  return lines;
}

/** Removes control characters from file names and values before printing them. */
export function safe(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    out += c < 0x20 || c === 0x7f || (c >= 0x80 && c < 0xa0) ? '?' : ch;
  }
  return out;
}

export function renderInspect(filePath: string, r: InspectReport, validation: C2paValidation | null): string {
  const out: string[] = [];
  out.push(fmt(cliText.fileHeader, { path: safe(filePath), format: r.format.toUpperCase(), size: formatBytes(r.fileSize) }));
  out.push(`  ${fmt(cliText.riskLine, { label: severityLabels[r.risk], summary: riskSummaries[r.risk] })}`);
  if (r.findings.length === 0) {
    out.push(...wrap(nothingFoundNote, '  '));
  }
  for (const f of r.findings) {
    const tag = `[${severityLabels[f.severity].toUpperCase()}]`;
    out.push(`  ${tag.padEnd(11)}${f.title}`);
    for (const v of f.values) out.push(`             ${safe(v.label)}: ${safe(v.value)}`);
    out.push(...wrap(f.detail, '             '));
  }
  if (r.contentCredentials) {
    out.push(`  ${cliText.credentialsHeader}`);
    const signer = signerDisplayName(r.contentCredentials);
    out.push(...wrap(signer ? fmt(c2paText.signedBy, { signer: safe(signer) }) : c2paText.signedByUnknown, '    '));
    if (r.contentCredentials.aiGenerated) out.push(...wrap(c2paText.aiNote, '    '));
    if (r.contentCredentials.cameraCapture) out.push(...wrap(c2paText.captureNote, '    '));
    const lines = validation ? validation.messages : [c2paText.notChecked, c2paText.proves, c2paText.doesNotProve];
    for (const m of lines) out.push(...wrap(m, '    '));
  }
  if (r.findings.some((f) => f.removable)) out.push(`  ${fmt(cliText.previewsHint, { cli: CLI_NAME })}`);
  if (r.format === 'heic' || r.format === 'avif') out.push(`  ${cliText.conversionHint}`);
  return out.join('\n');
}

export function renderStrip(output: string, r: StripResult, v: VerifyResult): string {
  const out: string[] = [fmt(cliText.saved, { path: safe(output) })];
  if (r.removed.length === 0) out.push(`  ${cliText.nothingRemoved}`);
  else {
    const items = r.removed
      .map((x) => {
        const name = kindShortLabels[x.kind] ?? x.kind;
        return x.kind === 'trailing' ? `${name} (${formatBytes(x.bytes)})` : `${name} in ${x.container} (${formatBytes(x.bytes)})`;
      })
      .join(', ');
    out.push(...wrap(fmt(cliText.removedList, { items }), '  '));
  }
  for (const n of r.notes) out.push(...wrap(n, '  '));
  out.push(...wrap(v.ok ? verifyText.ok : verifyText.failed, '  '));
  for (const p of v.problems) out.push(...wrap(p.message, '    '));
  return out.join('\n');
}

export function renderVerify(filePath: string, v: VerifyResult): string {
  const out = [fmt(v.ok ? cliText.verifyPassed : cliText.verifyFailed, { path: safe(filePath) })];
  for (const p of v.problems) out.push(...wrap(p.message, '      '));
  for (const n of v.notes) out.push(...wrap(n, '      '));
  return out.join('\n');
}

/** JSON.stringify replacer: drops raw bytes and converts big integers. */
export function jsonReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Uint8Array) return undefined;
  if (typeof value === 'bigint') return value.toString();
  return value;
}
