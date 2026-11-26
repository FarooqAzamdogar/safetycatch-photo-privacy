# SafetyCatch Photo

**Share photos safely.** See what a photo secretly reveals, remove that hidden
information, cover faces and other private parts of the picture, and check a
photo's Content Credentials. Everything happens on your device. It works
offline.

SafetyCatch Photo is the "share photos safely" tool of the SafetyCatch suite.
It comes as:

- an **installable web app (PWA)** for phones and computers, and
- a **command-line tool**, `safetycatch-photo`, for batches and folders.

Both use the same small library (`src/lib/`), written in TypeScript with
parsers we wrote ourselves and test heavily against broken and hostile files.

> Status: 0.1.0, first public version. Network use: **none**.

## Who it is for

Anyone about to share a photo: parents posting school photos, people selling
things online, people photographing protests, journalists protecting a source,
people who are being stalked or harassed, and anyone who simply wants to know
what their photos say about them. The text is written for a 12-year-old reader;
no technical knowledge is needed.

## What photos can reveal

A photo file holds more than the picture. Phones and cameras quietly add:

| Hidden information | Why it matters |
|---|---|
| **GPS location** (often accurate to a few metres) | Shows where the photo was taken: maybe your home, school or work. |
| **Date and time** | Shows when you were there. |
| **Camera or phone model, lens** | Helps link photos to you. |
| **Serial numbers** of the camera and lens | Link every photo from the same device, and to you. |
| **Your name, copyright, contact details** | Set once in a camera or editing app, then added to every photo. |
| **Hidden preview pictures** (thumbnails) | A small copy of the original. If you cropped something out, the preview may still show it. |
| **Names of people tagged in the photo** | Photo apps can store face tags with names. |
| **Captions, keywords, comments, editing history, unique IDs** | Text and IDs that travel with the file. |
| **Motion Photo video, depth maps, the unedited original** | Some phones hide seconds of video (sometimes with sound) or the original picture inside the file. |
| **AI image settings** | AI image tools often store the prompt and settings in the file. |
| **Content Credentials (C2PA)** | A signed record of where the photo came from. Useful, but it can name people and places too. |

The app shows each of these in plain language with a severity
(`safe`, `low`, `medium`, `high`, `critical`), always as a word, never only as a color.

## Using the app

1. **Pick or drop photos.** Nothing is uploaded; the app reads them on your device.
2. **Read "What this photo reveals."** For example: *"Shows where the photo was
   taken — Location: 48.85837, 2.29448. Anyone who gets the file can put this
   place on a map."* Hidden preview pictures are shown so you can see them yourself.
3. **Choose what to do.** Hidden information is always removed. Optionally:
   - keep the color profile,
   - **hide faces or other parts of the picture**: tap *Find faces
     automatically* (on-device MediaPipe face detection), and/or draw boxes by
     hand. Boxes can be added, moved, resized and removed with mouse, touch,
     pen **or keyboard** (*Add box*, arrow keys, Shift + arrows, Delete),
   - give the saved file a plain name (`photo-1.jpg`), because names like
     `IMG_20261120_101112.jpg` reveal the date.
4. **Make the cleaned copy.** The app checks the result again ("Checked: no
   hidden information we know about is left in this file").
5. **Save or Share.** *Share* opens your phone's share sheet (Web Share API
   with files); everywhere else the photo is downloaded.

**Why boxes and not blur?** A light blur can sometimes be undone or recognized
by computers. Covered areas are either solid black (the default and the safest)
or turned into very large pixels mixed with strong random noise from a secure
random source. Nothing of the covered area can be recovered from the result.

### Install it on your phone or computer

The app must be opened once over HTTPS (or `http://localhost`) while online;
it then stores the app itself (about 0.15 MB) and works **fully offline** from
then on. Its two large parts are downloaded only if you use them, once, from
the app's own server, and are then stored for offline use as well: the face
finder (about 15 MB, the first time you tap *Find faces automatically*) and
the Content Credentials checker (about 9 MB, the first time a photo has
credentials). The app says when this happens. To have both ready offline, use
each of them once while you are online.

- **Android (Chrome, Edge, Samsung Internet):** open the app, tap the menu (⋮)
  and choose **Install app** or **Add to Home screen**.
- **iPhone / iPad (Safari):** open the app, tap **Share** (the square with an
  arrow), then **Add to Home Screen**, then **Add**.
- **Windows, macOS, Linux (Chrome or Edge):** click the install icon in the
  address bar, or menu → *Install SafetyCatch Photo*.

### Run the app locally

```sh
pnpm install --frozen-lockfile
pnpm run build          # writes dist/app (the PWA) and dist/cli (the CLI)
pnpm run serve          # serves dist/app at http://localhost:8080
```

Open <http://localhost:8080> in a browser. To host it, upload the contents of
`dist/app/` to any static web host with HTTPS. `dist/app/_headers` sets the
security headers (Content-Security-Policy etc.) on hosts that read that file
(Netlify, Cloudflare Pages); on other hosts, copy those headers into the host's
settings. The same policy is also in the page's `<meta>` tag.

