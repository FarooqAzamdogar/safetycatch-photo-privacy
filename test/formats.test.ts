import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { summarizeExif } from '../src/lib/exif.ts';
import { inspect } from '../src/lib/inspect.ts';
import { ECS, classifySegment, parseJpeg } from '../src/lib/jpeg.ts';
import { parsePng } from '../src/lib/png.ts';
import { UnsupportedFormatError, strip } from '../src/lib/strip.ts';
import { verify } from '../src/lib/verify.ts';
import { VP8X_FLAGS, parseWebp } from '../src/lib/webp.ts';
import { ParseError } from '../src/lib/bytes.ts';
import {
  app11Jumbf,
  app13Photoshop,
  app1Exif,
  app1Xmp,
  app2Icc,
  ascii,
  buildJpeg,
  comment,
  concat,
  iccProfile,
  iptcDatasets,
  jfifApp0,
  segment,
  utf8,
} from './helpers/jpeg.ts';
import { buildPng, chunk, iccpChunk, itxtChunk, textChunk, timeChunk, ztxtChunk } from './helpers/png.ts';
import { buildTiff, richExif } from './helpers/tiff.ts';
import { buildWebp, riffChunk } from './helpers/webp.ts';
import { c2paStore } from './helpers/c2pa.ts';
import { motionPhotoXmp, richXmp } from './helpers/xmp.ts';

const kinds = (b: Uint8Array): string[] => parseJpeg(b).segments.map((s) => classifySegment(b, s).kind);

/** Everything a phone or editor might put in a JPEG. */
function everythingJpeg(orientation = 1): Uint8Array {
  return buildJpeg({
    meta: [
      app1Exif(richExif({ orientation, thumbnail: buildJpeg({ width: 8, height: 8 }) })),
      app1Xmp(richXmp()),
      ...app2Icc(iccProfile()),
      segment(0xe2, concat([ascii('MPF\0'), buildTiff({ ifd0: [{ tag: 0xb000, type: 7, value: ascii('0100') }] })])),
      app13Photoshop([{ id: 0x0404, data: iptcDatasets([{ dataset: 80, value: 'Robin Byline' }]) }]),
      ...app11Jumbf(c2paStore({ generator: 'Example Camera App' }), 3000),
      segment(0xe5, ascii('VendorData\0secret')),
      segment(0xec, ascii('Ducky\0\0\0\0')),
      segment(0xee, concat([ascii('Adobe'), new Uint8Array([0, 100, 0, 0, 0, 0, 1])])),
      comment('Taken at 12 Example Street'),
    ],
    trailing: buildJpeg({ width: 8, height: 8 }),
  });
}

describe('JPEG parsing', () => {
  it('splits a JPEG into segments and finds the end of the picture', () => {
    const b = buildJpeg();
    const s = parseJpeg(b);
    assert.equal(s.error, null);
    assert.equal(s.hasEoi, true);
    assert.equal(s.imageEnd, b.length);
    assert.ok(s.segments.some((x) => x.marker === ECS));
    assert.equal(s.segments[s.segments.length - 1]!.marker, 0xd9);
  });

  it('keeps restart markers and stuffed bytes inside the scan data', () => {
    const b = buildJpeg({ width: 64, height: 64, restartInterval: 4 });
    const s = parseJpeg(b);
    assert.equal(s.error, null);
    const ecs = s.segments.filter((x) => x.marker === ECS);
    assert.equal(ecs.length, 1, 'RST markers must not split the scan');
    assert.ok(s.hasEoi);
  });

  it('classifies every kind of metadata segment', () => {
    const k = kinds(everythingJpeg());
    for (const want of ['jfif', 'exif', 'xmp', 'icc', 'mpf', 'photoshop', 'c2pa', 'app', 'ducky', 'adobe', 'comment', 'image']) {
      assert.ok(k.includes(want), `missing ${want}`);
    }
  });

  it('reports truncated segments as an error instead of throwing', () => {
    const b = buildJpeg({ meta: [app1Exif(richExif())] });
    const s = parseJpeg(b.subarray(0, 30));
    assert.ok(s.error);
    assert.throws(() => strip(b.subarray(0, 30)), ParseError);
  });
});

