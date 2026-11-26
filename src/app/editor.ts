// The "hide parts of the picture" editor. Boxes can be drawn, moved and
// resized with a mouse, finger or pen, and fully managed with a keyboard:
// "Add box", arrow keys to move, Shift + arrow keys to resize, Delete to
// remove. A list of buttons mirrors the boxes for screen-reader users.

import { appText, fmt } from '../lib/messages.ts';
import {
  MIN_BOX,
  centerBox,
  hitTest,
  keepInside,
  keyToAction,
  keyboardStep,
  moveRect,
  rectFromPoints,
  resizeRect,
  type EditorBox,
} from '../lib/rects.ts';
import type { Rect, RedactStyle } from '../lib/redact.ts';
import { announce, clear, h, uid } from './dom.ts';
import { addOnMegabytes } from './addons.ts';
import { faceFinderNeedsDownload, findFaces } from './faces.ts';
import type { LoadedImage } from './image-io.ts';

const DISPLAY_MAX_SIDE = 1600;
const DISPLAY_MIN_SIDE = 800;
const HANDLE_CSS_PX = 22;

type DragMode = 'create' | 'move' | 'resize';

export class RedactionEditor {
  readonly root: HTMLElement;
  private readonly image: LoadedImage;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly list: HTMLUListElement;
  private readonly status: HTMLElement;
  private readonly findButton: HTMLButtonElement;
  private boxes: EditorBox[] = [];
  private selected = -1;
  private nextId = 1;
  private style: RedactStyle = 'fill';
  private drag: { mode: DragMode; index: number; startX: number; startY: number; orig: Rect; pointerId: number } | null = null;

  constructor(image: LoadedImage) {
    this.image = image;
    // Draw at 800-1600 px on the long side: big photos are scaled down for
    // speed, tiny ones up so outlines and handles keep a sensible size.
    const longSide = Math.max(image.width, image.height);
    const scale = Math.max(DISPLAY_MIN_SIDE / longSide, Math.min(1, DISPLAY_MAX_SIDE / longSide));
    this.canvas = h('canvas', {
      class: 'editor-canvas',
      tabindex: 0,
      width: Math.max(1, Math.round(image.width * scale)),
      height: Math.max(1, Math.round(image.height * scale)),
      'aria-label': appText.editorCanvasLabel,
      'aria-describedby': '',
    });
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('canvas is not available');
    this.ctx = ctx;
    const helpId = uid('editor-help');
    this.canvas.setAttribute('aria-describedby', helpId);
    this.status = h('p', { class: 'editor-status', role: 'status' });
    this.list = h('ul', { class: 'box-list', 'aria-label': appText.boxListLabel });
    this.findButton = h('button', { type: 'button', class: 'button', text: appText.findFaces, onclick: () => void this.detectFaces() });
    const styleName = uid('style');
    const radio = (value: RedactStyle, label: string, checked: boolean): HTMLLabelElement =>
      h(
        'label',
        { class: 'radio' },
        h('input', {
          type: 'radio',
          name: styleName,
          value,
          checked,
          onchange: () => {
            this.style = value;
            this.draw();
          },
        }),
        ` ${label}`,
      );
    this.root = h(
      'div',
      { class: 'editor' },
      h('h4', { text: appText.editorHeading }),
      h('p', { id: helpId, class: 'help', text: appText.editorHelp }),
      h(
        'div',
        { class: 'toolbar' },
        this.findButton,
        h('button', { type: 'button', class: 'button', text: appText.addBox, onclick: () => this.addBox() }),
        h('button', { type: 'button', class: 'button', text: appText.removeBox, onclick: () => this.removeSelected() }),
        h('button', { type: 'button', class: 'button subtle', text: appText.clearBoxes, onclick: () => this.clearAll() }),
      ),
      h('p', { class: 'warning-note', text: appText.facesWarning }),
      this.status,
      h('div', { class: 'canvas-wrap' }, this.canvas),
      this.list,
      h(
        'fieldset',
        { class: 'style-choice' },
        h('legend', { text: appText.styleLabel }),
        radio('fill', appText.styleFill, true),
        radio('pixelate', appText.stylePixelate, false),
      ),
      h('p', { class: 'help', text: appText.whyNotBlur }),
    );
    this.bindEvents();
    this.draw();
    this.renderList();
  }

