// Reads a C2PA (Content Credentials) manifest store well enough to explain it:
// who signed it (from the signing certificate), which app made the claim, what
// actions were recorded (including "made with AI"), and whether it carries a
// thumbnail, location or identity data. This is structural reading only: it
// does not check signatures. See c2pa-validation.ts for that.

import { cleanText, decodeUtf8 } from './bytes.ts';
import { decodeCbor, isCborMap, isTagged, mapGet, mapString, type CborValue } from './cbor.ts';
import { parseCertificate } from './der.ts';
import { JUMBF_TYPES, boxPayload, parseJumbfBoxes, type JumbfBox } from './jumbf.ts';
import type { C2paAction, C2paSummary, EmbeddedImage, GpsInfo } from './types.ts';
import { parseXmpCoordinate } from './xmp.ts';

const AI_SOURCE_TYPES = ['trainedAlgorithmicMedia', 'compositeWithTrainedAlgorithmicMedia'];
const CAPTURE_SOURCE_TYPES = ['digitalCapture', 'computationalCapture'];
const MAX_JSON = 1_000_000;

export interface C2paReadResult {
  summary: C2paSummary;
  thumbnails: EmbeddedImage[];
  gps: GpsInfo | null;
}

function baseLabel(label: string): string {
  // Assertion labels may carry an instance suffix such as "c2pa.actions__1".
  const i = label.indexOf('__');
  return i > 0 ? label.slice(0, i) : label;
}

function contentBox(box: JumbfBox, type: string): JumbfBox | undefined {
  return box.children?.find((c) => c.type === type);
}

function isManifest(box: JumbfBox): boolean {
  return (
    box.type === 'jumb' &&
    (box.typeUuid === JUMBF_TYPES.manifest ||
      box.typeUuid === JUMBF_TYPES.updateManifest ||
      (box.label !== undefined && box.label.startsWith('urn:')))
  );
}

function sourceTypeName(v: string): string {
  const slash = v.lastIndexOf('/');
  return slash >= 0 ? v.slice(slash + 1) : v;
}

function agentName(v: CborValue): string | undefined {
  if (typeof v === 'string') return cleanText(v, 120);
  const name = mapString(v, 'name');
  if (name === undefined) return undefined;
  const version = mapString(v, 'version');
  return cleanText(version ? `${name} ${version}` : name, 120);
}

function readActions(value: CborValue): C2paAction[] {
  const list = mapGet(value, 'actions');
  if (!Array.isArray(list)) return [];
  const out: C2paAction[] = [];
  for (const a of list.slice(0, 100)) {
    const action = mapString(a, 'action');
    if (action === undefined) continue;
    const entry: C2paAction = { action: cleanText(action, 80) };
    const dst = mapString(a, 'digitalSourceType');
    if (dst) entry.digitalSourceType = cleanText(dst, 200);
    const agent = agentName(mapGet(a, 'softwareAgent'));
    if (agent) entry.softwareAgent = agent;
    const when = mapString(a, 'when');
    if (when) entry.when = cleanText(when, 40);
    out.push(entry);
  }
  return out;
}

/** Searches a decoded JSON/CBOR tree for GPS keys (as used in stds.exif assertions). */
function findGpsStrings(v: unknown, depth = 0): { lat?: string; lon?: string; any: boolean } {
  const result: { lat?: string; lon?: string; any: boolean } = { any: false };
  const visit = (node: unknown, d: number): void => {
    if (d > 12 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const x of node.slice(0, 500)) visit(x, d + 1);
      return;
    }
    const entries: [unknown, unknown][] =
      node instanceof Map ? [...node.entries()] : typeof node === 'object' && !(node instanceof Uint8Array) ? Object.entries(node) : [];
    for (const [k, val] of entries.slice(0, 500)) {
      if (typeof k === 'string' && k.includes('GPS')) {
        result.any = true;
        if (k.endsWith('GPSLatitude') && typeof val === 'string') result.lat = val;
        if (k.endsWith('GPSLongitude') && typeof val === 'string') result.lon = val;
      }
      visit(val, d + 1);
    }
  };
  visit(v, depth);
  return result;
}

