// End-to-end smoke test of the built PWA in a real headless browser (Chrome
// or Edge), driven through the Chrome DevTools Protocol. Not part of
// `pnpm run check` (it needs a browser); run it with: pnpm run build && pnpm run smoke
//
// It checks: the app installs its service worker, which stores only the core
// app; the face finder and the C2PA WebAssembly SDK are downloaded on first use
// (with a one-time notice) and stored; the app keeps working after the web
// server is shut down (fully offline), including face detection and Content
// Credentials checks; it explains a synthetic photo; the browser applies the
// EXIF orientation; lossless cleaning keeps orientation; redaction re-encodes
// and verifies; no request ever leaves the app's origin; there are no CSP
// violations or errors; and the browser and its temporary profile are gone
// afterwards (see scripts/browser.ts).

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './browser.ts';
import { startServer, type RunningServer } from './serve.ts';
import { app11Jumbf, app1Exif, app1Xmp, buildJpeg } from '../test/helpers/jpeg.ts';
import { c2paStore } from '../test/helpers/c2pa.ts';
import { richExif } from '../test/helpers/tiff.ts';
import { richXmp } from '../test/helpers/xmp.ts';
import { drawFace } from '../test/helpers/drawn-face.ts';
import { encodePng } from './icons.ts';
import { makeSignedJpeg } from '../test/helpers/signed-photo.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Json = Record<string, unknown>;

