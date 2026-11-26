// Turns collected metadata into plain-language findings with a severity.
// Wording lives in messages.ts; this file only decides what applies.

import { cleanText } from './bytes.ts';
import { signerDisplayName } from './c2pa.ts';
import { c2paText, findingText, fmt, kindLabels, valueLabels, words } from './messages.ts';
import { describeEmbedded, describeTrailing, formatBytes, formatCoordinates, formatDate } from './text.ts';
import {
  severityRank,
  type CollectedMetadata,
  type Finding,
  type FindingId,
  type FindingValue,
  type ImageFormat,
  type Severity,
} from './types.ts';
import { NS, xmpFirst, xmpHas, xmpValues, type XmpData } from './xmp.ts';

const AI_TEXT_KEYWORDS = new Set([
  'parameters',
  'prompt',
  'workflow',
  'dream',
  'sd-metadata',
  'invokeai_metadata',
  'invokeai_graph',
  'generation_data',
  'negative_prompt',
]);

const GCONTAINER_ITEM = 'http://ns.google.com/photos/1.0/container/item/';
const MAX_VALUES_PER_FINDING = 12;

/** Text that looks like AI image-generation settings (Stable Diffusion style). */
export function looksLikeAiParameters(text: string): boolean {
  const t = text.slice(0, 20000);
  return t.includes('Negative prompt:') || (t.includes('Steps:') && (t.includes('Sampler:') || t.includes('CFG scale:')));
}

class FindingBuilder {
  readonly values: FindingValue[] = [];
  private readonly seen = new Set<string>();
  add(label: string, value: string | undefined | null): void {
    if (value === undefined || value === null) return;
    const v = cleanText(value, 160);
    if (v.length === 0) return;
    const key = `${label}\u0000${v.toLowerCase()}`;
    if (this.seen.has(key) || this.values.length >= MAX_VALUES_PER_FINDING) return;
    this.seen.add(key);
    this.values.push({ label, value: v });
  }
  addAll(label: string, values: readonly (string | undefined)[]): void {
    for (const v of values) this.add(label, v);
  }
  get empty(): boolean {
    return this.values.length === 0;
  }
}

function make(id: FindingId, severity: Severity, values: FindingValue[], removable = true): Finding {
  return { id, severity, title: findingText[id].title, detail: findingText[id].detail, values, removable };
}

function allXmp(c: CollectedMetadata, ns: string, name: string): string[] {
  const out: string[] = [];
  for (const x of c.xmp) out.push(...xmpValues(x, ns, name));
  return out;
}

function anyXmp(c: CollectedMetadata, pred: (x: XmpData) => boolean): boolean {
  return c.xmp.some(pred);
}

function textsWithKeyword(c: CollectedMetadata, names: readonly string[]): string[] {
  const lower = names.map((n) => n.toLowerCase());
  return c.texts.filter((t) => lower.includes(t.keyword.toLowerCase())).map((t) => t.value);
}

