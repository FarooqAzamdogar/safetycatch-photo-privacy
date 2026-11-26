import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ParseError, checkRange, cleanText, u32be, u32le, u64be } from '../src/lib/bytes.ts';
import { decodeCbor, decodeCborAt, isCborMap, isTagged } from '../src/lib/cbor.ts';
import { crc32 } from '../src/lib/crc32.ts';
import { parseCertificate } from '../src/lib/der.ts';
import { buildOrientationTiff, decodeGps, parseTiff, summarizeExif } from '../src/lib/exif.ts';
import { detectFormat } from '../src/lib/format.ts';
import { parseIcc } from '../src/lib/icc.ts';
import { inflateBounded } from '../src/lib/inflate.ts';
import { parseIptc, parsePhotoshopResources } from '../src/lib/iptc.ts';
import { NS, parseXmp, parseXmpCoordinate, xmpFirst, xmpGps, xmpValues } from '../src/lib/xmp.ts';
import { cbor, derCertificate } from './helpers/c2pa.ts';
import { ascii, buildJpeg, concat, iccProfile, iptcDatasets } from './helpers/jpeg.ts';
import { buildPng } from './helpers/png.ts';
import { buildTiff, gpsEntries, richExif } from './helpers/tiff.ts';
import { buildWebp } from './helpers/webp.ts';
import { deflateSync } from 'node:zlib';
import { richXmp, xmpPacket } from './helpers/xmp.ts';

describe('bytes', () => {
  it('reads big- and little-endian integers', () => {
    const b = new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0, 0, 0, 1]);
    assert.equal(u32be(b, 0), 0xfffefdfc);
    assert.equal(u32le(b, 0), 0xfcfdfeff);
    assert.equal(u64be(new Uint8Array([0, 0, 0, 1, 0, 0, 0, 2]), 0), 0x100000002);
  });

  it('throws ParseError instead of reading outside the data', () => {
    const b = new Uint8Array(4);
    assert.throws(() => u32be(b, 1), ParseError);
    assert.throws(() => checkRange(b, -1, 1), ParseError);
    assert.throws(() => checkRange(b, 0, Number.NaN), ParseError);
    assert.throws(() => u64be(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]), 0), ParseError);
  });

  it('cleanText collapses control characters and caps length', () => {
    assert.equal(cleanText('a\u0000\u0007b\n\n c'), 'a b c');
    assert.equal(cleanText('x'.repeat(300), 10), `${'x'.repeat(10)}…`);
  });

  it('computes the standard CRC-32', () => {
    assert.equal(crc32(ascii('123456789')), 0xcbf43926);
    assert.equal(crc32(ascii('1234'), ascii('56789')), 0xcbf43926);
  });
});

describe('format detection', () => {
  it('detects formats by content, not name', () => {
    assert.equal(detectFormat(buildJpeg()), 'jpeg');
    assert.equal(detectFormat(buildPng()), 'png');
    assert.equal(detectFormat(buildWebp()), 'webp');
    assert.equal(detectFormat(ascii('GIF89a......')), 'gif');
    assert.equal(detectFormat(new Uint8Array([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0])), 'tiff');
    assert.equal(detectFormat(new Uint8Array(0)), 'unknown');
    assert.equal(detectFormat(ascii('hello world')), 'unknown');
  });

  it('tells HEIC, AVIF and plain MP4 apart', () => {
    const ftyp = (major: string, ...compat: string[]): Uint8Array => {
      const body = ascii(major + '\0\0\0\0' + compat.join(''));
      const head = new Uint8Array(8);
      new DataView(head.buffer).setUint32(0, 8 + body.length);
      head.set(ascii('ftyp'), 4);
      return concat([head, body]);
    };
    assert.equal(detectFormat(ftyp('heic', 'mif1', 'heic')), 'heic');
    assert.equal(detectFormat(ftyp('avif', 'mif1', 'avif')), 'avif');
    assert.equal(detectFormat(ftyp('mif1', 'avif')), 'avif');
    assert.equal(detectFormat(ftyp('isom', 'mp41')), 'unknown');
  });
});

