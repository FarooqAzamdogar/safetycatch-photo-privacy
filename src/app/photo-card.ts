// One card per photo: what it reveals, Content Credentials, actions, and the
// cleaned result. All text comes from the message catalog.

import { signerDisplayName } from '../lib/c2pa.ts';
import { validateWithWasm, type C2paValidation } from '../lib/c2pa-validation.ts';
import { EXTENSIONS, MIME_TYPES } from '../lib/format.ts';
import { inspect } from '../lib/inspect.ts';
import { appText, c2paText, fmt, nothingFoundNote, riskSummaries, severityLabels, verifyText } from '../lib/messages.ts';
import { strip } from '../lib/strip.ts';
import { describeEmbedded, formatBytes } from '../lib/text.ts';
import type { EmbeddedImage, Finding, ImageFormat, InspectReport, Severity } from '../lib/types.ts';
import { verify } from '../lib/verify.ts';
import { addOnMegabytes } from './addons.ts';
import { c2paNeedsDownload, loadC2pa } from './c2pa-browser.ts';
import { announce, clear, h, uid } from './dom.ts';
import { RedactionEditor } from './editor.ts';
import { blobBytes, loadImage, renderClean, type LoadedImage } from './image-io.ts';
import { canShareFile, saveBlob, shareFile } from './share.ts';

const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const SEVERITY_ICONS: Readonly<Record<Severity, string>> = { safe: '✓', low: 'i', medium: '!', high: '!!', critical: '!!!' };

function severityBadge(s: Severity): HTMLElement {
  return h(
    'span',
    { class: `badge sev-${s}` },
    h('span', { class: 'badge-icon', 'aria-hidden': 'true', text: SEVERITY_ICONS[s] }),
    fmt(appText.severityPrefix, { label: severityLabels[s] }),
  );
}

function findingItem(f: Finding): HTMLLIElement {
  const values = h('dl', { class: 'values' });
  for (const v of f.values) values.append(h('dt', { text: v.label }), h('dd', { text: v.value }));
  return h(
    'li',
    { class: `finding sev-${f.severity}` },
    h('div', { class: 'finding-head' }, severityBadge(f.severity), h('strong', { class: 'finding-title', text: f.title })),
    f.values.length > 0 ? values : null,
    h('p', { class: 'finding-detail', text: f.detail }),
  );
}

function safeBaseName(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name).replace(/[^\w.-]+/g, '_').slice(0, 60);
  return base.length > 0 ? base : 'photo';
}

function outputFormat(format: ImageFormat, lossless: boolean): ImageFormat {
  if (lossless) return format;
  if (format === 'png' || format === 'gif') return 'png';
  if (format === 'webp') return 'webp';
  return 'jpeg';
}

function previewable(e: EmbeddedImage): e is EmbeddedImage & { data: Uint8Array } {
  return e.data !== undefined && e.mime.startsWith('image/') && e.byteLength > 0 && e.byteLength <= MAX_PREVIEW_BYTES;
}

export interface PhotoCardOptions {
  index: number;
  onRemove(card: HTMLElement): void;
}