describe('JPEG stripping', () => {
  it('removes every metadata segment and the data after the picture', () => {
    const src = everythingJpeg();
    const r = strip(src);
    const k = kinds(r.bytes);
    assert.deepEqual([...new Set(k)].sort(), ['adobe', 'image', 'jfif'].sort());
    const removedKinds = new Set(r.removed.map((x) => x.kind));
    for (const want of ['exif', 'xmp', 'icc', 'mpf', 'photoshop', 'c2pa', 'app', 'ducky', 'comment', 'trailing']) {
      assert.ok(removedKinds.has(want as never), `did not report removing ${want}`);
    }
    assert.equal(parseJpeg(r.bytes).imageEnd, r.bytes.length);
    assert.ok(verify(r.bytes).ok);
  });

  it('copies the picture data byte for byte (no re-compression)', () => {
    const src = everythingJpeg();
    const out = strip(src).bytes;
    const pic = (b: Uint8Array): Uint8Array[] =>
      parseJpeg(b)
        .segments.filter((s) => classifySegment(b, s).kind === 'image')
        .map((s) => b.subarray(s.offset, s.end));
    assert.deepEqual(pic(out), pic(src));
  });

  it('keeps a one-tag Orientation EXIF so rotated photos do not come out sideways', () => {
    for (const o of [3, 6, 8]) {
      const r = strip(everythingJpeg(o));
      assert.equal(r.orientation, o);
      assert.equal(r.orientationKept, true);
      const exifSeg = parseJpeg(r.bytes).segments.find((s) => classifySegment(r.bytes, s).kind === 'exif');
      assert.ok(exifSeg, 'an EXIF block must remain');
      const s = summarizeExif(r.bytes.subarray(exifSeg.dataOffset + 6, exifSeg.end));
      assert.equal(s.orientation, o);
      assert.equal(s.orientationOnly, true);
      assert.ok(verify(r.bytes).ok);
    }
  });

  it('writes no EXIF at all for upright photos, and drops orientation when asked', () => {
    assert.ok(!kinds(strip(everythingJpeg(1)).bytes).includes('exif'));
    const dropped = strip(everythingJpeg(6), { keepOrientation: false });
    assert.equal(dropped.orientationKept, false);
    assert.ok(!kinds(dropped.bytes).includes('exif'));
    assert.ok(dropped.notes.some((n) => n.includes('sideways')));
  });

  it('keeps the ICC profile only when asked (all chunks, in order)', () => {
    const src = buildJpeg({ meta: app2Icc(iccProfile(), 50) });
    assert.ok(!kinds(strip(src).bytes).includes('icc'));
    const kept = strip(src, { keepIcc: true });
    assert.equal(kept.iccKept, true);
    assert.equal(kinds(kept.bytes).filter((k) => k === 'icc').length, Math.ceil(iccProfile().length / 50));
    assert.ok(!verify(kept.bytes).ok);
    assert.ok(verify(kept.bytes, { allowIcc: true }).ok);
  });

  it('removes a JFIF thumbnail but keeps an equivalent plain JFIF header', () => {
    const src = buildJpeg({ jfif: false, meta: [jfifApp0(2, 2)] });
    const r = strip(src);
    assert.deepEqual(kinds(r.bytes).filter((k) => k.startsWith('jfif')), ['jfif']);
    assert.ok(r.removed.some((x) => x.kind === 'jfif-thumbnail'));
  });

  it('is idempotent: cleaning a cleaned file changes nothing', () => {
    const once = strip(everythingJpeg(6)).bytes;
    const twice = strip(once).bytes;
    assert.deepEqual(twice, once);
  });
});

