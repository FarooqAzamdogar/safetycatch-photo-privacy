import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { rmSync } from 'node:fs';
import { UsageError, parseArgs } from '../src/cli/args.ts';
import { safe } from '../src/cli/render.ts';
import { outputPath, run } from '../src/cli/run.ts';
import { summarizeExif } from '../src/lib/exif.ts';
import { classifySegment, parseJpeg } from '../src/lib/jpeg.ts';
import { verify } from '../src/lib/verify.ts';
import { VERSION } from '../src/version.ts';
import { app1Exif, app1Xmp, ascii, buildJpeg, comment } from './helpers/jpeg.ts';
import { buildPng, textChunk } from './helpers/png.ts';
import { richExif } from './helpers/tiff.ts';
import { buildWebp, riffChunk } from './helpers/webp.ts';
import { richXmp } from './helpers/xmp.ts';

const root = mkdtempSync(path.join(tmpdir(), 'safetycatch-photo-cli-'));
after(() => rmSync(root, { recursive: true, force: true }));

function capture(): { io: { out: (s: string) => void; err: (s: string) => void }; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s) => out.push(s), err: (s) => err.push(s) }, out, err };
}

function dirtyJpeg(orientation = 1): Uint8Array {
  return buildJpeg({ meta: [app1Exif(richExif({ orientation, thumbnail: buildJpeg({ width: 8, height: 8 }) })), app1Xmp(richXmp()), comment('hello')] });
}

function makeDir(name: string): string {
  const d = path.join(root, name);
  mkdirSync(d, { recursive: true });
  return d;
}

describe('safetycatch-photo arguments', () => {
  it('parses commands, flags and option values', () => {
    const o = parseArgs(['strip', 'a.jpg', '-o', 'out', '--keep-icc', '--drop-orientation', '--rename', '--force', '-r', '--json', 'b.png']);
    assert.equal(o.command, 'strip');
    assert.deepEqual(o.paths, ['a.jpg', 'b.png']);
    assert.equal(o.outDir, 'out');
    assert.equal(o.keepIcc, true);
    assert.equal(o.keepOrientation, false);
    assert.equal(o.rename && o.force && o.recursive && o.json, true);
    assert.equal(parseArgs(['strip', '--out=x', 'a']).outDir, 'x');
    assert.equal(parseArgs(['inspect', '--', '-weird-name.jpg']).paths[0], '-weird-name.jpg');
    assert.equal(parseArgs([]).command, 'help');
    assert.equal(parseArgs(['--version']).command, 'version');
    assert.equal(parseArgs(['inspect', 'a', '--keep-orientation']).keepOrientation, true);
  });

  it('rejects unknown commands and options, and missing values', () => {
    assert.throws(() => parseArgs(['explode', 'a.jpg']), UsageError);
    assert.throws(() => parseArgs(['strip', '--nope', 'a.jpg']), UsageError);
    assert.throws(() => parseArgs(['strip', 'a.jpg', '-o']), UsageError);
    assert.throws(() => parseArgs(['verify']), UsageError);
  });

  it('chooses output names safely', () => {
    const f = { path: path.join('pics', 'IMG_20261120.JPEG'), relative: path.join('trip', 'IMG_20261120.JPEG') };
    assert.equal(outputPath(f, 'jpeg', { outDir: null, rename: false }, 1), path.join('pics', 'IMG_20261120.clean.JPEG'));
    assert.equal(outputPath(f, 'jpeg', { outDir: 'out', rename: false }, 1), path.join('out', 'trip', 'IMG_20261120.JPEG'));
    assert.equal(outputPath(f, 'jpeg', { outDir: 'out', rename: true }, 7), path.join('out', 'photo-007.jpg'));
    // A PNG saved with a .jpg name gets the right extension.
    assert.equal(outputPath({ path: 'x.jpg', relative: 'x.jpg' }, 'png', { outDir: null, rename: false }, 1), 'x.clean.png');
  });

  it('removes control characters from names before printing', () => {
    assert.equal(safe('evil\u001b[31mname\u0007.jpg'), 'evil?[31mname?.jpg');
  });
});

