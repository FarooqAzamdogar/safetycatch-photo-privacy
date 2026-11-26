// Tiny DOM builder. Text is always set with textContent / text nodes; this app
// never uses innerHTML, outerHTML, insertAdjacentHTML or document.write.

type Child = Node | string | null | undefined | false;
type PropValue = string | number | boolean | null | undefined | EventListener | Record<string, string>;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Readonly<Record<string, PropValue>> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = String(value);
    else if (key === 'text') el.textContent = String(value);
    else if (key === 'dataset' && typeof value === 'object') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, ...children);
  return el;
}

export function append(parent: Node, ...children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    parent.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

let liveRegion: HTMLElement | null = null;

/** Announces a short message to screen readers (polite). */
export function announce(message: string): void {
  liveRegion ??= document.getElementById('live');
  if (!liveRegion) return;
  liveRegion.textContent = '';
  // A short delay makes screen readers notice repeated messages.
  window.setTimeout(() => {
    if (liveRegion) liveRegion.textContent = message;
  }, 50);
}

let idCounter = 0;
export function uid(prefix: string): string {
  idCounter++;
  return `${prefix}-${idCounter}`;
}
