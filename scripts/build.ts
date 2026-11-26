// Builds the PWA (dist/app) and the CLI (dist/cli). Run with: pnpm run build
//
// Steps: bundle with esbuild, neutralize MediaPipe's usage logging, copy the
// locally bundled WebAssembly and model files (checking the model's SHA-256),
// draw icons, write the manifest, index.html (strings from the message
// catalog), _headers (CSP), the service worker with its precache list of core
// files and its two add-ons (face finder, credential checker: stored on first
// use, never precached), and finally scan the output for any remote host names.

import { build, type Metafile, type Plugin } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSP_META, SECURITY_HEADERS } from '../src/app/csp.ts';
import { appText } from '../src/lib/messages.ts';
import { VERSION } from '../src/version.ts';
import { ICON_SVG, renderIcon } from './icons.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const APP = path.join(DIST, 'app');
const CLI = path.join(DIST, 'cli');

const MODEL_FILE = path.join(ROOT, 'assets', 'models', 'blaze_face_short_range.tflite');
const MODEL_SHA256 = 'b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f';
const MEDIAPIPE_LOG_URL = 'https://odml.pa.googleapis.com/v1/log';
const MEDIAPIPE_LOG_REPLACEMENT = 'about:blank#mediapipe-usage-logging-disabled';
/** Host names that must never appear in the shipped app. */
const FORBIDDEN_HOSTS = ['odml.pa.googleapis.com', 'storage.googleapis.com', 'cdn.jsdelivr.net', 'unpkg.com', 'google-analytics.com', 'googletagmanager.com'];

/**
 * MediaPipe Tasks Vision (1.x) creates a usage logger that POSTs task
 * statistics to Google every minute. This app promises "no network", so the
 * endpoint is replaced at build time with an inert local URL. The CSP
 * (connect-src 'self') and the service worker block it as well.
 */