## Using the command line (`safetycatch-photo`)

Needs Node.js 22.18 or newer. After `pnpm install --frozen-lockfile && pnpm run build`:

```sh
node dist/cli/safetycatch-photo.js inspect photo.jpg                 # what does it reveal?
node dist/cli/safetycatch-photo.js inspect --json photos/ > report.json
node dist/cli/safetycatch-photo.js strip photo.jpg                   # writes photo.clean.jpg
node dist/cli/safetycatch-photo.js strip -r -o cleaned/ photos/      # whole folder tree
node dist/cli/safetycatch-photo.js strip --rename -o out/ *.jpg      # out/photo-001.jpg, ...
node dist/cli/safetycatch-photo.js verify cleaned/                   # exit code 1 if anything is left
```

(`npm link` or `npm install -g .` makes the `safetycatch-photo` command available directly.)

| Command | What it does |
|---|---|
| `inspect <files or folders...>` | Explains what each photo reveals, with severities. Checks Content Credentials signatures (offline) unless `--no-c2pa-check`. |
| `strip <files or folders...>` | Writes a cleaned copy of each photo **without re-compressing the picture**, then reads the copy back and verifies it. Never changes the original. |
| `verify <files or folders...>` | Confirms nothing hidden is left (allow-list check: anything not needed to show the picture fails). |

Options: `-o, --out <dir>` (keeps sub-folder structure), `--keep-icc`,
`--keep-orientation` (default) / `--drop-orientation`, `--rename`, `--force`
(replace existing outputs), `--allow-icc` (verify), `-r, --recursive`,
`--json`, `--no-c2pa-check`, `-h`, `-v`.

Exit codes: `0` success, `1` some files failed (unreadable, could not be
cleaned, or not clean), `2` usage error. Folders are scanned for `.jpg .jpeg
.jpe .jfif .png .webp .heic .heif .avif`; symbolic links inside folders are not
followed. The file type is always detected from the content, never from the name.

Supported: **JPEG, PNG, WebP** (inspect, strip, verify) and **HEIC/AVIF**
(inspect only: removing their metadata needs conversion, which the app can do;
the CLI says so clearly and exits with `1`).

### The rotation ("orientation") choice

Phones often store photos sideways plus an EXIF *Orientation* tag telling
viewers to rotate them. Removing all EXIF would make such photos appear
sideways. Rotating JPEG pixels without re-compressing is not possible in
general, so:

- **Lossless cleaning (CLI and app)** keeps a tiny EXIF block that contains
  *only* the Orientation tag, and only when the photo is rotated. It reveals
  nothing about you. `verify` accepts exactly this block and nothing more.
  `--drop-orientation` removes it too (with a warning).
- **Redaction and conversion (app)** redraw the photo on a canvas with the
  rotation applied to the pixels, so the result needs no EXIF at all.

Both paths are tested, including in a real browser.

## Content Credentials (C2PA)

If a photo carries Content Credentials, the tool shows **who signed them**
(read from the signing certificate), the app that made them, what they say
happened (for example *taken with a camera* or *made with AI*), and whether
they contain a thumbnail, location or identity details.

