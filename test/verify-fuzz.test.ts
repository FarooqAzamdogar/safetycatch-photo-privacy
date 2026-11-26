import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ParseError } from '../src/lib/bytes.ts';
import { inspect } from '../src/lib/inspect.ts';
import { UnsupportedFormatError, strip } from '../src/lib/strip.ts';
import { verify } from '../src/lib/verify.ts';
import { c2paStore } from './helpers/c2pa.ts';
import { app11Jumbf, app13Photoshop, app1Exif, app1Xmp, app2Icc, ascii, buildJpeg, comment, concat, iccProfile, iptcDatasets, segment } from './helpers/jpeg.ts';
import { buildPng, chunk, iccpChunk, itxtChunk, textChunk, ztxtChunk } from './helpers/png.ts';
import { buildTiff, richExif } from './helpers/tiff.ts';
import { buildWebp, riffChunk } from './helpers/webp.ts';
import { richXmp } from './helpers/xmp.ts';
import { VP8X_FLAGS } from '../src/lib/webp.ts';
import { buildOrientationTiff } from '../src/lib/exif.ts';

function fixtures(): Record<string, Uint8Array> {
  return {
    jpeg: buildJpeg({
      meta: [
        app1Exif(richExif({ orientation: 6, thumbnail: buildJpeg({ width: 8, height: 8 }) })),
        app1Xmp(richXmp()),
        ...app2Icc(iccProfile(), 200),
        app13Photoshop([{ id: 0x0404, data: iptcDatasets([{ dataset: 80, value: 'Name' }]) }]),
        ...app11Jumbf(c2paStore({ thumbnail: new Uint8Array(300).fill(1) }), 400),
        comment('hello'),
      ],
      trailing: ascii('trailing data'),
    }),
    png: buildPng({
      before: [iccpChunk('p', iccProfile()), chunk('eXIf', richExif()), chunk('caBX', c2paStore())],
      after: [textChunk('Author', 'x'), ztxtChunk('Comment', 'y'), itxtChunk('XML:com.adobe.xmp', richXmp(), true)],
    }),
    webp: buildWebp({
      flags: VP8X_FLAGS.exif | VP8X_FLAGS.xmp | VP8X_FLAGS.icc,
      before: [riffChunk('ICCP', iccProfile())],
      after: [riffChunk('EXIF', richExif()), riffChunk('XMP ', new TextEncoder().encode(richXmp())), riffChunk('C2PA', c2paStore())],
    }),
  };
}

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** strip() may refuse (ParseError / UnsupportedFormatError) but must never fail any other way. */
function stripSafely(b: Uint8Array): Uint8Array | null {
  try {
    return strip(b).bytes;
  } catch (e) {
    assert.ok(e instanceof ParseError || e instanceof UnsupportedFormatError, `unexpected ${String(e)}`);
    return null;
  }
}

describe('verify', () => {
  it('passes cleaned files for every format', () => {
    for (const [name, b] of Object.entries(fixtures())) {
      const v = verify(strip(b).bytes);
      assert.ok(v.ok, `${name}: ${v.problems.map((p) => p.message).join('; ')}`);
    }
  });

  it('fails the original files and names what is left', () => {
    for (const [name, b] of Object.entries(fixtures())) {
      const v = verify(b);
      assert.equal(v.ok, false, name);
      assert.ok(v.problems.length >= 3, name);
      assert.ok(v.problems.every((p) => p.message.length > 0));
    }
  });

  it('accepts an orientation-only EXIF block but nothing more', () => {
    assert.ok(verify(buildJpeg({ meta: [app1Exif(buildOrientationTiff(6))] })).ok);
    const twoTags = buildTiff({ ifd0: [{ tag: 0x0112, type: 3, value: [6] }, { tag: 0x010f, type: 2, value: 'X' }] });
    const v = verify(buildJpeg({ meta: [app1Exif(twoTags)] }));
    assert.equal(v.ok, false);
    assert.equal(v.problems[0]!.kind, 'exif');
  });

  it('fails on extra data after the picture, damaged files and unsupported formats', () => {
    assert.equal(verify(buildJpeg({ trailing: new Uint8Array([1]) })).problems[0]!.kind, 'trailing');
    assert.equal(verify(buildPng({ trailing: new Uint8Array([1]) })).ok, false);
    assert.equal(verify(buildWebp({ trailing: new Uint8Array([1, 2]) })).ok, false);
    assert.equal(verify(buildJpeg().subarray(0, 25)).ok, false);
    assert.equal(verify(buildPng({ noIend: true })).ok, false);
    assert.equal(verify(ascii('GIF89a....')).problems[0]!.kind, 'unsupported');
    assert.equal(verify(new Uint8Array(0)).ok, false);
  });

  it('flags application data it does not recognize (allow-list, not block-list)', () => {
    const v = verify(buildJpeg({ meta: [segment(0xe9, ascii('BrandNewFormat\0data'))] }));
    assert.equal(v.ok, false);
    assert.equal(v.problems[0]!.kind, 'app');
  });
});