export async function createPhotoCard(file: File, opts: PhotoCardOptions): Promise<HTMLElement> {
  const titleId = uid('photo-title');
  const card = h('article', { class: 'photo-card', 'aria-labelledby': titleId });
  const title = h('h2', { id: titleId, tabindex: -1, text: fmt(appText.photoHeading, { index: opts.index }) });
  const urls: string[] = [];
  const removeBtn = h('button', {
    type: 'button',
    class: 'icon-button',
    'aria-label': appText.removePhoto,
    text: '×',
    onclick: () => {
      for (const u of urls) URL.revokeObjectURL(u);
      opts.onRemove(card);
    },
  });

  if (file.size > MAX_FILE_BYTES) {
    card.append(h('header', { class: 'card-head' }, h('div', {}, title, h('p', { class: 'error', text: appText.readFailed })), removeBtn));
    return card;
  }

  let bytes: Uint8Array;
  let report: InspectReport;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    report = await inspect(bytes);
  } catch {
    card.append(h('header', { class: 'card-head' }, h('div', {}, title, h('p', { class: 'error', text: appText.readFailed })), removeBtn));
    return card;
  }

  let loaded: LoadedImage | null = null;
  try {
    loaded = await loadImage(file);
    urls.push(loaded.url);
  } catch {
    loaded = null;
  }

  // ---------- Header ----------
  const meta = [file.name, report.format.toUpperCase(), formatBytes(report.fileSize)];
  if (report.dimensions) meta.push(`${report.dimensions.width} × ${report.dimensions.height}`);
  const thumb = loaded
    ? h('img', { class: 'thumb', src: loaded.url, alt: fmt(appText.photoHeading, { index: opts.index }) })
    : h('div', { class: 'thumb placeholder', 'aria-hidden': 'true', text: report.format.toUpperCase() });
  card.append(
    h(
      'header',
      { class: 'card-head' },
      thumb,
      h(
        'div',
        { class: 'card-title' },
        title,
        h('p', { class: 'file-meta', text: meta.join(' · ') }),
        h('p', { class: `risk sev-${report.risk}` }, severityBadge(report.risk), ' ', riskSummaries[report.risk]),
      ),
      removeBtn,
    ),
  );

  // ---------- What this photo reveals ----------
  const reveals = h('section', { class: 'reveals' }, h('h3', { text: appText.revealsHeading }));
  if (report.findings.length === 0) {
    reveals.append(h('p', { text: appText.nothingFound }), h('p', { class: 'help', text: nothingFoundNote }));
  } else {
    const ul = h('ul', { class: 'findings' });
    for (const f of report.findings) ul.append(findingItem(f));
    reveals.append(ul);
  }
  card.append(reveals);

  // ---------- Hidden pictures ----------
  const shown = report.embeddedImages.filter(previewable).slice(0, 6);
  if (shown.length > 0) {
    const grid = h('div', { class: 'hidden-previews' });
    shown.forEach((e, i) => {
      const url = URL.createObjectURL(new Blob([new Uint8Array(e.data)], { type: e.mime }));
      urls.push(url);
      const label = `${describeEmbedded(e.source)} ${i + 1}`;
      grid.append(h('figure', {}, h('img', { src: url, alt: label, loading: 'lazy' }), h('figcaption', { text: `${label} · ${formatBytes(e.byteLength)}` })));
    });
    card.append(
      h('section', { class: 'previews' }, h('h3', { text: appText.hiddenPreviewsHeading }), h('p', { class: 'help', text: appText.hiddenPreviewsNote }), grid),
    );
  }

  // ---------- Content Credentials ----------
  if (report.contentCredentials) {
    const cc = report.contentCredentials;
    const signer = signerDisplayName(cc);
    const checking = h('p', { text: appText.credentialsChecking });
    const status = h('div', { class: 'cc-status', role: 'status' }, checking);
    const section = h(
      'section',
      { class: 'credentials' },
      h('h3', { text: appText.credentialsHeading }),
      h('p', { text: signer ? fmt(c2paText.signedBy, { signer }) : c2paText.signedByUnknown }),
      cc.aiGenerated ? h('p', { class: 'note', text: c2paText.aiNote }) : null,
      cc.cameraCapture ? h('p', { class: 'note', text: c2paText.captureNote }) : null,
      status,
    );
    card.append(section);
    void (async () => {
      let v: C2paValidation;
      if (await c2paNeedsDownload()) checking.textContent = fmt(appText.credentialsCheckingDownload, { size: addOnMegabytes('c2pa') });
      const mod = await loadC2pa();
      if (mod) v = await validateWithWasm(mod, MIME_TYPES[report.format], bytes);
      else v = { state: 'error', messages: [c2paText.couldNotCheck, c2paText.proves, c2paText.doesNotProve], trustChecked: false, codes: [] };
      clear(status);
      for (const m of v.messages) status.append(h('p', { text: m }));
      if (v.state === 'none') status.append(h('p', { text: c2paText.couldNotCheck }), h('p', { text: c2paText.doesNotProve }));
    })();
  }

  // ---------- Actions ----------
  const keepIcc = h('input', { type: 'checkbox' });
  const hide = h('input', { type: 'checkbox', disabled: loaded === null });
  const neutral = h('input', { type: 'checkbox', checked: true });
  const editorSlot = h('div', { class: 'editor-slot', hidden: true });
  let editor: RedactionEditor | null = null;
  hide.addEventListener('change', () => {
    if (hide.checked && loaded && !editor) {
      editor = new RedactionEditor(loaded);
      editorSlot.append(editor.root);
    }
    editorSlot.hidden = !hide.checked;
  });
  const needsConversion = !report.canStripLosslessly || !report.complete;
  const canProcess = !needsConversion || loaded !== null;
  const prepare = h('button', {
    type: 'button',
    class: 'button primary',
    text: needsConversion ? appText.convert : appText.prepare,
    disabled: !canProcess,
  });
  const result = h('section', { class: 'result', hidden: true, 'aria-live': 'polite' });
  const actions = h(
    'section',
    { class: 'actions' },
    h('h3', { text: appText.actionsHeading }),
    h('p', { class: 'fixed-action' }, h('span', { 'aria-hidden': 'true', text: '✓ ' }), h('strong', { text: appText.actionRemove })),
    h('p', { class: 'help', text: appText.actionRemoveNote }),
    report.canStripLosslessly ? h('label', { class: 'check' }, keepIcc, ` ${appText.actionKeepIcc}`) : null,
    h('label', { class: 'check' }, hide, ` ${appText.actionHide}`),
    editorSlot,
    h('label', { class: 'check' }, neutral, ` ${appText.actionNeutralName}`),
    canProcess ? null : h('p', { class: 'error', text: report.format === 'heic' || report.format === 'avif' ? appText.convertFailed : appText.unsupportedFile }),
    prepare,
  );
  card.append(actions, result);

  prepare.addEventListener('click', () => {
    void (async () => {
      prepare.disabled = true;
      const label = prepare.textContent ?? '';
      prepare.textContent = appText.preparing;
      announce(appText.preparing);
      try {
        const boxes = hide.checked && editor ? editor.getBoxes() : [];
        let out: Uint8Array;
        let format: ImageFormat;
        let lossless = false;
        let note: string;
        if (boxes.length === 0 && !needsConversion) {
          const r = strip(bytes, { keepIcc: keepIcc.checked, keepOrientation: true });
          out = r.bytes;
          format = r.format;
          lossless = true;
          note = appText.resultLossless;
        } else {
          if (!loaded) throw new Error(appText.convertFailed);
          format = outputFormat(report.format, false);
          const mime = MIME_TYPES[format] as 'image/jpeg' | 'image/png' | 'image/webp';
          const enc = await renderClean(loaded, boxes, editor?.getStyle() ?? 'fill', mime);
          // The canvas output has the rotation applied, so no orientation note is needed.
          const r = strip(await blobBytes(enc.blob), { keepIcc: false, keepOrientation: false });
          out = r.bytes;
          format = r.format;
          note = enc.downscaled ? `${appText.resultReencoded} ${fmt(appText.resultDownscaled, { width: enc.width, height: enc.height })}` : appText.resultReencoded;
        }
        const v = verify(out, { allowIcc: lossless && keepIcc.checked });
        const name = neutral.checked ? `photo-${opts.index}.${EXTENSIONS[format]}` : `${safeBaseName(file.name)}-clean.${EXTENSIONS[format]}`;
        const type = MIME_TYPES[format];
        const outFile = new File([new Uint8Array(out)], name, { type });
        showResult(result, outFile, note, v.ok, v.problems.map((p) => p.message), v.notes, urls);
        announce(v.ok ? verifyText.ok : verifyText.failed);
      } catch (e) {
        clear(result);
        result.hidden = false;
        result.append(h('p', { class: 'error', text: e instanceof Error && e.message ? e.message : appText.readFailed }));
      } finally {
        prepare.disabled = false;
        prepare.textContent = label;
      }
    })();
  });

  return card;
}