export function buildFindings(format: ImageFormat, c: CollectedMetadata): Finding[] {
  const findings: Finding[] = [];
  const exif = c.exif;

  // Location
  const gps = c.gps[0];
  if (gps) {
    const f = new FindingBuilder();
    f.add(valueLabels.location, formatCoordinates(gps.latitude, gps.longitude));
    if (gps.altitude !== undefined) f.add(valueLabels.altitude, fmt(words.meters, { value: Math.round(gps.altitude) }));
    if (gps.time !== undefined || gps.date !== undefined) {
      f.add(valueLabels.gpsTime, [gps.date === undefined ? undefined : formatDate(gps.date), gps.time].filter(Boolean).join(' '));
    }
    if (gps.direction !== undefined) f.add(valueLabels.direction, fmt(words.degrees, { value: Math.round(gps.direction) }));
    if (gps.speedKmh !== undefined && gps.speedKmh > 0) f.add(valueLabels.speed, fmt(words.kmh, { value: Math.round(gps.speedKmh) }));
    const sources = [...new Set(c.gps.map((g) => (g.source === 'exif' ? 'EXIF' : g.source === 'xmp' ? 'XMP' : 'Content Credentials')))];
    f.add(valueLabels.locationSources, sources.join(', '));
    findings.push(make('gps', 'high', f.values));
  } else if (exif.some((e) => e.gpsPresent)) {
    findings.push(make('gps-empty', 'low', []));
  }

  // Place names
  {
    const f = new FindingBuilder();
    for (const r of c.iptc) f.addAll(valueLabels.place, [r.sublocation, r.city, r.state, r.country, r.countryCode]);
    for (const name of ['City', 'State', 'Country']) f.addAll(valueLabels.place, allXmp(c, NS.photoshop, name));
    f.addAll(valueLabels.place, allXmp(c, NS.Iptc4xmpCore, 'Location'));
    for (const name of ['Sublocation', 'City', 'ProvinceState', 'CountryName', 'LocationName']) {
      f.addAll(valueLabels.place, allXmp(c, NS.Iptc4xmpExt, name));
    }
    if (!f.empty) findings.push(make('place-names', 'medium', f.values));
  }

  // People
  {
    const f = new FindingBuilder();
    f.addAll(valueLabels.people, allXmp(c, NS.mwgRs, 'Name'));
    f.addAll(valueLabels.people, allXmp(c, NS.MPReg, 'PersonDisplayName'));
    f.addAll(valueLabels.people, allXmp(c, NS.Iptc4xmpExt, 'PersonInImage'));
    for (const v of [...allXmp(c, NS.digiKam, 'TagsList'), ...allXmp(c, NS.lr, 'hierarchicalSubject')]) {
      for (const part of v.split(',')) {
        const p = part.trim();
        if (p.startsWith('People/') || p.startsWith('People|')) f.add(valueLabels.people, p.slice(7));
      }
    }
    if (!f.empty) findings.push(make('people', 'high', f.values));
  }

  // Date and time (shown in one format so EXIF and XMP copies collapse)
  {
    const f = new FindingBuilder();
    const date = (v: string | undefined): string | undefined => (v === undefined ? undefined : formatDate(v));
    const dates = (vs: readonly string[]): string[] => vs.map(formatDate);
    for (const e of exif) {
      f.add(valueLabels.taken, date(e.dateTimeOriginal));
      f.add(valueLabels.digitized, date(e.dateTimeDigitized));
      f.add(valueLabels.modified, date(e.dateTime));
      f.add(valueLabels.timeZone, e.offsetTime);
    }
    f.addAll(valueLabels.taken, dates(allXmp(c, NS.exif, 'DateTimeOriginal')));
    f.addAll(valueLabels.taken, dates(allXmp(c, NS.photoshop, 'DateCreated')));
    f.addAll(valueLabels.taken, dates(allXmp(c, NS.xmp, 'CreateDate')));
    f.addAll(valueLabels.modified, dates(allXmp(c, NS.xmp, 'ModifyDate')));
    for (const r of c.iptc) {
      if (r.dateCreated) f.add(valueLabels.taken, [r.dateCreated, r.timeCreated].filter(Boolean).join(' '));
    }
    f.addAll(valueLabels.taken, dates(textsWithKeyword(c, ['Creation Time'])));
    f.addAll(valueLabels.modified, textsWithKeyword(c, ['tIME']));
    if (!f.empty) findings.push(make('datetime', 'low', f.values));
  }

  // Camera
  {
    const f = new FindingBuilder();
    for (const e of exif) {
      f.add(valueLabels.camera, [e.make, e.model].filter(Boolean).join(' '));
      f.add(valueLabels.lens, [e.lensMake, e.lensModel].filter(Boolean).join(' '));
    }
    const xmake = c.xmp.map((x) => [xmpFirst(x, NS.tiff, 'Make'), xmpFirst(x, NS.tiff, 'Model')].filter(Boolean).join(' '));
    f.addAll(valueLabels.camera, xmake);
    f.addAll(valueLabels.lens, allXmp(c, NS.aux, 'Lens'));
    f.addAll(valueLabels.lens, allXmp(c, NS.exifEX, 'LensModel'));
    f.addAll(valueLabels.camera, textsWithKeyword(c, ['Source']));
    if (!f.empty) findings.push(make('camera', 'low', f.values));
  }

  // Serial numbers
  {
    const f = new FindingBuilder();
    for (const e of exif) {
      f.add(valueLabels.serial, e.bodySerialNumber);
      f.add(valueLabels.lensSerial, e.lensSerialNumber);
    }
    f.addAll(valueLabels.serial, allXmp(c, NS.aux, 'SerialNumber'));
    f.addAll(valueLabels.serial, allXmp(c, NS.exifEX, 'BodySerialNumber'));
    f.addAll(valueLabels.lensSerial, allXmp(c, NS.aux, 'LensSerialNumber'));
    f.addAll(valueLabels.lensSerial, allXmp(c, NS.exifEX, 'LensSerialNumber'));
    if (!f.empty) findings.push(make('serial', 'medium', f.values));
  }

  // Names and contact details
  {
    const f = new FindingBuilder();
    for (const e of exif) {
      f.addAll(valueLabels.name, [e.artist, e.ownerName, e.photographer, e.imageEditor, e.xpAuthor, e.hostComputer]);
      f.add(valueLabels.copyright, e.copyright);
    }
    f.addAll(valueLabels.name, allXmp(c, NS.dc, 'creator'));
    f.addAll(valueLabels.copyright, allXmp(c, NS.dc, 'rights'));
    f.addAll(valueLabels.name, allXmp(c, NS.xmpRights, 'Owner'));
    f.addAll(valueLabels.name, allXmp(c, NS.aux, 'OwnerName'));
    f.addAll(valueLabels.name, allXmp(c, NS.exifEX, 'CameraOwnerName'));
    f.addAll(valueLabels.name, allXmp(c, NS.photoshop, 'Credit'));
    for (const name of ['CiEmailWork', 'CiTelWork', 'CiUrlWork', 'CiAdrExtadr', 'CiAdrCity', 'CiAdrPcode']) {
      f.addAll(valueLabels.contact, allXmp(c, NS.Iptc4xmpCore, name));
    }
    for (const r of c.iptc) {
      f.addAll(valueLabels.name, [...r.byLine, r.credit, r.writer]);
      f.add(valueLabels.copyright, r.copyright);
      f.addAll(valueLabels.contact, r.contact);
    }
    f.addAll(valueLabels.name, textsWithKeyword(c, ['Author', 'Artist']));
    f.addAll(valueLabels.copyright, textsWithKeyword(c, ['Copyright']));
    if (!f.empty) findings.push(make('owner', 'medium', f.values));
  }

  // Software and edit history
  {
    const f = new FindingBuilder();
    for (const e of exif) f.addAll(valueLabels.software, [e.software, e.editingSoftware, e.cameraFirmware]);
    f.addAll(valueLabels.software, allXmp(c, NS.xmp, 'CreatorTool'));
    f.addAll(valueLabels.software, allXmp(c, NS.stEvt, 'softwareAgent'));
    const historySteps = allXmp(c, NS.stEvt, 'action').length;
    if (historySteps > 0) f.add(valueLabels.editHistory, String(historySteps));
    if (anyXmp(c, (x) => xmpHas(x, NS.crs))) f.add(valueLabels.software, 'Adobe Camera Raw / Lightroom settings');
    f.addAll(valueLabels.software, textsWithKeyword(c, ['Software']));
    if (!f.empty) findings.push(make('software', 'low', f.values));
  }

  // Unique IDs
  {
    const f = new FindingBuilder();
    for (const e of exif) f.add(valueLabels.id, e.imageUniqueId);
    for (const name of ['DocumentID', 'OriginalDocumentID', 'InstanceID']) f.addAll(valueLabels.id, allXmp(c, NS.xmpMM, name));
    if (!f.empty) findings.push(make('unique-ids', 'low', f.values));
  }

  // Hidden preview pictures
  {
    const previews = c.embeddedImages.filter((e) =>
      ['exif-thumbnail', 'photoshop-thumbnail', 'jfif-thumbnail', 'xmp-thumbnail', 'mpf-image', 'c2pa-thumbnail', 'trailing-image'].includes(e.source),
    );
    if (previews.length > 0) {
      const f = new FindingBuilder();
      f.add(valueLabels.previews, String(previews.length));
      f.add(valueLabels.parts, [...new Set(previews.map((p) => describeEmbedded(p.source)))].join(', '));
      findings.push(make('thumbnail', 'medium', f.values));
    }
  }

  // Captions, titles, keywords
  {
    const f = new FindingBuilder();
    for (const e of exif) {
      f.addAll(valueLabels.title, [e.imageTitle, e.xpTitle, e.xpSubject]);
      f.addAll(valueLabels.caption, [e.imageDescription, e.xpComment]);
      f.add(valueLabels.keywords, e.xpKeywords);
      if (e.userComment && !looksLikeAiParameters(e.userComment)) f.add(valueLabels.comment, e.userComment);
    }
    f.addAll(valueLabels.title, allXmp(c, NS.dc, 'title'));
    f.addAll(valueLabels.caption, allXmp(c, NS.dc, 'description'));
    f.addAll(valueLabels.title, allXmp(c, NS.photoshop, 'Headline'));
    f.addAll(valueLabels.keywords, allXmp(c, NS.dc, 'subject'));
    for (const r of c.iptc) {
      f.addAll(valueLabels.title, [r.objectName, r.headline]);
      f.addAll(valueLabels.caption, [r.caption, r.specialInstructions]);
      if (r.keywords.length > 0) f.add(valueLabels.keywords, r.keywords.join(', '));
    }
    f.addAll(valueLabels.title, textsWithKeyword(c, ['Title']));
    f.addAll(valueLabels.caption, textsWithKeyword(c, ['Description']));
    if (!f.empty) findings.push(make('description', 'medium', f.values));
  }

  // Comments and other text; AI generation settings
  {
    const handled = new Set(['title', 'description', 'author', 'artist', 'copyright', 'software', 'creation time', 'source', 'time']);
    const f = new FindingBuilder();
    const ai = new FindingBuilder();
    const consider = (label: string, text: string): void => {
      if (looksLikeAiParameters(text)) ai.add(valueLabels.text, text);
      else f.add(label, text);
    };
    for (const t of c.comments) consider(valueLabels.comment, t);
    for (const t of c.texts) {
      const k = t.keyword.toLowerCase();
      if (k === 'time' || k === 'tIME'.toLowerCase()) continue;
      if (AI_TEXT_KEYWORDS.has(k)) {
        ai.add(t.keyword, t.value.length > 0 ? t.value : words.notReadable);
        continue;
      }
      if (handled.has(k)) continue;
      consider(t.keyword, t.value.length > 0 ? t.value : words.notReadable);
    }
    for (const e of exif) if (e.userComment && looksLikeAiParameters(e.userComment)) ai.add(valueLabels.text, e.userComment);
    if (!f.empty) findings.push(make('comment', 'medium', f.values));
    if (!ai.empty) findings.push(make('ai-parameters', 'medium', ai.values));
  }

  // Maker notes
  {
    const total = exif.reduce((a, e) => a + e.makerNoteLength, 0);
    if (total > 0) findings.push(make('makernote', 'medium', [{ label: valueLabels.size, value: formatBytes(total) }]));
  }

  // Motion photo (video hidden in the file)
  {
    const xmpMotion = anyXmp(
      c,
      (x) =>
        xmpFirst(x, NS.GCamera, 'MotionPhoto') === '1' ||
        xmpFirst(x, NS.GCamera, 'MicroVideo') === '1' ||
        xmpValues(x, GCONTAINER_ITEM, 'Semantic').includes('MotionPhoto'),
    );
    const video = c.trailing?.looksLike === 'video';
    if (xmpMotion || video) {
      const values: FindingValue[] = [];
      if (c.trailing && video) values.push({ label: valueLabels.size, value: formatBytes(c.trailing.length) });
      findings.push(make('motion-photo', 'high', values));
    }
  }

  // Depth map or original image
  {
    const parts = c.embeddedImages.filter((e) => e.source === 'xmp-depth' || e.source === 'xmp-original');
    if (parts.length > 0) {
      findings.push(make('depth-or-original', 'medium', [{ label: valueLabels.parts, value: String(parts.length) }]));
    }
  }

  // Extra data after the end of the picture
  if (c.trailing) {
    const sev: Severity = c.trailing.looksLike === 'zeros' ? 'low' : 'medium';
    findings.push(
      make('extra-data', sev, [
        { label: valueLabels.size, value: formatBytes(c.trailing.length) },
        { label: valueLabels.kind, value: describeTrailing(c.trailing.looksLike) },
      ]),
    );
  }

  // Color profile
  if (c.icc.length > 0) {
    const f = new FindingBuilder();
    for (const p of c.icc) {
      f.add(valueLabels.profile, p.description);
      f.add(valueLabels.device, [p.deviceManufacturer, p.deviceModel].filter(Boolean).join(' '));
      f.add(valueLabels.created, p.created);
    }
    findings.push(make('color-profile', 'low', f.values));
  }

  // Content Credentials
  if (c.c2pa) {
    const s = c.c2pa;
    const f = new FindingBuilder();
    f.add(valueLabels.signedBy, signerDisplayName(s) ?? words.notReadable);
    const issuer = s.signer?.issuer;
    if (issuer) f.add(valueLabels.issuedBy, issuer.organization ?? issuer.commonName);
    f.add(valueLabels.madeWith, s.claimGenerator);
    if (s.aiGenerated) f.add(valueLabels.aiGenerated, words.yes);
    if (s.cameraCapture) f.add(valueLabels.cameraCapture, words.yes);
    const extras: string[] = [];
    if (s.hasThumbnail) extras.push(words.c2paThumbnail);
    if (s.hasLocation) extras.push(words.c2paLocation);
    if (s.hasIdentity) extras.push(words.c2paIdentity);
    if (s.ingredientCount > 0) extras.push(fmt(words.c2paIngredients, { count: s.ingredientCount }));
    if (extras.length > 0) f.add(valueLabels.contains, extras.join(', '));
    for (const p of s.problems.slice(0, 2)) f.add(valueLabels.problem, p);
    const sev: Severity = s.hasIdentity || s.hasLocation ? 'medium' : 'low';
    const finding = make('content-credentials', sev, f.values);
    finding.detail = `${finding.detail} ${c2paText.removedOnClean}`;
    findings.push(finding);
  }

  // Anything else we found but cannot explain
  {
    const f = new FindingBuilder();
    for (const u of c.unknownBlocks) f.add(valueLabels.parts, u);
    for (const b of c.blocks) if (b.kind === 'mpf' || b.kind === 'xmp-extended') f.add(valueLabels.parts, b.kind === 'mpf' ? 'MPF' : 'extended XMP');
    for (const e of c.exif) if (e.warnings.length > 0) f.add(valueLabels.parts, 'EXIF data that could not be fully read');
    for (const x of c.xmp) if (x.warnings.length > 0) f.add(valueLabels.parts, 'XMP data that could not be fully read');
    // Fail safe: a metadata block that produced no other finding must still be
    // reported, so a file holding hidden data is never called "safe".
    if (findings.length === 0 && f.empty) {
      const onlyOrientationExif = c.exif.length > 0 && c.exif.every((e) => e.orientationOnly);
      for (const b of c.blocks) {
        if (b.kind === 'jfif' || b.kind === 'adobe') continue;
        if (b.kind === 'exif' && onlyOrientationExif) continue;
        f.add(valueLabels.parts, `${b.container} (${kindLabels[b.kind] ?? b.kind})`);
      }
    }
    if (!f.empty) findings.push(make('other-metadata', 'low', f.values));
  }

  // Problems reading the file
  if (c.errors.length > 0) {
    findings.push(make('damaged', 'medium', [{ label: valueLabels.problem, value: c.errors[0]! }], false));
  }
  if (format === 'heic' || format === 'avif') {
    findings.push(make('needs-conversion', 'medium', [{ label: valueLabels.format, value: format.toUpperCase() }], false));
  } else if (format === 'gif' || format === 'tiff' || format === 'unknown') {
    findings.push(make('unsupported', 'medium', [{ label: valueLabels.format, value: format.toUpperCase() }], false));
  }

  // Not removable by lossless strip when the format needs conversion.
  if (format === 'heic' || format === 'avif') {
    for (const f of findings) if (f.id !== 'needs-conversion') f.removable = false;
  }

  findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  return findings;
}
