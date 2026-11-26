# Performance and size

Measured on 2026-11-26 on the development laptop: Intel Core i5-8365U, Windows 11
(build 26300, Smart App Control on), Node 24.14.0, pnpm 11.29.0, esbuild 0.28.2,
headless Chrome 157. Another build job was running on the same PC part of the time,
so timings are rough; byte counts are exact.

## What was measured

- **dist:** every file under `dist/` (the app in `dist/app` plus the CLI).
- **First screen:** what the browser must download before the first screen is usable:
  `index.html`, the stylesheet, the entry script and its static imports.
- **First visit:** the first screen plus everything the service worker downloads when it
  installs (its precache list and `sw.js` itself). This is what a phone downloads on
  the first visit, whether or not the user ever finds faces or checks credentials.
- Sizes are raw bytes, and compressed with Node's zlib (gzip level 9, Brotli quality 11)
  to show what a host that compresses would send. The local server (`pnpm run serve`)
  does not compress.

## Results

| | Before | After |
|---|---|---|
| `dist/` (app + CLI) | 23.74 MiB (24,888,742 B) | 23.74 MiB (24,890,331 B) |
| First screen, raw / gzip / Brotli | 122.6 / 43.2 / 37.7 KiB | 123.8 / 43.6 / 38.0 KiB |
| **First visit, raw** | **23.58 MiB** (16 files) | **143.1 KiB** (10 files) |
| First visit, gzip / Brotli | 7.69 MiB / 5.24 MiB | 59.1 / 53.3 KiB |
| Face finder add-on, raw / gzip / Brotli | precached on install | 14.67 MiB / 4.29 MiB / 3.04 MiB, on first use only |
| Credential checker add-on, raw / gzip / Brotli | precached on install | 8.77 MiB / 3.34 MiB / 2.15 MiB, on first use only |
| Tests (`node --test`) | 117 | 119 |
| Browser smoke checks (`pnpm run smoke`) | 23 | 32 |

The shipped files are the same; what changed is when they are downloaded. Before, the
service worker downloaded all 23.6 MB at install, even for someone who only wanted to
remove location data. Now installing stores 0.14 MB, and each add-on is downloaded once,
when its feature is first used, then kept for offline use in its own cache. The first
screen grew by 1.2 KiB for the download notices and the SIMD check.

## WebAssembly builds

- `@mediapipe/tasks-vision` 1.2.3 ships two 14 MiB WebAssembly builds,
  `vision_wasm_internal` and `vision_wasm_module_internal`. They differ only in how the
  loader starts (classic script or ES module) and both need WebAssembly SIMD: 917 of
  their 19,007 functions use 128-bit SIMD values (counted from the binaries). There is
  no non-SIMD build in this version, so there is nothing to drop; the build copies only
  the classic one, which `FilesetResolver.forVisionTasks()` uses.
- WebAssembly SIMD is supported by Chrome and Edge 91+, Firefox 89+, and Safari and iOS
  16.4+. The build targets `chrome109`, `firefox115` and `safari16`, so only Safari 16.0
  to 16.3 lack it. There, a 31-byte SIMD test module fails to validate, the app says
  face finding is not available and downloads nothing; manual boxes still work.
- `@contentauth/c2pa-wasm` 0.15.2 (`c2pa_bg.wasm`, 8.75 MiB) uses no SIMD.

## Smoke-test clean-up

Earlier smoke runs could leave headless browsers and locked profile folders in `%TEMP%`.
`scripts/browser.ts` now asks the browser to quit, then kills every browser process
whose command line names the run's temporary profile (`safetycatch-photo-smoke-*`;
`taskkill /T /F` on Windows, the process group elsewhere) and deletes the folder with
retries, on success, failure, an exception or Ctrl+C; the next run also removes
leftovers of a run that was killed outright. Verified on 2026-11-26 after a passing run,
a thrown error, a simulated Ctrl+C and a hard kill of Node: no browser process with the
profile on its command line and no `safetycatch-photo-smoke-*` folder was left.

## Reproduce

```sh
pnpm run build      # prints core and add-on sizes
pnpm run smoke      # checks that installing stores no WebAssembly, and offline use after first use
```

First-screen and first-visit sizes: read the `<link rel="stylesheet">` and
`<script>` tags of `dist/app/index.html`, follow the entry script's static `import`
statements, and sum the files; for the first visit add the `__AG_CORE__` list that
`scripts/build.ts` passes to the service worker, and `sw.js`.