describe('EXIF', () => {
  it('decodes GPS position, altitude, time and direction (big-endian)', () => {
    const s = summarizeExif(richExif());
    assert.ok(s.gps);
    assert.ok(Math.abs(s.gps.latitude - 48.85837) < 1e-4);
    assert.ok(Math.abs(s.gps.longitude - 2.29448) < 1e-4);
    assert.equal(s.gps.altitude, 35.5);
    assert.equal(s.gps.time, '09:10:11');
    assert.equal(s.gps.date, '2026:11:20');
    assert.ok(Math.abs((s.gps.direction ?? 0) - 123.45) < 1e-9);
  });

  it('decodes the same data in little-endian files', () => {
    const s = summarizeExif(richExif({ littleEndian: true }));
    assert.equal(s.littleEndian, true);
    assert.equal(s.make, 'ExampleCam');
    assert.ok(s.gps && Math.abs(s.gps.latitude - 48.85837) < 1e-4);
  });

  it('applies south and west hemispheres', () => {
    const tiff = buildTiff({ ifd0: [], gps: gpsEntries(-33.8688, -151.2093) });
    const s = summarizeExif(tiff);
    assert.ok(s.gps && s.gps.latitude < 0 && s.gps.longitude < 0);
  });

  it('reads camera, owner, serial numbers, dates and the maker note size', () => {
    const s = summarizeExif(richExif({ orientation: 6 }));
    assert.equal(s.model, 'Model Z 100');
    assert.equal(s.artist, 'Alex Example');
    assert.equal(s.ownerName, 'Alex Example');
    assert.equal(s.bodySerialNumber, 'SN-0042-TEST');
    assert.equal(s.lensSerialNumber, 'LENS-7788');
    assert.equal(s.dateTimeOriginal, '2026:11:20 10:11:12');
    assert.equal(s.offsetTime, '+01:00');
    assert.equal(s.imageUniqueId, 'UNIQUE-ID-123');
    assert.equal(s.makerNoteLength, 40);
    assert.equal(s.orientation, 6);
    assert.equal(s.orientationOnly, false);
  });

  it('finds the embedded thumbnail in IFD1 and exposes its bytes', () => {
    const thumb = buildJpeg({ width: 8, height: 8 });
    const s = summarizeExif(richExif({ thumbnail: thumb }));
    assert.ok(s.thumbnail);
    assert.equal(s.thumbnail.length, thumb.length);
    assert.deepEqual(s.thumbnailData, thumb);
    assert.ok(s.ifds.includes('IFD1'));
  });

  it('treats all-zero GPS as "present but empty"', () => {
    const r = decodeGps(parseTiff(buildTiff({ ifd0: [], gps: gpsEntries(0, 0) })).entries);
    assert.equal(r.present, true);
    assert.equal(r.empty, true);
    assert.equal(r.gps, null);
  });

  it('rejects GPS values with zero denominators or out of range', () => {
    const tiff = buildTiff({
      ifd0: [],
      gps: [
        { tag: 1, type: 2, value: 'N' },
        { tag: 2, type: 5, value: [[95, 1], [0, 1], [0, 1]] },
        { tag: 3, type: 2, value: 'E' },
        { tag: 4, type: 5, value: [[10, 0], [0, 1], [0, 1]] },
      ],
    });
    assert.equal(summarizeExif(tiff).gps, null);
  });

  it('builds a minimal orientation-only block that reads back as such', () => {
    for (let o = 1; o <= 8; o++) {
      const s = summarizeExif(buildOrientationTiff(o));
      assert.equal(s.orientation, o);
      assert.equal(s.orientationOnly, true);
      assert.equal(s.entryCount, 1);
    }
    assert.throws(() => buildOrientationTiff(9), RangeError);
  });

  it('survives IFD loops, huge entry counts and pointers outside the data', () => {
    const t = new Uint8Array(64);
    t.set([0x4d, 0x4d, 0, 42, 0, 0, 0, 8]);
    const dv = new DataView(t.buffer);
    dv.setUint16(8, 1); // one entry
    dv.setUint16(10, 0x8769); // Exif pointer...
    dv.setUint16(12, 4);
    dv.setUint32(14, 1);
    dv.setUint32(18, 8); // ...pointing back at IFD0 (loop)
    dv.setUint32(22, 8); // next IFD also loops
    const r = parseTiff(t);
    assert.ok(r.warnings.some((w) => w.includes('loop')));
    const huge = new Uint8Array(16);
    huge.set([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0xff, 0xff]);
    const r2 = parseTiff(huge);
    assert.ok(r2.warnings.length > 0);
    assert.throws(() => parseTiff(ascii('XX*\0\0\0\0\0')), ParseError);
  });

  it('decodes Windows XP tags (UTF-16) and UNICODE user comments', () => {
    const utf16 = (s: string): Uint8Array => {
      const out = new Uint8Array(s.length * 2 + 2);
      for (let i = 0; i < s.length; i++) out[i * 2] = s.charCodeAt(i);
      return out;
    };
    const comment = concat([ascii('UNICODE\0'), new Uint8Array([0, 0x48, 0, 0x69])]);
    const s = summarizeExif(
      buildTiff({
        ifd0: [{ tag: 0x9c9d, type: 1, value: utf16('Pat Doe') }],
        exif: [{ tag: 0x9286, type: 7, value: comment }],
      }),
    );
    assert.equal(s.xpAuthor, 'Pat Doe');
    assert.equal(s.userComment, 'Hi');
  });
});

