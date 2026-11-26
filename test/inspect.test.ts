import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspect } from '../src/lib/inspect.ts';
import { strip } from '../src/lib/strip.ts';
import { verify } from '../src/lib/verify.ts';
import type { FindingId } from '../src/lib/types.ts';
import {
  app13Photoshop,
  app1Exif,
  app1Xmp,
  app1XmpExtended,
  ascii,
  buildJpeg,
  comment,
  concat,
  iptcDatasets,
  segment,
  utf8,
} from './helpers/jpeg.ts';
import { buildPng, textChunk } from './helpers/png.ts';
import { buildTiff, gpsEntries, richExif } from './helpers/tiff.ts';
import { depthXmp, motionPhotoXmp, richXmp, xmpPacket } from './helpers/xmp.ts';

const ids = (r: { findings: { id: FindingId }[] }): FindingId[] => r.findings.map((f) => f.id);

describe('inspect: what a photo reveals', () => {
  it('a clean photo is "safe" and explains what we cannot see', async () => {
    const r = await inspect(buildJpeg());
    assert.equal(r.risk, 'safe');
    assert.equal(r.complete, true);
    assert.deepEqual(r.findings, []);
    assert.deepEqual(r.dimensions, { width: 16, height: 8 });
  });

  it('GPS makes the photo high risk and shows the coordinates', async () => {
    const r = await inspect(buildJpeg({ meta: [app1Exif(richExif())] }));
    assert.equal(r.risk, 'high');
    const gps = r.findings[0]!;
    assert.equal(gps.id, 'gps');
    assert.equal(gps.severity, 'high');
    assert.equal(gps.title, 'Shows where the photo was taken');
    assert.ok(gps.values.some((v) => v.value === '48.85837, 2.29448'));
    assert.ok(gps.values.some((v) => v.label === 'Height above sea level' && v.value === '36 m'));
    assert.ok(gps.removable);
  });

  it('lists date, camera, serial numbers, owner, software, IDs, maker notes and the hidden preview', async () => {
    const r = await inspect(buildJpeg({ meta: [app1Exif(richExif({ thumbnail: buildJpeg({ width: 8, height: 8 }) }))] }));
    const got = ids(r);
    for (const want of ['gps', 'datetime', 'camera', 'serial', 'owner', 'software', 'unique-ids', 'makernote', 'thumbnail'] as FindingId[]) {
      assert.ok(got.includes(want), `missing ${want}`);
    }
    const serial = r.findings.find((f) => f.id === 'serial')!;
    assert.equal(serial.severity, 'medium');
    assert.ok(serial.values.some((v) => v.value === 'SN-0042-TEST'));
    const thumb = r.embeddedImages.find((e) => e.source === 'exif-thumbnail');
    assert.ok(thumb?.data && thumb.data[0] === 0xff && thumb.data[1] === 0xd8, 'thumbnail bytes are available for display');
  });

  it('findings are sorted from most to least serious', async () => {
    const r = await inspect(buildJpeg({ meta: [app1Exif(richExif())] }));
    const order = ['critical', 'high', 'medium', 'low', 'safe'];
    const ranks = r.findings.map((f) => order.indexOf(f.severity));
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  });

  it('names people tagged in XMP and places from XMP and IPTC', async () => {
    const r = await inspect(
      buildJpeg({
        meta: [app1Xmp(richXmp()), app13Photoshop([{ id: 0x0404, data: iptcDatasets([{ dataset: 90, value: 'Iptcville' }]) }])],
      }),
    );
    const people = r.findings.find((f) => f.id === 'people');
    assert.equal(people?.severity, 'high');
    assert.ok(people?.values.some((v) => v.value === 'Jordan Placeholder'));
    const places = r.findings.find((f) => f.id === 'place-names')!.values.map((v) => v.value);
    for (const p of ['Iptcville', 'Exampleville', 'Sample City', 'Testland']) assert.ok(places.includes(p), p);
    assert.ok(r.gps && r.gps.source === 'xmp');
  });

  it('detects a Motion Photo (video after the picture) as high risk', async () => {
    const mp4 = concat([new Uint8Array([0, 0, 0, 24]), ascii('ftypmp42'), new Uint8Array(200)]);
    const r = await inspect(buildJpeg({ meta: [app1Xmp(motionPhotoXmp())], trailing: mp4 }));
    const motion = r.findings.find((f) => f.id === 'motion-photo');
    assert.equal(motion?.severity, 'high');
    assert.ok(ids(r).includes('extra-data'));
    assert.equal(r.embeddedImages.find((e) => e.source === 'trailing-video')?.mime, 'video/mp4');
  });

  it('detects depth maps / original images and extended XMP', async () => {
    const ext = utf8(xmpPacket(`<rdf:Description xmlns:GDepth="http://ns.google.com/photos/1.0/depthmap/" GDepth:Data="${'QUJD'.repeat(2000)}"/>`));
    const r = await inspect(buildJpeg({ meta: [app1Xmp(depthXmp()), ...app1XmpExtended('0123456789ABCDEF0123456789ABCDEF', ext, 3000)] }));
    assert.ok(ids(r).includes('depth-or-original'));
  });

  it('spots AI image-generation settings in PNG text and EXIF comments', async () => {
    const png = await inspect(buildPng({ after: [textChunk('parameters', 'a cat, Steps: 20, Sampler: Euler')] }));
    assert.ok(ids(png).includes('ai-parameters'));
    const jpeg = await inspect(
      buildJpeg({
        meta: [app1Exif(buildTiff({ ifd0: [], exif: [{ tag: 0x9286, type: 7, value: concat([ascii('ASCII\0\0\0'), ascii('dog\nNegative prompt: blurry\nSteps: 30')]) }] }))],
      }),
    );
    assert.ok(ids(jpeg).includes('ai-parameters'));
    assert.ok(!ids(jpeg).includes('description'));
  });

  it('reports hidden comments and unknown app data', async () => {
    const r = await inspect(buildJpeg({ meta: [comment('Our new flat, door code 1234'), segment(0xe7, ascii('XYZ\0data'))] }));
    assert.ok(r.findings.find((f) => f.id === 'comment')?.values.some((v) => v.value.includes('door code')));
    assert.ok(r.findings.find((f) => f.id === 'other-metadata')?.values.some((v) => v.value.includes('APP7')));
  });

  it('empty GPS fields are reported as low risk, not as a location', async () => {
    const r = await inspect(buildJpeg({ meta: [app1Exif(buildTiff({ ifd0: [], gps: gpsEntries(0, 0) }))] }));
    assert.equal(r.gps, null);
    assert.ok(ids(r).includes('gps-empty'));
    assert.equal(r.risk, 'low');
  });

  it('fails safe: a damaged file is never "safe"', async () => {
    const full = buildJpeg({ meta: [app1Exif(richExif())] });
    const r = await inspect(full.subarray(0, 40));
    assert.equal(r.complete, false);
    assert.notEqual(r.risk, 'safe');
    assert.ok(ids(r).includes('damaged'));
    const unknown = await inspect(ascii('definitely not an image'));
    assert.equal(unknown.format, 'unknown');
    assert.notEqual(unknown.risk, 'safe');
    assert.ok(ids(unknown).includes('unsupported'));
  });

  it('after strip, inspect finds nothing and verify passes', async () => {
    const dirty = buildJpeg({ meta: [app1Exif(richExif({ thumbnail: buildJpeg({ width: 8, height: 8 }) })), app1Xmp(richXmp()), comment('x')] });
    const clean = strip(dirty).bytes;
    const r = await inspect(clean);
    assert.equal(r.risk, 'safe');
    assert.equal(verify(clean).ok, true);
    const p = buildPng({ after: [textChunk('Author', 'A')] });
    assert.equal((await inspect(strip(p).bytes)).risk, 'safe');
  });
});