const mediapipeNoTelemetry: Plugin = {
  name: 'mediapipe-no-telemetry',
  setup(b) {
    b.onLoad({ filter: /[\\/]@mediapipe[\\/]tasks-vision[\\/][^\\/]+\.m?js$/ }, async (args) => {
      const code = await readFile(args.path, 'utf8');
      const count = code.split(MEDIAPIPE_LOG_URL).length - 1;
      if (count !== 1) {
        throw new Error(`Expected MediaPipe's logging URL exactly once in ${args.path} but found ${count}. Review the telemetry patch before upgrading.`);
      }
      return { contents: code.replace(MEDIAPIPE_LOG_URL, MEDIAPIPE_LOG_REPLACEMENT), loader: 'js' };
    });
  },
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function renderIndex(): Promise<string> {
  const template = await readFile(path.join(ROOT, 'src', 'app', 'index.html'), 'utf8');
  const text = appText as Readonly<Record<string, string>>;
  const html = template.replace(/\{\{([A-Za-z0-9.]+)\}\}/g, (_m, key: string) => {
    if (key === 'CSP') return escapeHtml(CSP_META);
    if (key.startsWith('appText.')) {
      const v = text[key.slice('appText.'.length)];
      if (typeof v === 'string') return escapeHtml(v);
    }
    throw new Error(`index.html: unknown placeholder {{${key}}}`);
  });
  if (html.includes('{{') || html.includes('}}')) throw new Error('index.html: a placeholder was left unfilled');
  return html;
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

async function sha256(file: string): Promise<string> {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

/** Megabytes (rounded) of the given files, for the "downloaded only once" notice. */
async function megabytes(files: readonly string[]): Promise<number> {
  let n = 0;
  for (const f of files) n += (await stat(f)).size;
  return Math.max(1, Math.round(n / 1e6));
}

/**
 * The lazily loaded JavaScript chunk that holds one npm package (and nothing
 * else), relative to dist/app. Fails if esbuild ever mixes app code into it.
 */
function packageChunk(metafile: Metafile, pkg: string): string {
  const found = Object.entries(metafile.outputs).filter(([out, o]) => out.endsWith('.js') && Object.keys(o.inputs).some((i) => i.includes(`node_modules/${pkg}/`)));
  if (found.length !== 1) throw new Error(`Expected one chunk for ${pkg}, found ${found.length}`);
  const [out, o] = found[0]!;
  const other = Object.keys(o.inputs).filter((i) => !i.includes(`node_modules/${pkg}/`));
  if (other.length > 0) throw new Error(`The ${pkg} chunk also contains ${other.join(', ')}; it must stay a separate add-on`);
  return path.relative(APP, path.join(ROOT, out)).split(path.sep).join('/');
}

async function main(): Promise<void> {
  const t0 = Date.now();
  await rm(DIST, { recursive: true, force: true });
  await mkdir(APP, { recursive: true });
  await mkdir(CLI, { recursive: true });

  // 1. App bundle (code-split: face detection and C2PA load only when used).
  const mpDir = path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
  // MediaPipe 1.2 ships two builds that differ only in how the loader is
  // started (classic script or ES module); both need WebAssembly SIMD. The app
  // uses the classic one (FilesetResolver.forVisionTasks without useModule).
  const mpFiles = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];
  const c2paWasm = path.join(ROOT, 'node_modules', '@contentauth', 'c2pa-wasm', 'pkg', 'c2pa_bg.wasm');
  const addOnMb = {
    faces: await megabytes([...mpFiles.map((f) => path.join(mpDir, f)), MODEL_FILE]),
    c2pa: await megabytes([c2paWasm]),
  };
  const app = await build({
    absWorkingDir: ROOT,
    entryPoints: { app: 'src/app/main.ts' },
    outdir: APP,
    bundle: true,
    format: 'esm',
    splitting: true,
    minify: true,
    platform: 'browser',
    target: ['es2022', 'chrome109', 'safari16', 'firefox115'],
    chunkNames: 'chunks/[name]-[hash]',
    plugins: [mediapipeNoTelemetry],
    define: { __AG_FACES_MB__: String(addOnMb.faces), __AG_C2PA_MB__: String(addOnMb.c2pa) },
    metafile: true,
    legalComments: 'eof',
    logLevel: 'warning',
  });
  await build({
    absWorkingDir: ROOT,
    entryPoints: { app: 'src/app/styles.css' },
    outdir: APP,
    bundle: true,
    minify: true,
    logLevel: 'warning',
  });

  // 2. Local copies of WebAssembly and the model (no CDN at runtime).
  await mkdir(path.join(APP, 'vendor', 'mediapipe'), { recursive: true });
  for (const f of mpFiles) {
    await copyFile(path.join(mpDir, f), path.join(APP, 'vendor', 'mediapipe', f));
  }
  await mkdir(path.join(APP, 'vendor', 'c2pa'), { recursive: true });
  await copyFile(c2paWasm, path.join(APP, 'vendor', 'c2pa', 'c2pa_bg.wasm'));
  const modelHash = await sha256(MODEL_FILE);
  if (modelHash !== MODEL_SHA256) throw new Error(`Face model checksum mismatch: ${modelHash}`);
  await mkdir(path.join(APP, 'models'), { recursive: true });
  await copyFile(MODEL_FILE, path.join(APP, 'models', 'blaze_face_short_range.tflite'));

  // 3. Icons, manifest, index.html, headers.
  await mkdir(path.join(APP, 'icons'), { recursive: true });
  await writeFile(path.join(APP, 'icons', 'icon.svg'), ICON_SVG);
  await writeFile(path.join(APP, 'icons', 'icon-192.png'), renderIcon(192, false));
  await writeFile(path.join(APP, 'icons', 'icon-512.png'), renderIcon(512, false));
  await writeFile(path.join(APP, 'icons', 'icon-maskable-512.png'), renderIcon(512, true));
  await writeFile(path.join(APP, 'icons', 'apple-touch-icon.png'), renderIcon(180, true));
  const manifest = {
    id: './',
    name: appText.title,
    short_name: appText.shortName,
    description: appText.tagline,
    start_url: './',
    scope: './',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#0b5d5b',
    categories: ['photo', 'privacy', 'utilities'],
    icons: [
      { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: 'icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ],
  };
  await writeFile(path.join(APP, 'manifest.webmanifest'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(APP, 'index.html'), await renderIndex());
  const headerLines = Object.entries(SECURITY_HEADERS).map(([k, v]) => `  ${k}: ${v}`);
  await writeFile(path.join(APP, '_headers'), `/*\n${headerLines.join('\n')}\n/sw.js\n  Cache-Control: no-cache\n`);

  // 4. Service worker: it precaches the core files only. The two add-ons are
  //    stored the first time they are used, each in a cache named after a hash
  //    of its own files, so app updates do not download them again.
  const files = (await listFiles(APP)).filter((f) => f !== '_headers' && !f.endsWith('.map'));
  const addOnFiles = {
    faces: [packageChunk(app.metafile, '@mediapipe/tasks-vision'), ...mpFiles.map((f) => `vendor/mediapipe/${f}`), 'models/blaze_face_short_range.tflite'],
    c2pa: [packageChunk(app.metafile, '@contentauth/c2pa-wasm'), 'vendor/c2pa/c2pa_bg.wasm'],
  };
  const inAddOn = new Set(Object.values(addOnFiles).flat());
  for (const f of inAddOn) if (!files.includes(f)) throw new Error(`Add-on file missing from the build: ${f}`);
  for (const f of files) {
    if (/^(vendor|models)\//.test(f) && !inAddOn.has(f)) throw new Error(`${f} belongs to no add-on; large files must never be precached`);
  }
  const core = files.filter((f) => !inAddOn.has(f));
  const digest = async (list: readonly string[]): Promise<string> => {
    const hash = createHash('sha256');
    for (const f of list) hash.update(f).update(await readFile(path.join(APP, f)));
    return hash.digest('hex').slice(0, 12);
  };
  const version = `${VERSION}-${await digest(files)}`;
  const addOns = {
    faces: { version: await digest(addOnFiles.faces), files: addOnFiles.faces.map((f) => `./${f}`) },
    c2pa: { version: await digest(addOnFiles.c2pa), files: addOnFiles.c2pa.map((f) => `./${f}`) },
  };
  await build({
    absWorkingDir: ROOT,
    entryPoints: ['src/app/sw.ts'],
    outfile: path.join(APP, 'sw.js'),
    bundle: true,
    format: 'iife',
    minify: true,
    target: ['es2020'],
    define: {
      __AG_VERSION__: JSON.stringify(version),
      __AG_CORE__: JSON.stringify(core.map((f) => `./${f}`)),
      __AG_ADDONS__: JSON.stringify(addOns),
    },
    logLevel: 'warning',
  });

  // 5. CLI bundle (the C2PA wasm package stays in node_modules).
  await build({
    absWorkingDir: ROOT,
    entryPoints: ['src/cli/main.ts'],
    outfile: path.join(CLI, 'safetycatch-photo.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: { js: '#!/usr/bin/env node' },
    external: ['@contentauth/c2pa-wasm'],
    legalComments: 'eof',
    logLevel: 'warning',
  });

  // 6. Privacy scan: no remote hosts in anything the browser will run.
  const shipped = await listFiles(APP);
  for (const f of shipped.filter((x) => /\.(js|html|css|webmanifest|json)$/.test(x))) {
    const text = await readFile(path.join(APP, f), 'utf8');
    for (const host of FORBIDDEN_HOSTS) {
      if (text.includes(host)) throw new Error(`Privacy check failed: ${f} mentions ${host}`);
    }
  }

  // Summary
  const bytes = async (list: readonly string[]): Promise<string> => {
    let n = 0;
    for (const f of list) n += (await stat(path.join(APP, f))).size;
    return `${(n / 1024 / 1024).toFixed(2)} MiB`;
  };
  console.log(`Built SafetyCatch Photo ${version} in ${Date.now() - t0} ms`);
  console.log(`  dist/app: ${core.length} core files, precached (${await bytes(core)})`);
  console.log(`  add-ons, stored on first use: face finder ${await bytes(addOnFiles.faces)}, credential checker ${await bytes(addOnFiles.c2pa)}`);
  console.log(`  dist/cli/safetycatch-photo.js`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
