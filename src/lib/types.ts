// Public types shared by the library, the CLI and the PWA.

/** ActionGuard-wide severity scale. */
export type Severity = 'safe' | 'low' | 'medium' | 'high' | 'critical';

export const SEVERITY_ORDER: readonly Severity[] = ['safe', 'low', 'medium', 'high', 'critical'];

export function severityRank(s: Severity): number {
  return SEVERITY_ORDER.indexOf(s);
}

export function maxSeverity(a: Severity, b: Severity): Severity {
  return severityRank(a) >= severityRank(b) ? a : b;
}

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'heic' | 'avif' | 'gif' | 'tiff' | 'unknown';

/** What kind of hidden information a block of bytes holds. */
export type BlockKind =
  | 'exif'
  | 'xmp'
  | 'xmp-extended'
  | 'iptc'
  | 'photoshop'
  | 'icc'
  | 'c2pa'
  | 'comment'
  | 'text'
  | 'time'
  | 'jfif'
  | 'jfif-thumbnail'
  | 'jfxx'
  | 'mpf'
  | 'adobe'
  | 'ducky'
  | 'flashpix'
  | 'app'
  | 'trailing'
  | 'unknown';

/** One metadata segment, chunk or box found in a file. */
export interface MetadataBlock {
  kind: BlockKind;
  /** Container-level name, e.g. "APP1", "eXIf", "EXIF", "XMP ". */
  container: string;
  /** Offset of the segment/chunk in the file. */
  offset: number;
  /** Total size in bytes, including headers. */
  length: number;
}

export interface GpsInfo {
  latitude: number;
  longitude: number;
  altitude?: number;
  /** "HH:MM:SS" UTC time from the GPS receiver, when present. */
  time?: string;
  date?: string;
  /** Compass direction the camera was pointing (degrees). */
  direction?: number;
  /** Speed of the device when the photo was taken (km/h, converted). */
  speedKmh?: number;
  source: 'exif' | 'xmp' | 'c2pa';
}

export type EmbeddedImageSource =
  | 'exif-thumbnail'
  | 'photoshop-thumbnail'
  | 'jfif-thumbnail'
  | 'xmp-thumbnail'
  | 'xmp-depth'
  | 'xmp-original'
  | 'mpf-image'
  | 'c2pa-thumbnail'
  | 'trailing-image'
  | 'trailing-video';

export interface EmbeddedImage {
  source: EmbeddedImageSource;
  mime: string;
  byteLength: number;
  /** Bytes of the embedded image when they can be shown directly (a view into the file). */
  data?: Uint8Array;
}

export interface C2paAction {
  action: string;
  digitalSourceType?: string;
  softwareAgent?: string;
  when?: string;
}

export interface CertificateName {
  commonName?: string;
  organization?: string;
  organizationalUnit?: string;
  country?: string;
}

export interface C2paSigner {
  subject: CertificateName;
  issuer: CertificateName;
  notBefore?: string;
  notAfter?: string;
}

export interface C2paSummary {
  /** Where the manifest store was found. */
  source: 'jpeg-app11' | 'png-cabx' | 'webp-c2pa' | 'heif-uuid';
  byteLength: number;
  manifestCount: number;
  activeManifestLabel?: string;
  claimGenerator?: string;
  title?: string;
  signer?: C2paSigner;
  actions: C2paAction[];
  /** An action says the content was made or changed with AI (IPTC digital source type). */
  aiGenerated: boolean;
  /** An action says the content was captured by a camera. */
  cameraCapture: boolean;
  assertionLabels: string[];
  hasThumbnail: boolean;
  ingredientCount: number;
  hasIdentity: boolean;
  hasLocation: boolean;
  /** Problems reading the structure (not cryptographic validation). */
  problems: string[];
}

export interface FindingValue {
  label: string;
  value: string;
}

export type FindingId =
  | 'gps'
  | 'gps-empty'
  | 'place-names'
  | 'people'
  | 'datetime'
  | 'camera'
  | 'serial'
  | 'owner'
  | 'software'
  | 'unique-ids'
  | 'thumbnail'
  | 'description'
  | 'comment'
  | 'ai-parameters'
  | 'makernote'
  | 'motion-photo'
  | 'depth-or-original'
  | 'extra-data'
  | 'color-profile'
  | 'content-credentials'
  | 'other-metadata'
  | 'damaged'
  | 'unsupported'
  | 'needs-conversion';

export interface Finding {
  id: FindingId;
  severity: Severity;
  title: string;
  detail: string;
  values: FindingValue[];
  /** True when `strip` (or conversion in the PWA) removes this. */
  removable: boolean;
}

export interface Dimensions {
  width: number;
  height: number;
}

/** Everything the parsers collected, before it is turned into plain-language findings. */
export type TrailingKind = 'jpeg' | 'video' | 'samsung' | 'zeros' | 'unknown';

export interface CollectedMetadata {
  blocks: MetadataBlock[];
  exif: import('./exif.ts').ExifSummary[];
  xmp: import('./xmp.ts').XmpData[];
  iptc: import('./iptc.ts').IptcRecord[];
  icc: import('./icc.ts').IccInfo[];
  c2pa: C2paSummary | null;
  /** Every GPS position found, in priority order (EXIF, XMP, Content Credentials). */
  gps: GpsInfo[];
  comments: string[];
  texts: { keyword: string; value: string }[];
  embeddedImages: EmbeddedImage[];
  trailing: { offset: number; length: number; looksLike: TrailingKind } | null;
  unknownBlocks: string[];
  dimensions: Dimensions | null;
  orientation: number | null;
  /** Structural errors: the file could not be fully read. */
  errors: string[];
  warnings: string[];
}

export interface StripOptions {
  /** Keep the ICC color profile (removed by default). */
  keepIcc?: boolean;
  /**
   * Keep a minimal EXIF block holding only the Orientation tag when the photo
   * is rotated (default true), so viewers do not show it sideways.
   */
  keepOrientation?: boolean;
}

export interface RemovedItem {
  kind: BlockKind;
  container: string;
  bytes: number;
}

export interface StripResult {
  format: ImageFormat;
  bytes: Uint8Array;
  removed: RemovedItem[];
  /** EXIF orientation found in the original (null when absent). */
  orientation: number | null;
  /** True when a one-tag Orientation EXIF block was written. */
  orientationKept: boolean;
  iccKept: boolean;
  notes: string[];
}

export interface VerifyProblem {
  kind: BlockKind | 'flags' | 'unreadable' | 'unsupported';
  container: string;
  message: string;
}

export interface VerifyResult {
  format: ImageFormat;
  ok: boolean;
  problems: VerifyProblem[];
  notes: string[];
}

export interface InspectReport {
  format: ImageFormat;
  /** True when this tool can remove metadata from this format without re-encoding. */
  canStripLosslessly: boolean;
  fileSize: number;
  dimensions: Dimensions | null;
  /** EXIF orientation 1-8, or null when absent. */
  orientation: number | null;
  /** Highest severity among findings ("safe" only when nothing was found and the file was fully read). */
  risk: Severity;
  /** False when part of the file could not be read; then the result is never "safe". */
  complete: boolean;
  findings: Finding[];
  gps: GpsInfo | null;
  embeddedImages: EmbeddedImage[];
  contentCredentials: C2paSummary | null;
  blocks: MetadataBlock[];
  warnings: string[];
  errors: string[];
}