function decodeContent(store: Uint8Array, box: JumbfBox): unknown {
  const cbor = contentBox(box, 'cbor');
  if (cbor) {
    try {
      return decodeCbor(boxPayload(store, cbor));
    } catch {
      return undefined;
    }
  }
  const json = contentBox(box, 'json');
  if (json) {
    const payload = boxPayload(store, json);
    if (payload.length > MAX_JSON) return undefined;
    try {
      return JSON.parse(decodeUtf8(payload)) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function x5chainFrom(header: CborValue): Uint8Array | undefined {
  const v = mapGet(header, 33) ?? mapGet(header, 'x5chain');
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v) && v[0] instanceof Uint8Array) return v[0];
  return undefined;
}

function readSigner(store: Uint8Array, sigBox: JumbfBox, problems: string[]): C2paSummary['signer'] {
  const cbor = contentBox(sigBox, 'cbor');
  if (!cbor) {
    problems.push('signature box has no CBOR content');
    return undefined;
  }
  let cose: CborValue;
  try {
    cose = decodeCbor(boxPayload(store, cbor));
  } catch {
    problems.push('signature could not be read');
    return undefined;
  }
  if (isTagged(cose)) cose = cose.value;
  if (!Array.isArray(cose) || cose.length < 4) {
    problems.push('signature is not a COSE_Sign1 structure');
    return undefined;
  }
  let cert: Uint8Array | undefined;
  const prot = cose[0];
  if (prot instanceof Uint8Array && prot.length > 0) {
    try {
      cert = x5chainFrom(decodeCbor(prot));
    } catch {
      problems.push('signature header could not be read');
    }
  }
  cert ??= x5chainFrom(cose[1] ?? null);
  if (!cert) {
    problems.push('signature has no certificate');
    return undefined;
  }
  try {
    const info = parseCertificate(cert);
    const signer: NonNullable<C2paSummary['signer']> = { subject: info.subject, issuer: info.issuer };
    if (info.notBefore) signer.notBefore = info.notBefore;
    if (info.notAfter) signer.notAfter = info.notAfter;
    return signer;
  } catch {
    problems.push('signing certificate could not be read');
    return undefined;
  }
}

/** Reads a C2PA manifest store (a JUMBF superbox). Never throws. */
export function readC2pa(store: Uint8Array, source: C2paSummary['source']): C2paReadResult {
  const summary: C2paSummary = {
    source,
    byteLength: store.length,
    manifestCount: 0,
    actions: [],
    aiGenerated: false,
    cameraCapture: false,
    assertionLabels: [],
    hasThumbnail: false,
    ingredientCount: 0,
    hasIdentity: false,
    hasLocation: false,
    problems: [],
  };
  const thumbnails: EmbeddedImage[] = [];
  let gps: GpsInfo | null = null;
  let boxes: JumbfBox[];
  try {
    boxes = parseJumbfBoxes(store);
  } catch (e) {
    summary.problems.push(e instanceof Error ? e.message : 'could not read the credentials');
    return { summary, thumbnails, gps };
  }
  const root = boxes.find((b) => b.type === 'jumb');
  if (!root || !(root.label === 'c2pa' || root.typeUuid === JUMBF_TYPES.manifestStore)) {
    summary.problems.push('this is not a C2PA manifest store');
    return { summary, thumbnails, gps };
  }
  const manifests = (root.children ?? []).filter(isManifest);
  summary.manifestCount = manifests.length;
  const active = manifests[manifests.length - 1];
  if (!active) {
    summary.problems.push('the manifest store is empty');
    return { summary, thumbnails, gps };
  }
  if (active.label) summary.activeManifestLabel = cleanText(active.label, 120);
  const parts = active.children ?? [];
  const byLabel = (pred: (l: string) => boolean): JumbfBox | undefined =>
    parts.find((p) => p.type === 'jumb' && p.label !== undefined && pred(p.label));

  // Claim
  const claimBox = byLabel((l) => l === 'c2pa.claim' || l === 'c2pa.claim.v2') ?? parts.find((p) => p.typeUuid === JUMBF_TYPES.claim);
  if (claimBox) {
    const claim = decodeContent(store, claimBox) as CborValue;
    if (isCborMap(claim)) {
      const gen = mapString(claim, 'claim_generator');
      const info = mapGet(claim, 'claim_generator_info');
      const infoName = Array.isArray(info) ? agentName(info[0] ?? null) : agentName(info ?? null);
      const generator = infoName ?? (gen ? cleanText(gen, 120) : undefined);
      if (generator) summary.claimGenerator = generator;
      const title = mapString(claim, 'dc:title') ?? mapString(claim, 'title');
      if (title) summary.title = cleanText(title, 120);
    } else {
      summary.problems.push('claim could not be read');
    }
  } else {
    summary.problems.push('manifest has no claim');
  }

  // Signature
  const sigBox = byLabel((l) => l === 'c2pa.signature') ?? parts.find((p) => p.typeUuid === JUMBF_TYPES.claimSignature);
  if (sigBox) {
    const signer = readSigner(store, sigBox, summary.problems);
    if (signer) summary.signer = signer;
  } else {
    summary.problems.push('manifest has no signature');
  }

  // Assertions
  const assertionStore = byLabel((l) => l === 'c2pa.assertions') ?? parts.find((p) => p.typeUuid === JUMBF_TYPES.assertionStore);
  for (const a of assertionStore?.children ?? []) {
    if (a.type !== 'jumb' || a.label === undefined) continue;
    const label = baseLabel(a.label);
    if (summary.assertionLabels.length < 100) summary.assertionLabels.push(cleanText(a.label, 120));
    if (label === 'c2pa.actions' || label === 'c2pa.actions.v2') {
      const content = decodeContent(store, a) as CborValue;
      for (const act of readActions(content)) {
        if (summary.actions.length < 100) summary.actions.push(act);
      }
    } else if (label.startsWith('c2pa.thumbnail.')) {
      summary.hasThumbnail = true;
      const data = contentBox(a, 'bidb');
      if (data && thumbnails.length < 8) {
        const bytes = boxPayload(store, data);
        const mime = label.endsWith('.png') ? 'image/png' : label.endsWith('.jpeg') || label.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream';
        thumbnails.push({ source: 'c2pa-thumbnail', mime, byteLength: bytes.length, data: bytes });
      }
    } else if (label.startsWith('c2pa.ingredient')) {
      summary.ingredientCount++;
    } else if (label.startsWith('cawg.identity') || label === 'stds.schema-org.CreativeWork') {
      summary.hasIdentity = true;
    } else if (label === 'stds.exif' || label === 'c2pa.metadata' || label === 'cawg.metadata') {
      const content = decodeContent(store, a);
      const found = findGpsStrings(content);
      if (found.any) summary.hasLocation = true;
      if (found.lat !== undefined && found.lon !== undefined && gps === null) {
        const lat = parseXmpCoordinate(found.lat, true);
        const lon = parseXmpCoordinate(found.lon, false);
        if (Number.isFinite(lat) && Number.isFinite(lon)) gps = { latitude: lat, longitude: lon, source: 'c2pa' };
      }
    }
  }
  for (const act of summary.actions) {
    if (!act.digitalSourceType) continue;
    const name = sourceTypeName(act.digitalSourceType);
    if (AI_SOURCE_TYPES.includes(name)) summary.aiGenerated = true;
    if (CAPTURE_SOURCE_TYPES.includes(name)) summary.cameraCapture = true;
  }
  return { summary, thumbnails, gps };
}

/** Human-readable signer name: certificate organization, else common name. */
export function signerDisplayName(s: C2paSummary): string | undefined {
  const subj = s.signer?.subject;
  if (!subj) return undefined;
  return subj.organization ?? subj.commonName;
}
