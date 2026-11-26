// The safetycatch-photo command-line tool. `run` returns an exit code so it can be
// tested in-process:
//   0 = success, 1 = some files failed (unreadable, not cleaned, not clean), 2 = usage error.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ParseError } from '../lib/bytes.ts';
import { validateWithWasm, type C2paValidation } from '../lib/c2pa-validation.ts';
import { EXTENSIONS, MIME_TYPES } from '../lib/format.ts';
import { inspect } from '../lib/inspect.ts';
import { CLI_NAME, c2paText, cliText, fmt, stripText } from '../lib/messages.ts';
import { UnsupportedFormatError, strip } from '../lib/strip.ts';
import type { ImageFormat, InspectReport, StripResult, VerifyResult } from '../lib/types.ts';
import { verify } from '../lib/verify.ts';
import { VERSION } from '../version.ts';
import { UsageError, parseArgs, type CliOptions } from './args.ts';
import { loadC2paWasm } from './c2pa-node.ts';
import { expandPaths, type InputFile } from './files.ts';
import { jsonReplacer, renderInspect, renderStrip, renderVerify, safe } from './render.ts';

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

/** safetycatch-photo never uses the network. Make sure no dependency can either. */
function disableNetwork(): void {
  const blocked = (): Promise<never> => Promise.reject(new TypeError(`${CLI_NAME} does not use the network`));
  Object.defineProperty(globalThis, 'fetch', { value: blocked, configurable: true, writable: true });
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function readBytes(file: string): Promise<Uint8Array> {
  const buf = await readFile(file);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

const FORMAT_EXTENSIONS: Readonly<Partial<Record<ImageFormat, readonly string[]>>> = {
  jpeg: ['.jpg', '.jpeg', '.jpe', '.jfif'],
  png: ['.png'],
  webp: ['.webp'],
};

export function outputPath(f: InputFile, format: ImageFormat, opts: Pick<CliOptions, 'outDir' | 'rename'>, index: number): string {
  const ext = path.extname(f.path);
  const goodExt = ext && FORMAT_EXTENSIONS[format]?.includes(ext.toLowerCase()) ? ext : `.${EXTENSIONS[format]}`;
  if (opts.rename) {
    const name = `photo-${String(index).padStart(3, '0')}.${EXTENSIONS[format]}`;
    return path.join(opts.outDir ?? path.dirname(f.path), name);
  }
  if (opts.outDir) {
    const rel = f.relative.slice(0, f.relative.length - path.extname(f.relative).length);
    return path.join(opts.outDir, rel + goodExt);
  }
  return `${f.path.slice(0, f.path.length - ext.length)}.clean${goodExt}`;
}

async function inspectFiles(files: InputFile[], opts: CliOptions, io: Io, failedSoFar: number): Promise<number> {
  let failed = failedSoFar;
  const results: { path: string; report?: InspectReport; contentCredentialsCheck?: C2paValidation | null; error?: string }[] = [];
  for (const f of files) {
    let bytes: Uint8Array;
    try {
      bytes = await readBytes(f.path);
    } catch (e) {
      failed++;
      io.err(fmt(cliText.readFailed, { path: safe(f.path), reason: errorMessage(e) }));
      results.push({ path: f.path, error: errorMessage(e) });
      continue;
    }
    const report = await inspect(bytes);
    let validation: C2paValidation | null = null;
    if (opts.c2paCheck && report.contentCredentials) {
      const mod = await loadC2paWasm();
      validation = mod
        ? await validateWithWasm(mod, MIME_TYPES[report.format], bytes)
        : { state: 'error', messages: [c2paText.couldNotCheck, c2paText.proves, c2paText.doesNotProve], trustChecked: false, codes: [] };
    }
    if (opts.json) results.push({ path: f.path, report, contentCredentialsCheck: validation });
    else io.out(`${renderInspect(f.path, report, validation)}\n`);
  }
  if (opts.json) {
    io.out(JSON.stringify({ tool: CLI_NAME, version: VERSION, command: 'inspect', files: results }, jsonReplacer, 2));
  } else {
    io.out(fmt(cliText.summaryInspect, { count: files.length }));
  }
  return failed > 0 ? 1 : 0;
}

async function stripFiles(files: InputFile[], opts: CliOptions, io: Io, failedSoFar: number): Promise<number> {
  let failed = failedSoFar;
  let ok = 0;
  let index = 0;
  const results: { path: string; output?: string; removed?: StripResult['removed']; notes?: string[]; verify?: VerifyResult; error?: string }[] = [];
  const fail = (f: InputFile, message: string): void => {
    failed++;
    io.err(message);
    results.push({ path: f.path, error: message });
  };
  for (const f of files) {
    let bytes: Uint8Array;
    try {
      bytes = await readBytes(f.path);
    } catch (e) {
      fail(f, fmt(cliText.readFailed, { path: safe(f.path), reason: errorMessage(e) }));
      continue;
    }
    let result: StripResult;
    try {
      result = strip(bytes, { keepIcc: opts.keepIcc, keepOrientation: opts.keepOrientation });
    } catch (e) {
      const reason =
        e instanceof UnsupportedFormatError ? e.message : e instanceof ParseError ? fmt(stripText.damaged, { reason: e.message }) : errorMessage(e);
      fail(f, `${safe(f.path)}: ${reason}`);
      continue;
    }
    index++;
    const out = outputPath(f, result.format, opts, index);
    if (path.resolve(out) === path.resolve(f.path)) {
      fail(f, fmt(cliText.sameAsInput, { path: safe(f.path) }));
      continue;
    }
    try {
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, result.bytes, { flag: opts.force ? 'w' : 'wx' });
    } catch (e) {
      const code = (e as { code?: string }).code;
      fail(f, code === 'EEXIST' ? fmt(cliText.exists, { path: safe(out) }) : fmt(cliText.writeFailed, { path: safe(out), reason: errorMessage(e) }));
      continue;
    }
    // Re-read the written file and prove the hidden information is gone.
    const v = verify(await readBytes(out), { allowIcc: opts.keepIcc });
    if (v.ok) ok++;
    else failed++;
    if (opts.json) results.push({ path: f.path, output: out, removed: result.removed, notes: result.notes, verify: v });
    else io.out(`${renderStrip(out, result, v)}\n`);
  }
  if (opts.json) io.out(JSON.stringify({ tool: CLI_NAME, version: VERSION, command: 'strip', files: results }, jsonReplacer, 2));
  else io.out(fmt(cliText.summaryStrip, { ok, failed }));
  return failed > 0 ? 1 : 0;
}

async function verifyFiles(files: InputFile[], opts: CliOptions, io: Io, failedSoFar: number): Promise<number> {
  let failed = failedSoFar;
  let ok = 0;
  const results: { path: string; ok: boolean; result?: VerifyResult; error?: string }[] = [];
  for (const f of files) {
    let bytes: Uint8Array;
    try {
      bytes = await readBytes(f.path);
    } catch (e) {
      failed++;
      io.err(fmt(cliText.readFailed, { path: safe(f.path), reason: errorMessage(e) }));
      results.push({ path: f.path, ok: false, error: errorMessage(e) });
      continue;
    }
    const v = verify(bytes, { allowIcc: opts.allowIcc });
    if (v.ok) ok++;
    else failed++;
    if (opts.json) results.push({ path: f.path, ok: v.ok, result: v });
    else io.out(renderVerify(f.path, v));
  }
  if (opts.json) io.out(JSON.stringify({ tool: CLI_NAME, version: VERSION, command: 'verify', files: results }, jsonReplacer, 2));
  else io.out(fmt(cliText.summaryVerify, { ok, failed }));
  return failed > 0 ? 1 : 0;
}

export async function run(argv: readonly string[], io: Io): Promise<number> {
  disableNetwork();
  let opts: CliOptions;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(e.message);
      return 2;
    }
    throw e;
  }
  if (opts.command === 'help') {
    io.out(cliText.usage);
    return 0;
  }
  if (opts.command === 'version') {
    io.out(`${CLI_NAME} ${VERSION}`);
    return 0;
  }
  const { files: found, missing } = await expandPaths(opts.paths, opts.recursive);
  for (const m of missing) io.err(fmt(cliText.notFound, { path: safe(m) }));
  // Do not re-clean our own output when cleaning whole folders.
  const files = opts.command === 'strip' ? found.filter((f) => !/\.clean\.[a-z]+$/i.test(f.path) || opts.paths.includes(f.path)) : found;
  if (files.length === 0) {
    io.err(cliText.noFiles);
    return 2;
  }
  switch (opts.command) {
    case 'inspect':
      return inspectFiles(files, opts, io, missing.length);
    case 'strip':
      return stripFiles(files, opts, io, missing.length);
    default:
      return verifyFiles(files, opts, io, missing.length);
  }
}