  getBoxes(): Rect[] {
    return this.boxes.map((b) => ({ x: b.x, y: b.y, width: b.width, height: b.height }));
  }

  getStyle(): RedactStyle {
    return this.style;
  }

  /** Image pixels per CSS pixel of the displayed canvas. */
  private imagePerCssPixel(): number {
    const rect = this.canvas.getBoundingClientRect();
    return rect.width > 0 ? this.image.width / rect.width : 1;
  }

  private toImage(e: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * this.image.width;
    const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * this.image.height;
    return { x: Math.min(Math.max(x, 0), this.image.width), y: Math.min(Math.max(y, 0), this.image.height) };
  }

  private bindEvents(): void {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const p = this.toImage(e);
      const hit = hitTest(this.boxes, p.x, p.y, HANDLE_CSS_PX * this.imagePerCssPixel());
      if (hit) {
        this.selected = hit.index;
        const b = this.boxes[hit.index]!;
        this.drag = { mode: hit.mode, index: hit.index, startX: p.x, startY: p.y, orig: { ...b }, pointerId: e.pointerId };
      } else {
        const box: EditorBox = { id: this.nextId++, auto: false, x: p.x, y: p.y, width: 0, height: 0 };
        this.boxes.push(box);
        this.selected = this.boxes.length - 1;
        this.drag = { mode: 'create', index: this.selected, startX: p.x, startY: p.y, orig: { ...box }, pointerId: e.pointerId };
      }
      c.setPointerCapture(e.pointerId);
      c.focus({ preventScroll: true });
      e.preventDefault();
      this.draw();
    });
    c.addEventListener('pointermove', (e) => {
      const d = this.drag;
      if (!d || d.pointerId !== e.pointerId) return;
      const p = this.toImage(e);
      const b = this.boxes[d.index];
      if (!b) return;
      let r: Rect;
      if (d.mode === 'create') r = rectFromPoints(d.startX, d.startY, p.x, p.y);
      else if (d.mode === 'move') r = moveRect(d.orig, p.x - d.startX, p.y - d.startY, this.image.width, this.image.height);
      else r = resizeRect(d.orig, p.x - d.startX, p.y - d.startY, this.image.width, this.image.height);
      Object.assign(b, r);
      this.draw();
    });
    const end = (e: PointerEvent): void => {
      const d = this.drag;
      if (!d || d.pointerId !== e.pointerId) return;
      this.drag = null;
      const b = this.boxes[d.index];
      if (b && d.mode === 'create') {
        const minImagePx = 6 * this.imagePerCssPixel();
        if (b.width < minImagePx || b.height < minImagePx) {
          this.boxes.splice(d.index, 1);
          this.selected = -1;
        } else {
          Object.assign(b, keepInside(b, this.image.width, this.image.height));
          announce(fmt(appText.boxAdded, { index: d.index + 1 }));
        }
      }
      this.draw();
      this.renderList();
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('keydown', (e) => {
      if (e.key === 'n' || e.key === 'N' || e.key === '+') {
        e.preventDefault();
        this.addBox();
        return;
      }
      if (e.key === 'Escape') {
        this.selected = -1;
        this.draw();
        this.renderList();
        return;
      }
      const b = this.boxes[this.selected];
      if (!b) return;
      const act = keyToAction(e.key, e.shiftKey, keyboardStep(this.image.width, this.image.height, e.altKey));
      if (act.kind === 'none') return;
      e.preventDefault();
      if (act.kind === 'delete') {
        this.removeSelected();
        return;
      }
      const r =
        act.kind === 'move'
          ? moveRect(b, act.dx, act.dy, this.image.width, this.image.height)
          : resizeRect(b, act.dx, act.dy, this.image.width, this.image.height);
      Object.assign(b, r);
      this.draw();
    });
  }

  addBox(rect?: Rect, auto = false): void {
    const r = keepInside(rect ?? centerBox(this.image.width, this.image.height), this.image.width, this.image.height);
    this.boxes.push({ id: this.nextId++, auto, ...r });
    this.selected = this.boxes.length - 1;
    this.draw();
    this.renderList();
    if (!auto) {
      announce(fmt(appText.boxAdded, { index: this.boxes.length }));
      this.canvas.focus({ preventScroll: true });
    }
  }

  removeSelected(): void {
    if (this.selected < 0 || this.selected >= this.boxes.length) return;
    this.boxes.splice(this.selected, 1);
    this.selected = Math.min(this.selected, this.boxes.length - 1);
    this.draw();
    this.renderList();
    announce(appText.boxRemoved);
  }

  clearAll(): void {
    this.boxes = [];
    this.selected = -1;
    this.draw();
    this.renderList();
    announce(appText.boxRemoved);
  }

  private async detectFaces(): Promise<void> {
    this.findButton.disabled = true;
    this.status.textContent = appText.findingFaces;
    let download = false;
    try {
      download = await faceFinderNeedsDownload();
      if (download) this.status.textContent = fmt(appText.findingFacesDownload, { size: addOnMegabytes('faces') });
      const faces = await findFaces(this.image.img, this.image.width, this.image.height);
      if (faces === null) {
        this.status.textContent = download ? appText.facesDownloadFailed : appText.facesUnavailable;
      } else if (faces.length === 0) {
        this.status.textContent = appText.noFacesFound;
      } else {
        for (const f of faces) {
          if (f.width >= MIN_BOX && f.height >= MIN_BOX) this.addBox(f, true);
        }
        this.status.textContent = fmt(appText.facesFound, { count: faces.length });
      }
    } catch {
      this.status.textContent = appText.facesUnavailable;
    } finally {
      this.findButton.disabled = false;
      announce(this.status.textContent ?? '');
    }
  }

  private draw(): void {
    const { ctx, canvas } = this;
    const s = canvas.width / this.image.width;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(this.image.img, 0, 0, canvas.width, canvas.height);
    this.boxes.forEach((b, i) => {
      const x = b.x * s;
      const y = b.y * s;
      const w = b.width * s;
      const hgt = b.height * s;
      ctx.fillStyle = this.style === 'fill' ? 'rgba(0,0,0,0.88)' : 'rgba(60,60,60,0.7)';
      ctx.fillRect(x, y, w, hgt);
      if (this.style === 'pixelate') {
        // Preview hint: a coarse grid, like the large pixels in the result.
        const step = Math.max(6, Math.min(w, hgt) / 6);
        ctx.strokeStyle = 'rgba(255,255,255,0.25)';
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        for (let gx = x + step; gx < x + w; gx += step) {
          ctx.beginPath();
          ctx.moveTo(gx, y);
          ctx.lineTo(gx, y + hgt);
          ctx.stroke();
        }
        for (let gy = y + step; gy < y + hgt; gy += step) {
          ctx.beginPath();
          ctx.moveTo(x, gy);
          ctx.lineTo(x + w, gy);
          ctx.stroke();
        }
      }
      const selected = i === this.selected;
      ctx.setLineDash(selected ? [8, 5] : []);
      ctx.lineWidth = selected ? 4 : 2;
      ctx.strokeStyle = '#000000';
      ctx.strokeRect(x, y, w, hgt);
      ctx.lineWidth = selected ? 2 : 1;
      ctx.strokeStyle = selected ? '#ffd400' : '#ffffff';
      ctx.strokeRect(x, y, w, hgt);
      if (selected) {
        const hs = Math.max(10, canvas.width / 60);
        ctx.setLineDash([]);
        ctx.fillStyle = '#ffd400';
        ctx.fillRect(x + w - hs / 2, y + hgt - hs / 2, hs, hs);
        ctx.strokeStyle = '#000000';
        ctx.strokeRect(x + w - hs / 2, y + hgt - hs / 2, hs, hs);
      }
    });
    ctx.setLineDash([]);
  }

  private renderList(): void {
    clear(this.list);
    this.boxes.forEach((b, i) => {
      const label = fmt(b.auto ? appText.boxItemAuto : appText.boxItem, { index: i + 1 });
      const select = h('button', {
        type: 'button',
        class: 'chip',
        text: label,
        'aria-pressed': i === this.selected ? 'true' : 'false',
        onclick: () => {
          this.selected = i;
          this.draw();
          this.renderList();
          announce(fmt(appText.boxSelected, { index: i + 1 }));
          this.canvas.focus({ preventScroll: true });
        },
      });
      const remove = h('button', {
        type: 'button',
        class: 'chip subtle',
        text: '×',
        'aria-label': `${appText.removeBox}: ${label}`,
        onclick: () => {
          this.selected = i;
          this.removeSelected();
        },
      });
      this.list.append(h('li', {}, select, remove));
    });
  }
}