class Cdp {
  private readonly ws: WebSocket;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  readonly events: { method: string; params: Json; sessionId?: string }[] = [];
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev: MessageEvent) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Json; error?: { message: string }; method?: string; params?: Json; sessionId?: string };
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(msg.error.message));
        else p?.resolve(msg.result ?? {});
      } else if (msg.method) {
        this.events.push({ method: msg.method, params: msg.params ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) });
      }
    });
  }
  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new Cdp(ws)));
      ws.addEventListener('error', () => reject(new Error('could not connect to the browser')));
    });
  }
  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  close(): void {
    this.ws.close();
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const results: { name: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  };
  const browser = await launchBrowser('safetycatch-photo-smoke-', ['--enable-unsafe-swiftshader']);
  let server: RunningServer | null = null;
  let conn: Cdp | null = null;
  try {
    const files = {
      rotated: path.join(browser.work, 'phone-photo.jpg'),
      credentials: path.join(browser.work, 'with-credentials.jpg'),
      face: path.join(browser.work, 'drawn-face.png'),
      signed: path.join(browser.work, 'signed.jpg'),
    };
    writeFileSync(files.signed, await makeSignedJpeg('Example Signed Camera Org'));
    writeFileSync(files.face, encodePng(256, 256, drawFace(256)));
    writeFileSync(files.rotated, buildJpeg({ width: 64, height: 48, meta: [app1Exif(richExif({ orientation: 6, thumbnail: buildJpeg({ width: 8, height: 8 }) })), app1Xmp(richXmp())] }));
    writeFileSync(files.credentials, buildJpeg({ width: 64, height: 48, meta: app11Jumbf(c2paStore({ signer: { O: 'Example News Org' } })) }));

    server = await startServer(path.join(ROOT, 'dist', 'app'), 0, '127.0.0.1');
    const appUrl = server.url.replace('localhost', '127.0.0.1');
    const origin = new URL(appUrl).origin;
    const cdp = await Cdp.connect(browser.wsUrl);
    conn = cdp;
    const { targetId } = (await cdp.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string };
    const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string };
    const s = (method: string, params: Json = {}): Promise<Json> => cdp.send(method, params, sessionId);
    for (const d of ['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable', 'DOM.enable']) await s(d);
    // Optional: SMOKE_SCREENSHOTS=<folder> saves phone-sized screenshots of key steps.
    const shotDir = process.env['SMOKE_SCREENSHOTS'];
    if (shotDir) await s('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 1, mobile: true });
    const screenshot = async (name: string, selector?: string): Promise<void> => {
      if (!shotDir) return;
      if (selector) await evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView()`);
      const shot = (await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !selector })) as { data: string };
      writeFileSync(path.join(shotDir, `${name}.png`), Buffer.from(shot.data, 'base64'));
    };
    const evaluate = async <T>(expression: string): Promise<T> => {
      const r = (await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })) as { result: { value: T }; exceptionDetails?: { text: string } };
      if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.text}`);
      return r.result.value;
    };
    const waitFor = async (expression: string, timeoutMs = 30000): Promise<boolean> => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (await evaluate<boolean>(`Boolean(${expression})`).catch(() => false)) return true;
        await sleep(200);
      }
      return false;
    };
    const load = async (navigate: () => Promise<unknown>): Promise<void> => {
      await navigate();
      await waitFor(`document.readyState === 'complete'`, 15000);
    };
    const pick = async (paths: string[]): Promise<void> => {
      const { root } = (await s('DOM.getDocument')) as { root: { nodeId: number } };
      const { nodeId } = (await s('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-input' })) as { nodeId: number };
      await s('DOM.setFileInputFiles', { nodeId, files: paths });
    };
    /** Every file in this origin's caches, as "cache-name /path". */
    const stored = (): Promise<string[]> =>
      evaluate<string[]>(`caches.keys().then(async (ks) => { const out = []; for (const k of ks) for (const r of await (await caches.open(k)).keys()) out.push(k + ' ' + new URL(r.url).pathname); return out; })`);
    /** Records each one-time download notice the page shows (call again after a reload). */
    const watchNotices = (): Promise<boolean> =>
      evaluate<boolean>(
        `(() => { window.agNotices = []; new MutationObserver(() => { for (const el of document.querySelectorAll('.cc-status, .editor-status')) { const t = el.textContent; if (t.includes('only once') && !window.agNotices.includes(t)) window.agNotices.push(t); } }).observe(document.body, { subtree: true, childList: true, characterData: true }); return true; })()`,
      );
    const notices = (): Promise<string[]> => evaluate<string[]>('window.agNotices');
    /** Opens the editor of a photo card, presses "Find faces" and returns the final status. */
    const findFacesIn = async (card: string): Promise<string> => {
      await evaluate(`(() => { const c = [...${card}.querySelectorAll('.actions input[type=checkbox]')][1]; c.click(); })()`);
      await waitFor(`${card}.querySelector('.editor canvas')`, 5000);
      await evaluate(`${card}.querySelector('.editor .toolbar .button').click()`);
      await waitFor(`(() => { const t = ${card}.querySelector('.editor-status')?.textContent ?? ''; return t.length > 0 && !t.startsWith('Looking'); })()`, 60000);
      return evaluate<string>(`${card}.querySelector('.editor-status').textContent`);
    };

    // 1. Online first visit: the service worker installs and stores the core app only.
    await load(() => s('Page.navigate', { url: appUrl }));
    check('page loads', await waitFor(`document.querySelector('h1')?.textContent === 'SafetyCatch Photo'`));
    const swReady = await evaluate<boolean>(`navigator.serviceWorker.ready.then((r) => !!r.active)`);
    check('service worker installed', swReady);
    await waitFor('navigator.serviceWorker.controller', 15000);
    const installed = await stored();
    const large = installed.filter((e) => /\/(vendor|models)\/|\/chunks\/(vision_bundle|c2pa)-/.test(e));
    check('installing stores only the core app (no WebAssembly, model or add-on code)', installed.length > 0 && large.length === 0, `${installed.length} files stored${large.length ? `; unexpected: ${large.slice(0, 3).join(', ')}` : ''}`);

    // 2. First use, still online: the face finder and the credential checker are
    //    downloaded once, with a notice that gives their size, and stored.
    await watchNotices();
    await pick([files.face, files.signed]);
    check('two photo cards appear', await waitFor(`document.querySelectorAll('.photo-card').length === 2`, 20000));
    const firstFaces = await findFacesIn(`document.querySelectorAll('.photo-card')[0]`);
    check('face finder downloads and runs on first use', /^Found [1-9]/.test(firstFaces), firstFaces);
    const signedFirst = `document.querySelectorAll('.photo-card')[1]`;
    await waitFor(`!${signedFirst}.querySelector('.cc-status')?.textContent?.includes('Checking')`, 30000);
    const ccFirst = await evaluate<string>(`${signedFirst}.querySelector('.credentials').textContent`);
    check('credential checker downloads and runs on first use', ccFirst.includes('The credentials are intact'), ccFirst.slice(0, 120));
    const shown = await notices();
    check(
      'first use shows a one-time download notice with the size',
      shown.some((t) => /face finder \(about \d+ MB\).*only once/.test(t)) && shown.some((t) => /checker \(about \d+ MB\).*only once/.test(t)),
      shown.join(' | ').slice(0, 300),
    );
    const want = ['vision_wasm_internal.wasm', 'blaze_face_short_range.tflite', 'c2pa_bg.wasm'];
    let addOns: string[] = [];
    const storedBy = Date.now() + 30000;
    while (Date.now() < storedBy) {
      addOns = (await stored()).filter((e) => /^safetycatch-photo-(faces|c2pa)-/.test(e));
      if (want.every((w) => addOns.some((e) => e.endsWith(w)))) break;
      await sleep(250);
    }
    check('add-ons are stored in their own caches after first use', want.every((w) => addOns.some((e) => e.endsWith(w))), `${addOns.length} add-on files`);

    // 3. Shut the server down: from now on the app must work fully offline.
    await server.close();
    server = null;
    const offlineFrom = cdp.events.length;
    await load(() => s('Page.reload', { ignoreCache: false }));
    check('works offline after the server is gone', await waitFor(`document.querySelector('h1')?.textContent === 'SafetyCatch Photo'`, 15000));
    check('page is controlled by the service worker', await evaluate<boolean>(`Boolean(navigator.serviceWorker.controller)`));
    await watchNotices();

    // 4. Pick four photos (offline from here on).
    await pick([files.rotated, files.credentials, files.face, files.signed]);
    check('four photo cards appear', await waitFor(`document.querySelectorAll('.photo-card').length === 4`, 20000));
    await screenshot('1-what-it-reveals', '.photo-card');
    const card1 = `document.querySelectorAll('.photo-card')[0]`;
    const card2 = `document.querySelectorAll('.photo-card')[1]`;
    const text1 = await evaluate<string>(`${card1}.textContent`);
    check('explains the location in plain language', text1.includes('Shows where the photo was taken') && text1.includes('48.85837, 2.29448'));
    check('shows the hidden preview picture', await evaluate<boolean>(`${card1}.querySelectorAll('.hidden-previews img').length > 0`));
    const thumb = await evaluate<[number, number]>(`(() => { const i = ${card1}.querySelector('img.thumb'); return [i.naturalWidth, i.naturalHeight]; })()`);
    check('browser applies EXIF orientation (64x48 stored, 48x64 shown)', thumb[0] === 48 && thumb[1] === 64, thumb.join('x'));

    // 5. Lossless clean keeps the orientation.
    await evaluate(`${card1}.querySelector('.actions .button.primary').click()`);
    check('lossless clean verifies', await waitFor(`${card1}.querySelector('.result .verify.ok')`, 15000));
    const out1 = await evaluate<[number, number]>(
      `new Promise((res) => { const i = ${card1}.querySelector('.result-image'); const f = () => res([i.naturalWidth, i.naturalHeight]); i.complete ? f() : i.onload = f; })`,
    );
    check('cleaned photo is still upright', out1[0] === 48 && out1[1] === 64, out1.join('x'));

    // 6. Face detection loads offline and runs; then redaction re-encodes.
    await evaluate(`(() => { const c = [...${card1}.querySelectorAll('.actions input[type=checkbox]')][1]; c.click(); })()`);
    check('editor opens', await waitFor(`${card1}.querySelector('.editor canvas')`, 5000));
    await evaluate(`${card1}.querySelector('.editor .toolbar .button').click()`);
    await waitFor(`(() => { const t = ${card1}.querySelector('.editor-status')?.textContent ?? ''; return t.length > 0 && !t.startsWith('Looking'); })()`, 60000);
    const faceStatus = await evaluate<string>(`${card1}.querySelector('.editor-status').textContent`);
    check('face detector loads and runs offline', /^(Found [1-9]|No faces found)/.test(faceStatus), faceStatus);
    await evaluate(`[...${card1}.querySelectorAll('.editor .toolbar .button')][1].click()`);
    check('a box can be added with a button', await waitFor(`${card1}.querySelectorAll('.box-list li').length === 1`, 5000));
    await evaluate(`${card1}.querySelector('.actions > .button.primary').click()`);
    await waitFor(`${card1}.querySelector('.result p')?.textContent?.length > 0`, 15000);
    await sleep(500);
    check('redacted copy verifies', await waitFor(`${card1}.querySelector('.result .verify.ok') && ${card1}.querySelector('.result').textContent.includes('redrawn')`, 15000));
    const out2 = await evaluate<[number, number]>(
      `new Promise((res) => { const i = ${card1}.querySelector('.result-image'); const f = () => res([i.naturalWidth, i.naturalHeight]); i.complete && i.naturalWidth ? f() : i.onload = f; })`,
    );
    check('redacted photo has the rotation applied to its pixels', out2[0] === 48 && out2[1] === 64, out2.join('x'));
    await screenshot('2-editor-and-result', '.photo-card .editor');
    await screenshot('3-cleaned-copy', '.photo-card .result');

    // 6b. Positive detection on a synthetic drawn face (no real person).
    const card3 = `document.querySelectorAll('.photo-card')[2]`;
    const drawnStatus = await findFacesIn(card3);
    const boxes3 = await evaluate<number>(`${card3}.querySelectorAll('.box-list li').length`);
    check('finds the face in a synthetic drawn portrait', /^Found [1-9]/.test(drawnStatus) && boxes3 >= 1, drawnStatus);

    // 7. Content Credentials: the SDK loads offline and does not call a fake manifest valid.
    await waitFor(`!${card2}.querySelector('.cc-status')?.textContent?.includes('Checking')`, 30000);
    const cc = await evaluate<string>(`${card2}.querySelector('.credentials').textContent`);
    check('shows who signed the credentials', cc.includes('signed by Example News Org'));
    check('a synthetic unsigned manifest is not reported as intact', !cc.includes('are intact'), cc.slice(0, 160));

    // 7b. A genuinely signed photo (throwaway test certificate) checks out as intact in the browser.
    const card4 = `document.querySelectorAll('.photo-card')[3]`;
    await waitFor(`!${card4}.querySelector('.cc-status')?.textContent?.includes('Checking')`, 30000);
    const cc4 = await evaluate<string>(`${card4}.querySelector('.credentials').textContent`);
    await screenshot('4-content-credentials', '.photo-card:nth-of-type(4) .credentials');
    check('a genuinely signed photo is reported intact, without claiming the signer is trusted', cc4.includes('The credentials are intact') && cc4.includes('did not check the signer against an official trust list') && cc4.includes('Example Signed Camera Org'), cc4.slice(0, 200));

    const again = await notices();
    check('stored add-ons are reused offline (no second download notice)', again.length === 0, again.join(' | ').slice(0, 200));

    // 8. Network and console hygiene.
    const requests = cdp.events.filter((e) => e.method === 'Network.requestWillBeSent').map((e) => String((e.params['request'] as Json)['url']));
    const foreign = requests.filter((u) => !u.startsWith(origin) && !u.startsWith('blob:') && !u.startsWith('data:'));
    check('no request leaves the app origin', foreign.length === 0, foreign.slice(0, 3).join(', '));
    const fromCache = (file: string): boolean =>
      cdp.events.slice(offlineFrom).some((e) => {
        const r = e.params['response'] as Json | undefined;
        return e.method === 'Network.responseReceived' && String(r?.['url']).endsWith(file) && r?.['fromServiceWorker'] === true;
      });
    check('face finder WebAssembly loaded from the offline cache', fromCache('vision_wasm_internal.wasm'));
    check('C2PA WebAssembly loaded from the offline cache', fromCache('c2pa_bg.wasm'));
    const problems = cdp.events
      .filter(
        (e) =>
          (e.method === 'Runtime.exceptionThrown') ||
          (e.method === 'Log.entryAdded' && ['error'].includes(String((e.params['entry'] as Json)['level']))) ||
          (e.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(String(e.params['type']))),
      )
      .map((e) => JSON.stringify(e.params));
    const cspViolations = problems.filter((p) => p.includes('Content Security Policy') || p.includes('Refused to'));
    check('no CSP violations', cspViolations.length === 0, cspViolations[0]?.slice(0, 300) ?? '');
    // MediaPipe's WebAssembly prints its own internal log lines to the console
    // (for example "INFO: Created TensorFlow Lite XNNPACK delegate for CPU.").
    // Those come from the vendored loader script and are not app errors.
    const libraryLogs = cdp.events.filter(
      (e) => e.method === 'Runtime.consoleAPICalled' && JSON.stringify(e.params['stackTrace'] ?? '').includes('/vendor/mediapipe/'),
    ).length;
    const unexpected = problems.filter((p) => !p.includes('net::ERR') && !p.includes('Failed to load resource') && !p.includes('/vendor/mediapipe/'));
    check('no app errors, warnings or exceptions in the console', unexpected.length === 0, unexpected[0]?.slice(0, 300) ?? `${libraryLogs} MediaPipe library log line(s) ignored`);
  } finally {
    conn?.close();
    if (server) await server.close();
    const left = await browser.close();
    check('browser and its temporary profile are gone afterwards', left.length === 0, left.join('; ') || `no ${browser.name} process left, ${path.basename(browser.work)} deleted`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} smoke checks passed (${browser.name}).`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