describe('safetycatch-photo commands', () => {
  it('inspect explains findings in plain language with severity words', async () => {
    const d = makeDir('inspect');
    const file = path.join(d, 'photo.jpg');
    writeFileSync(file, dirtyJpeg());
    const c = capture();
    assert.equal(await run(['inspect', file], c.io), 0);
    const text = c.out.join('\n');
    assert.match(text, /Risk: High/);
    assert.match(text, /\[HIGH\] +Shows where the photo was taken/);
    assert.match(text, /48\.85837, 2\.29448/);
    assert.match(text, /Contains a hidden preview picture/);
    assert.match(text, /safetycatch-photo strip/);
  });

  it('inspect --json is machine-readable and contains no raw bytes', async () => {
    const d = makeDir('inspect-json');
    const file = path.join(d, 'photo.jpg');
    writeFileSync(file, dirtyJpeg());
    const c = capture();
    assert.equal(await run(['inspect', '--json', file], c.io), 0);
    const parsed = JSON.parse(c.out.join('')) as { files: { report: { risk: string; findings: { id: string }[]; embeddedImages: Record<string, unknown>[] } }[] };
    const report = parsed.files[0]!.report;
    assert.equal(report.risk, 'high');
    assert.ok(report.findings.some((f) => f.id === 'gps'));
    assert.ok(report.embeddedImages.every((e) => !('data' in e)));
  });

  it('strip writes a verified clean copy and never touches the original', async () => {
    const d = makeDir('strip');
    const file = path.join(d, 'photo.jpg');
    const original = dirtyJpeg();
    writeFileSync(file, original);
    const c = capture();
    assert.equal(await run(['strip', file], c.io), 0);
    const outFile = path.join(d, 'photo.clean.jpg');
    assert.ok(existsSync(outFile));
    assert.deepEqual(new Uint8Array(readFileSync(file)), original);
    assert.ok(verify(new Uint8Array(readFileSync(outFile))).ok);
    assert.match(c.out.join('\n'), /Checked: no hidden information/);
    // Running again refuses to overwrite unless --force.
    const again = capture();
    assert.equal(await run(['strip', file], again.io), 1);
    assert.match(again.err.join('\n'), /already exists/);
    assert.equal(await run(['strip', '--force', file], capture().io), 0);
  });

  it('strip handles folders recursively, keeps structure, and reports HEIC as unsupported', async () => {
    const d = makeDir('batch');
    mkdirSync(path.join(d, 'sub'), { recursive: true });
    writeFileSync(path.join(d, 'a.jpg'), dirtyJpeg());
    writeFileSync(path.join(d, 'sub', 'b.png'), buildPng({ after: [textChunk('Author', 'Alex')] }));
    writeFileSync(path.join(d, 'sub', 'c.webp'), buildWebp({ flags: 0x08, after: [riffChunk('EXIF', richExif())] }));
    writeFileSync(path.join(d, 'notes.txt'), 'not an image');
    const heic = new Uint8Array([0, 0, 0, 20, ...ascii('ftypheic'), 0, 0, 0, 0, ...ascii('mif1')]);
    writeFileSync(path.join(d, 'sub', 'd.heic'), heic);
    const out = path.join(root, 'batch-out');
    const c = capture();
    assert.equal(await run(['strip', '-r', '-o', out, d], c.io), 1, 'HEIC must make the run fail');
    for (const rel of ['a.jpg', path.join('sub', 'b.png'), path.join('sub', 'c.webp')]) {
      const p = path.join(out, rel);
      assert.ok(existsSync(p), rel);
      assert.ok(verify(new Uint8Array(readFileSync(p))).ok, rel);
    }
    assert.ok(!existsSync(path.join(out, 'notes.txt')));
    assert.match(c.err.join('\n'), /convert/i);
    assert.match(c.out.join('\n'), /3 cleaned, 1 failed/);
  });

  it('strip keeps orientation by default and drops it on request', async () => {
    const d = makeDir('orient');
    const file = path.join(d, 'rotated.jpg');
    writeFileSync(file, dirtyJpeg(6));
    const read = (p: string): number | null => {
      const b = new Uint8Array(readFileSync(p));
      const seg = parseJpeg(b).segments.find((s) => classifySegment(b, s).kind === 'exif');
      return seg ? summarizeExif(b.subarray(seg.dataOffset + 6, seg.end)).orientation : null;
    };
    await run(['strip', '-o', path.join(d, 'kept'), file], capture().io);
    assert.equal(read(path.join(d, 'kept', 'rotated.jpg')), 6);
    const c = capture();
    await run(['strip', '--drop-orientation', '-o', path.join(d, 'dropped'), file], c.io);
    assert.equal(read(path.join(d, 'dropped', 'rotated.jpg')), null);
    assert.match(c.out.join('\n'), /sideways/);
  });

  it('strip --rename hides revealing file names', async () => {
    const d = makeDir('rename');
    writeFileSync(path.join(d, 'IMG_20261120_101112.jpg'), dirtyJpeg());
    await run(['strip', '--rename', '-o', path.join(d, 'out'), path.join(d, 'IMG_20261120_101112.jpg')], capture().io);
    assert.ok(existsSync(path.join(d, 'out', 'photo-001.jpg')));
  });

  it('verify exits 1 when hidden information remains and 0 when clean', async () => {
    const d = makeDir('verify');
    writeFileSync(path.join(d, 'dirty.jpg'), dirtyJpeg());
    const c = capture();
    assert.equal(await run(['verify', path.join(d, 'dirty.jpg')], c.io), 1);
    assert.match(c.out.join('\n'), /FAIL/);
    await run(['strip', path.join(d, 'dirty.jpg')], capture().io);
    const ok = capture();
    assert.equal(await run(['verify', '--json', path.join(d, 'dirty.clean.jpg')], ok.io), 0);
    assert.equal((JSON.parse(ok.out.join('')) as { files: { ok: boolean }[] }).files[0]!.ok, true);
  });

  it('reports missing files and blocks all network access', async () => {
    const c = capture();
    assert.equal(await run(['inspect', path.join(root, 'does-not-exist.jpg')], c.io), 2);
    assert.match(c.err.join('\n'), /Not found/);
    await assert.rejects(() => fetch('https://example.com/'), /does not use the network/);
  });

  it('the real executable runs with correct exit codes', () => {
    const main = path.join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
    const v = spawnSync(process.execPath, [main, '--version'], { encoding: 'utf8' });
    assert.equal(v.status, 0);
    assert.equal(v.stdout.trim(), `safetycatch-photo ${VERSION}`);
    const bad = spawnSync(process.execPath, [main, 'explode'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    const help = spawnSync(process.execPath, [main], { encoding: 'utf8' });
    assert.match(help.stdout, /Network use: none/);
  });

  it('version matches package.json', () => {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
    assert.equal(VERSION, pkg.version);
  });
});
