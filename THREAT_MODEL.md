# Threat model

## What we protect (assets)

1. **The person's privacy when sharing a photo:** location, time, identity,
   device, contacts, people in the picture, and anything cropped out.
2. **The photos themselves:** they must never leave the device through this tool.
3. **Trust in the tool's answers:** "clean", "safe" and "intact" must never be
   said when they are not true.

## Who might attack, and how

| Attacker | Goal | Examples |
|---|---|---|
| **Viewer of a shared photo** (stalker, abuser, harasser, doxxer, curious stranger) | Learn where/when/who from the file | Reads GPS, serial numbers, names, thumbnails, Motion Photo video, people tags |
| **Platform or data broker** | Link photos to a person or device | Serial numbers, unique IDs, camera fingerprints in metadata |
| **Crafter of hostile files** | Crash, hang or trick the tool | Truncated files, huge declared sizes, IFD loops, zip bombs in PNG text, deeply nested JUMBF/CBOR, malformed XML, fake C2PA manifests |
| **Forger** | Make a fake look authentic, or a real photo look fake | Fake or tampered Content Credentials |
| **Supply-chain attacker** | Run code in the app or exfiltrate photos | Compromised npm package or model file, CDN tampering |
| **Someone undoing redaction** | Recover hidden faces or text | De-blurring, de-pixelation, reading data outside the visible box |

## Trust boundaries

- **Photo bytes → parsers:** fully untrusted. All parsers are bounds-checked,
  capped (counts, sizes, depth), loop-protected, and fuzz-tested with
  truncation and random corruption. Inspection never throws; stripping refuses
  damaged files instead of writing half-cleaned ones.
- **App page → network:** none. CSP `default-src 'none'`, `connect-src 'self'`,
  no inline/remote scripts; the service worker blocks all foreign and non-GET
  requests; MediaPipe's usage-logging URL is replaced at build time; the build
  scans for remote hosts.
- **Third-party code → our page:** MediaPipe and c2pa-wasm run in the page.
  They are pinned to exact versions, served locally (no CDN), the model file is
  checksum-verified at build time, and the CSP blocks any attempt to call home.
- **CLI → file system:** reads only the paths given, writes only new files
  (`wx` mode unless `--force`), never overwrites the original, does not follow
  symbolic links inside folders, and sanitizes control characters in printed
  names. `fetch` is disabled.

## Design decisions that answer the threats

- **Allow-list stripping and verification:** keep only what the picture needs;
  anything unrecognized is removed by `strip` and fails `verify`.
- **Fail safe:** damaged, unsupported or unreadable → "could not read the whole
  file", never "safe".
- **Thumbnails and extras:** EXIF/Photoshop/JFIF/MPF thumbnails, trailing data
  (Motion Photo video, extra images), extended XMP (depth maps, originals) and
  C2PA thumbnails are detected, shown to the user and removed.
- **Irreversible redaction:** solid fill by default, or very large pixel blocks
  plus strong secure random noise. No light blur. Redaction is applied to the
  full-resolution canvas and the result is re-encoded, so no original pixels or
  metadata survive in the covered area.
- **Honest credentials:** we separate "intact" from "trusted", state that no
  trust list is bundled, and never say "real" or "fake".

## Out of scope (not protected)

- Information visible in the picture (signs, plates, screens, uniforms,
  reflections, landmarks) unless the user covers it.
- Photos already shared or uploaded, and copies held by others.
- Faces the detector misses (the UI says so and asks the user to check).
- Data hidden in the pixels themselves (invisible watermarks such as SynthID,
  steganography). Lossless cleaning does not change pixels; re-encoding may
  weaken but does not reliably remove such marks.
- A compromised device, browser or operating system.
- Identifying people by their face, body, voice or surroundings. Removing
  metadata does not make a person anonymous.
- Confirming a signer's real-world identity (no trust list yet).
- Denial of service by extremely large files beyond the app's size limit
  (200 MB per file in the app).