function showResult(result: HTMLElement, file: File, note: string, ok: boolean, problems: string[], notes: string[], urls: string[]): void {
  clear(result);
  result.hidden = false;
  const url = URL.createObjectURL(file);
  urls.push(url);
  const status = h('div', { class: `verify ${ok ? 'ok' : 'fail'}` }, h('p', {}, h('strong', { text: ok ? verifyText.ok : verifyText.failed })));
  for (const p of problems) status.append(h('p', { text: p }));
  for (const n of notes) status.append(h('p', { class: 'help', text: n }));
  const saveBtn = h('button', {
    type: 'button',
    class: 'button primary',
    text: appText.save,
    onclick: () => {
      saveBlob(file, file.name);
      announce(fmt(appText.saved, { name: file.name }));
    },
  });
  const shareBtn = canShareFile(file)
    ? h('button', {
        type: 'button',
        class: 'button',
        text: appText.share,
        onclick: () => {
          void shareFile(file).then((outcome) => {
            if (outcome === 'failed') announce(appText.shareFailed);
          });
        },
      })
    : null;
  result.append(
    h('h3', { text: appText.resultHeading }),
    h('img', { class: 'result-image', src: url, alt: appText.resultHeading }),
    h('p', { class: 'file-meta', text: `${file.name} · ${formatBytes(file.size)}` }),
    h('p', { text: note }),
    status,
    h('div', { class: 'toolbar' }, saveBtn, shareBtn),
  );
}
