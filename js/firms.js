// The book of firms: how to get into a firm at an address (entrance, floor, reception, hours), found once on the
// web by Claude (ocr.js findFirm) or written by the courier, and kept on this phone. The next parcel for the
// same firm at the same address is shown it at once, without asking anyone.
import { fold } from './addressdb.js';

const KEY = 'paczki.firms.v1';

// A recipient is taken for a business only by a legal form or by the kind of place in its name.
// A private person's name never matches, so it is never kept and never sent anywhere.
// The kinds of places count only as whole words: "Nowak-Salonen" is a person, "Salon Urody" a business.
const LEGAL = /(sp\.?\s*z\s*o\.?\s*o|\bs\.\s?a\b|\bs\.a\.|\bsp\.\s?[jkp]\b|sp[oó]łka|\bs\.c\b|\bgmbh\b|\bltd\b|\binc\b|\bp\.?h\.?u\b|\bf\.?h\.?u\b|\bp\.?p\.?h\.?u\b)/i;
const KINDS = /(^|[\s"'(.,])(apteka|hotel|sklep|biuro|bank|kancelaria|klinika|przychodnia|centrum|szko[lł]a|przedszkole|restauracja|salon|studio|market|supermarket|hurtownia|serwis|urz[aą]d|fundacja|stowarzyszenie|instytut|gabinet|zak[lł]ad|firma|hurt|magazyn|biurowiec|warsztat)($|[\s"'),.])/i;
const BUSINESS = { test: (s) => LEGAL.test(s) || KINDS.test(s) };

/** The name when it is a business's, else ''. */
export function firmName(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length >= 3 && BUSINESS.test(s) ? s : '';
}

/** The business named in a GLS address code ("A|name|street|town|..."), '' when it names a person or nothing. */
export function firmFromCode(text) {
  if (!/^A\|/.test(String(text || ''))) return '';
  return firmName(String(text).split('|')[1]);
}

function load() {
  try {
    const book = JSON.parse(localStorage.getItem(KEY) || '{}');
    return book && typeof book === 'object' && !Array.isArray(book) ? book : {};
  } catch {
    return {};
  }
}

function save(book) {
  try {
    localStorage.setItem(KEY, JSON.stringify(book));
  } catch {}
}

/** One entry per address and firm; '' as the firm for what was found about the address as a whole. */
export const firmKey = (place, name = '') => fold(place) + '|' + fold(name);

export function getFirm(place, name = '') {
  return load()[firmKey(place, name)] || null;
}

/** Everything known about firms at an address. */
export function firmsAt(place) {
  const head = fold(place) + '|';
  return Object.entries(load())
    .filter(([k]) => k.startsWith(head))
    .map(([, v]) => v);
}

/** entry: { name, entrance, floor, hours, how, phone, sure, sources, by: 'claude' | 'me' } */
export function putFirm(place, name, entry) {
  const book = load();
  book[firmKey(place, name)] = { ...entry, ask: name || '', t: Date.now() };
  save(book);
}

export function dropFirm(place, name = '') {
  const book = load();
  delete book[firmKey(place, name)];
  save(book);
}