describe('XMP', () => {
  it('reads attribute and element properties with namespace resolution', () => {
    const x = parseXmp(new TextEncoder().encode(richXmp()));
    assert.equal(xmpFirst(x, NS.xmp, 'CreatorTool'), 'Example Photo Editor 5');
    assert.deepEqual(xmpValues(x, NS.dc, 'creator'), ['Sam Sample']);
    assert.deepEqual(xmpValues(x, NS.dc, 'subject'), ['family, party']);
    assert.deepEqual(xmpValues(x, NS.mwgRs, 'Name'), ['Jordan Placeholder']);
    assert.deepEqual(xmpValues(x, NS.Iptc4xmpExt, 'City'), ['Sample City']);
    assert.equal(xmpValues(x, NS.stEvt, 'softwareAgent').length, 2);
  });

  it('resolves unusual prefixes by namespace URI', () => {
    const x = parseXmp(new TextEncoder().encode(xmpPacket(`<rdf:Description xmlns:foo="http://ns.adobe.com/exif/1.0/" foo:GPSLatitude="10,30N" foo:GPSLongitude="20,15E"/>`)));
    const g = xmpGps(x);
    assert.ok(g);
    assert.equal(g.latitude, 10.5);
    assert.equal(g.longitude, 20.25);
  });

  it('parses XMP coordinates in both minute formats and rejects bad ones', () => {
    assert.equal(parseXmpCoordinate('51,30.0N', true), 51.5);
    assert.equal(parseXmpCoordinate('0,30,0W', false), -0.5);
    assert.ok(Number.isNaN(parseXmpCoordinate('91,0N', true)));
    assert.ok(Number.isNaN(parseXmpCoordinate('10,0X', true)));
    assert.ok(Number.isNaN(parseXmpCoordinate('abc', false)));
  });

  it('decodes entities and ignores comments, CDATA wrappers and processing instructions', () => {
    const x = parseXmp(
      new TextEncoder().encode(
        xmpPacket(`<!-- note --><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:rights><![CDATA[A & B]]></dc:rights><dc:source>Tom &amp; Jerry &#x41;</dc:source></rdf:Description>`),
      ),
    );
    assert.equal(xmpFirst(x, NS.dc, 'rights'), 'A & B');
    assert.equal(xmpFirst(x, NS.dc, 'source'), 'Tom & Jerry A');
  });

  it('does not hang or throw on hostile input', () => {
    const nasty = ['<'.repeat(100_000), '<a b="'.repeat(10_000), '&'.repeat(200_000), `<x:xmpmeta>${'<a>'.repeat(10_000)}`, '\u0000￿<>'];
    for (const s of nasty) {
      const t0 = Date.now();
      const x = parseXmp(new TextEncoder().encode(s));
      assert.ok(Date.now() - t0 < 2000);
      assert.ok(Array.isArray(x.properties));
    }
  });
});

