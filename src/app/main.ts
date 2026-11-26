// ActionGuard Photo PWA entry point.

import { appText, fmt } from '../lib/messages.ts';
import { VERSION } from '../version.ts';
import { announce } from './dom.ts';
import { createPhotoCard } from './photo-card.ts';

let counter = 0;

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

async function addFiles(files: Iterable<File>): Promise<void> {
  const list = byId<HTMLElement>('photos');
  let first: HTMLElement | null = null;
  for (const file of files) {
    counter++;
    announce(fmt(appText.readingFile, { name: file.name }));
    const card = await createPhotoCard(file, {
      index: counter,
      onRemove: (c) => {
        c.remove();
        byId<HTMLButtonElement>('pick-button').focus();
      },
    });
    list.append(card);
    first ??= card;
  }
  if (first) {
    const heading = first.querySelector<HTMLElement>('h2');
    heading?.focus();
  }
}

function setUpPicker(): void {
  const input = byId<HTMLInputElement>('file-input');
  const button = byId<HTMLButtonElement>('pick-button');
  const zone = byId<HTMLElement>('dropzone');
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const files = input.files ? [...input.files] : [];
    input.value = '';
    void addFiles(files);
  });
  const stop = (e: DragEvent): void => {
    e.preventDefault();
    e.stopPropagation();
  };
  zone.addEventListener('dragenter', (e) => {
    stop(e);
    zone.classList.add('dragging');
  });
  zone.addEventListener('dragover', (e) => {
    stop(e);
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  zone.addEventListener('dragleave', (e) => {
    stop(e);
    zone.classList.remove('dragging');
  });
  zone.addEventListener('drop', (e) => {
    stop(e);
    zone.classList.remove('dragging');
    const files = e.dataTransfer ? [...e.dataTransfer.files] : [];
    void addFiles(files);
  });
  // Dropping anywhere else must not navigate away from the app.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
}

function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker
    .register('./sw.js', { scope: './' })
    .then(() => navigator.serviceWorker.ready)
    .then(() => {
      const el = document.getElementById('offline-status');
      if (el) el.textContent = appText.offlineReady;
    })
    .catch(() => {
      /* The app still works online without a service worker. */
    });
}

function boot(): void {
  const version = document.getElementById('version');
  if (version) version.textContent = fmt(appText.versionLabel, { version: VERSION });
  setUpPicker();
  registerServiceWorker();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