The signature and hashes are then checked **offline** with the official
Content Authenticity Initiative WebAssembly SDK
([`@contentauth/c2pa-wasm`](https://github.com/contentauth/c2pa-js), MIT),
loaded only when a photo has credentials. Results are explained honestly:

- *The credentials are intact: the picture has not changed since it was signed.*
  We also say that **we did not check the signer against an official trust
  list** (none is bundled yet), so the signer's identity is not confirmed.
- *The picture was changed after it was signed.*
- *The credentials are broken. Do not rely on them.* / *We could not check them.*

Every result also says what credentials **do not** prove: they do not prove
that the picture shows the truth, and a photo without credentials is not fake.
The tool never labels a photo "real" or "fake". Cleaning a photo removes its
credentials (they would no longer match, and can contain personal details).

## Privacy and network use

**Network use: none.** Photos never leave your device. There is no telemetry,
no analytics, no accounts and no remote code.

- **App:** a strict Content-Security-Policy (`default-src 'none'`,
  `connect-src 'self'`, no inline or remote scripts) means the page can only
  load its own files. The service worker additionally refuses every request to
  any other server. The face-detection library (MediaPipe) contains a usage
  logger that would send statistics to Google; the build replaces its address
  with an inert local one and fails if the code changes, and the CSP and service
  worker would block it anyway. The browser smoke test confirms no request
  leaves the app's origin. `connect-src 'self'` is needed only to load the
  app's own model and WebAssembly files. The face finder and the credential
  checker are downloaded from the app's own server the first time they are
  used (never from a CDN) and stored on the device.
- **CLI:** reads and writes only the files you name. `fetch` is disabled at
  start-up, and the credential checker runs with all of its network features
  (remote manifests, certificate revocation checks) switched off.

Permissions: none (no camera, microphone or location access).

## Limitations

Please read these; they matter.

- **It cannot remove what is visible in the picture itself:** a street sign, a
  house number, a car's number plate, a school uniform, a reflection, a screen
  or document. Cover those with boxes.
- **It cannot protect photos you already posted or sent.** Copies others have
  are out of reach.
- **Automatic face finding misses faces**, especially small, distant, turned
  away, covered or partly visible ones. It is based on a model made for faces
  that fill a good part of the picture; the app also scans tiles of the photo to
  find smaller faces, but **always check the result yourself** before sharing.
- **Automatic face finding needs WebAssembly SIMD** (Chrome and Edge 91+,
  Firefox 89+, Safari and iOS 16.4+). On older browsers, such as Safari 16.0 to
  16.3, the app says face finding is not available and does not download it;
  you can still draw boxes by hand.
- The face finder (about 15 MB) and the credential checker (about 9 MB) are
  downloaded the first time they are used. If you first need them while
  offline, they cannot be downloaded yet: draw boxes by hand, or connect once.
  Phones can delete stored website data when storage runs low; the app then
  downloads them again the next time.
- **HEIC/AVIF** cannot be cleaned without conversion. The app converts to JPEG
  when the browser can open the photo (Safari can open HEIC; most other
  browsers cannot). The CLI only inspects them.
- Very large photos are scaled down in the app when they are covered or
  converted, to stay within the browser's canvas limit (about 16.7 megapixels
  on iPhones); lossless cleaning keeps the original size.
- **Content Credentials:** we do not bundle a trust list yet, so we cannot
  confirm that a signer is who they claim to be. Credentials prove where a file
  came from according to its signer, not that the picture is true.
- **Unknown data:** we recognize the common kinds of hidden information. The
  cleaner works the safe way round (it keeps only what the picture needs, and
  `verify` fails on anything it does not recognize), but a picture can still
  hide data inside its pixels (for example invisible watermarks or
  steganography). Lossless cleaning does not change pixels.
- **Other formats** (GIF, TIFF, RAW, video) are not supported yet.
- Re-encoded photos (after covering parts) lose some quality and any wide-gamut
  color; lossless cleaning drops the color profile unless you keep it.
- Pixelation, even with noise, leaves blurry color blocks. Use solid boxes for
  anything that must stay secret.
- Unusual or damaged files are refused rather than "half cleaned"; in the app
  they can often still be redrawn and cleaned.

## Dependencies

Runtime dependencies (pinned to exact versions; `pnpm audit --prod` on
2026-11-26: **0 vulnerabilities**):

| Package | Version | License | Why it is needed |
|---|---|---|---|
| [`@mediapipe/tasks-vision`](https://www.npmjs.com/package/@mediapipe/tasks-vision) | 1.2.3 | Apache-2.0 | On-device face detection in the app (JavaScript + WebAssembly, served from the app itself, no CDN). Maintained by Google (release November 2026). Loaded only when you tap *Find faces*. Its usage logging is neutralized (see Privacy). |
| BlazeFace short-range model (`assets/models/`) | float16 v1 | Apache-2.0 | The face detector's model (230 KB), stored in this repository with its SHA-256, checked by the build. See [`assets/models/README.md`](assets/models/README.md). |
| [`@contentauth/c2pa-wasm`](https://www.npmjs.com/package/@contentauth/c2pa-wasm) | 0.15.2 | MIT | Official CAI SDK (c2pa-rs compiled to WebAssembly) to verify Content Credentials signatures and hashes. Maintained (release November 2026). Loaded only when a photo has credentials. About 9 MB. |

Everything else — JPEG/PNG/WebP/HEIF/EXIF/XMP/IPTC/ICC/JUMBF/CBOR/X.509
parsing, stripping, verification, redaction — is our own code with no
dependencies. Development tools: `typescript` 7.0.2, `esbuild` 0.28.2,
`@types/node` 24.19.4. No native add-ons are used anywhere.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run typecheck   # tsc (app/CLI/lib and the service worker)
pnpm test            # node --test on TypeScript (no build needed)
pnpm run build       # dist/app + dist/cli
pnpm run check       # all three; must pass before a change is done
pnpm run serve       # try the built app at http://localhost:8080
pnpm run smoke       # optional: end-to-end test in headless Chrome/Edge (needs a browser; set CHROME_PATH if not found)
pnpm run knip        # optional: unused files, exports and dependencies (Knip via pnpm dlx; also runs in CI on Linux)
pnpm run demo-files  # writes synthetic demo photos to test-output/demo/ for trying the app and CLI
```

Please try the tools with the synthetic demo photos rather than your own
private photos while developing.

All test photos are generated by code (`test/helpers/`): tiny valid JPEG,
PNG and WebP files, EXIF with GPS and serial numbers, XMP, IPTC, ICC,
synthetic C2PA stores, and a genuinely signed C2PA photo made at test time with
a throwaway certificate. No real photos, no real people. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Project files: [ROADMAP](ROADMAP.md) · [THREAT_MODEL](THREAT_MODEL.md) ·
[SECURITY](SECURITY.md) · [CHANGELOG](CHANGELOG.md) ·
[CODE_OF_CONDUCT](CODE_OF_CONDUCT.md).

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
Copyright 2026 The SafetyCatch Authors.