describe('IPTC, Photoshop resources and ICC', () => {
  it('reads IPTC by-line, place, caption and keywords from Photoshop resources', () => {
    const iptc = iptcDatasets([
      { dataset: 80, value: 'Robin Byline' },
      { dataset: 90, value: 'Sampletown' },
      { dataset: 101, value: 'Exampleland' },
      { dataset: 120, value: 'A caption' },
      { dataset: 25, value: 'k1' },
      { dataset: 25, value: 'k2' },
      { dataset: 118, value: 'robin@example.com' },
    ]);
    const res = new Uint8Array(12 + iptc.length + (iptc.length % 2));
    res.set(ascii('8BIM'));
    new DataView(res.buffer).setUint16(4, 0x0404);
    new DataView(res.buffer).setUint32(8, iptc.length);
    res.set(iptc, 12);
    const { resources } = parsePhotoshopResources(res);
    assert.equal(resources.length, 1);
    const rec = parseIptc(resources[0]!.data);
    assert.deepEqual(rec.byLine, ['Robin Byline']);
    assert.equal(rec.city, 'Sampletown');
    assert.equal(rec.country, 'Exampleland');
    assert.equal(rec.caption, 'A caption');
    assert.deepEqual(rec.keywords, ['k1', 'k2']);
    assert.deepEqual(rec.contact, ['robin@example.com']);
  });

  it('reports truncated IPTC instead of throwing', () => {
    const rec = parseIptc(new Uint8Array([0x1c, 2, 80, 0x00, 0x50, 1, 2]));
    assert.ok(rec.warnings.length > 0);
  });

  it('reads an ICC profile description, class and date', () => {
    const info = parseIcc(iccProfile('My Scanner Profile', 'scnr'));
    assert.equal(info.description, 'My Scanner Profile');
    assert.equal(info.deviceClass, 'scanner');
    assert.equal(info.created, '2026-11-20');
    assert.equal(parseIcc(new Uint8Array(10)).warnings.length, 1);
  });
});

describe('CBOR and DER', () => {
  it('round-trips maps, arrays, tags, byte strings and negative numbers', () => {
    const v = decodeCbor(cbor({ a: 1, b: [-5, 'x', new Uint8Array([1, 2])], c: { tag: 18, value: [null, true] } }));
    assert.ok(isCborMap(v));
    assert.equal(v.get('a'), 1);
    const b = v.get('b') as unknown[];
    assert.equal(b[0], -5);
    assert.deepEqual(b[2], new Uint8Array([1, 2]));
    const c = v.get('c');
    assert.ok(c !== undefined && isTagged(c));
    assert.equal(c.tag, 18);
  });

  it('decodes indefinite-length items, half floats and 64-bit integers', () => {
    // [_ 1, 2] , h'0102' in two chunks, 1.5 as half, 2^60
    const bytes = new Uint8Array([0x9f, 0x01, 0x02, 0xff, 0x5f, 0x41, 0x01, 0x41, 0x02, 0xff, 0xf9, 0x3e, 0x00, 0x1b, 0x10, 0, 0, 0, 0, 0, 0, 0]);
    let r = decodeCborAt(bytes, 0);
    assert.deepEqual(r.value, [1, 2]);
    r = decodeCborAt(bytes, r.end);
    assert.deepEqual(r.value, new Uint8Array([1, 2]));
    r = decodeCborAt(bytes, r.end);
    assert.equal(r.value, 1.5);
    r = decodeCborAt(bytes, r.end);
    assert.equal(r.value, 2n ** 60n);
  });

  it('rejects hostile CBOR: huge lengths, deep nesting, truncation', () => {
    assert.throws(() => decodeCbor(new Uint8Array([0x9a, 0xff, 0xff, 0xff, 0xff])), ParseError);
    assert.throws(() => decodeCbor(new Uint8Array(100).fill(0x81)), ParseError);
    assert.throws(() => decodeCbor(new Uint8Array([0x5a, 0, 0, 0, 10, 1])), ParseError);
    assert.throws(() => decodeCbor(new Uint8Array([0x9f, 0x01])), ParseError);
  });

  it('reads subject, issuer and validity from a DER certificate', () => {
    const der = derCertificate({ subject: { CN: 'Leaf', O: 'Leaf Org', C: 'XX' }, issuer: { CN: 'Root', O: 'Root Org' } });
    const info = parseCertificate(der);
    assert.equal(info.subject.organization, 'Leaf Org');
    assert.equal(info.subject.commonName, 'Leaf');
    assert.equal(info.subject.country, 'XX');
    assert.equal(info.issuer.organization, 'Root Org');
    assert.equal(info.notBefore, '2026-01-01T00:00:00Z');
    assert.throws(() => parseCertificate(der.subarray(0, 20)), ParseError);
  });
});

describe('bounded inflate', () => {
  it('decompresses zlib data and caps the output size', async () => {
    const data = new Uint8Array(deflateSync(new Uint8Array(1_000_000)));
    const r = await inflateBounded(data, 1000);
    assert.ok(r);
    assert.equal(r.bytes.length, 1000);
    assert.equal(r.truncated, true);
    const bad = await inflateBounded(new Uint8Array([1, 2, 3, 4, 5]), 1000);
    assert.ok(bad && bad.failed);
  });
});
