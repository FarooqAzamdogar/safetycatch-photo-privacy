# Architecture

```
                 +-------------------------------+
                 |  src/lib  (pure TypeScript)   |
                 |  inspect / strip / verify     |
                 |  parsers, findings, messages  |
                 |  redaction + geometry helpers |
                 +-------------------------------+
                      ^                    ^
        Node.js       |                    |      Browser
  +------------------------+     +------------------------------+
  | src/cli  (safetycatch-photo)    |     | src/app  (PWA)               |
  | files, folders, JSON   |     | UI, canvas, MediaPipe faces, |
  | c2pa-wasm from         |     | c2pa-wasm (lazy), service    |
  | node_modules           |     | worker, CSP                  |
  +------------------------+     +------------------------------+
```

The library never imports Node APIs (a test enforces it), so the same code
explains and cleans photos in the CLI and in the browser.

## Library data flow

1. `detectFormat()` looks at magic bytes (never the file name).
2. A format module (`jpeg.ts`, `png.ts`, `webp.ts`, `heif.ts`) splits the file
   into segments / chunks / boxes and classifies each one as picture data or a
   `BlockKind` of metadata.
3. `collect.ts` decodes the metadata into one `CollectedMetadata` record:
   EXIF (`exif.ts`), XMP (`xmp.ts`), IPTC and Photoshop resources (`iptc.ts`),
   ICC (`icc.ts`), Content Credentials (`jumbf.ts` + `cbor.ts` + `der.ts` →
   `c2pa.ts`), comments, PNG text, embedded images and trailing data.
4. `findings.ts` turns that into plain-language `Finding`s with a severity;
   all wording comes from `messages.ts`.
5. `inspect()` returns an `InspectReport` (risk = highest severity; never
   "safe" when the file was not fully read).

`strip()` uses the same splitters and keeps only picture data (copied byte for
byte), then re-assembles the file. `verify()` re-parses a file and passes it
only if every part is on the allow-list.

### Hostile-input rules

- All reads go through `bytes.ts` helpers that bounds-check and throw
  `ParseError`.
- Counts, sizes, nesting depth and the number of directories/boxes are capped;
  EXIF IFD loops are detected; compressed PNG text is inflated with an output
  cap (`inflate.ts`), so zip bombs stop early.
- XMP is read by a linear tokenizer (no regex backtracking, entity lookahead
  capped), not a full XML parser.
- Splitters return an `error` instead of throwing; `inspect()` turns errors
  into a "could not read the whole file" finding; `strip()` refuses damaged
  files.
- Robustness tests truncate every fixture at hundreds of lengths and apply
  hundreds of random corruptions per format.

### What is kept and removed

| Format | Kept (picture) | Removed |
|---|---|---|
| JPEG | SOF/DQT/DHT/DRI/SOS + scan data, APP14 "Adobe" (color transform), a minimal JFIF header; ICC only with `keepIcc`; a one-tag Orientation EXIF when rotated | EXIF (incl. IFD1 thumbnail, GPS, maker notes), XMP + extended XMP, IPTC/Photoshop, ICC, MPF, FlashPix, Ducky, JUMBF/C2PA, all other APPn, COM, JFIF/JFXX thumbnails, everything after EOI (Motion Photo video, extra images, Samsung trailers) |
| PNG | IHDR, PLTE, IDAT, IEND, tRNS, gAMA, cHRM, sRGB, sBIT, bKGD, pHYs, cICP, mDCv, cLLi, acTL/fcTL/fdAT, sTER; iCCP only with `keepIcc`; minimal eXIf when rotated; unknown *critical* chunks (flagged by verify) | tEXt/zTXt/iTXt (incl. XMP and raw profiles), eXIf, tIME, iCCP, caBX, all unknown ancillary chunks, data after IEND |
| WebP | VP8X (flags rewritten), VP8, VP8L, ALPH, ANIM, ANMF; ICCP only with `keepIcc`; minimal EXIF when rotated | EXIF, XMP, C2PA, unknown chunks, data after the RIFF container; RIFF size recomputed |

## The orientation decision

Phones store many photos sideways with EXIF Orientation 2–8. Options were:
(a) drop all EXIF — photos appear sideways (unacceptable);
(b) rotate pixels losslessly — impossible in general for JPEG without
re-encoding (partial MCUs), and complex;
(c) keep a **minimal EXIF holding only the Orientation tag** (26-byte TIFF).

We chose (c) for lossless cleaning in both front ends: it reveals nothing about
the person, every viewer honours it, and `verify` accepts exactly that block.
`--drop-orientation` / `keepOrientation: false` removes it. When the app
redraws a photo (redaction, conversion), the browser applies the rotation while
drawing to the canvas, so the output has upright pixels and no EXIF at all.
Both paths are tested in a real browser by the smoke test.

## Content Credentials

Two layers:

1. **Structural reading (our code, every platform):** JUMBF boxes are
   reassembled from JPEG APP11 segments (any order), PNG `caBX`, WebP `C2PA` or
   the HEIF C2PA `uuid` box. The active (last) manifest's claim (CBOR) gives the
   generator and title; the COSE_Sign1 signature's `x5chain` gives the signing
   certificate, whose subject organization/common name is shown as "signed by".
   Assertions give actions (AI-generated or camera capture via IPTC digital
   source types), thumbnails, location (`stds.exif`), identity (`cawg.identity`)
   and ingredients.