describe('robustness against malformed and hostile files', () => {
  it('truncation at every length never crashes inspect, strip or verify', async () => {
    for (const [name, full] of Object.entries(fixtures())) {
      const step = Math.max(1, Math.floor(full.length / 400));
      for (let len = 0; len <= full.length; len += step) {
        const cut = full.subarray(0, len);
        const r = await inspect(cut);
        assert.ok(Array.isArray(r.findings), `${name} @${len}`);
        if (len < full.length && r.risk === 'safe') assert.fail(`${name} cut at ${len} must not be reported safe`);
        verify(cut);
        const out = stripSafely(cut);
        if (out) verify(out);
      }
    }
  });

  it('random byte corruption never crashes and stays fast', async () => {
    const rand = rng(20261126);
    for (const [name, full] of Object.entries(fixtures())) {
      for (let round = 0; round < 150; round++) {
        const b = new Uint8Array(full);
        const flips = 1 + Math.floor(rand() * 8);
        for (let i = 0; i < flips; i++) b[Math.floor(rand() * b.length)] = Math.floor(rand() * 256);
        const t0 = Date.now();
        await inspect(b);
        verify(b);
        const out = stripSafely(b);
        // Whatever strip produces must itself be clean or explain why not.
        if (out) {
          const v = verify(out);
          assert.ok(v.ok || v.problems.length > 0);
        }
        assert.ok(Date.now() - t0 < 3000, `${name} round ${round} too slow`);
      }
    }
  });

  it('a successful strip of a corrupted file always yields a file that passes verify (or is flagged)', () => {
    const rand = rng(7);
    let checked = 0;
    for (const full of Object.values(fixtures())) {
      for (let round = 0; round < 100; round++) {
        const b = new Uint8Array(full);
        const at = Math.floor(rand() * b.length);
        b[at] = b[at]! ^ (1 << Math.floor(rand() * 8));
        const out = stripSafely(b);
        if (!out) continue;
        const v = verify(out);
        // Only picture-data chunks can remain; unknown critical PNG chunks are flagged by verify.
        if (!v.ok) assert.ok(v.problems.every((p) => p.kind === 'unknown' || p.kind === 'unreadable' || p.kind === 'flags'), JSON.stringify(v.problems));
        checked++;
      }
    }
    assert.ok(checked > 50);
  });

  it('handles pathological structures quickly: huge declared sizes, zero lengths, deep boxes', async () => {
    const cases: Uint8Array[] = [
      // JPEG segment claiming 65535 bytes
      concat([new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]), ascii('Exif\0\0')]),
      // JPEG with only fill bytes
      concat([new Uint8Array([0xff, 0xd8]), new Uint8Array(5000).fill(0xff)]),
      // PNG chunk with length 2^31
      concat([buildPng().subarray(0, 8), new Uint8Array([0x7f, 0xff, 0xff, 0xff]), ascii('tEXt')]),
      // WebP with RIFF size far larger than the file and a chunk claiming 4 GB
      concat([ascii('RIFF'), new Uint8Array([0xff, 0xff, 0xff, 0xff]), ascii('WEBPEXIF'), new Uint8Array([0xff, 0xff, 0xff, 0xff])]),
      // EXIF with an IFD claiming 65535 entries
      buildJpeg({ meta: [app1Exif(concat([ascii('MM'), new Uint8Array([0, 42, 0, 0, 0, 8, 0xff, 0xff]), new Uint8Array(100)]))] }),
      // JUMBF nested 1000 levels deep in a PNG caBX chunk
      buildPng({ before: [chunk('caBX', deepJumbf(1000))] }),
      // ftyp heic with a meta box size of zero ("to end of file") and garbage
      concat([new Uint8Array([0, 0, 0, 20]), ascii('ftypheic\0\0\0\0mif1'), new Uint8Array([0, 0, 0, 0]), ascii('meta'), new Uint8Array(64).fill(0xff)]),
    ];
    for (const c of cases) {
      const t0 = Date.now();
      const r = await inspect(c);
      assert.notEqual(r.risk, 'safe');
      verify(c);
      stripSafely(c);
      assert.ok(Date.now() - t0 < 2000);
    }
  });
});

function deepJumbf(depth: number): Uint8Array {
  let inner: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < depth; i++) {
    const jumd = concat([new Uint8Array([0, 0, 0, 25]), ascii('jumd'), new Uint8Array(16), new Uint8Array([0])]);
    const body = concat([jumd, inner]);
    const head = new Uint8Array(8);
    new DataView(head.buffer).setUint32(0, 8 + body.length);
    head.set(ascii('jumb'), 4);
    inner = concat([head, body]);
  }
  return inner;
}