describe('PNG', () => {
  const rich = (): Uint8Array =>
    buildPng({
      before: [
        iccpChunk('Example Profile', iccProfile()),
        chunk('eXIf', richExif({ orientation: 6 })),
        chunk('tRNS', new Uint8Array([0, 0])),
        chunk('gAMA', new Uint8Array([0, 0, 0xb1, 0x8f])),
        chunk('caBX', c2paStore()),
      ],
      after: [
        textChunk('Author', 'Alex Example'),
        ztxtChunk('Comment', 'secret compressed comment'),
        itxtChunk('XML:com.adobe.xmp', richXmp()),
        itxtChunk('Description', 'compressed international text', true),
        timeChunk(2026, 11, 20, 10, 11, 12),
        chunk('zzZz', new Uint8Array([1, 2, 3])),
      ],
      trailing: ascii('appended secret'),
    });

  it('parses chunks and verifies checksums', () => {
    const s = parsePng(rich());
    assert.equal(s.error, null);
    assert.ok(s.chunks.every((c) => c.crcOk !== false));
    const bad = rich();
    bad[bad.length - 30] = bad[bad.length - 30]! ^ 0xff; // corrupt a byte inside the last chunks
    assert.ok(parsePng(bad).warnings.length > 0 || parsePng(bad).error !== null);
  });

  it('reads compressed text, XMP in iTXt, eXIf and tIME', async () => {
    const r = await inspect(rich());
    const ids = r.findings.map((f) => f.id);
    for (const want of ['gps', 'owner', 'comment', 'datetime', 'people', 'content-credentials', 'extra-data', 'color-profile']) {
      assert.ok(ids.includes(want as never), `missing ${want}`);
    }
    const comment = r.findings.find((f) => f.id === 'comment');
    assert.ok(comment?.values.some((v) => v.value.includes('secret compressed comment')));
    const date = r.findings.find((f) => f.id === 'datetime');
    assert.ok(date?.values.some((v) => v.value === '2026-11-20 10:11:12'));
  });

  it('strips to only the picture chunks, keeps transparency and gamma, and keeps orientation', () => {
    const r = strip(rich());
    const types = parsePng(r.bytes).chunks.map((c) => c.type);
    assert.deepEqual(types, ['IHDR', 'eXIf', 'tRNS', 'gAMA', 'IDAT', 'IEND']);
    assert.equal(r.orientationKept, true);
    assert.ok(verify(r.bytes).ok);
    const removed = new Set(r.removed.map((x) => x.container));
    for (const t of ['iCCP', 'caBX', 'tEXt', 'zTXt', 'iTXt', 'tIME', 'zzZz', 'after end of image']) assert.ok(removed.has(t), t);
  });

  it('keeps unknown critical chunks (the picture may need them) but verify flags them', () => {
    const src = buildPng({ before: [chunk('CgBI', new Uint8Array([0x50, 0, 0x20, 2]))] });
    const r = strip(src);
    assert.ok(parsePng(r.bytes).chunks.some((c) => c.type === 'CgBI'));
    assert.equal(verify(r.bytes).ok, false);
  });

  it('decodes ImageMagick "Raw profile type exif" text and finds the GPS inside', async () => {
    const { rawProfileText } = await import('./helpers/png.ts');
    const exif = concat([ascii('Exif\0\0'), richExif()]);
    const src = buildPng({ after: [ztxtChunk('Raw profile type exif', rawProfileText('exif', exif))] });
    const r = await inspect(src);
    assert.ok(r.gps);
    assert.ok(Math.abs(r.gps.latitude - 48.85837) < 1e-4);
  });
});

describe('WebP', () => {
  const rich = (orientation = 1): Uint8Array =>
    buildWebp({
      flags: VP8X_FLAGS.icc | VP8X_FLAGS.exif | VP8X_FLAGS.xmp | VP8X_FLAGS.alpha,
      before: [riffChunk('ICCP', iccProfile())],
      after: [riffChunk('EXIF', richExif({ orientation })), riffChunk('XMP ', utf8(richXmp())), riffChunk('C2PA', c2paStore()), riffChunk('ZZZZ', ascii('odd'))],
      trailing: ascii('xyz'),
    });

  it('parses RIFF chunks including odd-size padding', () => {
    const s = parseWebp(rich());
    assert.equal(s.error, null);
    assert.deepEqual(
      s.chunks.map((c) => c.fourcc),
      ['VP8X', 'ICCP', 'VP8L', 'EXIF', 'XMP ', 'C2PA', 'ZZZZ'],
    );
  });

  it('strips metadata, fixes the VP8X flags and the RIFF size', () => {
    const r = strip(rich());
    const s = parseWebp(r.bytes);
    assert.deepEqual(
      s.chunks.map((c) => c.fourcc),
      ['VP8X', 'VP8L'],
    );
    const flags = r.bytes[s.chunks[0]!.dataOffset]!;
    assert.equal(flags, VP8X_FLAGS.alpha, 'only the alpha flag should remain');
    assert.equal(new DataView(r.bytes.buffer, r.bytes.byteOffset).getUint32(4, true), r.bytes.length - 8);
    assert.ok(verify(r.bytes).ok);
  });

  it('keeps orientation as a minimal EXIF chunk and sets the EXIF flag', () => {
    const r = strip(rich(8));
    const s = parseWebp(r.bytes);
    assert.deepEqual(
      s.chunks.map((c) => c.fourcc),
      ['VP8X', 'VP8L', 'EXIF'],
    );
    assert.equal(r.bytes[s.chunks[0]!.dataOffset]! & VP8X_FLAGS.exif, VP8X_FLAGS.exif);
    assert.ok(verify(r.bytes).ok);
  });

  it('keeps ICC with its flag when asked; verify catches stale flags', () => {
    const r = strip(rich(), { keepIcc: true });
    const s = parseWebp(r.bytes);
    assert.ok(s.chunks.some((c) => c.fourcc === 'ICCP'));
    assert.equal(r.bytes[s.chunks[0]!.dataOffset]! & VP8X_FLAGS.icc, VP8X_FLAGS.icc);
    const stale = buildWebp({ flags: VP8X_FLAGS.xmp });
    const v = verify(stale);
    assert.equal(v.ok, false);
    assert.equal(v.problems[0]!.kind, 'flags');
  });
});

