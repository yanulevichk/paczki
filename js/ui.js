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

// One family of icons: a 24 unit grid, a 2 unit line with round ends.
const ICONS = {
  settings: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.6"/><circle cx="8" cy="17" r="2.6"/>',
  torch: '<path d="M13 2.5 5 13.5h6l-1 8 8-11h-6z"/>',
  locate: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  frame: '<path d="M9.500 4h5M9.500 20h5M4 9.500v5M20 9.500v5"/><path d="M4 6.500V6a2 2 0 0 1 2-2h.5M17.500 4h.5a2 2 0 0 1 2 2v.5M20 17.500v.5a2 2 0 0 1-2 2h-.5M6.500 20H6a2 2 0 0 1-2-2v-.5"/><circle cx="12" cy="12" r="1.600" fill="currentColor"/>',
  scan: '<path d="M4 8.500V7a3 3 0 0 1 3-3h1.500M15.500 4H17a3 3 0 0 1 3 3v1.500M20 15.500V17a3 3 0 0 1-3 3h-1.500M8.500 20H7a3 3 0 0 1-3-3v-1.500"/><path d="M7.500 12h9"/>',
  layers: '<path d="M12 4 3.5 8.5 12 13l8.5-4.5z"/><path d="M3.5 13 12 17.5 20.500 13"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  ask: '<path d="M9 9.2a3 3 0 1 1 4.7 2.5c-1 .7-1.7 1.3-1.7 2.5"/><path d="M12 17.8v.2"/>',
  cross: '<path d="m6.500 6.500 11 11M17.500 6.500l-11 11"/>',
  twice: '<rect x="8.5" y="8.5" width="11.500" height="11.500" rx="2.500"/><path d="M15.500 8.500V6.500A2.500 2.500 0 0 0 13 4H6.500A2.500 2.500 0 0 0 4 6.500V13a2.500 2.500 0 0 0 2.500 2.500h2"/>',
  camera: '<path d="M4 9a2.500 2.500 0 0 1 2.500-2.500h1.300l1.100-1.700a1.200 1.200 0 0 1 1-.6h4.200a1.200 1.200 0 0 1 1 .6l1.100 1.700h1.300A2.500 2.500 0 0 1 20 9v7.500A2.500 2.500 0 0 1 17.500 19h-11A2.500 2.500 0 0 1 4 16.500z"/><circle cx="12" cy="12.700" r="3.200"/>',
  map: '<path d="M9 4.500 4 6.500v13l5-2 6 2 5-2v-13l-5 2z"/><path d="M9 4.500v13M15 6.500v13"/>',
  route: '<circle cx="6" cy="18" r="2.300"/><circle cx="18" cy="6" r="2.300"/><path d="M8.300 18H14a3 3 0 0 0 0-6h-4a3 3 0 0 1 0-6h5.700"/>',
  box: '<path d="M12 3.500 4.500 7.300v9.400L12 20.500l7.500-3.800V7.300z"/><path d="M4.500 7.300 12 11l7.500-3.700M12 11v9.500M8.200 5.400l7.600 3.800"/>',
  key: '<circle cx="8" cy="15.500" r="3.500"/><path d="M10.500 13 19 4.500M15.500 8l2.500 2.500M18 5.500l2 2"/>',
  nav: '<path d="M20 4 4 10.500l6.500 2.500L13 20z"/>',
  tag: '<path d="M4 4h7.500l8.500 8.500-7.500 7.500L4 11.500z"/><circle cx="8.300" cy="8.300" r="1.400" fill="currentColor"/>',
  up: '<path d="M12 19V5M5.500 11.500 12 5l6.500 6.500"/>',
  down: '<path d="M12 5v14M5.500 12.500 12 19l6.500-6.500"/>',
  first: '<path d="M5 4.500h14M12 20V9M6.500 14.500 12 9l5.500 5.500"/>',
  sound: '<path d="M4 9.500h3.500L12 5.500v13L7.500 14.500H4z"/><path d="M15.500 9a4 4 0 0 1 0 6M18 6.500a7.500 7.500 0 0 1 0 11"/>',
  mute: '<path d="M4 9.500h3.500L12 5.500v13L7.500 14.500H4z"/><path d="m16 9.500 5 5M21 9.500l-5 5"/>',
  'go-left': '<path d="M16 20v-7a3 3 0 0 0-3-3H5M9 6 5 10l4 4"/>',
  'go-right': '<path d="M8 20v-7a3 3 0 0 1 3-3h8M15 6l4 4-4 4"/>',
  'go-slight-left': '<path d="M14 20v-6.500L8 7.500M8 13V7.500h5.500"/>',
  'go-slight-right': '<path d="M10 20v-6.500l6-6M16 13V7.500h-5.500"/>',
  'go-straight': '<path d="M12 20V5M7.500 9.500 12 5l4.500 4.500"/>',
  'go-back': '<path d="M8 20V10a4 4 0 0 1 8 0v4M12.500 11l3.500 3.500 3.500-3.500"/>',
  'go-arrive': '<path d="M6 21V4M6 4.500h11l-2.500 3.500 2.500 3.500H6"/>',
  pen: '<path d="m4 20 1-4L16 5l3 3L8 19z"/><path d="m14 7 3 3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  stop: '<rect x="6.500" y="6.500" width="11" height="11" rx="2.500"/>',
  swap: '<path d="M8 20V5M8 5 4.500 8.500M8 5l3.500 3.500M16 4v15M16 19l-3.500-3.500M16 19l3.500-3.500"/>',
  lock: '<rect x="5" y="10.500" width="14" height="10" rx="2.500"/><path d="M8 10.500V8a4 4 0 0 1 8 0v2.500"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.500 6h.01M4.500 12h.01M4.500 18h.01"/>',
  away: '<path d="M10.500 5H7.500A2.500 2.500 0 0 0 5 7.500v9A2.500 2.500 0 0 0 7.500 19h9a2.500 2.500 0 0 0 2.500-2.500v-3"/><path d="M14 4.500h5.500V10M19.500 4.500 12 12"/>',
};

export function icon(name, size = 24) {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="ico" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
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
  const head = h('div', { class: 'sheet-head' }, h('h2', null, title), h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Закрыть', onclick: () => closeSheet() }, icon('close', 22)));
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: '-1' }, head, h('div', { class: 'sheet-body' }, body));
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
    if (e.shiftKey && (document.activeElement === first || document.activeElement === sheet)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  pullDown(sheet, head);
  onClose = closed || null;
  document.body.append(wrap);
  requestAnimationFrame(() => wrap && wrap.classList.add('on'));
  // the sheet itself takes the focus: the keyboard starts inside it, and no button gets a ring it did not earn
  sheet.focus({ preventScroll: true });
  return sheet;
}

/** The sheet can be pulled down by its head to close it, as sheets on a phone usually can. */
function pullDown(sheet, head) {
  let from = null;
  let by = 0;
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    from = e.clientY;
    by = 0;
    try {
      head.setPointerCapture(e.pointerId);
    } catch {}
    sheet.style.transition = 'none';
  });
  head.addEventListener('pointermove', (e) => {
    if (from == null) return;
    by = Math.max(0, e.clientY - from);
    sheet.style.transform = `translateY(${by}px)`;
  });
  const end = () => {
    if (from == null) return;
    from = null;
    sheet.style.transition = '';
    sheet.style.transform = '';
    if (by > 90) closeSheet();
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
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
