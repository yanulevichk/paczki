// Small DOM helpers: element builder, icons, bottom sheet, toast.
// Text always goes in as text nodes, never as markup, so nothing read from a label can turn into HTML.

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  put(el, kids);
  return el;
}

function put(el, kids) {
  for (const kid of kids) {
    if (kid == null || kid === false) continue;
    if (Array.isArray(kid)) put(el, kid);
    else el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
}

/** Replace everything inside `el`. Like h(), it skips null and false and takes arrays. */
export function fill(el, ...kids) {
  el.replaceChildren();
  put(el, kids);
  return el;
}

// Icons are drawn with square ends and mitred corners to sit next to the thick rules of the interface.
const ICONS = {
  settings: '<path d="M3 7h9M18 7h3M3 17h3M12 17h9"/><path d="M12 4h6v6h-6zM6 14h6v6H6z"/>',
  torch: '<path d="M13 2 5 13h6l-1 9 8-11h-6z"/>',
  locate: '<circle cx="12" cy="12" r="5"/><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4"/>',
  frame: '<path d="M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6"/>',
  close: '<path d="M5 5l14 14M19 5 5 19"/>',
  check: '<path d="M4 12.5 9.5 18 20 6.5"/>',
  ask: '<path d="M8 8.5a4 4 0 1 1 5.6 3.7c-1 .5-1.6 1.2-1.6 2.3v.5M12 19v.6"/>',
  cross: '<path d="M6 6l12 12M18 6 6 18"/>',
  twice: '<path d="M4 8h11v11H4z"/><path d="M9 8V4h11v11h-5"/>',
};

export function icon(name, size = 26) {
  const t = document.createElement('template');
  t.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
  return t.content.firstChild;
}

/** Russian plural: plural(3, ['пачка', 'пачки', 'пачек']) -> 'пачки' */
export function plural(n, forms) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  return forms[a > 10 && a < 20 ? 2 : b === 1 ? 0 : b >= 2 && b <= 4 ? 1 : 2];
}

// ---------- bottom sheet ----------

let wrap = null;
let onClose = null;
let before = null;

export function openSheet({ title, body, closed }) {
  closeSheet();
  before = document.activeElement;
  const sheet = h(
    'div',
    { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'sheet-head' }, h('h2', null, title), h('button', { class: 'sq-btn', type: 'button', 'aria-label': 'Закрыть', onclick: () => closeSheet() }, icon('close'))),
    h('div', { class: 'sheet-body' }, body),
  );
  wrap = h('div', { class: 'sheet-wrap' }, sheet);
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap) closeSheet();
  });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
    if (e.key !== 'Tab') return;
    const items = [...sheet.querySelectorAll('button, [href], input, select, textarea')].filter((x) => !x.disabled && x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  onClose = closed || null;
  document.body.append(wrap);
  requestAnimationFrame(() => wrap && wrap.classList.add('on'));
  sheet.querySelector('.sheet-head .sq-btn').focus({ preventScroll: true });
  return sheet;
}

export function closeSheet() {
  if (!wrap) return;
  const done = onClose;
  wrap.remove();
  wrap = null;
  onClose = null;
  if (before && before.focus && document.contains(before)) before.focus({ preventScroll: true });
  if (done) done();
}

export const sheetOpen = () => !!wrap;

/** A yes/no question in a sheet. `yes` is the label of the action, named after what it does. */
export function ask({ title, text, yes, danger = false, then }) {
  openSheet({
    title,
    body: [
      h('p', { class: 'lead' }, text),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'btn' + (danger ? ' danger' : ' primary'), type: 'button', onclick: () => { closeSheet(); then(); } }, yes),
        h('button', { class: 'btn', type: 'button', onclick: () => closeSheet() }, 'Отмена'),
      ),
    ],
  });
}

// ---------- toast ----------

let toastTimer = 0;
export function toast(text, kind = '') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = text;
  el.className = 'toast on' + (kind ? ' ' + kind : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, kind === 'bad' ? 5200 : 3200);
}