2. **Cryptographic validation (CAI SDK):** `@contentauth/c2pa-wasm`
   (`WasmReader.fromBytes`) with settings that disable trust checking, remote
   manifests and OCSP. `c2pa-validation.ts` maps the SDK's JSON to
   `valid` / `changed` / `invalid` / `none` / `error` with plain wording. Trust
   is not checked because no trust list is bundled; the UI says so.

The tests sign a synthetic photo at test time with a throwaway P-256
certificate chain (built with WebCrypto, nothing stored), check that the SDK
reports it intact, that flipping one picture byte is reported as "changed",
and that our own reader agrees with the SDK about the signer.

## Redaction

`redact.ts` works on RGBA buffers: solid fill, or pixelation with at most ~6
blocks across the shorter side, each block set to its mean color plus up to
±48 per channel of noise from `crypto.getRandomValues`. The app draws the full
resolution photo (capped at 16.7 MP for iOS) on a canvas, applies redaction to
the covered regions' pixels, re-encodes (JPEG/PNG/WebP), runs `strip()` on the
encoder output and `verify()` on the result.

## Face detection

MediaPipe Tasks Vision `FaceDetector` with the BlazeFace short-range model,
CPU delegate, served from `dist/app/vendor/mediapipe` and `dist/app/models`.
Because the model only finds faces that are large in its 128×128 input, the
app runs it on the whole photo and on overlapping 2×2 and 3×3 tiles (when the
photo is big enough), maps results back, merges overlaps into their union
(covering more is safer than covering less) and pads each box to include hair
and chin. The UI always warns that faces can be missed.

MediaPipe 1.x has a built-in usage logger that POSTs statistics to
`odml.pa.googleapis.com` every minute. `scripts/build.ts` replaces that URL with
an inert `about:blank#…` URL (and fails the build if the URL is not found
exactly once, so upgrades get reviewed). The CSP and service worker block it
regardless; the smoke test asserts that no request leaves the app's origin.

## PWA

- `index.html` is a template filled from the message catalog at build time;
  the CSP is defined once in `src/app/csp.ts` and used for the `<meta>` tag,
  `_headers` and the dev server.
- Code-split bundle: the core app is about 0.14 MB (9 files, about 53 KiB
  with Brotli). Two add-ons load on demand: the face finder (MediaPipe chunk,
  loader script, WebAssembly and BlazeFace model, about 15 MB) and the C2PA
  checker (chunk and WebAssembly, about 9 MB). See
  [PERFORMANCE.md](PERFORMANCE.md) for measured sizes.
- The service worker precaches only the core files. Each add-on is stored the
  first time it is used, in its own cache named after a hash of its files
  (`safetycatch-photo-faces-<hash>`, `safetycatch-photo-c2pa-<hash>`), so it then works offline
  and survives app updates that do not change it. The page shows a one-time
  "downloaded (about N MB)" notice. The worker serves everything cache-first
  (storing a new copy while the page reads the response, so a 14 MB file is not
  held in memory twice), answers navigations with the cached `index.html`, and
  refuses all cross-origin and non-GET requests. The core cache name includes
  a hash of all shipped files, so updates replace old caches. The build fails
  if a file under `vendor/` or `models/` belongs to no add-on, or if app code
  ends up in an add-on chunk.
- MediaPipe 1.2 ships two WebAssembly builds that differ only in how the
  loader starts (classic script or ES module); both need WebAssembly SIMD, and
  only the classic one is copied. Before downloading the face finder the app
  checks for SIMD with a 31-byte test module, so browsers without it (Safari
  before 16.4) do not download 15 MB they cannot run.

## CLI

`src/cli/run.ts` exposes `run(argv, io)` returning an exit code (tested
in-process), and `main.ts` wires it to the process. Outputs are written with
the `wx` flag (never overwrite unless `--force`), then read back from disk and
verified. `fetch` is replaced with a rejecting stub at start-up.

## Testing

- `node --test` runs TypeScript test files directly (type stripping).
- Fixtures are generated in `test/helpers/`: valid tiny JPEG (custom Huffman
  tables), PNG (zlib), WebP (VP8L 1×1), TIFF/EXIF builder, XMP, IPTC, ICC,
  CBOR/DER/JUMBF builders, a signed C2PA photo, and a drawn cartoon face.
- `scripts/smoke-browser.ts` drives headless Chrome over the DevTools
  Protocol: install (core files only), first use of the face finder and the
  C2PA checker while online (one-time notice, add-on caches filled), go
  offline by stopping the server, pick photos, check findings, orientation,
  lossless and redacted outputs, face detection on a drawn face, C2PA
  validation from the offline cache, zero foreign requests and zero CSP
  violations. `scripts/browser.ts` starts the browser with a temporary
  profile and always kills its whole process tree and deletes the profile
  (retrying while Windows holds file locks), also on failure or Ctrl+C; the
  next run removes leftovers of a run that was killed outright.