/** Minimal HEIF: ftyp + meta(iinf, iloc, iprp/ispe) + mdat with an Exif item. */
function buildHeif(tiff: Uint8Array, brand = 'heic'): Uint8Array {
  const box = (type: string, payload: Uint8Array): Uint8Array => {
    const h = new Uint8Array(8);
    new DataView(h.buffer).setUint32(0, 8 + payload.length);
    h.set(ascii(type), 4);
    return concat([h, payload]);
  };
  const full = (type: string, version: number, payload: Uint8Array): Uint8Array => box(type, concat([new Uint8Array([version, 0, 0, 0]), payload]));
  const ftyp = box('ftyp', ascii(`${brand}\0\0\0\0mif1${brand}`));
  const infe = (id: number, type: string): Uint8Array => full('infe', 2, concat([new Uint8Array([0, id, 0, 0]), ascii(type), new Uint8Array([0])]));
  const iinf = full('iinf', 0, concat([new Uint8Array([0, 2]), infe(1, 'hvc1'), infe(2, 'Exif')]));
  const exifPayload = concat([new Uint8Array([0, 0, 0, 6]), ascii('Exif\0\0'), tiff]);
  const ispe = full('ispe', 0, new Uint8Array([0, 0, 0x0f, 0xc0, 0, 0, 0x0b, 0xd0]));
  const iprp = box('iprp', box('ipco', ispe));
  const makeIloc = (exifOffset: number): Uint8Array => {
    const p = new Uint8Array(2 + 2 + 2 * 14);
    const dv = new DataView(p.buffer);
    p[0] = 0x44; // offset_size 4, length_size 4
    p[1] = 0x00; // base_offset_size 0
    dv.setUint16(2, 2);
    // item 1 (picture): offset 0 length 0 (not used)
    dv.setUint16(4, 1);
    dv.setUint16(6, 0);
    dv.setUint16(8, 1);
    dv.setUint32(10, 0);
    dv.setUint32(14, 0);
    // item 2 (Exif)
    dv.setUint16(18, 2);
    dv.setUint16(20, 0);
    dv.setUint16(22, 1);
    dv.setUint32(24, exifOffset);
    dv.setUint32(28, exifPayload.length);
    return full('iloc', 0, p);
  };
  const meta0 = full('meta', 0, concat([iinf, makeIloc(0), iprp]));
  const mdatOffset = ftyp.length + meta0.length + 8;
  const meta = full('meta', 0, concat([iinf, makeIloc(mdatOffset), iprp]));
  return concat([ftyp, meta, box('mdat', exifPayload)]);
}

describe('HEIC / AVIF', () => {
  it('explains the location inside a HEIC photo and says it needs conversion', async () => {
    const r = await inspect(buildHeif(richExif()));
    assert.equal(r.format, 'heic');
    assert.equal(r.canStripLosslessly, false);
    assert.ok(r.gps);
    assert.ok(Math.abs(r.gps.latitude - 48.85837) < 1e-4);
    assert.deepEqual(r.dimensions, { width: 4032, height: 3024 });
    const ids = r.findings.map((f) => f.id);
    assert.ok(ids.includes('needs-conversion'));
    assert.ok(r.findings.filter((f) => f.id !== 'needs-conversion').every((f) => f.removable === false));
  });

  it('refuses to strip HEIC/AVIF with a clear message, and verify fails', () => {
    for (const brand of ['heic', 'avif']) {
      const b = buildHeif(richExif(), brand);
      assert.throws(() => strip(b), (e: unknown) => e instanceof UnsupportedFormatError && /convert/i.test(e.message));
      assert.equal(verify(b).ok, false);
    }
  });
});
