// Пачки: photograph parcel labels, see them on the district map, pick the N that lie closest together
// and deliver them in a sensible order. Everything lives on the phone; see README for what goes online.
import { AddressDb, fold, norm, parseHouse, STREET_PREFIX } from './addressdb.js';
import { resolveFields } from './matcher.js';
import { parseAnyAddress, houseReadings, ownRows, choosePlace, ownStreet, nextDoors, sameStreet, nearStreet, plainStreet, tidyNum, tidyPostcode } from './away.js';
import { readOnPhone } from './reader.js';
import { groupStops, stopKey, pickClusters, optimizeOrder, optimizeAround, matrixOf, pathLength } from './planner.js';
import { dist, bounds } from './geo.js';
import { store } from './store.js';
import { aiRead, checkModel, warmLocalOcr, costOf, MODELS, findFirm } from './ocr.js';
import { firmName, getFirm, firmsAt, putFirm, dropFirm } from './firms.js';
import { scanCodes, resolveCodes, mergeCodes, warmCodes } from './codes.js';
import { registryFind, osmFind, osmAbout, photonFind } from './services.js';
import { Roads } from './roads.js';
import { learn, habitOf, habitText } from './habit.js';
import { ALL } from './access.js';
import { cloud, savedProfile } from './cloud.js';
import { Plan, planLayer, labelFonts } from './plan.js';
import { doorFor, doorName } from './doors.js';
import { flatId, recordOf, guessFloor, guessFromKnown, floorName, flatText, readShared, mergeBooks, sharedText, shareable } from './flats.js';
import { play, wakeSound, setSound } from './sound.js';
import { h, fill, icon, openSheet, closeSheet, sheetOpen, ask, toast, plural } from './ui.js';
import { photos } from './photos.js';
import { track as dayTrack, dayFile, dayLine } from './track.js';

// The number of this build. It is the same in version.json and in sw.js: an app left open for days asks
// the site for version.json now and then and reloads itself when the site has a newer build.
const VERSION = 46;
// The revision of the addresses and of the drawing this build was made for: "rev" in tools/district.json,
// which both builders write into data/district.json and data/map.json. Raise it there whenever the outlines
// change, rebuild the data and set the same number here: a phone that still holds the older files asks again.
const DATA = 4;

const $ = (id) => document.getElementById(id);
// a number never parts from its word at a line break: "550 м", "5 пачек"
const NB = ' ';
const packs = (n) => `${n}${NB}${plural(n, ['пачка', 'пачки', 'пачек'])}`;
/** "индекс 02-620", never broken at the hyphen or after the word. */
const pcText = (pc) => `индекс${NB}${String(pc).replace('-', '⁠-⁠')}`;
const addrs = (n) => `${n}${NB}${plural(n, ['адрес', 'адреса', 'адресов'])}`;
const onAddrs = (n) => `${n}${NB}${n % 10 === 1 && n % 100 !== 11 ? 'адресе' : 'адресах'}`;
const far = (m) => (m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)}${NB}м` : `${(m / 1000).toFixed(1).replace('.', ',')}${NB}км`);

// What happened is told to the hand and to the ear, so the eyes can stay on the parcels.
const BUZZ = { shot: 25, ok: 40, ask: [60, 50, 60], bad: [90, 60, 90], take: 120, leave: [80, 60, 80, 60, 80], done: 30 };
function signal(kind) {
  try {
    // before the first tap the browser refuses to vibrate and complains in the console
    if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) navigator.vibrate(BUZZ[kind]);
  } catch {}
  if (kind !== 'shot') play(kind);
}

let db = null;
let state = null;
let tab = '';

// ---------- look ----------

const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

/** Light or dark: as the setting says, or as the phone itself is set. */
function applyTheme() {
  const want = state.settings.theme;
  const name = want === 'light' || want === 'dark' ? want : darkQuery && darkQuery.matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = name;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = name === 'dark' ? '#0e1013' : '#eef0f2';
  store.saveTheme(want);
  paintMap();
}

// ---------- notes ----------

/** The courier's own note for a house: door code, entrance, floor. It outlives the parcels. */
// The key of a house is the key of its stop: for a stop ({ key }), for a parcel ({ s, n }), for a house picked on the
// map ({ street, num, lat, lon }), which is keyed as a parcel for it would be: a house of the district next door
// stands under another key than a house of the courier's own.
const noteKey = (x) => x.key || (x.s !== undefined ? stopKey(x) : x.lat === undefined ? x.street + '|' + (x.num ?? '') : stopKey(sided({ s: x.street, n: x.num ?? '', c: '', pc: '', lat: x.lat, lon: x.lon })));
const noteOf = (x) => state.notes[noteKey(x)] || '';

function openNote(where, after) {
  const key = noteKey(where);
  const had = state.notes[key] || '';
  const input = h('textarea', { class: 'input', id: 'note-input', rows: '3', maxlength: '240', autocapitalize: 'sentences', placeholder: 'Код домофона, подъезд, этаж, куда положить' });
  input.value = had;
  const save = (text) => {
    const v = text.trim();
    if (v) state.notes[key] = v;
    else delete state.notes[key];
    closeSheet();
    commit();
    if (after) after();
    toast(v ? 'Заметка сохранена' : 'Заметка удалена', v ? 'good' : '');
  };
  openSheet({
    title: place(where),
    body: [
      h('div', { class: 'field' }, h('label', { for: 'note-input' }, 'Заметка к этому дому'), input),
      h('p', { class: 'hint' }, 'Заметка хранится только в этом телефоне и появится снова, когда сюда придёт следующая пачка.'),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: () => save(input.value) }, 'Сохранить'), had ? h('button', { class: 'btn danger', type: 'button', onclick: () => save('') }, 'Удалить') : null),
    ],
  });
  input.focus();
}

/** The note of a house as a button that opens it for editing; null when there is none. */
const noteChip = (where, after) => {
  const text = noteOf(where);
  return text ? h('button', { class: 'note', type: 'button', 'aria-label': 'Заметка: ' + text + '. Изменить', onclick: () => openNote(where, after) }, icon('key', 20), h('span', null, text)) : null;
};

/** What the map knows about the entrances of a house: [[ref, flats, lat, lon], ...] or null. */
// The drawing knows the houses of the districts by street and number. A house from across the town may bear
// the same street and number as one of them: it has no entrances here.
const doorsOf = (where) => (plan && (!where.far || where.zone) && !(where.c || where.city) && plan.flats[(where.s ?? where.street) + '|' + (where.n ?? where.num ?? '')]) || null;

/** The entrances of a house as a row of small tags; the ones that lead to these flats are marked. */
function doorTags(where, apts = []) {
  const list = doorsOf(where);
  if (!list) return null;
  const mine = new Set(apts.map((a) => doorFor(list, a)).filter(Boolean).map((d) => d.ref + '|' + d.range));
  return h('div', { class: 'doors', 'aria-label': 'Подъезды и квартиры' }, list.map((d) => h('span', { class: mine.has((d[0] || '') + '|' + d[1]) ? 'on' : null }, (d[0] ? `подъезд ${d[0]}: ` : '') + `кв. ${d[1]}`)));
}

// ---------- flats: entrance, floor, door code, the way in (js/flats.js) ----------
// The courier's own records stay in the phone; the shared file (doors.json on the site) brings what the
// others have written down, without the door codes.
const FLATS = 'paczki.flats.v1';
const FLATS_SHARED = 'paczki.flats.shared';
const FLATS_EDIT = 'https://github.com/yanulevichk/paczki/edit/main/doors.json';
const ASK_AGAIN = 30 * 24 * 3600 * 1000; // a flat the courier skipped is asked about again after a month
let flatsOwn = null;
let flatsShared = null;
const readBook = (k) => {
  try {
    const v = JSON.parse(localStorage.getItem(k));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};
const ownFlats = () => (flatsOwn = flatsOwn || readBook(FLATS));
const sharedFlats = () => (flatsShared = flatsShared || readBook(FLATS_SHARED));
function saveFlats() {
  try {
    localStorage.setItem(FLATS, JSON.stringify(ownFlats()));
  } catch {}
}
/** The shared file of the site; the last copy stays for when there is no signal. */
async function loadSharedFlats() {
  try {
    const res = await fetch('./doors.json?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return;
    const book = readShared(await res.text());
    if (!book) return;
    flatsShared = book;
    try {
      localStorage.setItem(FLATS_SHARED, JSON.stringify(book));
    } catch {}
  } catch {}
}

const houseKey = (where) => noteKey(where);
const doorsOfKey = (where) => ((!where.far || where.zone) && !(where.c || where.city) ? (where.s ?? where.street) + '|' + (where.n ?? where.num ?? '') : '');
const levelsOf = (where) => (plan && plan.levels && doorsOfKey(where) && plan.levels[doorsOfKey(where)]) || 0;
const flatRec = (where, apt) => recordOf(ownFlats(), sharedFlats(), houseKey(where), apt);

/** All that is written down about the flats of one house: [[apt, record], ...]. */
function flatsOfHouse(where) {
  const pre = houseKey(where) + '#';
  const out = new Map();
  for (const book of [sharedFlats(), ownFlats()]) {
    for (const [k, v] of Object.entries(book)) {
      if (!k.startsWith(pre) || k.length === pre.length) continue;
      const apt = k.slice(pre.length);
      out.set(apt, { ...(out.get(apt) || {}), ...v });
    }
  }
  return [...out];
}

/** About which floor: from the entrance's flats and the storeys of the house, else from the floors written down for its other flats. */
function floorGuess(where, apt, door) {
  const levels = levelsOf(where);
  const d = doorFor(doorsOf(where), apt);
  const g = d ? guessFloor(d.range, levels, apt) : null;
  if (g !== null) return g;
  const known = flatsOfHouse(where).filter(([, r]) => r.floor !== undefined && r.floor !== '' && (!door || r.door === undefined || String(r.door) === String(door)));
  return guessFromKnown(known.map(([a, r]) => [a, r.floor]), apt, levels);
}

/** "подъезд 2, 3 этаж, код 1234" for a flat: the couriers' records first, then the map, then a guess. */
function flatInfo(where, apt) {
  const rec = { ...(flatRec(where, apt) || {}) };
  const d = doorFor(doorsOf(where), apt);
  if ((rec.door === undefined || rec.door === '') && d && d.ref) rec.door = d.ref;
  const sure = rec.floor !== undefined && rec.floor !== '';
  const text = flatText(rec, sure || !apt ? null : floorGuess(where, apt, rec.door));
  return (rec.door === undefined || rec.door === '') && d ? [doorName(d), text].filter(Boolean).join(', ') : text;
}

/** Where to walk to for a flat: the way in a courier has put on the map, else the entrance from the map. */
function wayIn(where, apt) {
  const rec = flatRec(where, apt);
  if (rec && rec.lat !== undefined) return { lat: rec.lat, lon: rec.lon, mine: true };
  const d = doorFor(doorsOf(where), apt);
  const door = rec && rec.door !== undefined && rec.door !== '' ? String(rec.door) : d && d.ref ? String(d.ref) : '';
  if (door) {
    const same = flatsOfHouse(where).find(([, r]) => r.lat !== undefined && String(r.door ?? '') === door);
    if (same) return { lat: same[1].lat, lon: same[1].lon, mine: true };
  }
  if (d) return d;
  const house = flatRec(where, '');
  return house && house.lat !== undefined ? { lat: house.lat, lon: house.lon, mine: true } : null;
}

/** Was the courier asked about this flat lately, or is it known well enough not to ask? */
function knownFlat(where, apt) {
  const own = ownFlats()[flatId(houseKey(where), apt)];
  if (own && own.asked && Date.now() - own.asked < ASK_AGAIN) return true;
  const rec = flatRec(where, apt);
  return !!rec && rec.door !== undefined && rec.door !== '' && rec.floor !== undefined && rec.floor !== '';
}

/** Put down what the courier has said about a flat (empty fields are dropped). */
function keepFlat(where, apt, fields) {
  const id = flatId(houseKey(where), apt);
  const rec = { ...(ownFlats()[id] || {}), ...fields, t: Date.now() };
  for (const k of Object.keys(rec)) if (rec[k] === '' || rec[k] === undefined || rec[k] === null) delete rec[k];
  ownFlats()[id] = rec;
  saveFlats();
}

let aiming = null; // { where, apt, after }: the way in to a flat is being put on the map

/** The sheet of one flat: entrance and floor in a tap each, the door code, the way in on the map. */
function openFlat(where, apt, after = null, asking = false) {
  const rec = flatRec(where, apt) || {};
  const d = doorFor(doorsOf(where), apt);
  const list = doorsOf(where) || [];
  const refs = [...new Set(list.map((x) => x[0]).filter((r) => r && r.length <= 3))];
  let door = rec.door !== undefined && rec.door !== '' ? String(rec.door) : d && d.ref ? String(d.ref) : '';
  const guess = !apt || (rec.floor !== undefined && rec.floor !== '') ? null : floorGuess(where, apt, door);
  let floor = rec.floor !== undefined && rec.floor !== '' ? Number(rec.floor) : guess;
  let touched = false;
  const levels = levelsOf(where);
  const top = Math.max(levels > 1 ? levels - 1 : 10, floor || 0);
  const chips = (name, items, now, set) => {
    const box = h('div', { class: 'seg wrap', role: 'group', 'aria-label': name });
    const draw = (v) => fill(box, ...items.map(([value, text]) => h('button', { type: 'button', 'aria-pressed': String(value === v), onclick: () => { const next = value === v ? null : value; set(next); draw(next); } }, text)));
    draw(now);
    return box;
  };
  const doorItems = (refs.length ? refs : ['1', '2', '3', '4', '5', '6']).map((r) => [r, r]);
  if (door && !doorItems.some(([v]) => v === door)) doorItems.push([door, door]);
  const floorItems = Array.from({ length: Math.min(top, 30) + 1 }, (_, i) => [i, i === 0 ? 'партер' : String(i)]);
  const code = h('input', { class: 'input', id: 'flat-code', type: 'text', autocomplete: 'off', autocapitalize: 'characters', maxlength: '24', placeholder: 'например 12#3456' });
  code.value = rec.code || '';
  const own = ownFlats()[flatId(houseKey(where), apt)] || {};
  const done = () => {
    closeSheet();
    if (after) after();
  };
  const keep = () => keepFlat(where, apt, { door: door || '', floor: floor === null || floor === undefined ? '' : floor, code: code.value.trim(), asked: Date.now() });
  const save = () => {
    keep();
    toast('Записал: ' + (flatInfo(where, apt) || 'пусто'), 'good');
    done();
    render();
  };
  const skip = () => {
    if (asking) keepFlat(where, apt, { asked: Date.now() });
    done();
  };
  const aim = () => {
    if (touched || code.value.trim() !== (rec.code || '')) keep(); // what was chosen is not lost while the way in is put on the map
    closeSheet();
    const at = wayIn(where, apt) || { lat: where.lat, lon: where.lon };
    aiming = { where, apt, after };
    found = null;
    setTab('map');
    renderMap();
    if (map && at.lat !== undefined) map.setView([at.lat, at.lon], Math.max(map.getZoom(), 19));
  };
  openSheet({
    title: place(where) + (apt ? `, кв. ${apt}` : ''),
    body: [
      asking ? h('p', { class: 'hint' }, 'Запомню для следующей пачки сюда. Выбери, что знаешь, остальное пропусти.') : null,
      h('p', { class: 'lead' }, 'Подъезд'),
      chips('Подъезд', doorItems, door || null, (v) => { door = v || ''; touched = true; }),
      apt ? h('p', { class: 'lead' }, 'Этаж') : null,
      apt ? chips('Этаж', floorItems, floor ?? null, (v) => { floor = v; touched = true; }) : null,
      apt && guess !== null ? h('p', { class: 'hint' }, `Этаж примерный, по номерам квартир. Поправь, если не так.`) : null,
      h('div', { class: 'field' }, h('label', { for: 'flat-code' }, 'Код домофона (только в этом телефоне)'), code),
      h('button', { class: 'btn wide', type: 'button', onclick: aim }, icon('go-arrive', 20), own.lat !== undefined ? 'Передвинуть вход на карте' : 'Поставить вход на карте'),
      own.lat !== undefined ? h('button', { class: 'link', type: 'button', onclick: () => { keepFlat(where, apt, { lat: '', lon: '' }); toast('Точка входа убрана'); done(); render(); } }, 'Убрать мою точку входа') : null,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: save }, 'Сохранить'), h('button', { class: 'btn', type: 'button', onclick: skip }, asking ? 'Пропустить' : 'Отмена')),
      asking ? h('button', { class: 'link', type: 'button', onclick: () => { state.settings.askFlat = false; store.save(state); skip(); toast('Больше не спрашиваю. Включить можно в настройках.'); } }, 'Не спрашивать после «Отдал»') : null,
    ],
  });
}

/** The way in is where the circle stands. */
function aimHere() {
  const c = map.getCenter();
  const { where, apt, after } = aiming;
  aiming = null;
  keepFlat(where, apt, { lat: +c.lat.toFixed(6), lon: +c.lng.toFixed(6) });
  toast('Вход записан: веду теперь сюда', 'good');
  renderMap();
  if (state.run) reroute({ keep: true });
  if (after) after();
}

/** After "Отдал": one flat of the stop that the app knows nothing sure about, asked once. */
function askFlatAfter(stop) {
  if (state.settings.askFlat === false || !stop || !stop.num || stop.far) return;
  const p = stop.parcels.find((x) => x.apt && !knownFlat(stop, x.apt));
  if (p) setTimeout(() => openFlat(stop, p.apt, null, true), 350);
}

/** A row that tells entrance, floor and code of a flat, and opens it for editing. */
function flatChip(where, apt, after) {
  const text = flatInfo(where, apt);
  return h('button', { class: 'note flat', type: 'button', 'aria-label': (apt ? `Квартира ${apt}: ` : 'Вход: ') + (text || 'ничего не записано') + '. Изменить', onclick: () => openFlat(where, apt, after) }, icon('go-arrive', 20), h('span', null, (apt ? `кв. ${apt}: ` : '') + (text || (apt ? 'подъезд и этаж не записаны' : 'отметить вход в дом'))));
}

// ---------- parcels ----------

const keyOf = stopKey;
/** "Sielecka 10" for a parcel ({ s, n }) or for a stop ({ street, num }); "Puławska 5, Piaseczno" for another town. */
const place = (x) => {
  const street = x.s ?? x.street, num = x.n ?? x.num, town = x.c ?? x.city;
  return street + (num ? ' ' + num : '') + (town ? ', ' + town : '');
};
// Further than this beyond the outline a house is not "by the border" any more: the parcel is not of the district.
const NEAR = 400;
/**
 * How a point stands to the courier's districts: { zone, out, far }. zone: the id of the known district it lies
 * in ('' for none); out: it is not in a district of the courier's; far: it is not "by the border" either, which
 * a house of another known district never is, however close it stands.
 */
function sideAt(lat, lon, rough = false) {
  // a mark that only shows about where a house is cannot tell which district the house is of:
  // it is judged as before there were two of them, by how far it lies from the courier's own
  const zone = rough ? '' : db.zoneAt(lat, lon);
  if (db.isHome(zone)) return { zone, out: false, far: false };
  const inside = db.isInside(lat, lon);
  return { zone, out: !inside, far: !!zone || (!inside && db.distToHome(lat, lon) > NEAR) };
}
const isFar = (lat, lon) => sideAt(lat, lon).far;
const NOT_OURS = 'не из твоего района';
/**
 * Whose a parcel (or a stop) is: of the courier's district ('home'), a house just beyond its outline ('edge'),
 * of the other district the app knows ('mate'), of neither ('away').
 */
const sideOf = (p) => (!p.out ? 'home' : !p.far ? 'edge' : p.zone ? 'mate' : 'away');
/** The same in words, as the emblem says it. With two districts of one's own, the emblem names the district. */
function sideText(p) {
  const side = sideOf(p);
  // the one who sorts the heap wants to know whose pile it goes to
  if (db.sorting) return p.zone ? zoneTitle(p.zone) : 'Ни в один район';
  if (side === 'home') return db.home.length > 1 && p.zone ? `Район ${db.numOf(p.zone)}` : 'Твой район';
  if (side === 'edge') return 'У границы района';
  return side === 'mate' ? `Это ${db.numOf(p.zone)}` : 'Не наша';
}
/** The colour of the emblem: a parcel of the other district is as little the courier's as one from across the town. */
const sideTone = (p) => ({ home: 'home', edge: 'edge', mate: 'away', away: 'away' })[sideOf(p)];
/** "Районы 1240 и 1250", "Район 1240": the courier's own. */
const homeText = () => {
  if (db.zones.length > 1 && !loggedIn()) return 'Не вошёл';
  if (db.sorting) return 'Сортирую все районы';
  const one = db.home.length === 1 && db.zones.find((z) => z.id === db.home[0]);
  return (db.home.length > 1 ? 'Районы ' : 'Район ') + homeNums() + (one && one.name ? ' · ' + one.name : '');
};
/** "1250 и 1240": the courier's districts by the numbers they go by on this phone. */
const homeNums = (ids = db.home) => ids.map((id) => db.numOf(id)).join(' и ');
/** "Район 1250 · Иван", "Район 3": a district by its number here and the courier's name, when it has one. */
const zoneLabel = (id) => {
  const z = db.zones.find((v) => v.id === id);
  return `Район ${db.numOf(id)}` + (z && z.name ? ' · ' + z.name : '');
};
/** "Иван", "Район 3": whose pile a parcel goes to, as the one who sorts says it. */
const zoneTitle = (id) => {
  const name = db.nameOf(id);
  return name.charAt(0).toUpperCase() + name.slice(1);
};
// A house that nobody found: the parcel stands about where it is (p.rough says by what), so that it is on the map at all.
const ROUGH = {
  near: 'метка примерная: у соседнего дома',
  street: 'метка примерная: на этой улице, дом не нашёл',
  pc: 'метка примерная: по индексу',
  town: 'метка примерная: по городу',
};
/** Why the point of a parcel or of a stop is not its house; '' when it is. */
const roughText = (x) => ROUGH[x.rough] || (x.approx ? 'точка поставлена руками' : '');
const label = (p) => place(p) + (p.apt ? ', кв. ' + p.apt : '');
// Marks a courier puts on a parcel when it is taken in hand: what it is like to carry, what to do at the door.
const TAGS = [
  ['heavy', 'Тяжёлая'],
  ['big', 'Большая'],
  ['fragile', 'Хрупкая'],
  ['urgent', 'Срочно'],
  ['call', 'Позвонить'],
  ['sign', 'Под подпись'],
];
const TAG_NAME = new Map(TAGS);
/**
 * The parcels still to hand over at a stop, one line each: its number and flat, then entrance, floor and code.
 * A line of a flat opens the flat, to put its entrance and floor right.
 */
function parcelLines(s, after) {
  const ours = s.num && (!s.far || s.zone);
  return h('div', { class: 'plines' }, s.parcels.filter((p) => p.st !== 'done').map((p) => {
    const info = ours ? flatInfo(s, p.apt) : '';
    // printed like the rows of a label: a small word over a large value, the flat, the entrance, the floor
    const cell = (word, value, cls = '') => h('span', { class: 'lc' + (cls ? ' ' + cls : '') }, h('small', null, word), h('b', null, value));
    const cells = [cell(`пачка ${p.no}`, p.apt ? `кв. ${p.apt}` : 'без кв.', 'lc-apt')];
    let code = '';
    for (const t of info ? info.split(', ') : []) {
      if (/^подъезд /.test(t)) cells.push(cell('подъезд', t.slice(8)));
      else if (/^код /.test(t)) code = t.slice(4);
      else if (/этаж|партер/.test(t)) {
        const rough = /^примерно /.test(t);
        const v = t.replace(/^примерно /, '').replace(' этаж', '');
        cells.push(cell(rough ? 'этаж, примерно' : 'этаж', v));
      } else cells.push(cell('', t));
    }
    if (cells.length === 1) cells.push(h('span', { class: 'lc lc-empty' }, !p.apt ? 'квартиры на этикетке нет' : ours ? 'подъезд и этаж не записаны' : 'не твой район: подъезда не знаю'));
    const kids = [h('span', { class: 'lcells' }, ...cells), code ? h('span', { class: 'lcode' }, icon('key', 16), 'код ' + code) : null];
    return ours && p.apt ? h('button', { class: 'pline', type: 'button', 'aria-label': `Пачка ${p.no}, квартира ${p.apt}: ${info || 'подъезд и этаж не записаны'}. Изменить`, onclick: () => openFlat(s, p.apt, after) }, ...kids) : h('div', { class: 'pline' }, ...kids);
  }));
}

/** The address as a label: its place in the run in large on the left, the street and house beside it, a row per flat under it. */
function labelCard(s, total, meta, after) {
  return h('div', { class: 'label' },
    h('div', { class: 'l-top' },
      h('span', { class: 'l-no' }, h('b', null, String(s.no)), total ? h('small', null, `из ${total}`) : null),
      h('span', { class: 'l-addr' }, h('b', null, place(s)), meta)),
    parcelLines(s, after),
    firmStrip(s, after),
    photoStrip(s, after));
}

// ---------- firms: how to get in ----------
// At a firm the time goes on finding the way in: the gate, the block, the reception, the hours. Claude looks it up
// on the web once (ocr.js findFirm), the book on the phone keeps it (firms.js), and the label shows it from then on.

const firmBusy = new Set(); // firm keys being looked up now
/** "Puławska 12, 02-566 Warszawa": the address as a search wants it. No flat, no person. */
const searchAddress = (x) => `${x.s ?? x.street} ${x.n ?? x.num}, ${[x.pc, (x.c ?? x.city) || db.city].filter(Boolean).join(' ')}`;
const stopPlace = (x) => place(x);

/** Look a firm up and keep the answer. quiet: started by itself, so only a found answer is told. */
async function lookFirm(x, name, { quiet = false, after = null } = {}) {
  const at = stopPlace(x);
  const busyKey = at + '|' + name;
  if (firmBusy.has(busyKey)) return;
  if (!store.getKey()) {
    if (!quiet) toast('Для поиска фирм нужен ключ Claude: он вписывается в настройках', 'bad');
    return;
  }
  if (!navigator.onLine) {
    if (!quiet) toast('Нет связи: поищу, когда появится интернет', 'bad');
    return;
  }
  firmBusy.add(busyKey);
  if (after) after();
  else render();
  let cost = 0;
  try {
    const f = await findFirm({ apiKey: store.getKey(), model: state.settings.model, firm: name, address: searchAddress(x), onUsage: (u) => { spent(u); cost = costOf(u); store.save(state); } });
    putFirm(at, name, { ...f, by: 'claude', cost });
    if (f.found || f.entrance || f.floor || f.hours || f.how) toast(`${f.name || name || 'Фирма'}: нашёл, как войти` + (cost ? ` (${money(cost)})` : ''), 'good');
    else if (!quiet) toast('Ничего толком не нашёл про эту фирму. Можно записать вход самому.', 'bad');
  } catch (e) {
    if (!quiet) toast((e && e.message) || 'Поиск не удался', 'bad');
  } finally {
    firmBusy.delete(busyKey);
    if (after) after();
    else render();
  }
}

/** A firm on a freshly scanned parcel is looked up by itself, once, when there is a key. */
function autoFirm(p) {
  if (!p.firm || state.settings.firmAuto === false || !store.getKey()) return;
  if (getFirm(place(p), p.firm)) return;
  lookFirm(p, p.firm, { quiet: true });
}

/** What is known about the firms of a stop, under its label; or a quiet key to look one up. */
function firmStrip(s, after) {
  const list = (s.parcels || []).filter((p) => p.st !== 'done');
  const at = stopPlace(s);
  const names = [...new Set(list.map((p) => p.firm).filter(Boolean))];
  const rows = [];
  const shown = new Set();
  for (const name of names) {
    const f = getFirm(at, name);
    shown.add(name);
    if (f) rows.push(firmCard(s, name, f, after));
    else if (firmBusy.has(at + '|' + name)) rows.push(h('div', { class: 'lfirm wait' }, h('b', null, name), h('span', null, 'Ищу в интернете, как войти…')));
    else rows.push(h('button', { class: 'lphoto-add', type: 'button', onclick: () => lookFirm(s, name, { after }) }, icon('search', 18), `${name}: найти вход`));
  }
  // what was found or written for this address with no firm named on the label
  for (const f of firmsAt(at)) if (!shown.has(f.ask) && (f.ask === '' || !names.length)) rows.push(firmCard(s, f.ask, f, after));
  if (!rows.length && firmBusy.has(at + '|')) rows.push(h('div', { class: 'lfirm wait' }, h('span', null, 'Ищу в интернете, что за фирма и как войти…')));
  if (!rows.length) {
    // a parcel with no flat is often for a firm: one quiet key, never in the way of "Отдал"
    if (!list.length || list.some((p) => p.apt)) return null;
    return h('button', { class: 'lphoto-add', type: 'button', onclick: () => askFirmSheet(s, after) }, icon('search', 18), 'Фирма? Найти, как войти');
  }
  return h('div', { class: 'lfirms' }, ...rows);
}

function firmCard(s, name, f, after) {
  const lines = [
    f.entrance ? ['Вход', f.entrance] : null,
    f.floor ? ['Этаж', f.floor] : null,
    f.hours ? ['Часы', f.hours] : null,
  ].filter(Boolean);
  return h('button', { class: 'lfirm', type: 'button', onclick: () => openFirm(s, name, after) },
    h('b', null, f.name || name || 'Фирма по этому адресу', f.sure === 'yes' || f.by === 'me' ? null : h('small', null, f.sure === 'partly' ? ' · не точно' : ' · почти ничего не нашёл')),
    ...lines.map(([k, v]) => h('span', null, h('em', null, k + ': '), v)),
    f.how ? h('span', null, f.how) : null,
  );
}

/** Everything about a firm, with a way to put it right, to look again or to forget it. */
function openFirm(s, name, after) {
  const at = stopPlace(s);
  const f = getFirm(at, name);
  if (!f) return;
  const row = (k, v) => (v ? h('p', null, h('b', null, k + ': '), v) : null);
  openSheet({
    title: f.name || name || 'Фирма',
    body: [
      h('p', { class: 'hint' }, place(s) + (f.by === 'me' ? ' · записано вручную' : f.sure === 'yes' ? ' · найдено в интернете' : ' · найдено в интернете, не точно')),
      row('Вход', f.entrance), row('Этаж', f.floor), row('Часы', f.hours), row('Ещё', f.how),
      f.phone ? h('p', null, h('b', null, 'Телефон: '), h('a', { href: 'tel:' + f.phone.replace(/[^\d+]/g, '') }, f.phone)) : null,
      f.sources && f.sources.length ? h('div', { class: 'hint' }, 'Откуда: ', ...f.sources.flatMap((src, i) => [i ? ', ' : '', h('a', { href: src.url, target: '_blank', rel: 'noopener' }, (() => { try { return new URL(src.url).hostname.replace(/^www\./, ''); } catch { return 'ссылка'; } })())])) : null,
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: () => editFirm(s, name, after) }, 'Исправить'),
        h('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); lookFirm(s, name, { after }); } }, 'Искать заново')),
      h('button', { class: 'link', type: 'button', onclick: () => { dropFirm(at, name); closeSheet(); if (after) after(); else render(); } }, 'Забыть эту запись'),
    ],
  });
}

/** The courier writes the way in himself: it is kept as it is and never overwritten by a search. */
function editFirm(s, name, after) {
  const at = stopPlace(s);
  const f = getFirm(at, name) || {};
  const field = (label, value, ph) => {
    const input = h('input', { type: 'text', value: value || '', placeholder: ph });
    return [h('label', { class: 'field' }, h('span', null, label), input), input];
  };
  const [lName, iName] = field('Фирма', f.name || name, 'название');
  const [lIn, iIn] = field('Вход', f.entrance, 'например: со двора, ворота с домофоном');
  const [lFl, iFl] = field('Этаж', f.floor, 'например: 3 этаж, ресепшн');
  const [lHo, iHo] = field('Часы', f.hours, 'например: пн–пт 8–16');
  const [lHow, iHow] = field('Ещё', f.how, 'что ещё помогает у двери');
  openSheet({
    title: 'Как войти',
    body: [lName, lIn, lFl, lHo, lHow,
      h('button', { class: 'btn primary wide', type: 'button', onclick: () => {
        putFirm(at, name, { ...f, name: iName.value.trim(), entrance: iIn.value.trim(), floor: iFl.value.trim(), hours: iHo.value.trim(), how: iHow.value.trim(), found: true, sure: 'yes', by: 'me' });
        closeSheet();
        toast('Записал, как войти', 'good');
        if (after) after(); else render();
      } }, 'Сохранить')],
  });
}

/** A stop with no firm named: the courier says which firm, or lets Claude look at what is at the address. */
function askFirmSheet(s, after) {
  const input = h('input', { type: 'text', placeholder: 'например: Apteka Ziko (можно пусто)' });
  const go = () => {
    const name = input.value.trim();
    closeSheet();
    if (name) for (const p of s.parcels || []) if (p.st !== 'done' && !p.firm) p.firm = name;
    store.save(state);
    lookFirm(s, name, { after });
  };
  openSheet({
    title: 'Найти, как войти в фирму',
    body: [
      h('label', { class: 'field' }, h('span', null, 'Название фирмы с этикетки'), input),
      h('p', { class: 'hint' }, 'Claude поищет в интернете вход, этаж и часы. Уйдут только название фирмы и адрес дома. Стоит несколько центов, один раз: потом ответ хранится в телефоне.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); editFirm(s, input.value.trim(), after); } }, 'Записать сам'),
        h('button', { class: 'btn primary', type: 'button', onclick: go }, icon('search', 20), 'Найти')),
    ],
  });
  setTimeout(() => input.focus(), 50);
}

// ---------- photos of the parcels ----------
// The frame a label was taken in is kept with its parcel, on this phone only. At the door a glance at it says
// which box of the van this is; a photo of the whole box can be taken again in its place.

/** Keep a photo for a parcel; `p.ph` says there is one, so the lists know it without asking the store. */
function keepPhoto(p, url, kind = 1) {
  p.ph = kind; // 1: the frame of the label, 2: the box itself
  photos.put(p.id, url).then((ok) => {
    if (ok) return;
    delete p.ph;
    store.save(state);
  });
}

/** One small picture per parcel still to hand over at a stop, under its label; a tap opens it large. */
function photoStrip(s, after) {
  const list = s.parcels.filter((p) => p.st !== 'done');
  if (!list.some((p) => p.ph)) {
    // no photo yet: one quiet key to take it, never in the way of "Отдал"
    return h('button', { class: 'lphoto-add', type: 'button', onclick: () => retakePhoto(list[0], after) }, icon('camera', 18), list.length > 1 ? `Сфоткать посылку №${list[0].no}` : 'Сфоткать посылку');
  }
  // a parcel with only the frame of its label gets one plain key for a photo of the box
  const bare = list.find((p) => p.ph !== 2);
  const strip = h('div', { class: 'lphotos' }, ...list.map((p) => {
    if (!p.ph) return h('button', { class: 'lphoto none', type: 'button', 'aria-label': `Снять пачку №${p.no}`, onclick: () => retakePhoto(p, after) }, icon('camera', 22), h('small', null, `№${p.no}`));
    const img = h('img', { alt: '' });
    photos.get(p.id).then((url) => {
      if (url) img.src = url;
    });
    return h('button', { class: 'lphoto', type: 'button', 'aria-label': `Фото пачки №${p.no}`, onclick: () => openPhoto(p, after) }, img, h('small', null, `№${p.no}`));
  }));
  if (!bare) return strip;
  return h('div', null, strip,
    h('button', { class: 'lphoto-add', type: 'button', onclick: () => retakePhoto(bare, after) }, icon('camera', 18), list.length > 1 ? `Сфоткать посылку №${bare.no}` : 'Сфоткать посылку'));
}

/**
 * The square "Фото посылки" at the end of a row of the parcel list and of the loading list. No photo of the box
 * yet: a camera and the words, one tap opens the phone's camera. With one: the photo, a tap shows it large.
 */
function boxCell(p, after) {
  if (p.ph === 2) {
    const img = h('img', { alt: '' });
    photos.get(p.id).then((url) => {
      if (url) img.src = url;
    });
    return h('button', { class: 'box-cell', type: 'button', 'aria-label': `Фото посылки №${p.no}`, onclick: () => openPhoto(p, after) }, img);
  }
  return h('button', { class: 'box-cell none', type: 'button', onclick: () => retakePhoto(p, after) }, icon('camera', 22), h('small', null, 'Фото посылки'));
}

/** The card of a parcel: its photo large, its marks, and what can be done with them. */
function openPhoto(p, after) {
  const again = () => openPhoto(p, after);
  const img = p.ph ? h('img', { class: 'photo-big', alt: `Пачка №${p.no}` }) : h('div', { class: 'photo-none' }, icon('camera', 34), h('span', null, 'Фото ещё нет'));
  if (p.ph) photos.get(p.id).then((url) => {
    if (url) img.src = url;
  });
  const tags = tagText(p);
  const drop = () => {
    delete p.ph;
    photos.drop(p.id);
    store.save(state);
    toast(`Фото пачки №${p.no} удалено`);
    again();
    if (after) after();
  };
  openSheet({
    title: `Пачка №${p.no}`,
    body: [
      h('p', { class: 'hint' }, label(p)),
      img,
      h('div', { class: 'row' },
        h('button', { class: 'btn' + (p.ph ? '' : ' primary'), type: 'button', onclick: () => retakePhoto(p, () => { again(); if (after) after(); }) }, icon('camera', 20), p.ph ? 'Переснять' : 'Сфоткать посылку'),
        p.ph ? h('button', { class: 'btn', type: 'button', onclick: drop }, icon('cross', 20), 'Удалить') : null),
      h('button', { class: 'btn wide card-tags', type: 'button', onclick: () => openTags(p, () => { again(); if (after) after(); }) }, icon('tag', 20), tags ? `Метки: ${tags}` : 'Поставить метки'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); showParcel(p); } }, icon('map', 20), 'На карте'),
        h('button', { class: 'btn primary', type: 'button', onclick: closeSheet }, 'Закрыть')),
      h('p', { class: 'hint' }, 'Фото хранится только в этом телефоне и удаляется, когда рейс закрыт.'),
    ],
  });
}

/**
 * "На место…": the number is typed on large keys of its own (no phone keyboard over half the screen), and under
 * it the address now at that place says where the stop will stand. "Первым" and "Последним" need no number.
 */
function askPlace(s, before, count) {
  const lo = before + 1;
  const hi = before + count;
  const todo = runStops().filter((x) => !x.done);
  let typed = '';
  const shown = h('div', { class: 'pad-num', 'aria-live': 'polite' });
  const said = h('p', { class: 'pad-said' });
  const ok = h('button', { class: 'btn primary wide', type: 'button', onclick: () => put(Number(typed)) }, 'Поставить');
  const put = (n) => {
    if (!(n >= lo && n <= hi) || n === s.no) return;
    closeSheet();
    moveStop(s.key, n - lo, false);
    toast(`${place(s)} теперь №${n}`, 'good');
  };
  const show = () => {
    const n = Number(typed);
    shown.textContent = typed ? '№' + typed : '№…';
    const there = typed ? todo[n - lo] : null;
    said.textContent = !typed ? `Сейчас №${s.no}. Набери номер от ${lo} до ${hi}.`
      : n < lo || n > hi ? `Такого номера нет: от ${lo} до ${hi}`
      : n === s.no ? 'Он и так на этом месте'
      : n < s.no ? `Встанет перед: ${place(there)}`
      : `Встанет после: ${place(there)}`;
    said.classList.toggle('bad', !!typed && (n < lo || n > hi));
    ok.disabled = !typed || n < lo || n > hi || n === s.no;
  };
  const key = (label, fn, cls = '') => h('button', { class: 'pad-key' + (cls ? ' ' + cls : ''), type: 'button', onclick: () => { fn(); show(); } }, label);
  const digit = (d) => key(String(d), () => {
    if (typed.length < String(hi).length) typed = (typed + d).replace(/^0+/, '');
  });
  show();
  openSheet({
    title: place(s),
    body: [
      shown,
      said,
      h('div', { class: 'pad' },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(digit),
        key('Стереть', () => (typed = typed.slice(0, -1)), 'pad-back'),
        digit(0),
        key('Очистить', () => (typed = ''), 'pad-back')),
      ok,
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', disabled: s.no === lo, onclick: () => put(lo) }, icon('first', 20), 'Первым'),
        h('button', { class: 'btn', type: 'button', disabled: s.no === hi, onclick: () => put(hi) }, icon('down', 20), 'Последним')),
    ],
  });
}
/**
 * A list whose rows are put in order by hand: a row held for a moment (or taken by its grip) follows the
 * finger, the others make room, and where it is let go is its new place. `moved(key, index)` is told.
 */
function dragList(ol, moved) {
  const HOLD = 420;
  let timer = 0, row = null, startY = 0, startX = 0, rows = [], from = 0, to = 0, live = false, swallow = false, pid = 0;
  const stopTouch = (e) => {
    if (live) e.preventDefault();
  };
  const begin = () => {
    live = true;
    rows = [...ol.children].filter((li) => li.dataset.key);
    from = to = rows.indexOf(row);
    row.classList.add('dragging');
    ol.classList.add('sorting');
    // only a row being dragged takes the finger: a plain tap still reaches the keys inside the row
    try {
      ol.setPointerCapture(pid);
    } catch {}
    if (navigator.vibrate) navigator.vibrate(30);
    document.addEventListener('touchmove', stopTouch, { passive: false });
  };
  const end = (drop) => {
    clearTimeout(timer);
    document.removeEventListener('touchmove', stopTouch);
    if (!row) return;
    const was = row;
    row = null;
    if (!live) return;
    live = false;
    swallow = true;
    setTimeout(() => (swallow = false), 400);
    for (const li of rows) li.style.transform = '';
    was.classList.remove('dragging');
    ol.classList.remove('sorting');
    if (drop && to !== from) moved(was.dataset.key, to);
  };
  ol.addEventListener('contextmenu', (e) => {
    if (live || timer) e.preventDefault();
  });
  ol.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('li[data-key]');
    if (!li || e.button > 0 || e.target.closest('input, textarea')) return;
    row = li;
    pid = e.pointerId;
    startY = e.clientY;
    startX = e.clientX;
    if (e.target.closest('.stop-grip')) {
      e.preventDefault();
      begin();
    } else timer = setTimeout(() => { timer = 0; if (row) begin(); }, HOLD);
  });
  ol.addEventListener('pointermove', (e) => {
    if (!row) return;
    const dy = e.clientY - startY;
    if (!live) {
      // the finger went off to scroll the list: it was not a hold
      if (Math.abs(dy) > 10 || Math.abs(e.clientX - startX) > 10) end(false);
      return;
    }
    row.style.transform = `translateY(${dy}px)`;
    const mid = row.getBoundingClientRect().top + row.offsetHeight / 2 - 0;
    const hgt = row.offsetHeight + 8;
    to = from;
    rows.forEach((li, i) => {
      if (li === row) return;
      const r = li.getBoundingClientRect();
      const c = r.top - (parseFloat(li.style.transform.slice(11)) || 0) + r.height / 2;
      if (i > from && mid > c) to = Math.max(to, i);
      if (i < from && mid < c) to = Math.min(to, i);
    });
    rows.forEach((li, i) => {
      if (li === row) return;
      li.style.transform = i > from && i <= to ? `translateY(${-hgt}px)` : i < from && i >= to ? `translateY(${hgt}px)` : '';
    });
  });
  ol.addEventListener('pointerup', () => end(true));
  ol.addEventListener('pointercancel', () => end(false));
  ol.addEventListener('click', (e) => {
    if (!swallow) return;
    e.stopPropagation();
    e.preventDefault();
  }, true);
  return ol;
}
/** The phone's camera takes the parcel anew; the picture replaces the frame of its label. */
function retakePhoto(p, after) {
  if (!p) return;
  const input = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  // the camera closed with no photo: the scanner comes back all the same
  const back = () => setTimeout(() => {
    if (tab === 'scan' && !document.hidden) startCamera();
  }, 600);
  input.addEventListener('cancel', () => {
    input.remove();
    back();
  });
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    input.remove();
    if (!file) return;
    try {
      const canvas = await fileToCanvas(file);
      const k = Math.min(1, 1000 / Math.max(canvas.width, canvas.height));
      const c = document.createElement('canvas');
      c.width = Math.round(canvas.width * k);
      c.height = Math.round(canvas.height * k);
      c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
      p.ph = 2;
      const ok = await photos.put(p.id, c.toDataURL('image/jpeg', 0.72));
      if (!ok) {
        delete p.ph;
        toast('Фото не сохранилось: в телефоне мало места', 'bad');
      } else toast(`Фото посылки №${p.no} сохранено`, 'good');
      store.save(state);
      closeSheet();
      if (after) after();
      else render();
    } catch {
      toast('Не получилось открыть фото', 'bad');
    }
  });
  document.body.append(input);
  input.click();
}

/** The photos of parcels that are gone (handed over and the run closed, or taken away) are let go. */
function dropOldPhotos() {
  photos.keep(state.parcels.map((p) => p.id));
}

/** "тяжёлая, большая, звонить после 12": the marks and the comment of a parcel in words, '' when there are none. */
const tagText = (p) => [...(p.tags || []).map((t) => (TAG_NAME.get(t) || '').toLowerCase()).filter(Boolean), (p.memo || '').trim()].filter(Boolean).join(', ');
/** The marks of a parcel as small chips; null when it has none. */
function tagChips(p) {
  const list = (p.tags || []).filter((t) => TAG_NAME.has(t));
  const memo = (p.memo || '').trim();
  // a parcel brought back from an earlier run says why it was not handed over
  const fail = p.fail && p.st !== 'done' ? h('span', { class: 'tag t-fail' }, 'Не отдана: ' + failText(p).toLowerCase()) : null;
  if (!list.length && !memo && !fail) return null;
  return h('span', { class: 'tags' }, fail, ...list.map((t) => h('span', { class: 'tag t-' + t }, TAG_NAME.get(t))), memo ? h('span', { class: 'tag memo' }, memo) : null);
}

// ---------- not handed over: why ----------
const FAILS = [
  ['nohome', 'Нет дома'],
  ['refuse', 'Отказ'],
  ['later', 'Перенос'],
  ['access', 'Нет доступа'],
  ['address', 'Неверный адрес'],
  ['damaged', 'Повреждена'],
  ['other', 'Другое'],
];
const FAIL_NAME = new Map(FAILS);
/** "Нет дома (звонить после 17)": why a parcel was not handed over. */
const failText = (p) => (FAIL_NAME.get(p.fail) || 'Не отдана') + (p.failNote ? ` (${p.failNote})` : '');

// Handed over, but not to the one on the label: it counts as handed over, and the report says how.
const VIAS = [
  ['neighbour', 'Соседу'],
  ['shop', 'В ParcelShop / пачкомат'],
  ['left', 'Оставил с разрешения'],
];
const VIA_NAME = new Map(VIAS);
// the reasons after which the same run may come back to the house: nobody home, no way in, asked for later
const AGAIN = new Set(['nohome', 'access', 'later', 'other']);

/**
 * The courier could not hand a stop over as planned. Either it went another way (to a neighbour, a parcel shop,
 * left with leave): handed over all the same. Or it was not handed over: he says why, and then either comes back
 * at the end of this run, or the parcels go back to the heap with the reason.
 */
function openFail(key) {
  const stop = runStops().find((s) => s.key === key);
  if (!stop) return;
  const others = runStops().filter((s) => !s.done && s.key !== key).length;
  let why = '';
  let via = '';
  const note = h('textarea', { class: 'input', id: 'fail-note', rows: '2', maxlength: '140', placeholder: 'например, звонить после 17 · соседу в кв. 12' });
  const said = h('p', { class: 'hint', role: 'status' }, 'Выбери, что случилось.');
  const acts = h('div', { class: 'fail-acts' });
  const pick = (list, set) =>
    list.map(([id, name]) => {
      const b = h('button', { type: 'button', class: 'tag-btn', 'aria-pressed': 'false', 'data-id': id, onclick: () => set(id) }, name);
      return b;
    });
  const mark = () => {
    for (const b of [...whyBtns, ...viaBtns]) b.setAttribute('aria-pressed', String(b.dataset.id === why || b.dataset.id === via));
    said.classList.remove('bad-text');
    drawActs();
  };
  const whyBtns = pick(FAILS, (id) => { why = id; via = ''; mark(); });
  const viaBtns = pick(VIAS, (id) => { via = id; why = ''; mark(); });
  const text = () => note.value.trim();
  const drawActs = () => {
    if (via) {
      said.textContent = 'Пачки считаются отданными. В отчёте будет видно, как именно.';
      fill(acts, h('button', { class: 'btn primary wide', type: 'button', onclick: () => { closeSheet(); handedVia(key, via, text()); } }, icon('check', 20), 'Отдал так'));
    } else if (why) {
      const again = AGAIN.has(why) && others > 0;
      said.textContent = again ? 'Можно заехать ещё раз в конце этого рейса или вернуть пачки в кучу с причиной.' : 'Пачки вернутся в кучу с этой причиной. В отчёте за день они будут отдельным списком.';
      fill(acts,
        again ? h('button', { class: 'btn primary wide', type: 'button', onclick: () => { closeSheet(); retryLater(key, why, text()); } }, icon('down', 20), 'Заеду ещё раз в конце рейса') : null,
        h('button', { class: 'btn wide' + (again ? '' : ' primary'), type: 'button', onclick: () => { closeSheet(); deliver(key, true, { why, note: text() }); } }, 'Вернуть в кучу'),
      );
    } else fill(acts);
  };
  openSheet({
    title: 'Не отдал',
    body: [
      h('p', { class: 'lead' }, place(stop) + ' · ' + stop.parcels.filter((p) => p.st !== 'done').map((p) => '№' + p.no).join(', ')),
      h('p', { class: 'hint' }, 'Не отдал, потому что'),
      h('div', { class: 'tag-pick', role: 'group', 'aria-label': 'Причина' }, ...whyBtns),
      h('p', { class: 'hint' }, 'Или отдал по-другому'),
      h('div', { class: 'tag-pick', role: 'group', 'aria-label': 'Как отдал' }, ...viaBtns),
      h('div', { class: 'field' }, h('label', { for: 'fail-note' }, 'Комментарий'), note),
      said,
      acts,
    ],
  });
}

/** Handed over another way: to a neighbour, a parcel shop, left with leave. */
function handedVia(key, via, note) {
  for (const p of state.parcels) {
    if (p.st !== 'run' || keyOf(p) !== key) continue;
    p.via = via;
    if (note) p.viaNote = note;
    else delete p.viaNote;
  }
  toast('Отдал: ' + (VIA_NAME.get(via) || '').toLowerCase(), 'good');
  deliver(key, true);
}

/** Nobody there now: the stop goes to the end of the run and is led to once more after the others. */
function retryLater(key, why, note) {
  const todo = runStops().filter((s) => !s.done).map((s) => s.key);
  const at = todo.indexOf(key);
  if (at < 0) return;
  for (const p of state.parcels) {
    if (p.st !== 'run' || keyOf(p) !== key) continue;
    p.retry = why;
    if (note) p.failNote = note;
    else delete p.failNote;
  }
  todo.splice(at, 1);
  todo.push(key);
  const pins = { ...(state.run.pins || {}) };
  delete pins[key];
  applyOrder(todo, { line: null, road: false, fixed: 0, pins });
  state.run.redo = true;
  const leading = nav && nav.key === key;
  const next = runStops().find((s) => !s.done) || null;
  if (leading && next) nav.key = next.key;
  expanded = '';
  commit();
  toast(`${place(runStops().find((s) => s.key === key) || { street: '' })}: заеду ещё раз в конце рейса`, 'good');
  reroute({ keep: true });
  if (leading && next) {
    startNav(next.key);
    toast(`Дальше №${NB}${next.no}: ${place(next)}`, 'good');
  }
}

// ---------- the report of the day ----------
/** The runs finished today: { date, runs: [{ t0, t1, given, addrs, plan, fails: [{ no, addr, why, note }] }] } */
function dayLog() {
  if (!state.day || state.day.date !== today()) state.day = { date: today(), runs: [] };
  return state.day;
}
/** What a run has come to so far: handed over, not handed over and why. */
function runSum() {
  const stops = runStops();
  const parcels = runParcels();
  const fails = [];
  const vias = [];
  for (const s of stops) {
    for (const p of s.parcels) {
      const addr = place(s) + (p.apt ? ', кв. ' + p.apt : '');
      if (p.st === 'done' && p.fail) fails.push({ no: p.no, addr, why: p.fail, note: p.failNote || '' });
      else if (p.st === 'done' && p.via) vias.push({ no: p.no, addr, via: p.via, note: p.viaNote || '' });
    }
  }
  return {
    t0: state.run.t || Date.now(),
    t1: Date.now(),
    given: parcels.filter((p) => p.st === 'done' && !p.fail).length,
    addrs: stops.filter((s) => s.done && !s.failed).length,
    left: parcels.filter((p) => p.st === 'run').length,
    plan: state.run.plan0 || 0,
    fails,
    vias,
  };
}
const hhmm = (t) => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** The report as text, ready for a messenger: addresses and parcel numbers only, no names. */
function reportText() {
  const runs = [...dayLog().runs];
  const going = state.run ? runSum() : null;
  if (going) runs.push(going);
  const [y, m, d] = dayLog().date.split('-');
  const given = runs.reduce((n, r) => n + r.given, 0);
  const addrs = runs.reduce((n, r) => n + r.addrs, 0);
  const plan = runs.reduce((n, r) => n + (r.plan || 0), 0);
  const fails = runs.flatMap((r) => r.fails);
  const lines = [`Отчёт за ${d}.${m}.${y} · ${homeText()}`];
  if (!runs.length) return lines.concat('Рейсов сегодня ещё не было.').join('\n');
  lines.push(`Рейсов: ${runs.length}${going ? ' (последний ещё идёт)' : ''}, с ${hhmm(runs[0].t0)} до ${hhmm(going ? Date.now() : runs[runs.length - 1].t1)}`);
  lines.push(`Отдано: ${packs(given)} на ${onAddrs(addrs)}`);
  lines.push(`Не отдано: ${fails.length ? packs(fails.length) : 'нет'}`);
  for (const f of fails) lines.push(`• №${f.no} ${f.addr} — ${FAIL_NAME.get(f.why) || 'не отдана'}${f.note ? ` (${f.note})` : ''}`);
  const vias = runs.flatMap((r) => r.vias || []);
  if (vias.length) lines.push(`Отдано не в руки: ${packs(vias.length)}`);
  for (const v of vias) lines.push(`• №${v.no} ${v.addr} — ${(VIA_NAME.get(v.via) || 'иначе').toLowerCase()}${v.note ? ` (${v.note})` : ''}`);
  if (going && going.left) lines.push(`Ещё в рейсе: ${packs(going.left)}`);
  if (plan) lines.push(`План пути: ${far(plan)}`);
  return lines.join('\n');
}

function openReport() {
  const text = reportText();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Отчёт скопирован: вставь его в сообщение', 'good');
    } catch {
      toast('Не скопировалось: выдели текст и скопируй', 'bad');
    }
  };
  const send = async () => {
    try {
      if (navigator.share) await navigator.share({ text });
      else await copy();
    } catch (e) {
      if (!e || e.name !== 'AbortError') await copy();
    }
  };
  openSheet({
    title: 'Отчёт за день',
    body: [
      h('pre', { class: 'report' }, text),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: send }, 'Отправить'), h('button', { class: 'btn', type: 'button', onclick: copy }, 'Скопировать')),
      h('p', { class: 'hint' }, 'В отчёте только адреса и номера пачек, без имён. «Отправить» открывает выбор мессенджера.'),
      // out of the way on purpose: a quiet line at the very bottom of the report
      h('button', { class: 'link track-link', type: 'button', onclick: openTrack }, dayTrack.on ? 'Запись маршрута: идёт' : 'Запись маршрута'),
    ],
  });
}

// ---------- the day's track ----------

function openTrack() {
  const r = dayTrack.rec;
  const on = dayTrack.on;
  const has = !!(r && r.pts.length);
  const go = () => {
    if (!dayTrack.start()) {
      toast('В этом браузере нет геолокации', 'bad');
      return;
    }
    startCompass();
    toast('Записываю маршрут. Держи приложение открытым', 'good');
    openTrack();
    render();
  };
  const startKey = h('button', { class: 'btn go wide', type: 'button', onclick: () => {
    if (dayTrack.stale) ask({ title: 'Старая запись', text: `Запись за ${r.day.split('-').reverse().join('.')} ещё не выгружена. Новая запись её заменит.`, yes: 'Начать новую', danger: true, then: () => { dayTrack.clear(); go(); } });
    else go();
  } }, has && r.day === todayKey() ? 'Продолжить запись' : 'Начать запись');
  openSheet({
    title: 'Запись маршрута',
    body: [
      h('p', { class: 'lead' }, on ? 'Идёт запись: где ехал, где стоял, где ставил машину, когда отдавал пачки.' : 'Телефон запишет, где ты ехал и шёл, где ставил машину и сколько стоял, когда отдавал пачки. Вечером выгрузи файл и пришли его Claude в чат для разбора дня.'),
      has ? h('p', { class: 'track-line' }, (r.day === todayKey() ? '' : `Запись за ${r.day.split('-').reverse().join('.')}: `) + dayLine(r)) : null,
      on
        ? h('button', { class: 'btn wide', type: 'button', onclick: () => { dayTrack.stop(); toast('Запись остановлена'); openTrack(); render(); } }, 'Остановить запись')
        : startKey,
      has ? h('button', { class: 'btn primary wide', type: 'button', onclick: saveTrack }, icon('list', 20), 'Выгрузить файл') : null,
      h('p', { class: 'hint' }, 'Пишет, только пока приложение открыто и экран горит: экран сам не гаснет, пока идёт запись. Свернёшь приложение, и в записи будет пропуск. Запись лежит только в этом телефоне, никуда сама не уходит. В файле адреса и время, без имён.'),
      has && !on ? h('button', { class: 'link', type: 'button', onclick: () => ask({ title: 'Стереть запись', text: 'Запись маршрута сотрётся из телефона. Если файл не выгружен, его не вернуть.', yes: 'Стереть', danger: true, then: () => { dayTrack.clear(); toast('Запись стёрта'); render(); } }) }, 'Стереть запись') : null,
    ],
  });
}

const todayKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** The day as a file: shared to a messenger where the phone can, else saved to the downloads. */
async function saveTrack() {
  const r = dayTrack.rec;
  if (!r) return;
  const data = dayFile(r, { app: VERSION, district: db ? homeText() : null });
  const name = `pachki-marshrut-${r.day}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      dayTrack.savedNow();
      return;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
  }
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  dayTrack.savedNow();
  toast(`Файл ${name} сохранён в «Загрузки»`, 'good');
}
/** The sheet where the marks and a comment are put on a parcel. */
function openTags(p, after = null) {
  const chosen = new Set(p.tags || []);
  const memo = h('textarea', { class: 'input', id: 'tag-memo', rows: '2', maxlength: '140', placeholder: 'например, оставить у соседа из кв. 5' });
  memo.value = p.memo || '';
  const save = () => {
    p.tags = TAGS.map(([id]) => id).filter((id) => chosen.has(id));
    p.memo = memo.value.trim();
    if (!p.tags.length) delete p.tags;
    if (!p.memo) delete p.memo;
    commit();
  };
  const chips = h(
    'div',
    { class: 'tag-pick', role: 'group', 'aria-label': 'Метки пачки' },
    ...TAGS.map(([id, name]) =>
      h('button', {
        type: 'button',
        class: 'tag-btn t-' + id,
        'aria-pressed': String(chosen.has(id)),
        onclick: (e) => {
          if (chosen.has(id)) chosen.delete(id);
          else chosen.add(id);
          e.currentTarget.setAttribute('aria-pressed', String(chosen.has(id)));
          save();
        },
      }, name),
    ),
  );
  memo.addEventListener('input', save);
  openSheet({
    title: `Пачка ${p.no}: метки`,
    body: [
      h('p', { class: 'hint' }, label(p)),
      chips,
      h('div', { class: 'field' }, h('label', { for: 'tag-memo' }, 'Комментарий'), memo),
      h('button', { class: 'btn primary wide', type: 'button', onclick: () => { closeSheet(); if (after) after(); } }, 'Готово'),
    ],
    closed: save,
  });
}
/** "Район 1250 · Иван, куча 1": whose a point is, for every point, not only the strangers. */
function zoneLine(x) {
  if (!x.zone) return h('div', { class: 'zone-line none' }, h('b', null, '✕'), h('span', null, x.rough ? 'Район не знаю: метка примерная' : 'Ни в один из районов'));
  const z = db.zones.find((v) => v.id === x.zone);
  const words = z && z.name ? `Район ${db.numOf(x.zone)} · ${z.name}` : `Район ${db.numOf(x.zone)}`;
  const mine = db.isHome(x.zone);
  return h('div', { class: 'zone-line z' + db.markOf(x.zone) }, h('b', null, db.markOf(x.zone)), h('span', null, words + `, куча ${db.markOf(x.zone)}` + (db.sorting ? '' : mine ? ' · твой' : ' · не твой')));
}
const poolParcels = () => state.parcels.filter((p) => p.st === 'pool');
const runParcels = () => state.parcels.filter((p) => p.st !== 'pool');

/** Stops of the run in visiting order, each marked done when every parcel for it is delivered. */
function runStops() {
  if (!state.run) return [];
  const byKey = new Map(groupStops(runParcels()).map((s) => [s.key, s]));
  const ordered = [];
  for (const k of state.run.keys) {
    const s = byKey.get(k);
    if (s) {
      ordered.push(s);
      byKey.delete(k);
    }
  }
  ordered.push(...byKey.values());
  ordered.forEach((s, i) => {
    s.no = i + 1;
    s.done = s.parcels.every((p) => p.st === 'done');
    s.failed = s.done && s.parcels.every((p) => p.fail);
  });
  return ordered;
}

/** c: the town, when it is not the district's own; far: the parcel is not of the district at all; pc: the postcode of such a house. */
const samePc = (a, b) => !a || !b || a === b;

/**
 * A house that is not of the district stays one stop however often it is found (by another source, by hand
 * once more): the spot takes the place and the postcode of the parcel that is already there. And a house
 * found exactly at last takes along the parcels that stood only about where it is.
 * → the spot to use. `skip` is the parcel being moved, which is no twin of itself.
 */
function fitSpot(spot, skip = null) {
  if (!spot.far || !spot.n) return spot;
  const kin = state.parcels.filter((p) => p !== skip && p.far && p.n === spot.n && p.s === spot.s && (p.c || '') === (spot.c || ''));
  if (spot.rough) {
    const twin = kin.find((p) => !p.rough && !p.approx && samePc(p.pc, spot.pc)) || kin.find((p) => p.rough && samePc(p.pc, spot.pc));
    return twin ? { ...spot, pc: twin.pc || '', lat: twin.lat, lon: twin.lon, approx: !!twin.approx, rough: twin.rough || '' } : spot;
  }
  const same = kin.filter((p) => !p.rough && dist([p.lat, p.lon], [spot.lat, spot.lon]) < 300);
  const twin = same.find((p) => (p.pc || '') === (spot.pc || '')) || same[0];
  if (twin) return { ...spot, pc: twin.pc || '', lat: twin.lat, lon: twin.lon };
  if (spot.approx) return spot;
  const about = kin.filter((p) => p.rough && samePc(p.pc, spot.pc));
  if (!about.length) return spot;
  // the stop keeps the postcode it is known by
  const pc = (about.find((p) => p.pc) || spot).pc || '';
  for (const p of about) {
    const before = keyOf(p);
    Object.assign(p, { pc: p.pc || pc, lat: spot.lat, lon: spot.lon, approx: false, rough: '', ...sideAt(spot.lat, spot.lon) });
    rekey(p, before);
  }
  return { ...spot, pc };
}

/** A parcel has changed its address or its spot: the run and the note of the house follow it to the new key. */
function rekey(p, before) {
  const after = keyOf(p);
  if (after === before) return;
  const left = state.parcels.some((x) => x !== p && keyOf(x) === before);
  if (!left && state.notes[before] && !state.notes[after]) {
    state.notes[after] = state.notes[before];
    delete state.notes[before];
  }
  if (!state.run || p.st === 'pool') return;
  const keys = state.run.keys;
  const i = keys.indexOf(before);
  const stays = state.parcels.some((x) => x !== p && x.st !== 'pool' && keyOf(x) === before);
  if (!stays && state.run.pins && before in state.run.pins) {
    if (!(after in state.run.pins)) state.run.pins[after] = state.run.pins[before];
    delete state.run.pins[before];
  }
  if (keys.includes(after)) {
    if (i !== -1 && !stays) keys.splice(i, 1);
  } else if (i !== -1 && !stays) keys[i] = after;
  else keys.splice(i === -1 ? keys.length : i + 1, 0, after);
}

/** The spot with its side told by where it lies: whoever found the house, the outlines decide whose it is. */
const sided = (spot) => ({ ...spot, ...sideAt(spot.lat, spot.lon, !!spot.rough) });

/**
 * c: the town, when it is not the district's own; out, far: the parcel is not of the courier's district, not even
 * by its border; zone: the known district the house lies in; pc: the postcode of a house that is not the courier's.
 */
function addParcel(spot) {
  if (!state.parcels.length) state.seq = 0;
  const { s, n, apt = '', c = '', pc = '', lat, lon, approx = false, rough = '', out, far, zone, code = '', sig = '' } = sided(fitSpot(sided({ c: '', pc: '', ...spot })));
  const p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), no: ++state.seq, s, n, apt, c, pc, lat, lon, st: 'pool', approx, rough, out, far, zone, code: code || '', sig: sig || '', t: Date.now() };
  // a parcel for an address that is already in the run goes with it
  if (state.run && state.run.keys.includes(keyOf(p))) p.st = 'run';
  state.parcels.push(p);
  return p;
}

/** The address of a parcel is set right: it keeps its number, and the run follows it to the new place. */
function moveParcel(p, spot) {
  const before = keyOf(p);
  const { s, n, apt = '', c = '', pc = '', lat, lon, approx = false, rough = '', out, far, zone } = sided(fitSpot(sided({ c: '', pc: '', ...spot }), p));
  Object.assign(p, { s, n, apt, c, pc, lat, lon, approx, rough, out, far, zone });
  rekey(p, before);
  if (state.run && p.st === 'pool' && state.run.keys.includes(keyOf(p))) p.st = 'run';
  return p;
}

/**
 * The outlines, or the courier's choice of district, may have changed since a parcel was put on the map:
 * whose it is gets told anew from where it stands. The run and the notes follow a stop whose key changes with it.
 */
function reflag() {
  let changed = false;
  for (const p of state.parcels) {
    const side = sideAt(p.lat, p.lon, !!p.rough);
    if ((p.zone || '') === side.zone && !!p.out === side.out && !!p.far === side.far) continue;
    const before = keyOf(p);
    Object.assign(p, side);
    rekey(p, before);
    changed = true;
  }
  return changed;
}

/** The parcel a label has on the map already, when it is there to have its address set right. */
const parcelOf = (job) => (job && job.state === 'ok' && job.parcelId ? state.parcels.find((p) => p.id === job.parcelId) || null : null);

/** The parcel of a choice made in a sheet: a new one, or the one of this label when it is already on the map. */
function put(job, spot) {
  const old = parcelOf(job);
  if (job) job.moved = !!old;
  return old ? moveParcel(old, spot) : addParcel({ ...spot, code: job ? job.code : '', sig: job ? job.sig : '' });
}

const fromCand = (c) => sided({ s: c.street.name, n: c.num, apt: c.apt || '', lat: c.entry.lat, lon: c.entry.lon });
/** What an address of the base is worth saying about in a list: '' for a house of the courier's own district. */
function entryNote(entry) {
  const side = sideAt(entry.lat, entry.lon);
  if (!side.out) return '';
  if (!side.far) return 'у границы района';
  return side.zone ? `район ${side.zone}, не твой` : 'не твой район';
}
const plain = (c) => ({ s: c.street.name, n: c.num || '', apt: c.apt || '', known: !!c.entry });
function candOf(o) {
  const street = db.byName.get(o.s);
  const entry = street && street.nums.get(o.n);
  return entry ? { street, num: o.n, apt: o.apt || '', entry } : null;
}

function removeParcel(id) {
  state.parcels = state.parcels.filter((p) => p.id !== id);
  if (state.run && !runParcels().length) state.run = null;
}

function commit() {
  // labels that still wait for an answer survive a restart of the app (without their photos)
  state.todo = jobs
    .filter((j) => j.state === 'ask' || j.state === 'foreign' || j.state === 'dup')
    .map(({ state: st, title, note, why, guess, options, read, code, sig, spot, asks, places, tried }) => ({ state: st, title, note, why, guess, options, read, code, sig, spot, asks, places, tried }));
  if (!store.save(state)) toast('Память телефона переполнена: изменения могут не сохраниться', 'bad');
  render();
}

// ---------- screens ----------

function setTab(next) {
  if (tab === next) return;
  tab = next;
  $('app').dataset.tab = tab;
  for (const name of ['scan', 'map', 'run', 'parcels', 'more']) $('screen-' + name).hidden = name !== tab;
  for (const b of document.querySelectorAll('.tabs button')) {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  if (tab === 'scan') startCamera();
  else stopCamera();
  if (tab === 'map') showMap();
  else if (map) map.stopLocate();
  render();
}

/** The parcels of the heap that are the courier's own, and those that are not (to give back at the depot). */
const ownPool = () => poolParcels().filter((p) => !p.far);
const alienPool = () => poolParcels().filter((p) => p.far);

function render() {
  // the courier sees how many of the heap are his own all the time; the sorter, the whole heap
  const own = db.sorting ? poolParcels().length : state.parcels.filter((p) => !p.far && p.st !== 'done').length;
  const alien = db.sorting ? 0 : alienPool().length;
  $('count').textContent = own;
  $('count-word').textContent = db.sorting ? 'в куче' : plural(own, ['моя', 'моих', 'моих']);
  // before the way in there is nothing of his to count
  $('heap-btn').style.visibility = loggedIn() ? '' : 'hidden';
  $('count-far').hidden = !alien;
  $('count-far').textContent = alien ? `+${alien}` : '';
  $('heap-btn').setAttribute('aria-label', db.sorting ? `Пачек в куче: ${own}. Открыть карту` : `Моих пачек: ${own}` + (alien ? `, не моих: ${alien}` : '') + '. Открыть карту');
  // the badge counts the addresses still ahead; with none left it goes away
  // before a run the tab is the list of the courier's own parcels, during one it is the run
  const runTab = !state.run && !db.sorting;
  $('tab-run-n').textContent = String((runTab ? ownPool().length : runStops().filter((s) => !s.done).length) || '');
  if (tab === 'scan') renderScan();
  if (tab === 'map') renderMap();
  if (tab === 'run') renderRun();
  if (tab === 'parcels') renderParcels();
  if (tab === 'more') renderMore();
}

// ---------- camera ----------

const MAX_SIDE = 1600;
let stream = null;
let track = null;
let camState = 'off'; // off | live | denied | none
let camBusy = false;
let wake = null;

async function startCamera() {
  if (stream || camBusy || tab !== 'scan' || document.hidden) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    camState = 'none';
    renderFinder();
    return;
  }
  camBusy = true;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1440 } } });
    if (tab !== 'scan' || document.hidden) {
      s.getTracks().forEach((t) => t.stop());
      return;
    }
    stream = s;
    track = s.getVideoTracks()[0];
    const v = $('video');
    v.srcObject = s;
    await v.play().catch(() => {});
    try {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    } catch {}
    camState = 'live';
    liveSeen = Date.now();
    liveStart();
    try {
      if (navigator.wakeLock && !wake) {
        wake = await navigator.wakeLock.request('screen');
        wake.addEventListener('release', () => {
          wake = null;
        });
      }
    } catch {}
  } catch (e) {
    camState = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError') ? 'denied' : 'none';
  } finally {
    camBusy = false;
    renderFinder();
  }
}

function stopCamera() {
  liveStop();
  boxFor = null;
  clearTimeout(boxTimer);
  $('box-btn').hidden = true;
  $('screen-scan').classList.remove('boxing');
  if (stream) for (const t of stream.getTracks()) t.stop();
  stream = null;
  track = null;
  $('video').srcObject = null;
  $('torch-btn').setAttribute('aria-pressed', 'false');
  if (camState === 'live') camState = 'off';
  if (wake) {
    wake.release().catch(() => {});
    wake = null;
  }
}

/** The part of the camera picture that is actually visible in the finder, scaled down for reading. */
/**
 * The part of the camera picture that is actually visible in the finder, scaled down to `side` at most.
 * `crop` keeps only that share of it around the middle. The square codes are read off the picture in the
 * camera's own sharpness: scaled down, a code of two centimetres is a grey smudge.
 */
function grabFrame(side = MAX_SIDE, crop = 1) {
  const v = $('video');
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return null;
  const box = v.getBoundingClientRect();
  const scale = Math.max(box.width / vw, box.height / vh) || 1;
  const sw = Math.min(vw, box.width / scale) * crop, sh = Math.min(vh, box.height / scale) * crop;
  const k = Math.min(1, side / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.round(sw * k);
  c.height = Math.round(sh * k);
  c.getContext('2d').drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, c.width, c.height);
  return c;
}
const SHARP_SIDE = 2600; // the codes are looked for in a picture this big at most

/** A photo as a canvas for reading its text; with `sharp`, also a bigger one to look for its square codes in: [canvas, sharp]. */
async function fileToCanvas(file, sharp = false) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    bmp = await createImageBitmap(file);
  }
  const draw = (side) => {
    const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return c;
  };
  const c = draw(MAX_SIDE);
  const big = sharp && Math.max(bmp.width, bmp.height) > MAX_SIDE * 1.2 ? draw(SHARP_SIDE) : null;
  if (bmp.close) bmp.close();
  return sharp ? [c, big] : c;
}

/** A photo from the phone's gallery or camera app goes to the queue with its sharp copy for the codes. */
async function enqueueFile(file) {
  const [canvas, sharp] = await fileToCanvas(file, true);
  enqueue(canvas, { sharp });
}

function thumbOf(canvas) {
  const k = Math.min(1, 760 / canvas.width);
  const c = document.createElement('canvas');
  c.width = Math.round(canvas.width * k);
  c.height = Math.round(canvas.height * k);
  c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}

function shoot() {
  liveSeen = Date.now();
  if (camState === 'rest') {
    startCamera();
    return;
  }
  if (camState !== 'live') {
    $('file').click();
    return;
  }
  const canvas = grabFrame();
  if (!canvas) {
    toast('Камера ещё не готова', 'bad');
    return;
  }
  // the label in sight has been taken by hand: the camera does not take it once more by itself
  if (sight) sight.shot = true;
  taken = glance(canvas);
  blink();
  signal('shot');
  enqueue(canvas, { sharp: grabFrame(SHARP_SIDE) });
}

// ---------- the photo of the box ----------
// The label is read up close; at the door it is the box that is looked for: big, small, red, black. So after a
// label is read, a key of its own shows above the shutter, "Сфоткать пачку №7": step back, one press, the same
// live camera, no camera app. Not pressed, it goes after a while or when the next parcel comes, and the frame of
// the label stays the photo. The shutter itself stays for labels, so the next label is never in its way.
const BOX_WAIT = 25000;
let boxFor = null; // { id, no, sig }: the parcel whose box the key takes now
let boxTimer = 0;

function boxOffer(p) {
  if (camState !== 'live' || tab !== 'scan' || p.st === 'done') return;
  boxFor = { id: p.id, no: p.no, sig: p.sig || '' };
  $('box-btn').classList.remove('on'); // the line under it runs anew for each parcel
  clearTimeout(boxTimer);
  boxTimer = setTimeout(boxEnd, BOX_WAIT);
  renderFinder();
}

function boxEnd() {
  clearTimeout(boxTimer);
  if (!boxFor) return;
  boxFor = null;
  renderFinder();
}

function shootBox() {
  if (!boxFor) return;
  liveSeen = Date.now();
  const p = state.parcels.find((x) => x.id === boxFor.id);
  boxEnd();
  if (!p) return;
  // the phone's own camera takes the parcel, not the scanner: the scanner lets the camera go for it
  stopCamera();
  retakePhoto(p, () => {
    render();
    if (tab === 'scan') startCamera();
  });
}

/** The finder blinks: a label has been taken. */
function blink() {
  const flash = $('flash');
  flash.classList.remove('on');
  void flash.offsetWidth;
  flash.classList.add('on');
}

// ---------- the camera takes a label by itself ----------

// While the finder is open its picture is searched for the codes of a label a few times a second. A label
// held in view for a moment is taken without a press of the button: the hands stay on the parcel.
// The middle of the finder in the camera's own sharpness: a label is held there, and a smaller picture is read faster.
const LIVE_SIDE = 1800;
const LIVE_CROP = 0.8;
const DWELL = 250; // ms a label with only one code found has to stay in sight: a sweep of the camera across a heap is shorter
const ROUTE_WAIT = 700; // ms its routing code is waited for: that code tells the parcels of one consignment apart
const GONE = 3000; // ms out of sight after which a label counts as shown anew
let liveTimer = 0;
let liveRun = 0;
let liveTurn = 0;
let liveQuiet = 0; // the code reader did not load: no new try before this moment
let sight = null; // { sig, track, since, at, shot, codes }: the label in sight
// The battery: with no label in sight the finder looks only once a second, and after two quiet minutes
// the camera is let go altogether (and the screen may dim) until the button or a touch wakes it.
let liveSeen = 0; // the last moment a code was in sight or the screen was touched
const LIVE_IDLE = 15000;
const LIVE_REST = 120000;

function restCamera() {
  stopCamera();
  camState = 'rest';
  renderFinder();
}

const liveWanted = () => tab === 'scan' && camState === 'live' && !document.hidden && state.settings.shoot !== false;

function liveStart() {
  if (liveTimer || !liveWanted()) return;
  const run = ++liveRun;
  liveTimer = setTimeout(() => liveTick(run), 400);
}

function liveStop() {
  liveRun++;
  clearTimeout(liveTimer);
  liveTimer = 0;
  sight = null;
}

async function liveTick(run) {
  const t0 = performance.now();
  try {
    if (!sheetOpen() && queue.length + busy < 2 && Date.now() >= liveQuiet) await liveLook();
  } catch {}
  if (run !== liveRun) return; // stopped meanwhile, and maybe started anew
  const quiet = Date.now() - liveSeen;
  if (quiet > LIVE_REST && !queue.length && !busy && !sheetOpen()) {
    liveTimer = 0;
    restCamera();
    return;
  }
  // a slow phone looks less often, so that the picture in the finder stays smooth; nothing in sight, once a second
  const pause = Math.max(quiet > LIVE_IDLE ? 1000 : 220, Math.round((performance.now() - t0) * 1.5));
  liveTimer = liveWanted() ? setTimeout(() => liveTick(run), pause) : 0;
}

async function liveLook() {
  const frame = grabFrame(LIVE_SIDE, LIVE_CROP);
  if (!frame) return;
  let codes;
  try {
    codes = await scanCodes(frame, { quick: true, turn: liveTurn++ });
  } catch {
    liveQuiet = Date.now() + 20000; // the reader is downloaded on its first use: without signal it is not there yet
    return;
  }
  const now = Date.now();
  if (codes && codes.sig) liveSeen = now;
  if (sight && now - sight.at > GONE) sight = null;
  if (!codes || !codes.sig) {
    if (!sight || now - sight.at > 1500) liveText(frame, now);
    return;
  }
  still = null; // a label with a code is taken by its code
  // the box being photographed carries the label just taken: it is not a new parcel
  if (boxFor && boxFor.sig && codes.sig === boxFor.sig) return;
  const same = sight && sight.sig === codes.sig && (!sight.track || !codes.track || sight.track === codes.track);
  if (!same) {
    sight = { sig: codes.sig, track: codes.track, since: now, at: now, shot: false, codes };
    // both codes of the label at the first look: it is held in front of the camera, take it at once
    if (!codes.routed) return;
  } else {
    const gap = now - sight.at;
    sight.at = now;
    sight.codes = mergeCodes(codes, sight.codes);
    sight.track = sight.codes.track;
    if (sight.shot) return; // taken already: it counts anew once it has been out of sight
    if (gap > 1500) {
      sight.since = now; // it was away for a moment: the look starts over
      return;
    }
    if (!sight.codes.routed && now - sight.since < Math.max(DWELL, ROUTE_WAIT)) return;
  }
  const canvas = grabFrame();
  if (!canvas || !liveWanted()) return;
  sight.shot = true;
  taken = glance(canvas);
  blink();
  signal('shot');
  enqueue(canvas, { seen: sight.codes });
}

// A label whose code is covered or torn is caught by its text. The picture has to hold still for a moment
// and to be another one than the last that was taken. Such a shot is read by the phone alone and makes no
// noise: when no address comes out of it, nothing is said and nothing is left in the list.
const HOLD = 700; // ms the picture has to hold still
let still = null; // { look, since }: the picture as it has been holding
let taken = null; // the picture that was taken last, by whatever way

/** A picture shrunk to a few dozen grey dots: enough to tell that the camera moved or looks at something else. */
function glance(canvas) {
  const c = glance.c || (glance.c = document.createElement('canvas'));
  c.width = 32;
  c.height = 24;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0, 32, 24);
  const d = g.getImageData(0, 0, 32, 24).data;
  const out = new Uint8Array(32 * 24);
  for (let i = 0; i < out.length; i++) out[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  return out;
}

/** How far two glances are apart, 0..255. */
function apart(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/** Something to read is in the picture: light and dark both, as on a printed label; not a wall, not the dark. */
function inked(look) {
  let lo = 255, hi = 0;
  for (const v of look) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return hi - lo > 90 && hi > 140;
}

function liveText(frame, now) {
  const look = glance(frame);
  if (!still || apart(look, still.look) > 7) {
    still = { look, since: now };
    return;
  }
  if (now - still.since < HOLD) return;
  if (!inked(look) || (taken && apart(look, taken) < 16)) return;
  const canvas = grabFrame();
  if (!canvas || !liveWanted()) return;
  taken = look;
  enqueue(canvas, { quiet: true, sharp: grabFrame(SHARP_SIDE) });
}

async function toggleTorch() {
  if (!track) return;
  const btn = $('torch-btn');
  const on = btn.getAttribute('aria-pressed') !== 'true';
  try {
    await track.applyConstraints({ advanced: [{ torch: on }] });
    btn.setAttribute('aria-pressed', String(on));
  } catch {
    toast('Фонарик не включился', 'bad');
  }
}

// ---------- reading labels ----------

let jobs = []; // newest first; a job is one photographed label
let jobSeq = 0;
let scanMode = 'add'; // add | check
const queue = [];
let busy = 0;

// Claude is skipped while this says so: a wrong key, an empty balance or a model the key cannot use
// until the settings change, lost signal for a while.
const AI_FREE = { kind: '', until: 0, text: '' };
let aiPause = AI_FREE;
let aiWorked = false; // Claude has read a label since the app was opened
let aiWake = 0;
const HARD = new Set(['auth', 'denied', 'billing', 'model']);
const hardPause = () => HARD.has(aiPause.kind);
const aiOn = () => state.settings.engine !== 'local' && !!store.getKey() && !hardPause();
/** Claude is switched on but has just failed to answer: for a short while the phone reads instead. */
const aiResting = () => aiOn() && Date.now() < aiPause.until;

function aiHold(e) {
  const kind = e.kind || 'network';
  const pause = HARD.has(kind) ? Infinity : kind === 'network' || kind === 'server' ? 45000 : kind === 'rate' ? 20000 : 0;
  aiPause = { kind, until: Date.now() + pause, text: e.message };
  clearTimeout(aiWake);
  // the sign on the scan screen says who reads: put "Claude" back on it when the pause runs out
  if (pause && pause !== Infinity) aiWake = setTimeout(() => tab === 'scan' && renderScan(), pause + 60);
}

function aiTrouble(e) {
  const again = aiPause.kind === (e.kind || 'network') && Date.now() < aiPause.until;
  aiHold(e);
  if (!again) toast(e.message + ' Читаю сам, на телефоне.', 'bad');
}

function aiFine() {
  aiPause = AI_FREE;
  aiWorked = true;
  clearTimeout(aiWake);
}

/**
 * `seen`: the codes the live camera has read off this label already, see liveLook().
 * `quiet`: the camera took the picture by its text alone, see liveText(): it joins the list only when an
 * address of the base comes out of it, and Claude is never asked about it.
 */
function enqueue(canvas, { seen = null, quiet = false, sharp = null } = {}) {
  const job = { id: ++jobSeq, state: 'reading', title: 'Читаю этикетку', note: '', why: '', thumb: thumbOf(canvas), mode: state.run ? scanMode : 'add', guess: '', options: [], read: null, code: '', sig: '', quiet };
  if (!quiet) {
    jobs.unshift(job);
    trimJobs();
    renderFeed();
  }
  queue.push({ job, canvas, seen, sharp });
  pump();
}

// ---------- who read the labels, and what Claude cost ----------

const today = () => new Date().toLocaleDateString('sv');

function tally() {
  const day = today(), month = day.slice(0, 7);
  let t = state.tally;
  if (!t || typeof t !== 'object') t = state.tally = { day, code: 0, phone: 0, ai: 0, month, calls: 0, usd: 0 };
  if (t.day !== day) Object.assign(t, { day, code: 0, phone: 0, ai: 0 });
  if (t.month !== month) Object.assign(t, { month, calls: 0, usd: 0 });
  return t;
}

/** A label was read by: code | phone | ai. */
function count(kind) {
  tally()[kind]++;
}

/** Claude answered: the tokens it took are turned into money, see costOf(). */
function spent(usage) {
  const t = tally();
  t.calls++;
  t.usd += costOf(usage);
}

/** Money for a person: "меньше цента", "3 ¢", "1,25 $". */
function money(usd) {
  if (usd <= 0) return '0 $';
  if (usd < 0.01) return 'меньше цента';
  return usd < 1 ? `${Math.round(usd * 100)}${NB}¢` : `${usd.toFixed(2).replace('.', ',')}${NB}$`;
}

function tallyText() {
  const t = tally();
  const read = t.code + t.phone + t.ai;
  const lines = [read ? `Сегодня прочитано: ${read}. По коду ${t.code}, телефоном ${t.phone}, через Claude ${t.ai}.` : 'Сегодня этикеток ещё не было.'];
  lines.push(t.calls ? `Claude в этом месяце: запросов ${t.calls}, примерно ${money(t.usd)}. Точный счёт в Claude Console.` : 'Claude в этом месяце не спрашивали: расход ноль.');
  return lines.join(' ');
}

function trimJobs() {
  let resolved = 0;
  jobs = jobs.filter((j) => j.state === 'reading' || j.state === 'ask' || j.state === 'fail' || j.state === 'foreign' || j.state === 'dup' || resolved++ < 12);
  jobs.forEach((j, i) => {
    if (i > 9) j.thumb = '';
  });
}

function pump() {
  while (busy < 3 && queue.length) {
    const { job, canvas, seen, sharp } = queue.shift();
    busy++;
    readLabel(job, canvas, seen, sharp)
      .catch((e) => failed(job, e && e.kind === 'network' ? e.message : 'Сними ещё раз или впиши адрес руками'))
      .finally(() => {
        busy--;
        commit();
        pump();
      });
  }
}

/** The phone's own reading needs no second opinion: a house of the base, or another town's address read the same twice. */
const phoneSure = (res) => res.status === 'ok' || (res.status === 'outside' && !!res.guesses && !!res.guesses[0] && res.guesses[0].times >= 2);

/**
 * A label is read the cheapest way that settles it:
 *   1. its square codes: exact, at once, free (codes.js);
 *   2. the text on the photo, by the phone;
 *   3. Claude, when there is a key. With "auto" only when the phone is not sure; with "ai" in place of the phone.
 */
async function readLabel(job, canvas, seen = null, sharp = null) {
  let codes = seen;
  if (!codes || !codes.sig || !codes.routed) {
    codes = mergeCodes(seen, await scanCodes(sharp || canvas).catch(() => null));
    // the sharp copy is big; the smaller one now and then reads what the big one missed
    if (sharp && (!codes || !codes.sig)) codes = mergeCodes(codes, await scanCodes(canvas).catch(() => null));
  }
  if (codes) {
    job.code = codes.track;
    job.sig = codes.sig;
    if (codes.firm) job.firm = codes.firm;
    const res = resolveCodes(codes, db);
    if (res && job.quiet) {
      if (twinOf(job)) return; // the camera still looks at a label it has taken
      job.quiet = false;
      jobs.unshift(job);
      trimJobs();
      blink();
    }
    if (res) {
      job.read = res.read;
      count('code');
      return settle(job, res);
    }
  }

  const claude = async () => {
    if (!aiOn() || Date.now() < aiPause.until) return null;
    try {
      const fields = await aiRead(canvas, { apiKey: store.getKey(), model: state.settings.model, streets: db.streets.map((s) => s.name), city: db.city, onUsage: spent });
      aiFine();
      job.read = fields;
      if (fields.company && !job.firm) job.firm = firmName(fields.company) || fields.company;
      if (!job.code) job.code = fold(fields.parcel).replace(/[^A-Z0-9]/g, '');
      count('ai');
      return resolveFields(fields, db);
    } catch (e) {
      aiTrouble(e);
      return null;
    }
  };

  if (job.quiet) {
    // the camera took this picture by itself, without a code in it: only a sure address counts, and only once
    const phone = await readOnPhone(canvas, db);
    if (!phoneSure(phone)) return;
    if (!job.code) job.code = phone.code;
    const g = phone.guesses && phone.guesses[0];
    const key = phone.status === 'ok' ? norm(phone.best.street.name) + '|' + phone.best.num + '|' + (phone.best.apt || '') : norm(g.street) + '|' + g.houses[0].num + '|' + (g.houses[0].apt || '');
    const now = Date.now();
    if (twinOf(job) || now - (caught.get(key) || 0) < 180000) return;
    caught.set(key, now);
    job.quiet = false;
    jobs.unshift(job);
    trimJobs();
    blink();
    count('phone');
    return settle(job, phone);
  }

  let res = state.settings.engine === 'ai' ? await claude() : null;
  if (!res) {
    const phone = await readOnPhone(canvas, db);
    if (!job.code) job.code = phone.code;
    if (state.settings.engine !== 'ai' && !phoneSure(phone)) res = await claude();
    if (!res) {
      res = phone;
      count('phone');
    }
  }
  await settle(job, res);
}

const caught = new Map(); // address → when the camera caught it by its text: the same label is not caught twice in a row

/** The parcel this label was taken off before, if any. */
function twinOf(job) {
  return state.parcels.find((p) => {
    if (job.code && p.code && p.code === job.code) return true;
    // The address code is the same on every parcel of one consignment: it tells a repeat only while the
    // track IDs do not say otherwise.
    return !!job.sig && p.sig === job.sig && !(job.code && p.code && job.code.length === p.code.length);
  });
}

async function settle(job, res) {
  const best = res.best;
  if (job.mode === 'check') return verdict(job, res);

  if (best) {
    job.guess = best.street.name + (best.num ? ' ' + best.num : '') + (best.apt ? ' m ' + best.apt : '');
    job.options = res.options.map(plain);
  }
  if (res.status === 'ok') return accept(job, fromCand(best));
  if (res.status === 'outside') return away(job, res);

  // the house was read but the district base does not have it: ask the state registry before bothering the person
  let registry = '';
  if (res.status === 'choose' && best.num && !best.pcBad && !res.options.some((o) => o.entry)) {
    job.title = place({ s: best.street.name, n: best.num });
    job.note = 'Ищу дом в реестре и на других картах';
    renderFeed();
    const hit = await findInRegistry(best.street.name, best.num).catch(() => 'offline');
    if (hit && hit !== 'offline') return accept(job, { s: best.street.name, n: best.num, apt: best.apt || '', lat: hit.lat, lon: hit.lon }, hit.src === 'registry' ? 'дом нашёл в реестре' : 'дом нашёл на другой карте');
    registry = hit === 'offline' ? 'offline' : 'miss';
  }

  // A street of the district under a postcode from elsewhere: the town may have another street of that name.
  // When a house stands far away under exactly that postcode, the parcel is a stranger and is added as one.
  if (res.status === 'choose' && best.num && best.pcBad && best.pc && navigator.onLine !== false) {
    job.title = place({ s: best.street.name, n: best.num });
    job.note = 'Индекс не из района. Ищу этот дом';
    renderFeed();
    for (const a of namesakeAsks(job, res)) {
      const got = await findAway(a).catch(() => null);
      if (got && got.place && got.place.pcOk && isFar(got.place.lat, got.place.lon)) return accept(job, spotOf(got));
    }
  }
  if (res.status === 'none') return failed(job, 'Сними ещё раз или впиши адрес руками');

  job.state = 'ask';
  job.title = place({ s: best.street.name, n: best.num || '' });
  job.why = res.status === 'number' ? 'number' : best.pcBad ? 'postcode' : !best.entry ? (registry === 'offline' ? 'unchecked' : 'unknown') : best.sender ? 'sender' : 'rival';
  job.note = { number: 'Не вижу номер дома', postcode: 'Индекс не из этого района', unknown: 'Такого дома нет в базе', unchecked: 'Такого дома нет в базе', sender: 'Это адрес отправителя?', rival: 'Проверь адрес' }[job.why];
  signal('ask');
  showStamp('edge', 'Уточни адрес', job.title + ': ' + job.note.charAt(0).toLowerCase() + job.note.slice(1), { icon: 'pen', go: () => openFix(job) });
}

// ---------- parcels that are not of the district ----------

/** What to look for when a label is not of the district, the likeliest reading first: [{ street, houses, city, postcode, loose }]. */
function awayAsks(res) {
  const r = res.read;
  const postcode = tidyPostcode(r.postcode);
  // the phone's own reader hands on the lines it took for the street; a letter or two in them may be wrong
  if (res.guesses) return res.guesses.map((g) => ({ street: g.street, houses: g.houses, city: g.city, postcode, loose: true }));
  // Claude names the street, the house and the flat apart
  const flat = fold(r.apartment || '').trim();
  let houses = houseReadings(r.building || '');
  if (flat) houses = [...houses.filter((x) => !x.apt).map((x) => ({ ...x, apt: flat })), ...houses.filter((x) => x.apt)];
  return r.street && houses.length ? [{ street: String(r.street).trim(), houses, city: String(r.city || '').trim(), postcode, loose: false }] : [];
}

/**
 * A street of the district under a postcode from elsewhere (res.best.pcBad): what the label may really name.
 * The street as the label has it comes first, because it may only look like one of ours ("Polna" is not "Dolna"):
 * the phone hands on the lines it read, and Claude spells a street of the district exactly as the list has it.
 */
function namesakeAsks(job, res) {
  const best = res.best;
  const asks = [];
  if (res.guesses) asks.push(...res.guesses.map((g) => ({ street: g.street, houses: g.houses, city: g.city, postcode: best.pc, loose: true })));
  else if (job.read && job.read.street && sameStreet(job.read.street, best.street.name) < 2) asks.push(...awayAsks({ read: job.read }));
  asks.push({ street: best.street.name, houses: [{ num: best.num, apt: best.apt || '' }], city: (job.read && job.read.city) || '', postcode: best.pc, loose: false });
  const tried = new Set();
  return asks.filter((a) => {
    const k = norm(a.street) + '|' + a.houses[0].num;
    return !tried.has(k) && !!tried.add(k);
  });
}

/** "Puławska 5, Piaseczno": the way such an address is shown and typed. */
const askText = (a) => a.street + ' ' + a.houses[0].num + (a.city && !db.isHomeCity(a.city) ? ', ' + a.city : '');

/**
 * A house of any town. The state registry is asked first, then OpenStreetMap's search, which knows shortened
 * street names and towns written without Polish letters; with no town read, the postcode leads the search.
 * → { place, house } | { places, house } when several places fit | null. Throws when nobody could be asked.
 */
async function findAway({ street, houses, city = '', postcode = '', loose = false }) {
  const named = !!city.trim();
  const town = named && !db.isHomeCity(city) ? city.trim() : db.city;
  const byTown = [(num) => registryFind(town, street, num, 6000), (num) => osmFind(town, street, num, '', 6000)];
  const byCode = postcode ? [(num) => osmFind('', street, num, postcode, 6000)] : [];
  // the last to be asked: a second search, which forgives a street written short or a letter off
  const spare = [(num) => photonFind(town, street, num, 6000)];
  let asked = 0, silent = 0;
  for (const find of [...(named ? [...byTown, ...byCode] : [...byCode, ...byTown]), ...spare]) {
    for (const house of houses.slice(0, 2)) {
      asked++;
      let rows;
      try {
        rows = await find(house.num);
      } catch {
        silent++;
        break; // it will not answer about the other reading either
      }
      const got = choosePlace(ownRows(rows, { street, num: house.num, city: town, postcode, loose, home: (t) => !!t && db.isHomeCity(t) }), postcode);
      if (got) return { ...got, house };
    }
  }
  if (asked && silent === asked) throw new Error('offline');
  return null;
}

/** A found place as the spot of a parcel. Close to the district it is one of its houses; further away, a stranger. */
function spotOf(got) {
  const r = got.place;
  const side = sideAt(r.lat, r.lon);
  // a house from across the town is told apart by its postcode; one of a district the app knows, by street and number
  const stranger = side.far && !side.zone;
  // in the districts and by their border the street may be one the base has, spelled its way ("Polna" is not "Dolna", though)
  const own = stranger ? null : db.findStreet(r.street);
  return { s: own && sameStreet(own.street.name, r.street) ? own.street.name : plainStreet(r.street), n: tidyNum(r.number), apt: got.house.apt || '', c: db.isHomeCity(r.city) ? '' : r.city, pc: stranger ? tidyPostcode(r.code) : '', lat: r.lat, lon: r.lon, ...side };
}

/**
 * Where about a house is, when the house itself was not found: the house next door, or its street.
 * → a row { rough, street, code, city, lat, lon } | null. Throws when nobody could be asked.
 */
async function findNearby({ street, houses, city = '', postcode = '', loose = false }) {
  let asked = 0, silent = 0;
  const tryTo = async (ask) => {
    asked++;
    try {
      return await ask();
    } catch {
      silent++;
      return null;
    }
  };
  const town = city.trim() && !db.isHomeCity(city) ? city.trim() : db.city;
  // "12A" is in no registry, "12" is; "300" is not there, "302" is: such houses stand side by side
  for (const num of nextDoors(houses[0].num)) {
    const rows = await tryTo(() => registryFind(town, street, num, 6000));
    if (!rows) break; // the registry is silent: it will not answer about the next house either
    const got = choosePlace(ownRows(rows, { street, num, city: town, postcode, loose, home: (t) => !!t && db.isHomeCity(t) }), postcode);
    if (got && got.place) return { ...got.place, rough: 'near' };
  }
  // with no town on the label, a postcode says where the street is; with neither, the street is taken for one of our town
  const inTown = city.trim() ? town : postcode ? '' : db.city;
  for (const where of [...(postcode ? [{ postcode }] : []), ...(inTown ? [{ city: inTown }] : [])]) {
    const rows = await tryTo(() => osmAbout({ street, ...where }, 6000));
    const row = rows && ownStreet(rows, { street, city: inTown, postcode, loose, home: (t) => !!t && db.isHomeCity(t) });
    if (row) return { ...row, rough: 'street' };
  }
  if (asked && silent === asked) throw new Error('offline');
  return null;
}

/** The middle of the area a postcode serves, or of a town that is not ours: the least that can be said of where a parcel goes. */
async function findArea({ city = '', postcode = '' }) {
  let asked = 0, silent = 0;
  const town = city.trim() && !db.isHomeCity(city) ? city.trim() : '';
  for (const [rough, where] of [...(postcode ? [['pc', { postcode }]] : []), ...(town ? [['town', { city: town }]] : [])]) {
    asked++;
    try {
      const rows = await osmAbout(where, 6000);
      if (rows[0]) return { ...rows[0], rough };
    } catch {
      silent++;
    }
  }
  if (asked && silent === asked) throw new Error('offline');
  return null;
}

/** The spot of a parcel whose house was not found: `about` is where about it is, `a` is what the label says. */
function roughSpot(a, about) {
  const house = a.houses[0] || null;
  const exact = about.rough === 'near' || about.rough === 'street'; // the street is spelled as the map has it
  const town = about.city || a.city || '';
  return {
    s: a.street ? (exact ? plainStreet(about.street) : a.street) : `Индекс ${a.postcode}`,
    n: house ? house.num : '',
    apt: house ? house.apt || '' : '',
    c: db.isHomeCity(town) ? '' : town,
    pc: a.postcode || '', // the label's own: the postcode of the spot may be another's
    lat: about.lat,
    lon: about.lon,
    approx: true,
    rough: about.rough,
    ...sideAt(about.lat, about.lon, true),
  };
}

/** A label of another district: find the house wherever it stands, put the parcel on the map and say it is not ours. */
function away(job, res) {
  job.read = res.read;
  job.asks = awayAsks(res);
  job.places = null;
  job.guess = job.asks.length ? askText(job.asks[0]) : '';
  return seek(job);
}

/**
 * Put a stranger on the map: at its house, or, when nobody finds the house, about where it is (next door,
 * on its street, in the area of its postcode, in its town). The parcel is asked about only when even that
 * fails, when several places fit, or when the mark would land in the district itself.
 * Run again for a label that waited for a connection.
 */
async function seek(job) {
  if (job.seeking) return;
  const pc = tidyPostcode(job.read && job.read.postcode);
  const asks = job.asks || [];
  if (!asks.length && !pc) return foreign(job, 'blind');
  if (navigator.onLine === false) return foreign(job, 'offline');
  job.seeking = true;
  job.title = job.guess || `Индекс ${pc}`;
  job.note = 'Не из твоего района. Ищу, где это';
  renderFeed();
  // the person may settle the label in a sheet, or throw it away, while the search is on
  const mine = () => jobs.includes(job) && (job.state === 'reading' || job.state === 'foreign');
  let offline = false;
  try {
    for (const a of asks) {
      const got = await findAway(a);
      if (!mine()) return;
      if (!got) continue;
      if (got.place) {
        // a postcode of the district on a house far from it: the address may have been misread, so the parcel is flagged
        job.check = isFar(got.place.lat, got.place.lon) && !got.place.pcOk && !!a.postcode && db.knowsPostcode(a.postcode);
        return accept(job, spotOf(got), job.check ? 'индекс на этикетке твой: проверь адрес' : '');
      }
      job.asks = [a];
      job.guess = askText(a);
      job.places = got.places.map(({ street, number, code, city, lat, lon }) => ({ street, number, code, city, lat, lon, apt: got.house.apt || '' }));
      job.tried = true;
      return foreign(job, 'many');
    }
    let about = null, said = asks[0] || { street: '', houses: [], city: '', postcode: pc };
    for (const a of asks) {
      about = await findNearby(a);
      if (!mine()) return;
      if (about) {
        said = a;
        break;
      }
    }
    if (!about) about = await findArea({ city: said.city, postcode: said.postcode || pc });
    if (!mine()) return;
    if (about) {
      const spot = roughSpot({ ...said, postcode: said.postcode || pc }, about);
      if (spot.far) return accept(job, spot);
      // about where the district is: the parcel may well be ours, and a rough mark would hide that
      job.tried = true;
      return foreign(job, 'home');
    }
  } catch {
    offline = true;
  } finally {
    job.seeking = false;
  }
  if (!mine()) return;
  job.tried = !offline;
  return foreign(job, offline ? 'offline' : asks.length ? 'miss' : 'blind');
}

let retrying = false;

/** Strangers that still wait for a mark, because there was no connection or an older build gave up on them: look again. */
async function retryAway() {
  if (retrying || !db || navigator.onLine === false) return;
  retrying = true;
  try {
    for (const job of jobs.filter((j) => j.state === 'foreign' && !j.tried && j.why !== 'many')) {
      if (!jobs.includes(job) || job.state !== 'foreign') continue;
      await seek(job);
      commit();
      if (job.state === 'foreign' && job.why === 'offline') break; // still nobody answers
    }
  } finally {
    retrying = false;
  }
}

/** The parcel is a stranger and could not be put on the map without the person. */
function foreign(job, why) {
  // a label that goes on waiting for a connection says so once, not at every new try
  const again = job.state === 'foreign' && job.why === why;
  job.state = 'foreign';
  job.why = why;
  job.title = job.guess || `Индекс ${(job.read && job.read.postcode) || 'не твой'}`;
  job.note = {
    blind: 'Не наша. Адрес не разобрал',
    offline: 'Не из наших районов. Метку поставлю, когда появится связь',
    miss: 'Не наша. Не нашёл, где это',
    many: 'Не из наших районов. Таких адресов несколько',
    home: 'Индекс твой, а такого дома не нашёл. Проверь адрес',
    doubt: 'Индекс твой, а дом вне района. Проверь адрес',
  }[why];
  if (again) return;
  signal('bad');
  const fix = { icon: 'pen', go: () => openFix(job) };
  if (why === 'home' || why === 'doubt') showStamp('edge', 'Проверь адрес', job.note.replace('. Проверь адрес', ''), fix);
  else showStamp('away', 'Не твой район', job.note.replace('Не из твоего района. ', ''), fix);
}

/** Is this stop the address that a label of another district names? */
function sameStop(stop, a) {
  if (!sameStreet(stop.street, a.street) && !(a.loose && nearStreet(stop.street, a.street))) return false;
  if (!a.houses.some((x) => x.num === tidyNum(stop.num))) return false;
  // a namesake in another postal region is another house (a digit misread at the end of a postcode is forgiven)
  if (stop.pc && a.postcode && stop.pc.slice(0, 2) !== a.postcode.slice(0, 2)) return false;
  return !a.city || (stop.city ? norm(stop.city) === norm(a.city) : db.isHomeCity(a.city));
}

function accept(job, spot, note = '') {
  const twin = twinOf(job);
  if (twin && !job.forced) {
    job.state = 'dup';
    job.title = label(twin);
    job.note = `Эта пачка уже снята, номер ${twin.no}`;
    job.spot = spot;
    signal('ask');
    showStamp('edge', 'Уже снята', label(twin), { icon: 'map', go: () => showParcel(twin) }, twin.no);
    return;
  }
  // a courier's van takes his own parcels: one of another district, or of none, is said in a word and not taken
  const side = sideAt(spot.lat, spot.lon, !!spot.rough);
  // (a postcode of ours on a far house may be a misread address: that one is taken, flagged for a look)
  if (!db.sorting && side.far && !job.forced && !job.check) {
    job.state = 'other';
    job.spot = spot;
    job.title = side.zone ? `Это ${db.numOf(side.zone)}` : 'Не наша';
    job.note = place({ s: spot.s, n: spot.n }) + (side.zone ? ', не твой район' : ', ни один из наших районов');
    signal('leave');
    showStamp('away', job.title, job.note);
    return;
  }
  const p = addParcel({ ...spot, code: job.code, sig: job.sig });
  finish(job, p, note);
  // on the scan screen the stamp says it; elsewhere a line at the bottom does
  if (p.far && tab !== 'scan') toast(`${label(p)}: ${NOT_OURS}. ` + (p.rough ? 'Метку поставил примерно.' : 'Метку на карту поставил.'));
}

function finish(job, p, note = '') {
  job.state = 'ok';
  job.why = '';
  job.far = !!p.far;
  job.rough = p.rough || '';
  job.check = !!job.check && !job.moved;
  job.parcelId = p.id;
  // the frame the label was taken in stays with the parcel: at the door it tells which box this is
  if (job.thumb && !p.ph) keepPhoto(p, job.thumb);
  // and the key offers the box itself right away, while the parcel is still in hand
  if (job.thumb && job.mode !== 'check') boxOffer(p);
  // a parcel for a firm: how to get in is looked up once, while the courier goes on scanning
  if (job.firm && !p.firm) {
    p.firm = job.firm;
    autoFirm(p);
  }
  job.title = label(p);
  // The number of the parcel and whose it is are on its emblem. A parcel known by its postcode alone has it in the title already.
  job.note = [p.far && p.pc && p.n ? pcText(p.pc) : '', p.st === 'run' ? 'сразу в рейс' : '', note, roughText(p), noteOf(p) ? 'есть заметка' : '', p.far ? '' : habitText(habitOf(habitBook(), keyOf(p), p.s))].filter(Boolean).join(', ');
  // the photo stays while the address may still have to be set right by it
  if (!job.rough && !job.check) job.thumb = '';
  // a stranger is worth a look at the screen even though it went onto the map by itself
  signal(p.far ? 'ask' : 'ok');
  if (db.sorting) {
    // in large, what to write on the parcel and which pile it goes to
    const pile = p.zone ? state.parcels.filter((x) => x.zone === p.zone && x.st !== 'done').length : 0;
    showStamp(p.zone ? 'sort z' + db.markOf(p.zone) : 'sort away', sideText(p), label(p) + (pile ? ` · в куче ${pile}` : ''), { icon: 'map', go: () => showParcel(p) }, p.zone ? db.markOf(p.zone) : '✕');
    return;
  }
  // where this address usually falls in a run, so that the parcel goes to its place in the van at once
  const habit = p.far ? null : habitOf(habitBook(), keyOf(p), p.s);
  showStamp(sideTone(p), sideText(p), label(p) + (habit ? ' · ' + ['к кабине', 'в середину', 'к двери'][habit.part] : ''), { icon: 'map', go: () => showParcel(p) }, p.no);
}

function failed(job, note) {
  if (job.quiet) return; // nobody asked for this picture: nothing is said of it
  job.state = 'fail';
  job.title = 'Адрес не прочитался';
  job.note = note;
  signal('bad');
  if (job.mode !== 'check') showStamp('fail', job.title, note, jobs.includes(job) ? { icon: 'pen', go: () => openFix(job) } : null);
}

// ---------- the stamp ----------

// What became of the label just read is said in large over the camera picture, where the eyes are: whose
// the parcel is and its number. A tap on it opens the map at the parcel, or the question that is left.
let stampTimer = 0;
let stampGo = null;
function showStamp(kind, big, small, tap = null, no = 0) {
  const el = $('stamp');
  el.className = 'stamp ' + kind;
  fill(el, no ? h('span', { class: 'stamp-pin' }, String(no)) : null, h('span', { class: 'stamp-text' }, h('b', null, big), small ? h('small', null, small) : null), tap ? icon(tap.icon, 24) : null);
  el.setAttribute('aria-label', [no ? `Пачка ${no}` : '', big, small, tap ? (tap.icon === 'map' ? 'Показать на карте' : 'Исправить') : ''].filter(Boolean).join('. '));
  stampGo = tap ? tap.go : null;
  el.hidden = false;
  // every label gets its own entrance
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  clearTimeout(stampTimer);
  stampTimer = setTimeout(hideStamp, 7000);
}
function hideStamp() {
  clearTimeout(stampTimer);
  stampGo = null;
  $('stamp').hidden = true;
}

/** "Проверяю рейс": does the parcel in front of the camera belong to the run? */
function verdict(job, res) {
  const best = res.best;
  job.thumb = '';
  const take = (stop, where) => {
    job.state = 'take';
    job.title = `Бери, остановка ${stop.no}`;
    job.note = where;
    signal('take');
    showVerdict('take', 'Бери', `остановка ${stop.no}, ${where}`);
  };
  if (res.status === 'outside') {
    // a stranger may have been taken into the run all the same: then its stop is known by street and house
    const asks = awayAsks(res);
    const fits = runStops().filter((s) => asks.some((a) => sameStop(s, a)));
    // a label of which only the postcode was read stands in the run under that postcode
    const blind = asks.length ? null : runStops().find((s) => !s.num && s.rough === 'pc' && s.pc === tidyPostcode(res.read.postcode));
    const mine = fits.find((s) => s.pc && asks.some((a) => a.postcode === s.pc)) || fits[0] || blind;
    if (mine) return take(mine, place(mine));
    const where = (asks.length ? askText(asks[0]) : '') || `Индекс ${res.read.postcode}`;
    job.state = 'leave';
    job.title = 'Оставь';
    job.note = `${where}: ${NOT_OURS}`;
    signal('leave');
    showVerdict('leave', 'Оставь', job.note);
    return;
  }
  if (!best || !best.num) {
    failed(job, 'Сними ещё раз');
    showVerdict('unsure', '?', 'Адрес не прочитался');
    return;
  }
  const where = place({ s: best.street.name, n: best.num });
  const stops = runStops();
  // a house of the other district stands in the run under the key of a parcel that is not the courier's
  const wanted = best.entry ? keyOf(fromCand(best)) : best.street.name + '|' + best.num;
  let stop = stops.find((s) => s.key === wanted) || null;
  let why = best.entry && !best.entry.inside && best.entry.zone ? `${where}: район ${best.entry.zone}, не твой` : `${where} не в рейсе`;
  if (best.pcBad && best.pc) {
    // a postcode from elsewhere: the label may name a house of another district that is known here as a stranger
    const asks = namesakeAsks(job, res);
    const alike = (list) => list.filter((s) => s.far && asks.some((a) => sameStop(s, a)));
    const fits = alike(stops);
    const twin = fits.find((s) => s.pc === best.pc);
    // that very house was left out of the run, so its parcel stays out as well
    const left = twin ? null : alike(groupStops(poolParcels())).find((s) => s.pc === best.pc);
    if (left) {
      stop = null;
      why = `${place(left)}: ${NOT_OURS}`;
    } else {
      stop = twin || stop || fits[0] || null;
      // the label names another street, which only looks like one of ours: say it as the label has it
      if (sameStreet(asks[0].street, best.street.name) < 2) why = `${askText(asks[0])}: ${NOT_OURS}`;
    }
  }
  if (stop) take(stop, stop.far ? place(stop) : where);
  else {
    job.state = 'leave';
    job.title = 'Оставь';
    job.note = why;
    signal('leave');
    showVerdict('leave', 'Оставь', why);
  }
}

let verdictTimer = 0;
function showVerdict(kind, big, small) {
  const v = $('verdict');
  v.className = 'verdict ' + kind;
  fill(v, h('div', { class: 'verdict-big' }, big), h('div', { class: 'verdict-small' }, small));
  v.hidden = false;
  clearTimeout(verdictTimer);
  verdictTimer = setTimeout(() => {
    v.hidden = true;
  }, 2400);
}

/**
 * A building of this street that the district base does not have, close enough to the district to be
 * believable. The state registry is asked first; when it does not know the house or does not answer, the two
 * searches over OpenStreetMap are (`src`: registry | osm | photon). Throws when nobody could be asked.
 */
async function findInRegistry(streetName, num, { anywhere = false, city = '' } = {}) {
  const town = city || db.city;
  const want = norm(streetName).replace(STREET_PREFIX, '');
  const tail = want.split(' ').pop();
  const wantNum = fold(num).replace(/\s+/g, '');
  const sources = [
    ['registry', () => registryFind(town, streetName, num)],
    ['osm', () => osmFind(town, streetName, num, '', 6000)],
    ['photon', () => photonFind(town, streetName, num, 6000)],
  ];
  let silent = 0;
  for (const [src, ask] of sources) {
    let rows;
    try {
      rows = await ask();
    } catch {
      silent++;
      continue;
    }
    for (const r of rows) {
      const got = norm(r.street).replace(STREET_PREFIX, '');
      if (got !== want && got.split(' ').pop() !== tail) continue;
      if (fold(r.number).replace(/\s+/g, '') !== wantNum) continue;
      // a street of the base runs through the districts the app knows: a house of it far from all of them is a namesake
      if (!anywhere && !db.zoneAt(r.lat, r.lon) && db.distToZones(r.lat, r.lon) > NEAR) continue;
      return { lat: r.lat, lon: r.lon, inside: db.isInside(r.lat, r.lon), src };
    }
  }
  if (silent === sources.length) throw new Error('offline');
  return null;
}

// ---------- scan screen ----------

function renderFinder() {
  const msg = $('finder-msg');
  msg.hidden = camState === 'live';
  msg.textContent = {
    off: 'Включаю камеру',
    rest: 'Камера выключилась, чтобы беречь батарею: две минуты не было этикеток. Нажми «Включить камеру».',
    denied: 'Камера для этого сайта закрыта. Разреши её в настройках браузера или нажми кнопку внизу: она откроет камеру телефона.',
    none: 'Камера здесь не включилась. Кнопка внизу откроет камеру телефона или выбор фото.',
  }[camState] || '';
  const caps = camState === 'live' && track && track.getCapabilities ? track.getCapabilities() : {};
  $('torch-btn').hidden = !caps.torch;
  const check = state.run && scanMode === 'check';
  $('shutter-text').textContent = camState === 'live' ? (check ? 'Проверить этикетку' : 'Сканировать этикетку') : camState === 'rest' ? 'Включить камеру' : 'Открыть камеру';
  // the key for the box, above the shutter; a line under it runs out with its time
  const box = !!boxFor && camState === 'live';
  const boxBtn = $('box-btn');
  boxBtn.hidden = !box;
  $('screen-scan').classList.toggle('boxing', box);
  if (box && boxBtn.dataset.no !== String(boxFor.no)) {
    boxBtn.dataset.no = String(boxFor.no);
    fill(boxBtn, icon('camera', 26), h('span', null, `Сфоткать посылку №${boxFor.no}`));
  }
  if (box && !boxBtn.classList.contains('on')) {
    void boxBtn.offsetWidth;
    boxBtn.classList.add('on');
  }
  if (!box) {
    boxBtn.classList.remove('on');
    delete boxBtn.dataset.no;
  }
  const chip = $('engine-chip');
  const claude = aiOn() && !aiResting();
  chip.textContent = claude ? (state.settings.engine === 'ai' ? 'Код, потом Claude' : 'Код, телефон, Claude') : aiResting() ? 'Код и телефон, Claude молчит' : 'Код и телефон';
  chip.className = 'chip' + (claude ? '' : ' off');
  // who reads the labels is the administrator's business: the courier is not shown it
  chip.hidden = !isAdmin();
}

function renderScan() {
  renderFinder();
  const mode = $('mode');
  mode.hidden = !state.run;
  for (const b of mode.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === scanMode));
  renderSum();
  renderFeed();
}

/** Under the feed: how many are his, one tap to drop the others, one tap to make the run of all of his. */
function renderSum() {
  const sum = $('scan-sum');
  const own = ownPool().length;
  const alien = alienPool().length;
  sum.hidden = db.sorting || (!own && !alien);
  if (sum.hidden) return;
  fill(sum,
    h('div', { class: 'scan-count' },
      own ? h('span', null, h('b', null, String(own)), ' ' + plural(own, ['моя пачка', 'моих пачки', 'моих пачек']) + (state.run ? ' вне рейса' : '')) : h('span', null, 'Своих в куче нет'),
      alien ? h('button', { class: 'pill-bad', type: 'button', onclick: dropAliens }, icon('close', 16), `Убрать не мои: ${alien}`) : null,
    ),
    !state.run && own ? h('button', { class: 'btn wide light', type: 'button', onclick: takeAll }, icon('route', 20), 'Всё, считать маршрут') : null,
  );
}

/** All the parcels of the heap that are not of the courier's district go, in one tap: they go back at the depot. */
function dropAliens() {
  const list = alienPool();
  if (!list.length) return;
  ask({
    title: 'Убрать не мои',
    text: `Не из твоего района: ${packs(list.length)} (${list.slice(0, 6).map((p) => `№${p.no} ${label(p)}`).join('; ')}${list.length > 6 ? ' и другие' : ''}). Они уйдут из кучи. Отдай их обратно на складе.`,
    yes: 'Убрать не мои',
    danger: true,
    then: () => {
      const gone = new Set(list.map((p) => p.id));
      state.parcels = state.parcels.filter((p) => !gone.has(p.id));
      jobs = jobs.filter((j) => !gone.has(j.parcelId));
      commit();
      toast(`Убрал не мои: ${packs(gone.size)}. Моих: ${ownPool().length}`, 'good');
    },
  });
}

/** "Всё": every parcel of his own goes into one run, its order is worked out and the van is loaded by it. */
function takeAll() {
  const own = ownPool();
  if (!own.length || state.run) return;
  const stops = groupStops(own);
  for (const p of own) p.st = 'run';
  state.run = { keys: stops.map((s) => s.key), line: null, meters: 0, road: false, t: Date.now(), load: true };
  pick = null;
  scanMode = 'add';
  commit();
  setTab('run');
  toast(`В рейсе ${packs(own.length)}. Считаю порядок и погрузку.`, 'good');
  reroute({ keep: false });
}

function renderFeed() {
  const feed = $('feed');
  feed.dataset.empty = state.settings.shoot !== false
    ? (db.sorting ? 'Наведи камеру на этикетку: сниму сам и крупно напишу номер кучи.' : 'Наведи камеру на этикетку: сниму сам и скажу, твоя пачка или нет. Потом нажми белую «Сфоткать посылку»: откроется обычная камера телефона.') + ' Не ловит — нажми кнопку.'
    : 'Наведи камеру на этикетку и нажми кнопку.';
  fill(feed, ...jobs.slice(0, 14).map(jobRow));
}

function jobRow(job) {
  const mark = job.state === 'ok' && job.far ? 'away' : { ok: 'check', take: 'check', ask: 'ask', dup: 'twice', fail: 'cross', foreign: 'away', leave: 'cross', other: 'away' }[job.state];
  const button = (text, fn, strong) => h('button', { class: 'job-act' + (strong ? ' strong' : ''), type: 'button', onclick: fn }, text);
  let act = null;
  // a parcel that stands only about where its house is, or whose address is in doubt, can be set right
  if (job.state === 'ok' && job.parcelId) act = job.rough || job.check ? button('Уточнить', () => openFix(job)) : button('Убрать', () => undo(job));
  else if (job.state === 'ask') act = button('Уточнить', () => openFix(job), true);
  else if (job.state === 'fail') act = button('Вписать', () => openFix(job), true);
  else if (job.state === 'foreign') act = button('Решить', () => openFix(job));
  else if (job.state === 'dup') act = button('Решить', () => openFix(job));
  else if (job.state === 'other') act = button('Всё равно взять', () => { job.forced = true; accept(job, job.spot); commit(); });
  // A parcel that is on the map wears its emblem: its number on the colour of its side. A tap on it opens the map there.
  const p = job.state === 'ok' && job.parcelId ? state.parcels.find((x) => x.id === job.parcelId) || null : null;
  const side = p ? sideTone(p) : '';
  const whose = p ? sideText(p) : '';
  const toMap = p ? () => showParcel(p) : null;
  // a parcel in hand gets its marks right here: heavy, big, a word for the door
  // the parcel in hand can be photographed from its line too, after the key above the shutter is gone
  const shot = p && !db.sorting ? h('button', { class: 'job-act' + (p.ph === 2 ? ' on' : ''), type: 'button', 'aria-label': `Сфоткать посылку №${p.no}`, onclick: () => (p.ph === 2 ? openPhoto(p, render) : (stopCamera(), retakePhoto(p, () => { render(); if (tab === 'scan') startCamera(); }))) }, icon('camera', 18)) : null;
  const marks = p ? h('button', { class: 'job-act tagged' + (tagText(p) ? ' on' : ''), type: 'button', 'aria-label': `Метки пачки ${p.no}`, onclick: () => openTags(p) }, icon('tag', 18)) : null;
  return h(
    'div',
    { class: 'job ' + job.state + (job.state === 'ok' && job.far ? ' stranger' : '') },
    p && db.sorting
      ? h('button', { class: 'job-pin sort ' + (p.zone ? 'z' + db.markOf(p.zone) : 'away'), type: 'button', 'aria-label': `Пачка ${p.no}: ${whose}. Показать на карте`, onclick: toMap }, p.zone ? db.markOf(p.zone) : '✕')
      : p ? h('button', { class: 'job-pin ' + side, type: 'button', 'aria-label': `Пачка ${p.no}: ${whose}. Показать на карте`, onclick: toMap }, String(p.no)) : h('div', { class: 'job-mark' }, mark ? icon(mark, 22) : null),
    h(
      'div',
      { class: 'job-text' + (p ? ' tap' : ''), onclick: toMap },
      h('div', { class: 'job-title' }, job.title),
      p ? h('div', { class: 'job-note' }, h('span', { class: 'side ' + side }, whose), job.note ? ' ' + job.note : null) : job.note ? h('div', { class: 'job-note' }, job.note) : null,
      p ? tagChips(p) : null,
    ),
    shot || marks || act ? h('div', { class: 'job-acts' }, shot, marks, act) : null,
  );
}

function undo(job) {
  const p = state.parcels.find((x) => x.id === job.parcelId);
  if (p) removeParcel(p.id);
  jobs = jobs.filter((j) => j !== job);
  commit();
  toast(p ? `Убрал: ${label(p)}` : 'Этой пачки уже нет');
}

function dropJob(job) {
  jobs = jobs.filter((j) => j !== job);
  commit();
}

/** A parcel was added by hand or by a choice in a sheet: close the sheet and show the result in the feed. */
function settled(job, p, note = '') {
  if (!job) job = { id: ++jobSeq, state: 'ok', title: '', note: '', thumb: '', guess: '', options: [], code: '' };
  if (!jobs.includes(job)) {
    jobs.unshift(job);
    trimJobs();
  }
  const moved = !!job.moved && job.parcelId === p.id;
  finish(job, p, note);
  closeSheet();
  commit();
  // on the scan screen the stamp has said it already
  if (moved || tab !== 'scan') toast((moved ? `Пачка ${p.no} теперь тут: ` : 'Добавил: ') + label(p) + (p.far ? `. Пачка ${NOT_OURS}.` : '') + (p.rough ? ' Метка примерная.' : ''), 'good');
  // a stop of the run that has moved: the road is drawn anew, the order of the stops stays
  if (moved && p.st === 'run') {
    state.run.redo = true;
    reroute({ keep: true });
  }
}

/** The feed row of a parcel that is on the map, made anew when the feed has let go of it: the way to set its address right. */
function jobOf(p) {
  return jobs.find((j) => j.state === 'ok' && j.parcelId === p.id) || { id: ++jobSeq, state: 'ok', title: label(p), note: '', thumb: '', mode: 'add', guess: p.n ? place(p) : '', options: [], read: null, code: p.code || '', parcelId: p.id, far: !!p.far, rough: p.rough || '' };
}

// ---------- fixing an address / typing one ----------

/** "sielecka 10 m 5" -> { street, house: { num, apt, entry } }, or null while there is no street with a number. */
function parseQuery(q) {
  const tokens = fold(q).split(/\s+/).filter(Boolean);
  const i = tokens.findIndex((t, k) => k > 0 && /^\d/.test(t));
  if (i === -1) return null;
  const hit = db.findStreet(tokens.slice(0, i).join(' '));
  if (!hit) return null;
  const house = parseHouse(' ' + tokens.slice(i).join(' '), hit.street);
  return house ? { street: hit.street, house } : null;
}

let offered = null; // { q, places }: places that fit a typed address equally well, for the person to choose from

function openFix(job) {
  offered = null;
  const input = h('input', { class: 'input', id: 'fix-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'done', placeholder: 'например, Sielecka 10', value: job ? job.guess + (job.why === 'number' ? ' ' : '') : '' });
  const list = h('div', { class: 'opts' });
  const refresh = () => fill(list, ...fixOptions(job, input, refresh));
  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    // Without this the same press of Enter lands on the button the focus returns to, and the sheet opens again.
    e.preventDefault();
    const first = list.querySelector('button');
    if (first) first.click();
  });

  const why = !job ? '' : {
    number: `Улицу вижу: ${job.title}. Номер дома не разобрал, допиши его.`,
    postcode: `Прочитал «${job.guess}», но индекс на этикетке не из этого района. Проверь, сюда ли пачка.`,
    unknown: `Прочитал «${job.guess}». Такого дома нет ни в базе района, ни в реестре, ни на других картах. Проверь номер по фото.`,
    unchecked: `Прочитал «${job.guess}». В базе района такого дома нет, а реестр без связи не ответил. Проверь номер по фото.`,
    sender: `«${job.guess}» стоит на этикетке в блоке отправителя, а адрес получателя я не разобрал. Проверь, куда пачка.`,
    rival: 'На этикетке несколько похожих адресов. Выбери адрес получателя.',
    // a parcel of another district that did not get onto the map by itself
    blind: `На этикетке индекс ${job.read ? job.read.postcode : ''}: это не твой район. Адрес я не разобрал, и где этот индекс, тоже не нашёл. Впиши улицу и дом, и пачка встанет на карту с пометкой.`,
    offline: job.guess
      ? `На этикетке «${job.guess}»: это не твой район. Без связи этот дом не найти: метку поставлю сам, как только связь появится. Ждать не обязательно: поставь точку на карте.`
      : `На этикетке индекс ${job.read ? job.read.postcode : ''}: это не твой район, адрес я не разобрал. Примерную метку по индексу поставлю сам, как только появится связь.`,
    miss: `На этикетке «${job.guess}»: это не твой район. Ни дома, ни улицы, ни индекса я не нашёл. Поправь адрес по фото или поставь точку на карте.`,
    many: `На этикетке «${job.guess}»: это не твой район, и таких адресов несколько. Выбери нужный.`,
    home: `На этикетке «${job.guess}» и индекс твоего района, но такого дома я не нашёл. Скорее всего, адрес прочитан с ошибкой: поправь его по фото.`,
    doubt: `На этикетке «${job.guess}» и индекс твоего района, но этот дом стоит вне района. Проверь адрес по фото.`,
  }[job.why] || {
    fail: 'Адрес на фото не разобрал. Впиши улицу и дом.',
    foreign: job.guess ? `На этикетке «${job.guess}»: это не твой район. Нажми «Найти», и пачка встанет на карту с пометкой.` : 'Это не твой район. Впиши улицу и дом, и пачка встанет на карту с пометкой.',
    dup: `Пачка с таким номером уже снята: ${job.title}. Если это другая пачка на тот же адрес, добавь её.`,
    // the parcel is on the map already, and its address is being set right
    ok: job.check
      ? `Пачка стоит на карте у дома «${job.title}». Он вне района, а индекс на этикетке твой: возможно, адрес прочитан с ошибкой. Если так, поправь его по фото, и метка переедет.`
      : {
          near: `Дома «${job.title}» нет в справочниках: метка стоит у соседнего дома. Если номер прочитан с ошибкой, поправь его, и метка встанет точно.`,
          street: `Улицу нашёл, а дома «${job.title}» на ней нет: метка стоит на улице примерно. Поправь номер по фото, и метка встанет точно.`,
          pc: job.guess ? `Адреса «${job.title}» нет в справочниках: метка стоит там, где этот индекс. Поправь адрес по фото, и метка встанет точно.` : 'Адрес на этикетке не разобрал: метка стоит там, где этот индекс. Впиши улицу и дом по фото, и метка встанет точно.',
          town: `Адреса «${job.title}» нет в справочниках: метка стоит в центре города. Поправь адрес по фото, и метка встанет точно.`,
        }[job.rough] || 'Впиши адрес, и метка этой пачки переедет на него.',
  }[job.state] || '';
  const onMap = !!job && job.state === 'ok';

  const body = [];
  if (job && job.thumb) body.push(h('img', { class: 'shot', src: job.thumb, alt: 'Снятая этикетка' }));
  if (why) body.push(h('p', { class: 'lead' }, why));
  if (job && job.state === 'dup' && job.spot) {
    body.push(h('button', { class: 'btn primary wide', type: 'button', onclick: () => { job.forced = true; settled(job, addParcel({ ...job.spot, code: '' })); } }, 'Добавить ещё одну пачку'));
  } else {
    body.push(h('div', { class: 'field' }, h('label', { for: 'fix-input' }, 'Улица и дом'), input), list);
    if (!job) body.push(h('p', { class: 'hint' }, 'Подойдёт и адрес не из твоего района: пачка встанет на карту с пометкой. Другой город допиши через запятую: «Puławska 5, Piaseczno».'));
    body.push(h('button', { class: 'btn wide', type: 'button', onclick: () => placeByHand(job, input.value) }, 'Поставить точку на карте'));
  }
  if (onMap) body.push(h('button', { class: 'btn danger wide', type: 'button', onclick: () => { closeSheet(); undo(job); } }, 'Убрать эту пачку'));
  else if (job) body.push(h('button', { class: 'btn danger wide', type: 'button', onclick: () => { closeSheet(); dropJob(job); } }, 'Выбросить это фото'));
  refresh();
  openSheet({ title: job ? 'Уточнить адрес' : 'Вписать адрес', body });
  if (!job) input.focus();
}

function fixOptions(job, input, refresh) {
  const q = input.value.trim();
  const rows = [];
  const seen = new Set();
  const add = (text, small, fn, cls = '') => rows.push(h('button', { class: 'opt' + (cls ? ' ' + cls : ''), type: 'button', onclick: fn }, text, small ? h('small', null, small) : null));
  const offer = (c, small = '') => {
    const k = c.street.name + '|' + c.num + '|' + (c.apt || '');
    if (seen.has(k)) return;
    seen.add(k);
    add(label({ s: c.street.name, n: c.num, apt: c.apt }), small || entryNote(c.entry), () => settled(job, put(job, fromCand(c))));
  };
  const mine = !!job && q === job.guess; // the field still shows what the reader read
  const any = parseAnyAddress(q);
  // a town that is not ours: the streets of the district are no help
  const elsewhere = !!any && !!any.city && !db.isHomeCity(any.city);

  if (!elsewhere) {
    // what the reader itself proposed
    if (mine) for (const o of job.options) { const c = candOf(o); if (c) offer(c); }
    for (const s of db.suggest(q, 6)) {
      if (s.entry) offer(s);
      else add(s.street.name, 'допиши номер дома', () => { input.value = s.street.name + ' '; input.focus(); refresh(); });
    }
  }

  // several places fit the address equally well: the person chooses, the nearest to the district first
  const many = offered && offered.q === q ? offered.places : mine && job.places ? job.places : null;
  const off = (pl) => (db.isInside(pl.lat, pl.lon) ? 0 : db.distToHome(pl.lat, pl.lon));
  for (const pl of [...(many || [])].sort((x, y) => off(x) - off(y))) {
    const spot = spotOf({ place: pl, house: { num: pl.number, apt: pl.apt || '' } });
    const where = off(pl) ? `${far(off(pl))} от района` : 'в твоём районе';
    add(label(spot), [pl.code ? pcText(pl.code) : '', where].filter(Boolean).join(', '), () => settled(job, put(job, spot)));
  }

  const parsed = elsewhere ? null : parseQuery(q);
  if (parsed && !parsed.house.entry) {
    const { street, house } = parsed;
    add(`Найти ${street.name} ${house.num} в реестре`, 'в базе района такого дома нет, нужен интернет', () => lookAway(job, { street: street.name, houses: [{ num: house.num, apt: house.apt || '' }], city: '', postcode: '', loose: false }, q, refresh), 'alt');
    for (const e of db.nearestNumbers(street, house.num, 3)) offer({ street, num: e.num, apt: house.apt, entry: e }, 'соседний дом');
  }
  // A street the district does not have: the parcel is a stranger, and it goes on the map all the same.
  // (Offered too when the typed name only resembles a street of the district: "Polna" is not "Dolna".)
  // a parcel that stands on the map by its postcode alone: that postcode leads the search for the typed address
  const old = parcelOf(job);
  const pcKnown = old && old.rough && old.pc ? old.pc : '';
  const a = mine && job.asks && job.asks.length ? job.asks[0] : any ? { street: any.street, houses: any.houses, city: any.city, postcode: any.postcode || pcKnown, loose: false } : null;
  const known = a && !elsewhere ? db.findStreet(a.street) : null;
  // a street of ours under a postcode from elsewhere is a namesake in another part of the town
  const namesake = !!a && !!a.postcode && !db.knowsPostcode(a.postcode);
  if (a && !many && (namesake || !(known && known.sim === 1))) {
    add(`Найти: ${askText(a)}` + (namesake ? `, ${pcText(a.postcode)}` : ''), 'это не твой район: найду дом и поставлю метку с пометкой, нужен интернет', () => lookAway(job, a, q, refresh), 'alt');
  }
  if (!rows.length && q.length >= 3) rows.push(h('p', { class: 'hint' }, 'В твоём районе такой улицы нет. Допиши номер дома, и я поищу её по всему городу. Другой город добавь через запятую: «Puławska 5, Piaseczno».'));
  return rows;
}

let looking = false; // a house is being looked up: a second tap must not add the parcel twice

/** Find an address wherever it is and add the parcel. Several places that fit are put in front of the person. */
async function lookAway(job, a, q, refresh) {
  if (looking) return;
  if (navigator.onLine === false) {
    toast('Нет связи: дом не найти. Поставь точку на карте.', 'bad');
    return;
  }
  toast('Ищу этот дом');
  let got, about = null;
  looking = true;
  try {
    got = await findAway(a);
    // nobody has the house: then at least where about it is
    if (!got) about = (await findNearby(a)) || (await findArea(a));
  } catch {
    toast('Справочники адресов не отвечают: похоже, нет связи. Поставь точку на карте.', 'bad');
    return;
  } finally {
    looking = false;
  }
  if (!got) {
    const spot = about ? roughSpot(a, about) : null;
    const old = parcelOf(job);
    // a rough mark is put only outside the district, and only when it says more than the mark the parcel has
    const sure = (rough) => ({ pc: 1, town: 1, street: 2, near: 3 })[rough] || 4;
    if (spot && spot.far && !(old && sure(old.rough) >= sure(spot.rough))) {
      settled(job, put(job, spot));
      return;
    }
    toast(old && old.rough ? 'Такого дома не нашёл: метка остаётся примерной. Проверь улицу и номер или поставь точку на карте.' : 'Такого дома не нашёл. Проверь улицу и номер или поставь точку на карте.', 'bad');
    return;
  }
  if (got.places) {
    offered = { q, places: got.places.map((pl) => ({ ...pl, apt: got.house.apt || '' })) };
    refresh();
    toast('Таких адресов несколько: выбери нужный');
    return;
  }
  const spot = spotOf(got);
  settled(job, put(job, spot), spot.far ? '' : 'дом нашёл в реестре');
}

function placeByHand(job, text) {
  if (!ensureMap()) {
    toast('Карта не загрузилась: нет связи', 'bad');
    return;
  }
  const t = text.trim();
  const any = parseAnyAddress(t);
  const elsewhere = !!any && !!any.city && !db.isHomeCity(any.city);
  const parsed = elsewhere ? null : parseQuery(t);
  const street = !parsed && !any && t ? db.findStreet(t) : null;
  if (parsed) placing = { s: parsed.street.name, n: parsed.house.num, apt: parsed.house.apt, c: '', job };
  else if (any) placing = { s: any.street, n: any.houses[0].num, apt: any.houses[0].apt, c: elsewhere ? any.city : '', job };
  else {
    // a parcel that is on the map under its postcode alone keeps that name when its point is put by hand
    const old = parcelOf(job);
    placing = { s: street ? street.street.name : t || (old ? old.s : 'Без адреса'), n: '', apt: '', c: !street && !t && old ? old.c || '' : '', job };
  }
  closeSheet();
  setTab('map');
  renderMap();
}

// ---------- map ----------

let map = null;
let pinLayer = null;
let lineLayer = null;
let meLayer = null;
let me = null; // { lat, lon, acc, t }
let follow = false;
let fitted = false;
let pick = null; // { variants, i }: the groups proposed for "take N", one of them shown
let placing = null; // { s, n, apt, c, job }: a point is being put on the map by hand
let found = null; // { street, num, lat, lon }: a house picked on the map or through the search

let plan = null; // the app's own drawing of the district, once data/map.json has arrived
let planTiles = null;
let osmTiles = null;
let wash = null;
let outline = null;
let neighbours = null; // the outlines of the districts the app knows that are not the courier's

function ensureMap() {
  if (map) return true;
  const L = window.L;
  if (!L) return false;
  // zoomed out, the map takes in the whole country: a parcel that is not of the district may be for any town
  map = L.map('map', { zoomControl: false, attributionControl: false, zoomSnap: 0.5, minZoom: 6, maxZoom: 20 });
  L.control.attribution({ prefix: false, position: 'bottomleft' }).addAttribution('© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>').addTo(map);
  osmTiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 20, maxNativeZoom: 19, crossOrigin: 'anonymous', className: 'osm-tiles' });
  // everything outside the district is dimmed, its outline is drawn in the colour of the run
  const world = [[85, -179], [85, 179], [-85, 179], [-85, -179]];
  // the courier sees his own district only: the rest is all but covered; the one who sorts sees them all
  wash = L.polygon([world, ...db.rings], { stroke: false, fillOpacity: db.sorting ? 0.55 : 0.88, interactive: false }).addTo(map);
  // the district next door is drawn too, thinner and grey: a parcel for it is somebody else's, but it is good to see where
  const others = db.zones.filter((z) => !db.isHome(z.id));
  neighbours = L.polygon(others.map((z) => [z.polygon]), { weight: 2, fill: false, interactive: false, dashArray: '1 6', lineCap: 'round' });
  if (others.length && db.sorting) neighbours.addTo(map);
  outline = L.polygon(db.rings.map((r) => [r]), { weight: 3, fill: false, interactive: false, dashArray: '2 7', lineCap: 'round' }).addTo(map);
  lineLayer = L.layerGroup().addTo(map);
  pinLayer = L.layerGroup().addTo(map);
  meLayer = L.layerGroup().addTo(map);
  map.on('locationfound', (e) => {
    me = { lat: e.latlng.lat, lon: e.latlng.lng, acc: e.accuracy, t: Date.now() };
    drawMe();
    if (follow) {
      follow = false;
      panToMe();
    }
  });
  map.on('locationerror', () => {
    if (!follow) return;
    follow = false;
    toast('Не вижу, где ты. Разреши сайту геолокацию.', 'bad');
  });
  // registered before the drawing is added to the map, so the drawing learns the kind of zoom step first
  map.on('zoom', () => {
    if (plan) plan.half = map.getZoom() % 1 !== 0;
  });
  map.on('zoomend', () => {
    $('map').classList.toggle('far', map.getZoom() < 15.5);
    if (planTiles && map.hasLayer(planTiles) && planTiles.stale()) repaintPlan();
  });
  map.on('moveend', syncBase);
  // the courier looks round the map while being led: it stops following him for a while ("где я" brings it back)
  map.on('dragstart', () => {
    if (nav) nav.pauseUntil = Date.now() + 20000;
  });
  // a touch on a house shows whose it is; a touch on empty ground lets the house go
  map.on('click', (e) => {
    if (placing || pick || !plan || map.getZoom() < 16) return;
    // beside a house a fingertip is allowed to miss by its own width, whatever the zoom
    const mpp = (40075016.686 * Math.cos((e.latlng.lat * Math.PI) / 180)) / (256 * 2 ** map.getZoom());
    const hit = plan.houseAt(e.latlng.lat, e.latlng.lng, Math.max(10, 24 * mpp));
    if (hit) showHouse(hit.street, hit.text, [hit.lat, hit.lon], { move: false });
    else if (found) {
      found = null;
      renderMap();
    }
  });
  map.fitBounds(bounds(db.rings.flat()), { padding: [14, 14] });
  paintMap();
  syncBase();
  return true;
}

/** Pick a house: ring it on the map and show in the panel what can be done with it. */
function showHouse(street, num, spot, { move = true } = {}) {
  const known = db.byName.get(street);
  const entry = known && known.nums.get(num);
  // where the parcels of this house are put, when the address base knows the house
  const [lat, lon] = entry ? [entry.lat, entry.lon] : spot;
  // the ring stays on the building that was touched: one address may be written on several buildings
  const side = sideAt(lat, lon);
  const whose = !side.out ? '' : side.zone ? `дом района ${side.zone}, не твоего` : side.far ? 'дом не из твоего района' : 'дом за границей района';
  found = { street, num, lat, lon, ring: spot, known: !!entry, out: side.out, whose, zone: entry ? entry.zone || '' : side.zone || '' };
  pick = null;
  if (tab !== 'map') setTab('map');
  if (!map) return;
  if (move) map.setView(spot, Math.max(map.getZoom(), 18));
  renderMap();
}

/** Open the map at a parcel and ring its mark for a few seconds: where did the label just read go? */
let flash = null; // { lat, lon }
let flashTimer = 0;
function showParcel(p) {
  if (!p) return;
  hideStamp();
  flash = { lat: p.lat, lon: p.lon };
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flash = null;
    if (tab === 'map') drawPins();
  }, 7000);
  found = null;
  fitted = true; // the map opens at this parcel, not on the whole district
  if (tab !== 'map') setTab('map');
  else renderMap();
  if (!map) return;
  // a mark that stands for a whole postcode or town is looked at from higher up
  const zoom = p.rough === 'pc' || p.rough === 'town' ? 14.5 : 17.5;
  requestAnimationFrame(() => {
    map.invalidateSize();
    map.setView([p.lat, p.lon], zoom, { animate: false });
  });
}

/** "Найти дом": type a street and a number, see the house on the map. */
function openFind() {
  const input = h('input', { class: 'input', id: 'find-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search', placeholder: 'например, Sielecka 10' });
  const list = h('div', { class: 'opts' });
  const refresh = () => {
    const q = input.value.trim();
    const rows = [];
    for (const s of db.suggest(q, 8)) {
      if (s.entry) {
        const note = state.notes[keyOf(fromCand(s))] || entryNote(s.entry);
        rows.push(h('button', { class: 'opt', type: 'button', onclick: () => { closeSheet(); showHouse(s.street.name, s.num, [s.entry.lat, s.entry.lon]); } }, place({ s: s.street.name, n: s.num }), note ? h('small', null, note) : null));
      } else {
        const n = s.street.nums.size;
        rows.push(h('button', { class: 'opt', type: 'button', onclick: () => { input.value = s.street.name + ' '; input.focus(); refresh(); } }, s.street.name, h('small', null, `${n}${NB}${plural(n, ['дом', 'дома', 'домов'])}, допиши номер`)));
      }
    }
    if (!rows.length && q.length >= 3) rows.push(h('p', { class: 'hint' }, 'Такой улицы или дома в районе не вижу. Проверь буквы и номер.'));
    fill(list, ...rows);
  };
  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    // Without this the same press of Enter lands on the button the focus returns to, and the sheet opens again.
    e.preventDefault();
    const first = list.querySelector('button');
    if (first) first.click();
  });
  openSheet({ title: 'Найти дом', body: [h('div', { class: 'field' }, h('label', { for: 'find-input' }, 'Улица и номер дома'), input), list, h('p', { class: 'hint' }, 'Польские буквы не обязательны: «stepinska 6» найдёт Stępińska 6/8.')] });
  input.focus();
}

/** The button on the map that swaps the app's own drawing for ordinary map tiles and back. */
function toggleLayer() {
  if (!ensureMap()) return;
  state.settings.map = state.settings.map === 'osm' ? 'plan' : 'osm';
  store.save(state);
  syncBase();
  syncLayerBtn();
  toast(state.settings.map === 'osm' ? 'Обычная карта OpenStreetMap' : 'Схема района с номерами домов');
}

function syncLayerBtn() {
  $('layer-btn').setAttribute('aria-pressed', String(state.settings.map === 'osm'));
}

/**
 * Which picture lies under the pins. The app's own drawing covers the district and a strip around it;
 * ordinary map tiles are fetched only when the view leaves that strip or the drawing is switched off.
 */
function syncBase() {
  if (!map) return;
  const L = window.L;
  const own = !!plan && state.settings.map !== 'osm';
  if (own) plan.half = map.getZoom() % 1 !== 0;
  if (own && !planTiles) planTiles = planLayer(L, plan, { zIndex: 2 });
  const covered = own && map.getZoom() >= 13.5 && L.latLngBounds(plan.bounds).contains(map.getBounds());
  const show = (layer, on) => {
    if (!layer) return;
    if (on && !map.hasLayer(layer)) layer.addTo(map);
    else if (!on && map.hasLayer(layer)) layer.remove();
  };
  show(osmTiles, !covered);
  show(planTiles, own);
}

/** Colours of the map follow the theme of the app. */
function paintMap() {
  if (!map) return;
  const dark = document.documentElement.dataset.theme === 'dark';
  wash.setStyle({ fillColor: dark ? '#0e1013' : '#eef0f2' });
  outline.setStyle({ color: dark ? '#ffd23f' : '#15171a' });
  neighbours.setStyle({ color: dark ? '#9aa4b2' : '#5b6675' });
  if (plan) {
    plan.setTheme(dark ? 'dark' : 'light');
    repaintPlan();
  }
}

/** Draw the tiles of the drawing afresh. (Leaflet's own redraw() loses the tiles at a half zoom step.) */
function repaintPlan() {
  if (!map || !planTiles || !map.hasLayer(planTiles)) return;
  planTiles.remove();
  planTiles.addTo(map);
}

async function loadPlan() {
  try {
    plan = new Plan(await loadData('./data/map.json', [1500, 3000, 6000]), { rings: db.rings });
  } catch {
    return;
  }
  // the entrances and floors of the flats come with the drawing: the lists say them once it is here
  if (tab !== 'map') render();
  await labelFonts();
  paintMap();
  syncBase();
  // the lettering is measured with the face at hand: when a face of the family arrives later, measure again
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener('loadingdone', (e) => {
      if (![...(e.fontfaces || [])].some((f) => /Onest/.test(f.family))) return;
      plan.relabel();
      repaintPlan();
    });
  }
}

function showMap() {
  if (!ensureMap()) {
    fill($('map'), h('p', { class: 'map-off' }, 'Карта не загрузилась: нет связи. Съёмка и список рейса работают и без неё.'));
    return;
  }
  syncLayerBtn();
  requestAnimationFrame(() => {
    map.invalidateSize();
    if (!fitted) {
      fitted = true;
      // a run under way is what the map is opened for; without one, the whole district with the heap on it
      const left = runStops().filter((s) => !s.done);
      if (left.length) fitStops(left);
      else map.fitBounds(bounds(db.rings.flat()), { padding: [14, 14] });
    }
  });
}

function fitStops(stops) {
  if (!map || !stops.length) return;
  // room is left for the pins themselves, the search field above and the round buttons on the right
  map.fitBounds(bounds(stops.map((s) => [s.lat, s.lon])), { paddingTopLeft: [30, 104], paddingBottomRight: [74, 40], maxZoom: 17 });
}

function locate() {
  if (!ensureMap()) return;
  if (nav && me) {
    nav.pauseUntil = 0;
    map.setView([me.lat, me.lon], Math.max(map.getZoom(), 17));
    return;
  }
  if (!navigator.geolocation) {
    toast('В этом браузере нет геолокации', 'bad');
    return;
  }
  startCompass();
  if (me && Date.now() - me.t < 30000) panToMe();
  else follow = true;
  map.locate({ watch: true, enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  // the battery: the GPS is watched for a minute and a half after a press, not for as long as the map is open
  clearTimeout(locTimer);
  locTimer = setTimeout(() => map && map.stopLocate(), 90000);
}
let locTimer = 0;

function panToMe() {
  const away = db.isInside(me.lat, me.lon) ? 0 : db.distToHome(me.lat, me.lon);
  if (away > 3000) toast(`Ты в ${far(away)} от района`);
  map.setView([me.lat, me.lon], Math.max(map.getZoom(), away > 3000 ? 13 : 16));
}

function drawMe() {
  const L = window.L;
  meLayer.clearLayers();
  if (!me) return;
  L.circle([me.lat, me.lon], { radius: Math.min(me.acc || 0, 250), color: '#1e6bff', weight: 1, fillColor: '#1e6bff', fillOpacity: 0.12, interactive: false }).addTo(meLayer);
  const deg = facing();
  // the cone points the way the phone looks (or the van goes); the map itself is always north up
  const dot = h('div', { class: 'me-wrap' }, deg == null ? null : h('div', { class: 'me-cone', style: `transform: rotate(${Math.round(deg)}deg)` }), h('div', { class: 'me' }));
  L.marker([me.lat, me.lon], { icon: L.divIcon({ className: 'pin-box', html: dot, iconSize: [20, 20], iconAnchor: [10, 10] }), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(meLayer);
}

/** Parcels that are not of the district and are still to be dealt with. */
const strangers = () => state.parcels.filter((p) => p.far && p.st !== 'done');

function renderMap() {
  if (nav && !navStop()) stopNav(); // the stop being led to was handed over or taken out of the run
  drawPins();
  renderPanel();
  $('nav-bar').hidden = !nav;
  $('find-btn').hidden = !!nav;
  // strangers usually lie off the picture of the district: the button counts them and brings them into view
  const n = strangers().length;
  const btn = $('far-btn');
  btn.hidden = !n || !!placing || !!pick || !!nav;
  btn.lastChild.textContent = `Не из района: ${n}`;
  btn.setAttribute('aria-label', `Не из твоего района: ${packs(n)}. Показать на карте`);
}

function showStrangers() {
  if (!ensureMap()) return;
  const stops = groupStops(strangers());
  found = null;
  renderMap();
  fitStops(stops);
  if (stops.length === 1) toast(`${place(stops[0])}: ${NOT_OURS}`);
}

function drawPins() {
  if (!map) return;
  const L = window.L;
  pinLayer.clearLayers();
  lineLayer.clearLayers();
  // A pin stands on its tail a little above the house: the number of the house stays readable under it.
  const TAIL = 7, LIFT = 5;
  const pin = (stop, kinds, text, size, z) => {
    const el = h('div', { class: 'pin ' + kinds.map((k) => 'pin-' + k).join(' ') + (stop.approx ? ' pin-approx' : '') + (stop.rough ? ' pin-rough' : '') + (stop.far ? ' pin-stranger' : '') }, text);
    const m = L.marker([stop.lat, stop.lon], { icon: L.divIcon({ className: 'pin-box', html: el, iconSize: [size, size + TAIL], iconAnchor: [size / 2, size + TAIL + LIFT] }), zIndexOffset: z, keyboard: false });
    m.on('click', () => openStop(stop.key));
    m.addTo(pinLayer);
  };
  const line = (points, dotted) => {
    if (points.length < 2) return;
    L.polyline(points, { className: 'route-case', weight: 9, interactive: false, lineCap: 'round', lineJoin: 'round' }).addTo(lineLayer);
    L.polyline(points, { className: 'route-line', weight: 5, interactive: false, lineCap: 'round', lineJoin: 'round', dashArray: dotted ? '1 10' : null }).addTo(lineLayer);
  };

  if (found) {
    L.marker(found.ring, { icon: L.divIcon({ className: 'pin-box', html: h('div', { class: 'found-ring' }), iconSize: [58, 58], iconAnchor: [29, 29] }), interactive: false, keyboard: false, zIndexOffset: -1000 }).addTo(pinLayer);
  }

  if (flash) {
    // the ring goes round the mark, which stands on its tail above the house
    L.marker([flash.lat, flash.lon], { icon: L.divIcon({ className: 'pin-box', html: h('div', { class: 'found-ring' }), iconSize: [64, 64], iconAnchor: [32, 32 + TAIL + LIFT + 14] }), interactive: false, keyboard: false, zIndexOffset: -900 }).addTo(pinLayer);
  }

  const shown = pick ? pick.variants[pick.i] : null;
  const order = new Map(shown ? shown.stops.map((s, i) => [s.key, i + 1]) : []);
  // Every mark of the heap carries the number of its parcel, which is the order the parcels were added in.
  // The one added last stands out, as long as it still lies in the heap.
  const newest = state.parcels.reduce((a, p) => (!a || p.no > a.no ? p : a), null);
  const lastNo = !shown && newest && newest.st === 'pool' ? newest.no : 0;
  for (const s of groupStops(poolParcels())) {
    const n = order.get(s.key);
    if (n) {
      pin(s, ['pick'], String(n), 32, 600 + n);
      continue;
    }
    const no = Math.max(...s.parcels.map((p) => p.no));
    // "≈": the parcel stands only about where its house is; "×2": two parcels for this house, the number is of the later one
    const text = (s.rough ? '≈' : '') + no;
    const kinds = ['pool', ...(shown ? ['faded'] : []), ...(no === lastNo ? ['last'] : []), ...(text.length > 2 ? ['long'] : [])];
    pin(s, kinds, [text, s.count > 1 ? h('i', { class: 'pin-n' }, '×' + s.count) : null], 28, no === lastNo ? 500 : 0);
  }
  const stops = runStops();
  const next = stops.find((s) => !s.done);
  for (const s of stops) {
    if (s.done) pin(s, ['done'], icon('check', 14), 24, 100);
    else if (s === next) pin(s, ['run', 'next'], String(s.no), 44, 900);
    else pin(s, ['run'], String(s.no), 32, 800 - s.no); // the sooner the stop, the higher it lies in a pile of pins
  }
  if (shown) line(shown.stops.map((s) => [s.lat, s.lon]), true);
  else if (nav && nav.route) line(nav.route.line, !!nav.route.straight); // while leading: only the way to the next stop
  else if (state.run) {
    const road = state.run.road && state.run.line && state.run.line.length > 1;
    line(road ? state.run.line : stops.filter((s) => !s.done).map((s) => [s.lat, s.lon]), !road);
  }
}

const clampWant = (v) => Math.max(1, Math.min(999, Math.round(Number(v)) || 1));

function renderPanel() {
  const panel = $('panel');
  $('aim').hidden = !placing && !aiming;
  // do not rebuild the panel under the finger while the number of parcels is being typed
  const typing = document.activeElement && document.activeElement.classList.contains('want');
  if (typing && !placing && !aiming && !pick && !found && !state.run) return;

  if (aiming) {
    fill(panel,
      h('p', { class: 'lead' }, 'Подвинь карту так, чтобы кружок встал на вход: ', h('b', null, place(aiming.where) + (aiming.apt ? `, кв. ${aiming.apt}` : ''))),
      h('p', { class: 'hint' }, 'Ставь туда, куда идёшь пешком: дверь подъезда, калитка, арка во двор. Дальше приложение ведёт сюда.'),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: aimHere }, 'Вход здесь'), h('button', { class: 'btn', type: 'button', onclick: () => { aiming = null; renderMap(); } }, 'Отмена')),
    );
    return;
  }

  if (nav && navStop()) {
    navPanel(panel);
    return;
  }

  if (found && !placing) {
    const here = state.parcels.filter((p) => keyOf(p) === noteKey(found) && p.st !== 'done');
    const again = () => renderMap();
    const info = [found.known ? '' : 'этого дома нет в базе района', found.zone ? '' : found.whose, here.length ? `здесь ${packs(here.length)}` + (here.some((p) => p.st === 'run') ? ' из рейса' : ' из кучи') : ''].filter(Boolean).join(', ');
    fill(panel,
      h('div', { class: 'panel-head' }, h('div', { class: 'panel-title' }, place(found)), h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Закрыть', onclick: () => { found = null; renderMap(); } }, icon('close', 22))),
      zoneLine(found),
      info ? h('p', { class: 'hint' }, info.charAt(0).toUpperCase() + info.slice(1)) : null,
      doorTags(found, here.map((p) => p.apt)),
      noteChip(found, again),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: addAtFound }, icon('plus', 20), 'Пачка сюда'), navLink(here.length ? { ...found, parcels: here } : found, 'Вести')),
      noteOf(found) ? null : h('button', { class: 'link', type: 'button', onclick: () => openNote(found, again) }, 'Заметка к дому'),
    );
    return;
  }

  if (placing) {
    fill(panel, 
      h('p', { class: 'lead' }, 'Подвинь карту так, чтобы кружок встал на дом: ', h('b', null, place(placing))),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: placeHere }, 'Поставить здесь'), h('button', { class: 'btn', type: 'button', onclick: () => { placing = null; renderMap(); } }, 'Отмена')),
    );
    return;
  }

  if (pick) {
    const v = pick.variants[pick.i];
    const want = state.settings.want;
    const kids = [h('p', { class: 'lead' }, h('b', null, packs(v.count)), ` на ${onAddrs(v.stops.length)}, путь между ними ${far(v.length)}`)];
    if (v.count < want) kids.push(h('p', { class: 'hint' }, poolParcels().length < want ? `Просил ${want}, но в куче больше нет.` : `Просил ${want}: ровно столько рядом не набирается, беру ближайшее меньшее.`));
    const alien = v.stops.filter((s) => s.far).reduce((n, s) => n + s.parcels.filter((p) => p.far).length, 0);
    if (alien) kids.push(h('p', { class: 'state bad' }, `В этой группе ${packs(alien)} не из твоего района: на карте они обведены красным.`));
    kids.push(
      h('div', { class: 'row' }, h('button', { class: 'btn go', type: 'button', onclick: acceptPick }, 'Беру эти'), pick.variants.length > 1 ? h('button', { class: 'btn', type: 'button', onclick: nextPick }, 'Другой вариант') : null),
      h('div', { class: 'split' }, h('span', { class: 'hint' }, pick.variants.length > 1 ? `Вариант ${pick.i + 1} из ${pick.variants.length}, лучшие идут первыми` : 'Номера на карте показывают порядок объезда'), h('button', { class: 'link', type: 'button', onclick: () => { pick = null; renderMap(); } }, 'Отмена')),
    );
    fill(panel, ...kids);
    return;
  }

  if (state.run) {
    const stops = runStops();
    const left = stops.filter((s) => !s.done);
    fill(panel, 
      h('p', { class: 'lead' }, left.length ? [h('b', null, `Рейс идёт: осталось ${addrs(left.length)}.`), ` Дальше ${place(left[0])}.`] : h('b', null, 'Всё отдано')),
      left.length ? noteChip(left[0], () => renderMap()) : null,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: () => setTab('run') }, 'Открыть рейс'), left.length ? leadBtn(left[0], `Вести к №${NB}${left[0].no}`) : null),
    );
    return;
  }

  const pool = poolParcels();
  if (!pool.length) {
    fill(panel, h('p', { class: 'lead' }, 'На карте пока пусто. Сними этикетки, и пачки появятся здесь.'), h('button', { class: 'btn primary wide', type: 'button', onclick: () => setTab('scan') }, 'Снимать этикетки'));
    return;
  }
  // the courier takes all of his own: the route is made of them; the one who sorts only looks
  const mine = db.sorting ? 0 : ownPool().length;
  fill(panel,
    mine ? h('button', { class: 'btn go wide', type: 'button', onclick: takeAll }, icon('route', 20), `Построить маршрут: ${packs(mine)}`) : null,
    h('p', { class: 'hint' }, `В куче ${packs(pool.length)} на ${onAddrs(groupStops(pool).length)}. Нажми на пачку или дом, чтобы увидеть адрес.`),
  );
}
/** One more parcel for the house that is picked on the map: no photo, no typing. */
function addAtFound() {
  const { street, num, lat, lon } = found;
  const p = addParcel({ s: street, n: num, lat, lon });
  jobs.unshift({ id: ++jobSeq, state: 'ok', title: label(p), note: `пачка ${p.no}` + (p.st === 'run' ? ', сразу в рейс' : ''), parcelId: p.id, far: !!p.far, thumb: '', guess: '', options: [], code: '' });
  trimJobs();
  signal('ok');
  commit();
  toast(`Добавил: ${label(p)}`, 'good');
  if (p.st === 'run') reroute({ keep: true });
}

function startPick(anchor = null) {
  const field = $('panel').querySelector('.want');
  if (field && field.value !== '') {
    state.settings.want = clampWant(field.value);
    store.save(state);
  }
  const stops = groupStops(poolParcels());
  const variants = pickClusters(stops, state.settings.want, { anchor, variants: anchor ? 1 : 4 });
  if (!variants.length) {
    toast('Подбирать нечего: в куче нет пачек', 'bad');
    return;
  }
  pick = { variants, i: 0 };
  found = null;
  renderMap();
  fitStops(variants[0].stops);
}

function nextPick() {
  pick.i = (pick.i + 1) % pick.variants.length;
  renderMap();
  fitStops(pick.variants[pick.i].stops);
}

function acceptPick() {
  const v = pick.variants[pick.i];
  const keys = v.stops.map((s) => s.key);
  const taken = new Set(keys);
  for (const p of state.parcels) if (p.st === 'pool' && taken.has(keyOf(p))) p.st = 'run';
  state.run = { keys, line: null, meters: v.length, road: false, t: Date.now(), load: true };
  pick = null;
  scanMode = 'add';
  commit();
  setTab('run');
  toast(`В рейсе ${packs(v.count)}. Порядок уже посчитан.`, 'good');
  reroute({ keep: false });
}

function placeHere() {
  const c = map.getCenter();
  const { s, n, apt, c: town, job } = placing;
  placing = null;
  const p = put(job, { s, n, apt, c: town || '', lat: c.lat, lon: c.lng, approx: true, ...sideAt(c.lat, c.lng) });
  // the label may have been thrown away while the point was being put: then the parcel gets a row of its own
  settled(job && (jobs.includes(job) || job.parcelId === p.id) ? job : null, p);
}

/** ", подъезд 2" for a parcel whose flat the map can place behind an entrance; '' otherwise. */
const doorText = (p) => {
  if (p.far && !p.zone) return '';
  const text = flatInfo(p, p.apt);
  return text ? ', ' + text : '';
};

/**
 * Where to lead: the way in, when every parcel still to hand over here goes through the same one: the point a
 * courier has put on the map for the flat (or for its entrance, or for the whole house), else the entrance the
 * map knows for the flat.
 */
function target(stop) {
  if (!stop.parcels || (stop.far && !stop.zone)) return stop;
  const ways = new Map();
  for (const p of stop.parcels) {
    if (p.st === 'done') continue;
    const w = wayIn(stop, p.apt);
    if (!w) return stop;
    ways.set(w.lat.toFixed(6) + ',' + w.lon.toFixed(6), w);
  }
  return ways.size === 1 ? [...ways.values()][0] : stop;
}

/** A house that is not in the run (or a stop already handed over): the app's own map leads there too. */
function navLink(stop, text = 'Вести') {
  return h('button', { class: 'btn go', type: 'button', onclick: () => { closeSheet(); found = null; startNav('', { ...stop, parcels: (stop.parcels || []).filter((p) => p.st !== 'done') }); } }, icon('nav', 20), text);
}

/** A stop of the run: the app's own map leads there, and on from it after "Отдал". */
function leadBtn(stop, text = 'Вести') {
  return h('button', { class: 'btn go', type: 'button', onclick: () => { closeSheet(); startNav(stop.key); } }, icon('nav', 20), text);
}

/**
 * The keys of a stop, one row: "Не отдал" small and red on the left, "Отдал" large in the middle,
 * on the right leading there (or, while leading, stopping it). The thumb finds "Отдал" without looking.
 */
function handRow(stop, { done = 'Отдал', leading = false } = {}) {
  const small = (cls, ico, word, onclick) => h('button', { class: 'btn rb ' + cls, type: 'button', onclick }, icon(ico, 22), h('span', null, word));
  return h('div', { class: 'acts' },
    small('rb-bad', 'cross', 'Не отдал', () => openFail(stop.key)),
    h('button', { class: 'btn go acts-main', type: 'button', onclick: () => deliver(stop.key, true) }, icon('check', 22), done),
    leading ? small('', 'stop', 'Стоп', stopNav) : small('', 'nav', 'Вести', () => { closeSheet(); startNav(stop.key); }),
  );
}

/** The sheet of one point on the map: what lies there and what can be done with it. */
function openStop(key) {
  if (placing) return;
  const stops = runStops();
  const inRun = stops.find((s) => s.key === key);
  const stop = inRun || groupStops(poolParcels()).find((s) => s.key === key);
  if (!stop) return;
  const body = [];
  // every point says whose it is: the district, its courier and the pile it goes to
  body.push(zoneLine(stop));
  if (stop.far) {
    const whose = stop.zone ? `это район ${stop.zone}` + (db.routeOf(stop.zone) ? `, трасса ${db.routeOf(stop.zone)}` : '') : `${stop.rough ? 'примерно ' : ''}${far(db.distToHome(stop.lat, stop.lon))} от его границы`;
    body.push(h('p', { class: 'state bad' }, `Не из твоего района: ${whose}` + (stop.pc && stop.num ? `, ${pcText(stop.pc)}.` : '.')));
  }
  const notes = [inRun ? `Остановка ${inRun.no} в рейсе` : '', roughText(stop), stop.out && !stop.far ? 'дом у границы района' : ''].filter(Boolean);
  if (notes.length) body.push(h('p', { class: 'hint' }, notes.join(', ').replace(/^./, (c) => c.toUpperCase())));
  const fix = (p) => h('button', { class: 'job-act', type: 'button', onclick: () => { closeSheet(); openFix(jobOf(p)); } }, 'Уточнить');
  body.push(
    h(
      'div',
      null,
      stop.parcels.map((p) =>
        h(
          'div',
          { class: 'parcel' },
          h('span', { class: 'parcel-text' }, `Пачка ${p.no}` + (p.apt ? `, кв. ${p.apt}` : '') + (p.st === 'done' ? ', отдана' : ''), tagChips(p)),
          h('span', { class: 'job-acts' },
            h('button', { class: 'job-act tagged' + (tagText(p) ? ' on' : ''), type: 'button', 'aria-label': `Метки пачки ${p.no}`, onclick: () => openTags(p, () => openStop(key)) }, icon('tag', 18)),
            // the address of a parcel that stands only about where its house is can be set right here as well
            p.rough && p.st !== 'done' ? fix(p) : null,
            h('button', { class: 'job-act', type: 'button', onclick: () => { removeParcel(p.id); closeSheet(); commit(); toast(`Убрал: ${label(p)}`); } }, 'Убрать'),
          ),
        ),
      ),
    ),
  );
  body.push(doorTags(stop, stop.parcels.map((p) => p.apt)));
  // entrance, floor and the way in, for each flat of the stop (or for the house, when the parcels name no flat)
  if (stop.num && (!stop.far || stop.zone)) {
    const apts = [...new Set(stop.parcels.map((p) => p.apt || ''))];
    for (const apt of apts.length > 1 ? apts.filter(Boolean) : apts) body.push(flatChip(stop, apt, () => openStop(key)));
  }
  // a note belongs to a house, so a point without a house number cannot carry one
  if (stop.num) body.push(noteChip(stop, () => openStop(key)) || h('button', { class: 'link', type: 'button', onclick: () => openNote(stop, () => openStop(key)) }, 'Заметка к дому'));
  if (inRun) {
    body.push(h('div', { class: 'row' }, inRun.done ? navLink(stop) : leadBtn(stop), inRun.done ? h('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); deliver(key, false); } }, 'Вернуть в рейс') : h('button', { class: 'btn primary', type: 'button', onclick: () => { closeSheet(); deliver(key, true); } }, 'Отдал')));
  }

  openSheet({ title: place(stop), body });
}

// ---------- run ----------

let expanded = '';
let routeToken = 0;

function applyOrder(orderedKeys, extra) {
  if (!state.run) return;
  const stops = runStops();
  const done = stops.filter((s) => s.done).map((s) => s.key);
  const todo = stops.filter((s) => !s.done).map((s) => s.key);
  const keys = orderedKeys.filter((k) => todo.includes(k));
  for (const k of todo) if (!keys.includes(k)) keys.push(k);
  state.run = { ...state.run, keys: [...done, ...keys], ...extra };
}

// ---------- the roads of the district: the order of the stops is worked out on the phone ----------

let roads = null; // the van's roads (data/roads.json), once they have arrived
let roadsWait = null;
/** The road graph, fetched and read once, when an order is first wanted. → Roads | null */
function loadRoads() {
  if (!roadsWait) {
    roadsWait = loadData('./data/roads.json', [1500, 3000]).then(
      (data) => (roads = new Roads(data)),
      () => {
        roadsWait = null; // not to be had now: try again next time
        return null;
      },
    );
  }
  return roadsWait;
}

/**
 * Lay a worked-out plan along the roads: the line for the map (the road where the van is moved, a straight
 * stroke where it is quicker to walk) and the metres of it.
 * → { line, meters, across: the places in the order where the house stands across a main road from the van }
 */
function roadLine(graph, p, list, start) {
  const legs = graph.legs(p, list, start);
  const line = [];
  const across = [];
  let meters = 0;
  legs.forEach((leg, k) => {
    if (!leg) {
      const s = list[p.order[k]];
      line.push([s.lat, s.lon]);
      return;
    }
    line.push(...leg.line);
    meters += leg.meters;
    if (leg.farMain) across.push(k);
  });
  return { line: line.length > 1 ? line : null, meters, across };
}

/** What the road planner needs of a stop. */
const roadStop = (s) => ({ lat: s.lat, lon: s.lon, street: s.street || '' });

/**
 * The courier's nailed stops: { stop key: place in the whole run, from 0 }. Of the stops still to do, where each
 * of them has to stand: Map(index among those to do -> index in todo). Two wanting one place: the later moves on.
 */
function pinnedAt(todo) {
  const pins = state.run.pins || {};
  const doneN = runStops().filter((s) => s.done).length;
  const want = todo.map((s, i) => ({ i, at: pins[s.key] })).filter((x) => Number.isFinite(x.at)).sort((a, b) => a.at - b.at);
  const out = new Map();
  for (const { i, at } of want) {
    let k = Math.max(0, Math.min(todo.length - 1, at - doneN));
    while (out.has(k) && k < todo.length - 1) k++;
    while (out.has(k) && k > 0) k--;
    out.set(k, i);
  }
  return out;
}

/**
 * Put the stops that are still to do in order. Straight-line distances give the first answer at once;
 * then the roads of the district, on the phone: one-way streets, turns, turning back, and the side of the street
 * each house is on. Nothing about the stops is sent anywhere.
 * The stops the courier nailed (state.run.pins: "the big box third") stay at their places; the others are
 * worked out around them.
 *   from  - [lat, lon] to start from (the courier's position)
 *   keep  - true: do not reorder, only redraw the road for the present order
 */
async function reroute({ from = null, keep = false } = {}) {
  if (!state.run) return;
  const token = ++routeToken;
  const todo = runStops().filter((s) => !s.done);
  const nails = keep ? new Map() : pinnedAt(todo);
  const through = (stops) => [...(from ? [from] : []), ...stops.map((s) => [s.lat, s.lon])];
  const set = (stops, extra) => {
    // with `keep` the stop numbers stay exactly as they are: they may already be written on the parcels
    // the length of the whole run as planned before the first stop, for the report of the day
    if (!runStops().some((s) => s.done) && extra.meters) extra = { ...extra, plan0: extra.meters };
    if (keep) state.run = { ...state.run, ...extra };
    else applyOrder(stops.map((s) => s.key), extra);
    commit();
  };
  /** In a straight line: the best order around the nailed stops. */
  const straight = () => {
    if (keep || todo.length < 2) return todo;
    const pts = todo.map((s) => [s.lat, s.lon]);
    const shift = from ? 1 : 0;
    const M = matrixOf(from ? [from, ...pts] : pts);
    const pins = new Map([...nails].map(([k, i]) => [k + shift, i + shift]));
    const order = optimizeAround(M, pins, !!from);
    return (from ? order.slice(1).map((i) => i - 1) : order).map((i) => todo[i]);
  };

  let ordered = straight();
  // with nailed stops the straight answer only seeds the roads: the list does not jump about while they work
  const quiet = nails.size && todo.length <= 150;
  if (!quiet) set(ordered, { line: null, road: false, meters: pathLength(through(ordered)) });

  if (!todo.length || todo.length > 150) return;
  const graph = await loadRoads();
  if (token !== routeToken || !state.run) return;
  if (!graph) {
    if (quiet) set(ordered, { line: null, road: false, meters: pathLength(through(ordered)) });
    return;
  }
  try {
    const start = from ? { here: from } : null;
    let p, list;
    if (!keep && !nails.size) {
      // all free: the order and the way of coming to every house are chosen together
      list = todo.map(roadStop);
      p = await graph.plan(list, start, {});
      ordered = p.order.map((i) => todo[i]);
    } else {
      if (!keep && nails.size) {
        // by the roads: only the free stops move, the nailed keep their places; started from the present order and
        // from the straight-line answer
        list = todo.map(roadStop);
        p = await graph.plan(list, start, { pins: nails, seeds: [todo.map((s, i) => i), ordered.map((s) => todo.indexOf(s))] });
        if (token !== routeToken || !state.run) return;
        ordered = p.order.map((i) => todo[i]);
        const { line, meters } = roadLine(graph, p, list, start);
        set(ordered, { line, road: true, meters });
        return;
      }
      list = ordered.map(roadStop);
      p = await graph.plan(list, start, { keep: true });
    }
    if (token !== routeToken || !state.run) return;
    const { line, meters } = roadLine(graph, p, list, start);
    set(ordered, { line, road: true, meters });
  } catch (e) {
    console.warn('roads', e);
    if (quiet && token === routeToken && state.run) set(ordered, { line: null, road: false, meters: pathLength(through(ordered)) });
  }
}

/**
 * The courier puts a stop where he wants it among those still to do: `to` counts from 0, the next stop.
 * Everything up to it becomes his own order; the stops after it are worked out again to follow on.
 */
function moveStop(key, to, open = true) {
  if (!state.run) return;
  const stops = runStops();
  const doneN = stops.filter((s) => s.done).length;
  const todo = stops.filter((s) => !s.done).map((s) => s.key);
  const from = todo.indexOf(key);
  if (from < 0) return;
  to = Math.max(0, Math.min(todo.length - 1, to));
  todo.splice(from, 1);
  todo.splice(to, 0, key);
  // the stop put by hand is nailed to its place; those nailed before stay nailed where they now stand
  const pins = {};
  for (const k of [...Object.keys(state.run.pins || {}), key]) if (todo.includes(k)) pins[k] = doneN + todo.indexOf(k);
  expanded = open ? key : '';
  applyOrder(todo, { line: null, road: false, fixed: 0, pins });
  state.run.redo = true; // the app offers to work the rest out again around his places
  commit();
  reroute({ keep: true });
}
/** "Оптимизировать": the stops he nailed stay at their places, all the others are worked out again around them. */
function freeOrder() {
  if (!state.run) return;
  state.run = { ...state.run, fixed: 0, redo: false };
  const todo = runStops().filter((s) => !s.done);
  const nailed = todo.filter((s) => Number.isFinite((state.run.pins || {})[s.key]));
  commit();
  reroute();
  toast(nailed.length ? `Маршрут пересчитан. На своих местах: ${nailed.map((s) => '№' + s.no).join(', ')}` : 'Маршрут оптимизирован заново для всех адресов', 'good');
}

/** One stop let go: it is free again and goes where the next optimizing puts it. */
function unpin(key) {
  if (!state.run || !state.run.pins) return;
  const pins = { ...state.run.pins };
  delete pins[key];
  state.run = { ...state.run, pins, redo: true };
  commit();
}

/** All his places let go: the whole run is worked out again. */
function clearPins() {
  if (!state.run) return;
  state.run = { ...state.run, pins: {}, fixed: 0, redo: false };
  commit();
  reroute();
  toast('Закрепления убраны, маршрут посчитан заново', 'good');
}
// ---------- the heap sorted into piles: the order of each district from the depot ----------

/** The parcels of one district's pile, the ones not delivered yet. */
const pileOf = (id) => state.parcels.filter((p) => p.st !== 'done' && (p.zone || '') === id);

/**
 * The stops of one district's pile in the order of driving: from the depot, the first address being the one
 * that makes the whole way shortest, then neighbour by neighbour. By the roads when they answer, else straight.
 * → { stops, road, meters }
 */
async function pileOrder(id) {
  const stops = groupStops(pileOf(id).filter((p) => Number.isFinite(p.lat)));
  const start = db.depot ? [db.depot.lat, db.depot.lon] : null;
  const pts = stops.map((s) => [s.lat, s.lon]);
  const all = start ? [start, ...pts] : pts;
  const solve = (M) => (start ? optimizeOrder(M, true).slice(1).map((i) => i - 1) : optimizeOrder(M, false));
  let order = solve(matrixOf(all));
  let meters = pathLength((start ? [start] : []).concat(order.map((i) => pts[i])));
  let road = false, across = [];
  const graph = stops.length && stops.length <= 150 ? await loadRoads() : null;
  if (graph) {
    try {
      const list = stops.map(roadStop);
      const from = start ? { depot: start } : null;
      const p = await graph.plan(list, from);
      order = p.order;
      ({ meters, across } = roadLine(graph, p, list, from));
      road = true;
    } catch (e) {
      console.warn('roads', e);
    }
  }
  const ordered = order.map((i) => stops[i]);
  return { stops: ordered, road, meters, across };
}

const piles = new Map(); // district id → its order, as last worked out
/** The districts in the order of their marks: 1, 2, 3, 4. */
const pileIds = () => db.zones.map((z) => z.id).sort((a, b) => db.markOf(a).localeCompare(db.markOf(b), undefined, { numeric: true }));

/** "Разобрал пачки": for every district, which parcel goes to the front of the van and which to the door. */
function openPiles(id = '') {
  const ids = pileIds().filter((z) => pileOf(z).length);
  const strays = pileOf('');
  if (!ids.length) {
    toast('В куче нет пачек ни одного района', 'bad');
    return;
  }
  const cur = ids.includes(id) ? id : ids[0];
  const body = h('div', { class: 'piles' });
  const pick = h('div', { class: 'pile-tabs', role: 'group', 'aria-label': 'Район' }, ...ids.map((z) => h('button', { type: 'button', class: 'pile-tab z' + db.markOf(z), 'aria-pressed': String(z === cur), onclick: () => openPiles(z) }, h('b', null, db.markOf(z)), h('span', null, zoneTitle(z) + ' · ' + pileOf(z).length))));
  fill(body, h('p', { class: 'hint', role: 'status' }, 'Считаю порядок от склада'));
  openSheet({ title: 'Порядок по районам', body: [pick, body] });

  const show = ({ stops, road, meters, across = [] }) => {
    if (!sheetOpen() || !document.contains(body)) return;
    const n = stops.reduce((s, x) => s + x.count, 0);
    const first = stops[0];
    const copy = async () => {
      try {
        await navigator.clipboard.writeText(place(first) + ', Warszawa');
        toast('Адрес первой точки скопирован', 'good');
      } catch {
        toast('Не скопировалось: перепиши адрес руками', 'bad');
      }
    };
    // the whole order as text, for the courier of the district: addresses and parcel numbers only
    const send = async () => {
      const text = [
        `${zoneTitle(cur)} (${db.markOf(cur)}): ${packs(n)}. Старт со склада ${db.depot ? db.depot.name : ''}.`,
        `Первая точка для Buttermile: ${place(first)}, Warszawa`,
        'Порядок (№1 в начале буса у кабины, последний у двери):',
        ...stops.map((s, i) => `${i + 1}. ${place(s)} (${s.parcels.map((p) => '№' + p.no + (tagText(p) ? ': ' + tagText(p) : '')).join(', ')})`),
      ].join('\n');
      try {
        if (navigator.share) await navigator.share({ text });
        else {
          await navigator.clipboard.writeText(text);
          toast('Порядок скопирован: вставь его в сообщение', 'good');
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        try {
          await navigator.clipboard.writeText(text);
          toast('Порядок скопирован: вставь его в сообщение', 'good');
        } catch {
          toast('Не получилось отправить порядок', 'bad');
        }
      }
    };
    const row = (s, i) =>
      h(
        'li',
        { class: 'pile-stop' },
        h('span', { class: 'pile-no z' + db.markOf(cur) }, String(i + 1)),
        h(
          'span',
          { class: 'pile-text' },
          h('b', null, place(s)),
          h('small', null, packs(s.count) + ': ' + s.parcels.map((p) => `№${p.no}` + (p.apt ? ` кв. ${p.apt}` : '')).join(', ') + (s.rough ? ' · метка примерная' : '')),
          stopTags(s),
          i === 0 ? h('span', { class: 'pile-tag' }, 'в начало буса, к кабине') : i === stops.length - 1 && stops.length > 1 ? h('span', { class: 'pile-tag door' }, 'к задней двери') : null,
          across.includes(i) ? h('span', { class: 'pile-tag across' }, 'дом через дорогу: перейди по переходу') : null,
        ),
      );
    fill(
      body,
      h('p', { class: 'lead' }, `${zoneTitle(cur)} (${db.markOf(cur)}): ${packs(n)}, ${stops.length} ${plural(stops.length, ['адрес', 'адреса', 'адресов'])}. Путь от склада ${far(meters)}${road ? ' по дорогам' : ' по прямой'}.`),
      h('div', { class: 'pile-first' }, h('small', null, 'Первая точка: её вбить в Buttermile'), h('b', null, place(first)), h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: copy }, 'Скопировать адрес'), h('button', { class: 'btn', type: 'button', onclick: send }, 'Отправить порядок'))),
      h('p', { class: 'hint' }, `Старт со склада ${db.depot ? db.depot.name : ''}. Клади в бус по списку: №1 первым, в самое начало к кабине, дальше по порядку; последний номер у задней двери. Пачки одного адреса клади вместе.`),
      road ? h('p', { class: 'hint' }, 'Порядок посчитан в телефоне по дорогам района: односторонние улицы, запреты поворотов, развороты и сторона улицы, где стоит дом. Соседние дома идут пешком. Адреса никуда не отправляются.') : null,
      h('ol', { class: 'pile-list' }, ...stops.map(row)),
      strays.length ? h('p', { class: 'hint' }, `Ни в один район не попали: ${strays.map((p) => `№${p.no} ${label(p)}`).join('; ')}.`) : null,
    );
  };
  const known = piles.get(cur);
  const fresh = known && known.size === pileOf(cur).length && known.at === pileOf(cur).map((p) => p.id).join();
  if (fresh) return show(known.order);
  pileOrder(cur).then((order) => {
    piles.set(cur, { order, size: pileOf(cur).length, at: pileOf(cur).map((p) => p.id).join() });
    show(order);
  });
}

/**
 * A stop is handed over (yes), or brought back into the run (no). With `fail` ({ why, note }) it was not
 * handed over: it is closed all the same, and its parcels keep the reason for the report and the heap.
 */
function deliver(key, yes, fail = null) {
  // the courier's own order counts among the stops still to do: it shrinks and grows with them
  const at = runStops().filter((s) => !s.done).findIndex((s) => s.key === key);
  if (yes && at >= 0 && state.run.pins && key in state.run.pins) {
    const pins = { ...state.run.pins };
    delete pins[key];
    state.run.pins = pins;
  }
  for (const p of state.parcels) {
    if (p.st === 'pool' || keyOf(p) !== key) continue;
    if (yes && fail && p.st === 'done' && !p.fail) continue; // a parcel already handed over there stays so
    p.st = yes ? 'done' : 'run';
    if (yes) p.doneT = Date.now();
    else delete p.doneT;
    delete p.retry; // a second go is over, whichever way it went
    if (!yes || fail) {
      delete p.via;
      delete p.viaNote;
    }
    if (yes && fail) {
      p.fail = fail.why;
      p.failT = Date.now();
      if (fail.note) p.failNote = fail.note;
      else delete p.failNote;
    } else {
      delete p.fail;
      delete p.failNote;
      delete p.failT;
    }
  }
  if (fail) toast('Не отдал: ' + (FAIL_NAME.get(fail.why) || '').toLowerCase(), 'good');
  // the day's track, when it is written, gets the moment and the address (never a name)
  const was = runStops().find((s) => s.key === key);
  if (was) pushStop(was, yes ? (fail ? 'fail' : 'done') : 'back', fail ? FAIL_NAME.get(fail.why) || fail.why : '');
  if (was) dayTrack.note(yes ? (fail ? 'fail' : 'done') : 'back', `${place(was)}, ${packs(was.parcels.length)}` + (fail ? `: ${(FAIL_NAME.get(fail.why) || '').toLowerCase()}` : ''));
  const handed = yes && !fail ? runStops().find((s) => s.key === key) : null;
  // handed over the stop being led to: the leading turns to the next stop before the screens are drawn again
  const leading = yes && nav && nav.key === key;
  const next = leading ? runStops().find((s) => !s.done) || null : null;
  if (leading && next) nav.key = next.key;
  expanded = '';
  signal('done');
  commit();
  if (yes && tab === 'run') $('run').scrollTo({ top: 0 });
  if (yes && runStops().every((s) => s.done)) toast(runStops().some((s) => s.failed) ? 'Все адреса пройдены. Заверши рейс.' : 'Всё отдано. Заверши рейс и бери следующие пачки.', 'good');
  reroute({ keep: true }); // the road and its length now cover only what is left
  // and leads on to it at once
  if (leading) {
    if (next) {
      startNav(next.key);
      toast(`Дальше №${NB}${next.no}: ${place(next)}`, 'good');
    } else {
      stopNav();
      speak('Всё отдано');
    }
  }
  // the entrance and the floor of a flat that is not known yet, asked once while the courier is still there
  askFlatAfter(handed);
}

function fromMe() {
  if (!navigator.geolocation) {
    toast('В этом браузере нет геолокации', 'bad');
    return;
  }
  toast('Смотрю, где ты');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      me = { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy, t: Date.now() };
      if (map) drawMe();
      reroute({ from: [me.lat, me.lon] });
      toast('Порядок пересчитан от того места, где ты стоишь', 'good');
    },
    () => toast('Не вижу, где ты. Разреши сайту геолокацию.', 'bad'),
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
  );
}

// ---------- leading the van to the next stop, on the app's own map ----------
// The way is worked out on the phone over the roads of the district, from where the van is and the way it faces.
// The screen stays on, a banner says the next turn, a voice says it too. "Отдал" leads on to the next stop.

let nav = null; // { key, route, watch, said, arrived, routeAt, pauseUntil, heading, busy }
let navWake = null;
const NAV_OFF = 40; // metres off the way before it is worked out again
const TURN_WORDS = { left: 'налево', right: 'направо', 'slight-left': 'левее', 'slight-right': 'правее', straight: 'прямо', back: 'развернись', arrive: 'приехали' };

// a house that is not in the run is led to as well: then nav.free is that house
const navStop = () => (nav ? nav.free || runStops().find((s) => s.key === nav.key && !s.done) || null : null);
/** "Направо на Czerniakowska" */
const turnText = (st) => {
  const w = TURN_WORDS[st.kind] || 'прямо';
  const say = w.charAt(0).toUpperCase() + w.slice(1);
  return st.kind === 'arrive' || st.kind === 'back' || !st.name ? say : `${say} на ${st.name}`;
};
const navMeters = (m) => (m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)}${NB}м` : `${(m / 1000).toFixed(1).replace('.', ',')}${NB}км`);
/** For saying aloud: the distance rounded the way a person says it. */
const sayMeters = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1).replace('.', ',')} километра` : `${m >= 200 ? Math.round(m / 100) * 100 : Math.round(m / 50) * 50 || 50} метров`);

function speak(text) {
  if (state.settings.voice === false || !('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ru-RU';
    u.rate = 1.05;
    speechSynthesis.speak(u);
  } catch {}
}

async function navWakeOn() {
  try {
    if (navigator.wakeLock && !navWake && !document.hidden) navWake = await navigator.wakeLock.request('screen');
    if (navWake) navWake.addEventListener('release', () => (navWake = null), { once: true });
  } catch {
    navWake = null;
  }
}

/** Start leading to a stop of the run (the next one when no key is given). */
function startNav(key = '', free = null) {
  const stops = runStops().filter((s) => !s.done);
  const stop = free || stops.find((s) => s.key === key) || stops[0];
  if (!stop) return;
  if (!navigator.geolocation) {
    // never off to another app by itself: the courier chooses Google Maps by its link
    toast('В этом браузере нет геолокации, вести по карте не могу', 'bad');
    return;
  }
  startCompass();
  const watch = nav ? nav.watch : navigator.geolocation.watchPosition(onNavFix, onNavError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
  nav = { key: free ? 'free:' + place(stop) : stop.key, free, route: null, watch, said: new Set(), arrived: false, routeAt: 0, pauseUntil: 0, heading: nav ? nav.heading : null, busy: false };
  navWakeOn();
  loadRoads();
  found = null;
  pick = null;
  if (tab !== 'map') setTab('map');
  else renderMap();
  if (me && Date.now() - me.t < 20000) {
    planNav();
    if (map) map.setView([me.lat, me.lon], Math.max(map.getZoom(), 17));
  } else toast('Ищу, где ты');
  speak(`Едем: ${place(stop)}`);
}

function stopNav() {
  if (!nav) return;
  if (nav.watch != null) navigator.geolocation.clearWatch(nav.watch);
  nav = null;
  if (navWake) navWake.release().catch(() => {});
  navWake = null;
  try {
    speechSynthesis.cancel();
  } catch {}
  renderMap();
}

function onNavError(e) {
  if (!nav) return;
  if (e && e.code === 1) {
    locationHelp();
    return;
  }
  toast('Не вижу, где ты: проверь, что GPS включён', 'bad');
}

/** The site is not allowed to know where the phone is: how to allow it, instead of going off to another app. */
function locationHelp() {
  const stop = navStop();
  const apple = /iPhone|iPad/.test(navigator.userAgent);
  openSheet({
    title: 'Разреши геопозицию',
    body: [
      h('p', null, 'Чтобы вести по своей карте, приложению нужно знать, где ты.'),
      apple
        ? h('ol', { class: 'steps' }, h('li', null, 'Настройки → Конфиденциальность → Службы геолокации: включить.'), h('li', null, 'Там же Safari (или значок «Пачки» на экране): «При использовании».'), h('li', null, 'Вернись и нажми «Вести» ещё раз.'))
        : h('ol', { class: 'steps' }, h('li', null, 'Нажми на значок слева от адреса сайта (замок или настройки).'), h('li', null, '«Разрешения» → «Местоположение» → «Разрешить».'), h('li', null, 'Проверь, что в шторке телефона включено «Местоположение».'), h('li', null, 'Вернись и нажми «Вести» ещё раз.')),
      h('div', { class: 'row' },
        stop ? h('a', { class: 'btn', href: navHref(stop), target: '_blank', rel: 'noopener' }, 'Открыть в Google Maps') : null,
        h('button', { class: 'btn primary', type: 'button', onclick: () => { closeSheet(); stopNav(); } }, 'Понятно')),
    ],
  });
}

// ---------- the compass: which way the phone looks ----------
// GPS tells the way only while the van moves. On foot and standing, the phone's compass says it: the dot of
// "me" gets a cone, and the way is worked out from the side the courier faces.
let compass = null; // { deg, t }
let compassOn = false;
let compassDrawn = 0;

function onTurn(e) {
  let deg = null;
  if (Number.isFinite(e.webkitCompassHeading)) deg = e.webkitCompassHeading; // iPhone: degrees from north already
  else if ((e.absolute || e.type === 'deviceorientationabsolute') && Number.isFinite(e.alpha)) deg = 360 - e.alpha;
  if (deg == null) return;
  const turn = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  deg = (deg + turn + 360) % 360;
  const prev = compass ? compass.deg : null;
  compass = { deg, t: Date.now() };
  const moved = prev == null ? 360 : Math.abs(((deg - prev + 540) % 360) - 180);
  if (map && me && (moved > 4 || Date.now() - compassDrawn > 1000) && Date.now() - compassDrawn > 120) {
    compassDrawn = Date.now();
    drawMe();
  }
}

/** Ask for the compass. On an iPhone this must happen right on a press of a button. */
function startCompass() {
  if (compassOn || typeof window.DeviceOrientationEvent === 'undefined') return;
  const listen = () => {
    compassOn = true;
    if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onTurn);
    else window.addEventListener('deviceorientation', onTurn);
  };
  // only an iPhone has to be asked; newer Chrome has the same call but gives the compass without it
  if (/iPhone|iPad/.test(navigator.userAgent) && typeof DeviceOrientationEvent.requestPermission === 'function') {
    DeviceOrientationEvent.requestPermission().then((r) => r === 'granted' && listen()).catch(() => {});
  } else listen();
}

/** Which way the courier faces, in degrees from north; null when not known. Moving, GPS; else the compass. */
function facing() {
  if (nav && nav.heading != null && nav.movingAt && Date.now() - nav.movingAt < 5000) return nav.heading;
  if (compass && Date.now() - compass.t < 3000) return compass.deg;
  return nav ? nav.heading : null;
}

function onNavFix(pos) {
  if (!nav) return;
  const c = pos.coords;
  const prev = me;
  me = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, t: Date.now() };
  // which way the van faces: the phone says it when moving; else it is told by the last two points
  if (Number.isFinite(c.heading) && c.speed > 1.5) {
    nav.heading = c.heading;
    nav.movingAt = Date.now();
  } else if (compass && Date.now() - compass.t < 3000) nav.heading = compass.deg;
  else if (prev) {
    const dx = (me.lon - prev.lon) * 111320 * Math.cos((me.lat * Math.PI) / 180), dy = (me.lat - prev.lat) * 110574;
    if (Math.hypot(dx, dy) > 8) nav.heading = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
  }
  if (map) {
    drawMe();
    // standing still, the map is not moved anew (and not redrawn) at every fix
    if (Date.now() > nav.pauseUntil && (!prev || dist([prev.lat, prev.lon], [me.lat, me.lon]) > 3)) map.setView([me.lat, me.lon], Math.max(map.getZoom(), 17), { animate: true });
  }
  const off = nav.route ? progressOn(nav.route, me).off : Infinity;
  if (!nav.route || (off > NAV_OFF + Math.min(me.acc || 0, 40) && Date.now() - nav.routeAt > 4000)) planNav();
  else updateNav();
}

/** Work out the way from where the van is to the stop being led to. */
async function planNav() {
  const stop = navStop();
  if (!nav || !stop || !me || nav.busy) return;
  nav.busy = true;
  const to = target(stop);
  const goal = { lat: to.lat, lon: to.lon, street: stop.street || '' };
  let r = null;
  try {
    const graph = await loadRoads();
    if (graph) r = graph.drive([me.lat, me.lon], facing(), goal);
  } catch (e) {
    console.warn('nav', e);
  }
  if (!nav) return;
  nav.busy = false;
  if (!r) {
    const d = dist([me.lat, me.lon], [goal.lat, goal.lon]);
    r = { line: [[me.lat, me.lon], [goal.lat, goal.lon]], meters: d, seconds: d / 6, steps: [{ m: d, kind: 'arrive', name: '' }], straight: true };
  }
  // metres along the line at every point, for telling how far along it the van is
  const cum = [0];
  for (let i = 1; i < r.line.length; i++) cum.push(cum[i - 1] + dist(r.line[i - 1], r.line[i]));
  const scale = cum[cum.length - 1] / (r.meters || 1);
  r.cum = cum;
  r.steps = r.steps.map((s) => ({ ...s, m: s.m * (scale || 1) }));
  r.meters = cum[cum.length - 1];
  const again = !!nav.route;
  nav.route = r;
  nav.routeAt = Date.now();
  nav.said = new Set();
  drawPins();
  updateNav();
  if (again && !nav.arrived) speak('Маршрут пересчитан');
}

/** Where on the way the van is: { along: metres from the start of the way, off: metres away from it } */
function progressOn(route, at) {
  const KX = 111320 * Math.cos((at.lat * Math.PI) / 180), KY = 110574;
  let best = { along: 0, off: Infinity };
  for (let i = 1; i < route.line.length; i++) {
    const [a0, o0] = route.line[i - 1], [a1, o1] = route.line[i];
    const ax = (o0 - at.lon) * KX, ay = (a0 - at.lat) * KY, bx = (o1 - at.lon) * KX, by = (a1 - at.lat) * KY;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2));
    const off = Math.hypot(ax + t * dx, ay + t * dy);
    if (off < best.off) best = { along: route.cum[i - 1] + t * Math.sqrt(L2), off };
  }
  return best;
}

/** The banner and the voice, after every new position. */
function updateNav() {
  const stop = navStop();
  const bar = $('nav-bar');
  if (!nav || !stop || !nav.route || !bar) return;
  const r = nav.route;
  const { along } = me ? progressOn(r, me) : { along: 0 };
  const k = r.steps.findIndex((s) => s.m > along + 4);
  const step = r.steps[k < 0 ? r.steps.length - 1 : k];
  const toStep = Math.max(0, step.m - along);
  const left = Math.max(0, r.meters - along);
  const straight = me ? dist([me.lat, me.lon], [stop.lat, stop.lon]) : Infinity;
  if (!nav.arrived && (straight < 30 || (step.kind === 'arrive' && toStep < 20))) {
    nav.arrived = true;
    signal('ok');
    speak(`Приехали. ${place(stop)}`);
    renderPanel();
  }
  if (nav.arrived) {
    fill(bar, h('div', { class: 'nav-turn arrive' }, icon('go-arrive', 40)), h('div', { class: 'nav-words' }, h('b', null, 'На месте'), h('span', null, place(stop))));
  } else if (r.straight) {
    fill(bar, h('div', { class: 'nav-turn' }, icon('nav', 36)), h('div', { class: 'nav-words' }, h('b', null, navMeters(straight)), h('span', null, 'Дорогу не нашёл: держи к дому по карте')));
  } else {
    fill(bar, h('div', { class: 'nav-turn' }, icon('go-' + step.kind, 40)), h('div', { class: 'nav-words' }, h('b', null, navMeters(toStep)), h('span', null, turnText(step))));
    // the voice: once from afar, once just before the turn
    const id = k + ':' + Math.round(step.m);
    if (step.kind !== 'arrive') {
      if (toStep <= 45 && !nav.said.has(id + 'n')) {
        nav.said.add(id + 'n');
        nav.said.add(id + 'f');
        speak(turnText(step));
      } else if (toStep <= 300 && toStep > 90 && !nav.said.has(id + 'f')) {
        nav.said.add(id + 'f');
        speak(`Через ${sayMeters(toStep)} ${turnText(step).toLowerCase()}`);
      }
    }
  }
  const sec = r.seconds && r.meters ? (r.seconds * left) / r.meters : left / 7;
  const out = $('nav-left');
  if (out) out.textContent = `Осталось ${navMeters(left)}, около ${Math.max(1, Math.round(sec / 60))}${NB}мин`;
}

/** Google Maps, for when the app's own leading is not wanted. */
function navHref(stop) {
  const to = target(stop);
  const byName = stop.rough && stop.num ? `${stop.street} ${stop.num}, ${[stop.pc, stop.city || db.city].filter(Boolean).join(' ')}` : '';
  const where = byName ? encodeURIComponent(byName) : `${to.lat.toFixed(6)},${to.lon.toFixed(6)}`;
  return `https://www.google.com/maps/dir/?api=1&destination=${where}&travelmode=driving`;
}

/** The panel under the map while leading: the stop, what to hand over there, and "Отдал". */
function navPanel(panel) {
  const stop = navStop();
  if (nav.free) {
    // a house off the run: where it is and how far, a way to stop
    fill(panel,
      h('div', { class: 'label' }, h('div', { class: 'l-top solo' }, h('span', { class: 'l-addr' }, h('b', null, place(stop)), h('span', { id: 'nav-left' }, nav.route ? '' : 'Считаю дорогу')))),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: stopNav }, icon('stop', 20), 'Стоп'),
        h('a', { class: 'link', href: navHref(stop), target: '_blank', rel: 'noopener' }, 'Google Maps')),
    );
    updateNav();
    return;
  }
  const parcels = stop.parcels.filter((p) => p.st !== 'done');
  const voice = state.settings.voice !== false;
  const left = runStops().filter((s) => !s.done).length;
  fill(
    panel,
    labelCard(stop, runStops().length, h('span', { id: 'nav-left' }, nav.route ? '' : 'Считаю дорогу'), () => renderPanel()),
    h('p', { class: 'hint' }, left > 1 ? `После него ещё ${addrs(left - 1)}` : 'Последний адрес рейса'),
    stopTags(stop),
    stop.num ? noteChip(stop, () => renderPanel()) : null,
    target(stop).mine ? h('p', { class: 'hint' }, 'Веду к входу, который отметили курьеры.') : null,
    handRow(stop, { done: left > 1 ? 'Отдал, дальше' : 'Отдал', leading: true }),
    h('div', { class: 'nav-foot' },
      h('button', { class: 'link', type: 'button', 'aria-pressed': String(voice), onclick: () => { state.settings.voice = !voice; store.save(state); if (!voice) speak('Голос включён'); else speechSynthesis.cancel(); renderPanel(); } }, icon(voice ? 'sound' : 'mute', 18), voice ? 'Голос включён' : 'Голос выключен'),
      h('a', { class: 'link', href: navHref(stop), target: '_blank', rel: 'noopener' }, 'Google Maps'),
    ),
  );
  updateNav();
}

/** The marks of all the parcels of a stop still to hand over, as chips. */
function stopTags(s) {
  const tags = new Set();
  const memos = [];
  for (const p of s.parcels) {
    if (p.st === 'done') continue;
    for (const t of p.tags || []) tags.add(t);
    if (p.memo) memos.push(s.parcels.length > 1 ? `№${p.no}: ${p.memo}` : p.memo);
    // brought back from an earlier run: what went wrong there last time
    if (p.fail) memos.unshift('прошлый раз: ' + failText(p).toLowerCase());
    // left for a second go in this run
    if (p.retry && p.st === 'run') memos.unshift('второй заход: ' + (FAIL_NAME.get(p.retry) || '').toLowerCase() + (p.failNote ? ` (${p.failNote})` : ''));
  }
  return tagChips({ tags: [...tags], memo: memos.join('; ') });
}

function reverseRun() {
  const todo = runStops().filter((s) => !s.done).map((s) => s.key).reverse();
  applyOrder(todo, { line: null, road: false, fixed: 0, pins: {} });
  commit();
  reroute({ keep: true });
}

// where the addresses usually fall in a run (js/habit.js), kept apart from the parcels: "Начать заново" keeps it
const HABIT = 'paczki.habit.v1';
let habitCache;
function habitBook() {
  if (habitCache === undefined) {
    try {
      habitCache = JSON.parse(localStorage.getItem(HABIT)) || null;
    } catch {
      habitCache = null;
    }
  }
  return habitCache;
}
function saveHabit(book) {
  habitCache = book;
  try {
    localStorage.setItem(HABIT, JSON.stringify(book));
  } catch {}
}

function finishRun() {
  const all = runParcels();
  // a house left for a second go and not come back to: not handed over, for the reason said the first time
  const again = all.filter((p) => p.st === 'run' && p.retry);
  const back = all.filter((p) => p.st === 'run').length - again.length;
  const failed = all.filter((p) => p.st === 'done' && p.fail).length + again.length;
  const gone = all.length - back - failed;
  ask({
    title: 'Завершить рейс',
    text: `Отдано: ${packs(gone)}.` + (failed ? ` Не отдано: ${packs(failed)}, вернутся в кучу с причиной.` : '') + (back ? ` Не объехал: ${packs(back)}, они вернутся в кучу, их можно взять в следующий рейс.` : '') + ' Рейс попадёт в отчёт за день.',
    yes: 'Завершить рейс',
    then: () => {
      dayTrack.note('end', `рейс закрыт: отдано ${packs(gone)}` + (failed ? `, не отдано ${packs(failed)}` : '') + (back ? `, не объехал ${packs(back)}` : ''));
      stopNav();
      for (const p of again) {
        if (p.st !== 'run' || !p.retry) continue;
        p.st = 'done';
        p.fail = p.retry;
        p.failT = Date.now();
        delete p.retry;
      }
      const sum = runSum();
      delete sum.left;
      dayLog().runs.push(sum);
      // the order the stops were handed over in is remembered, for telling later where an address goes in the van
      const handed = runStops()
        .filter((s) => s.done && !s.failed)
        .map((s, i) => ({ key: s.key, street: s.parcels[0].s || '', t: Math.max(...s.parcels.map((p) => p.doneT || 0)), i }))
        .sort((a, b) => a.t - b.t || a.i - b.i);
      saveHabit(learn(habitBook(), handed));
      // the parcels not handed over go back to the heap with their reason
      for (const p of state.parcels) if (p.st === 'done' && p.fail) p.st = 'pool';
      state.parcels = state.parcels.filter((p) => p.st !== 'done');
      dropOldPhotos();
      for (const p of state.parcels) if (p.st === 'run') p.st = 'pool';
      state.run = null;
      scanMode = 'add';
      routeToken++;
      commit();
      pushLive(); // the office sees the run closed
      setTab(poolParcels().length ? 'map' : 'scan');
    },
  });
}

/**
 * The order of loading the van: the reverse of handing over. The parcel handed over last goes in first, deep by
 * the cab; the one handed over first goes in last, by the back door. Parcels of one address stay together.
 */
function loadList(todo) {
  const order = [];
  for (const s of todo) for (const p of s.parcels) if (p.st !== 'done') order.push({ p, s });
  const n = order.length;
  const total = todo.length ? todo[todo.length - 1].no : 0;
  const parts = ['В глубину, к кабине', 'Середина буса', 'К задней двери'];
  const partOf = (i) => (n < 6 ? -1 : i < n / 3 ? 0 : i < (2 * n) / 3 ? 1 : 2);
  const items = [];
  let was = null;
  order
    .slice()
    .reverse()
    .forEach(({ p, s }, i) => {
      const part = partOf(i);
      if (part !== was && part >= 0) items.push(h('li', { class: 'load-part' }, parts[part]));
      was = part;
      const when = n < 2 ? '' : i === 0 ? 'отдаёшь последней' : i === n - 1 ? 'отдаёшь первой' : '';
      items.push(
        h('li', { class: 'load-row' },
          h('span', { class: 'load-no' }, String(i + 1)),
          h('span', { class: 'load-text' },
            h('b', null, place(s) + (p.apt ? `, кв. ${p.apt}` : '')),
            h('small', null, `пачка №${p.no} · адрес ${s.no} из ${total}`, when ? h('em', null, ' · ' + when) : null),
          ),
          boxCell(p, () => renderRun()),
        ),
      );
    });
  return h('ol', { class: 'load-list', 'aria-label': 'Порядок погрузки' }, items);
}

/**
 * The van seen from above, cab at the top and the back doors at the bottom, in three bands: which addresses go
 * deep by the cab, which in the middle and which by the door. The same split as the list under it.
 */
function vanCard(todo) {
  const order = [];
  for (const s of todo) for (const p of s.parcels) if (p.st !== 'done') order.push(s);
  const n = order.length;
  if (n < 6) return null;
  const bands = [[], [], []];
  order.slice().reverse().forEach((s, i) => bands[i < n / 3 ? 0 : i < (2 * n) / 3 ? 1 : 2].push(s));
  const names = ['У кабины', 'Середина', 'У двери'];
  const zones = bands.map((list, k) => {
    const nos = list.map((s) => s.no);
    const lo = Math.min(...nos);
    const hi = Math.max(...nos);
    return h('li', { class: 'vz vz' + k },
      h('b', null, `${k + 1}. ${names[k]}`),
      h('span', null, 'адреса ', h('em', null, lo === hi ? String(lo) : `${lo}–${hi}`), ' · ' + packs(list.length)));
  });
  const svg = `<svg viewBox="0 0 120 230" width="96" height="184" aria-hidden="true" focusable="false">
<rect x="4" y="40" width="8" height="26" rx="3" fill="#15171a"/><rect x="108" y="40" width="8" height="26" rx="3" fill="#15171a"/>
<rect x="4" y="168" width="8" height="26" rx="3" fill="#15171a"/><rect x="108" y="168" width="8" height="26" rx="3" fill="#15171a"/>
<rect x="0" y="34" width="6" height="12" rx="2" fill="#15171a"/><rect x="114" y="34" width="6" height="12" rx="2" fill="#15171a"/>
<path d="M14 40 Q14 6 60 6 Q106 6 106 40 V222 H14 Z" fill="#fff" stroke="#15171a" stroke-width="3"/>
<path d="M24 32 Q26 14 60 14 Q94 14 96 32 Z" fill="#d9dde2" stroke="#15171a" stroke-width="2"/>
<rect x="20" y="52" width="80" height="52" rx="5" fill="#ffd23f"/>
<rect x="20" y="110" width="80" height="52" rx="5" fill="#e4e7ea"/>
<rect x="20" y="168" width="80" height="50" rx="5" fill="#e4e7ea"/>
<path d="M60 222 V212" stroke="#15171a" stroke-width="2"/>
<text x="60" y="45" text-anchor="middle" font-size="9" font-weight="700" fill="#15171a" font-family="Onest, Arial, sans-serif">кабина</text>
</svg>`;
  const pic = h('span', { class: 'van-pic' });
  pic.innerHTML = svg;
  return h('section', { class: 'van', 'aria-label': 'Куда класть в бусе' }, pic, h('ol', { class: 'van-zones' }, ...zones, h('li', { class: 'vz-end' }, 'задние двери')));
}

/** While the order is still being worked out along the roads, the list may change: say so. */
function routingHint(todo) {
  return !state.run.road && todo.length > 1 && todo.length <= 150 ? h('p', { class: 'hint', role: 'status' }, 'Порядок ещё уточняется по дорогам: подожди пару секунд, список обновится сам.') : null;
}

/** "Поехали": the loading is done, the app's own navigator leads to the first address and on from it. */
function letsGo(todo) {
  dayTrack.note('go', `рейс: ${packs(todo.reduce((n, s) => n + s.parcels.length, 0))}, ${addrs(todo.length)}`);
  state.run.load = false;
  commit();
  pushLive();
  if (todo.length) startNav(todo[0].key);
}

function renderRun() {
  const box = $('run');
  if (!state.run && db.sorting) {
    const n = state.parcels.filter((p) => p.st !== 'done').length;
    const ids = pileIds();
    fill(
      box,
      h(
        'div',
        { class: 'empty' },
        h('div', { class: 'empty-art' }, icon('route', 38)),
        h('h1', null, n ? `Разобрано: ${packs(n)}` : 'Куча пустая'),
        h('div', { class: 'pile-tabs' }, ...ids.map((z) => h('button', { type: 'button', class: 'pile-tab z' + db.markOf(z), onclick: () => openPiles(z) }, h('b', null, db.markOf(z)), h('span', null, zoneTitle(z) + ' · ' + pileOf(z).length)))),
        pileOf('').length ? h('p', { class: 'hint' }, `Ни в один район: ${packs(pileOf('').length)}`) : null,
        h('p', { class: 'lead' }, n ? 'Разложил кучи? Нажми, и для каждого района будет порядок от склада: первая точка для Buttermile и что класть в начало буса, а что к двери.' : 'Снимай пачки: приложение крупно напишет, в чью кучу каждая.'),
        h('button', { class: 'btn primary wide', type: 'button', onclick: () => (n ? openPiles() : setTab('scan')) }, n ? 'Разобрал пачки' : 'Снимать этикетки'),
      ),
    );
    return;
  }
  if (!state.run && ownPool().length) {
    // Before the run: every parcel of his own, with the photo of its box, and one key that makes the route.
    const own = ownPool().slice().sort((a, b) => label(a).localeCompare(label(b), 'pl', { numeric: true }));
    const boxed = own.filter((p) => p.ph === 2).length;
    const aliens = alienPool().length;
    fill(box,
      h('div', { class: 'run-head' },
        h('div', { class: 'run-top' }, h('h1', null, 'Мои пачки'), h('span', { class: 'run-count' }, `${packs(own.length)}, ${addrs(groupStops(own).length)}`)),
        h('p', { class: 'lead' }, 'Нажми на пачку: фото, метки, место на карте. Справа — «Фото посылки», чтобы у двери сразу её узнать.'),
        h('p', { class: 'hint' }, `Посылки сфотканы: ${boxed} из ${own.length}` + (aliens ? `. Не из твоего района: ${packs(aliens)}, они на карте.` : '.')),
      ),
      h('ol', { class: 'load-list pool-list', 'aria-label': 'Мои пачки' }, ...own.map((p) =>
        h('li', { class: 'load-row' },
          h('span', { class: 'load-no' }, String(p.no)),
          h('button', { class: 'load-text pool-tap', type: 'button', onclick: () => openPhoto(p, () => renderRun()) },
            h('b', null, label(p)),
            h('small', null, `пачка №${p.no}` + (p.rough ? ' · ' + roughText(p) : '') + (tagText(p) ? ' · ' + tagText(p) : ''))),
          boxCell(p, () => renderRun()),
        ))),
      h('div', { class: 'go-dock' },
        h('button', { class: 'btn go wide', type: 'button', onclick: takeAll }, icon('route', 22), `Построить маршрут: ${packs(own.length)}`)),
    );
    return;
  }
  if (!state.run) {
    const n = poolParcels().length;
    fill(box,
      h(
        'div',
        { class: 'empty' },
        h('div', { class: 'empty-art' }, icon('route', 38)),
        h('h1', null, 'Рейса пока нет'),
        h('p', { class: 'lead' }, n ? `В куче ${packs(n)}, но ни одной из твоего района. Они на карте.` : 'Сними этикетки своих пачек на погрузке. Потом здесь будет их список и кнопка «Построить маршрут».'),
        h('button', { class: 'btn primary wide', type: 'button', onclick: () => setTab(n ? 'map' : 'scan') }, n ? 'Открыть карту' : 'Снимать этикетки'),
        dayLog().runs.length ? h('button', { class: 'btn wide', type: 'button', onclick: openReport }, icon('list', 20), `Отчёт за день (рейсов: ${dayLog().runs.length})`) : null,
      ),
    );
    return;
  }

  const stops = runStops();
  const todo = stops.filter((s) => !s.done);
  const done = stops.filter((s) => s.done);
  const given = done.filter((s) => !s.failed).length;
  const failedN = done.length - given;
  const left = todo.reduce((n, s) => n + s.parcels.filter((p) => p.st !== 'done').length, 0);
  const way = state.run.meters ? ` Путь ${far(state.run.meters)}${state.run.road ? ' с учётом дорог' : ' по прямой'}.` : '';
  const again = () => renderRun();
  const meta = (s) => s.parcels.map((p) => `№${p.no}` + (p.apt ? ` · кв. ${p.apt}` : '')).join(', ') + (roughText(s) ? ' · ' + roughText(s) : '');
  // a stop that is not of the district says so in the same red as on the map
  const alien = (s) => (s.far ? h('span', { class: 'stop-far' }, icon('away', 16), (s.zone ? `Не твой: район ${s.zone}` : 'Не из твоего района') + (s.pc && s.num ? ', ' + pcText(s.pc) : '')) : null);
  const addNote = (s) => h('button', { class: 'link', type: 'button', onclick: () => openNote(s, again) }, 'Заметка к дому');
  // a stop that stands only about where its house is: the address can be set right from here
  const setRight = (s) => {
    const p = s.done ? null : s.parcels.find((x) => x.rough && x.st !== 'done');
    return p ? h('button', { class: 'link', type: 'button', onclick: () => openFix(jobOf(p)) }, 'Уточнить адрес') : null;
  };

  const pins = state.run.pins || {};
  const nailed = (s) => !s.done && Number.isFinite(pins[s.key]);
  const nailedN = todo.filter(nailed).length;
  const item = (s) => {
    const open = expanded === s.key;
    const note = s.num ? noteOf(s) : '';
    const at = todo.indexOf(s); // place among the stops still to do, 0 being the next one
    const main = [
      h(
        'button',
        { class: 'stop-tap', type: 'button', 'aria-expanded': String(open), onclick: () => { expanded = open ? '' : s.key; renderRun(); } },
        h('span', { class: 'stop-addr' }, place(s)),
        h('span', { class: 'stop-meta' }, meta(s)),
        alien(s),
        s.done ? null : stopTags(s),
        s.done && s.parcels.some((p) => p.fail) ? h('span', { class: 'stop-far' }, icon('cross', 16), 'Не отдал: ' + [...new Set(s.parcels.filter((p) => p.fail).map(failText))].join('; ')) : null,
        note && !open ? h('span', { class: 'stop-key' }, icon('key', 16), note) : null,
        nailed(s) ? h('span', { class: 'stop-nail' }, icon('lock', 15), `закреплён №${s.no}`) : null,
      ),
    ];
    if (open) {
      if (!s.done) main.push(h('div', { class: 'label' }, parcelLines(s, again), firmStrip(s, again), photoStrip(s, again)));
      main.push(setRight(s));
      if (s.num) main.push(noteChip(s, again) || addNote(s));
      if (s.done) main.push(h('div', { class: 'stop-act' }, h('button', { class: 'btn', type: 'button', onclick: () => deliver(s.key, false) }, 'Вернуть в рейс')));
      else {
        main.push(handRow(s));
        // the courier's own order: one key; where to put the stop is chosen in its sheet (or the row is dragged)
        main.push(h('button', { class: 'btn wide stop-move', type: 'button', disabled: todo.length < 2, onclick: () => askPlace(s, done.length, todo.length) }, icon('swap', 20), 'Переставить'));
        if (nailed(s)) main.push(h('button', { class: 'btn wide', type: 'button', onclick: () => { unpin(s.key); toast(`${place(s)} больше не закреплён`); } }, icon('lock', 20), 'Открепить'));
      }
    }
    const mine = nailed(s);
    return h('li', { class: 'stop' + (s.done ? ' done' : '') + (s.failed ? ' failed' : '') + (mine ? ' mine' : ''), 'data-key': s.key }, h('div', { class: 'stop-no' }, s.failed ? icon('cross', 22) : s.done ? icon('check', 22) : String(s.no)), h('div', { class: 'stop-main' }, main), s.done ? null : h('span', { class: 'stop-grip', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')));
  };
  const tool = (ico, text, fn) => h('button', { class: 'tool', type: 'button', onclick: fn }, icon(ico, 18), text);
  const share = stops.length ? Math.round((done.length / stops.length) * 100) : 0;

  // a run just made: first the van is loaded by the list, then "Поехали"
  if (state.run.load && !done.length && todo.length) {
    const go = h('button', { class: 'btn go wide', type: 'button', onclick: () => letsGo(todo) }, icon('nav', 22), 'Поехали');
    fill(box,
      h('div', { class: 'run-head' },
        h('div', { class: 'run-top' }, h('h1', null, 'Погрузка'), h('span', { class: 'run-count' }, `${packs(left)}, ${addrs(todo.length)}`)),
        h('p', { class: 'lead' }, 'Клади по списку сверху вниз: первая — в глубину к кабине, последняя — у задней двери. Кладёшь пачку — нажми справа «Фото посылки» и сфоткай её целиком.'),
        routingHint(todo),
        h('button', { class: 'link', type: 'button', onclick: () => { state.run.load = false; commit(); } }, 'Показать рейс по адресам'),
      ),
      vanCard(todo),
      loadList(todo),
      // one "Поехали", always in reach: it stays above the tabs while the list scrolls under it
      h('div', { class: 'go-dock' }, go),
    );
    return;
  }

  fill(box,
    h(
      'div',
      { class: 'run-head' },
      h('div', { class: 'run-top' }, h('h1', null, todo.length ? 'Рейс' : 'Всё отдано'), dayTrack.on ? h('button', { class: 'rec-dot', type: 'button', 'aria-label': 'Идёт запись маршрута', onclick: openTrack }, 'запись') : null, h('span', { class: 'run-count' }, `отдано ${given} из ${stops.length}` + (failedN ? `, не отдано ${failedN}` : ''))),
      // one tick per address in the order of the run: green handed over, red not, yellow the one to go to now
      h('div', { class: 'ticks', role: 'progressbar', 'aria-label': 'Сколько адресов отдано', 'aria-valuemin': '0', 'aria-valuemax': String(stops.length), 'aria-valuenow': String(done.length), 'data-share': String(share) },
        ...[...done, ...todo].map((s, i) => h('i', { class: s.done ? (s.failed ? 'x' : 'o') : i === done.length ? 'c' : '' }))),
      h('p', { class: 'hint' }, todo.length ? `Осталось ${addrs(todo.length)}, ${packs(left)}.${way}` : `Отдано ${packs(runParcels().length)} на ${onAddrs(done.length)}.`),
      todo.length ? null : h('button', { class: 'btn go wide', type: 'button', onclick: finishRun }, 'Завершить рейс'),
    ),
    // the order was changed by hand: the app offers to work the whole run out again, or to keep it so
    state.run.redo && todo.length > 2
      ? h('section', { class: 'redo', role: 'status' },
        h('b', null, 'Порядок изменился'),
        h('span', null, nailedN ? `Оптимизировать маршрут? Закреплённые тобой адреса (${todo.filter(nailed).slice(0, 4).map((s) => '№' + s.no).join(', ')}${nailedN > 4 ? '…' : ''}) останутся на своих местах, остальные приложение пересчитает вокруг них.` : 'Оптимизировать маршрут? Приложение заново посчитает самый короткий объезд всех адресов.'),
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', onclick: freeOrder }, icon('route', 20), 'Оптимизировать'),
          h('button', { class: 'btn', type: 'button', onclick: () => { state.run.redo = false; commit(); } }, 'Оставить как есть')))
      : null,
    // the next stop first, where the eye lands; then the three after it; the whole run on demand
    todo.length ? nowCard(todo[0], stops.length, again, [setRight(todo[0]), todo[0].num && !noteOf(todo[0]) ? addNote(todo[0]) : null]) : null,
    todo.length > 1 ? nextBlock(todo.slice(1, 4), todo[0], todo.length - 1) : null,
    runAll || !todo.length ? h('div', { class: 'run-all', id: 'run-all' },
      todo.length > 1 ? h('div', { class: 'run-tools' }, tool('locate', 'От меня', fromMe), tool('swap', 'Развернуть', reverseRun), tool('map', 'На карте', () => { setTab('map'); fitStops(todo); }), tool('box', 'Погрузка', () => openSheet({ title: 'Погрузка', body: [h('p', { class: 'hint' }, 'Сверху вниз: первая — в глубину к кабине, последняя — у задней двери.'), loadList(todo)] }))) : null,
      nailedN && todo.length > 1
        ? h('div', { class: 'mine-note' }, h('span', { class: 'hint' }, nailedN === 1 ? 'Закреплён тобой 1 адрес. При оптимизации он остаётся на своём месте.' : `Закреплено тобой: ${addrs(nailedN)}. При оптимизации они остаются на своих местах.`), h('button', { class: 'link', type: 'button', onclick: clearPins }, 'Убрать мои закрепления'))
        : null,
      todo.length > 1 ? dragList(h('ol', { class: 'stops' }, todo.slice(1).map(item)), (key, i) => moveStop(key, i + 1, false)) : null,
      todo.length > 2 && !nailedN ? h('p', { class: 'hint run-tip' }, 'Поменять порядок: удерживай адрес и тащи на нужное место, он закрепится там. Потом «Оптимизировать» пересчитает остальные адреса вокруг него.') : null,
      done.length ? h('h2', { class: 'run-sub' }, `Отдано: ${done.length}`) : null,
      done.length ? h('ol', { class: 'stops' }, done.map(item)) : null,
    ) : null,
    h('div', { class: 'run-foot' },
      h('button', { class: 'btn wide', type: 'button', onclick: openReport }, icon('list', 20), 'Отчёт за день'),
      todo.length ? h('button', { class: 'btn danger wide', type: 'button', onclick: finishRun }, 'Завершить рейс') : null,
    ),
  );
}

let runAll = false; // the whole run is open under "Дальше"

/** The stop to go to now: number, address, flat / entrance / floor in large cells, marks, photo, and the keys. */
function nowCard(s, total, after, extra = []) {
  const left = s.parcels.filter((p) => p.st !== 'done');
  const apts = [...new Set(left.map((p) => p.apt || ''))];
  const gap = me ? dist([me.lat, me.lon], [s.lat, s.lon]) : 0;
  const sub = [packs(left.length), gap ? far(gap) + ' от тебя' : '', roughText(s)].filter(Boolean).join(' · ');
  // one flat: its facts in three cells; several: the rows of the label, one per flat
  let facts = null;
  if (apts.length === 1 && s.num && (!s.far || s.zone)) {
    const info = apts[0] ? flatInfo(s, apts[0]) : '';
    let door = '—', floor = '—';
    for (const t of info ? info.split(', ') : []) {
      if (/^подъезд /.test(t)) door = t.slice(8);
      else if (/этаж|партер/.test(t)) floor = t.replace(/^примерно /, '≈').replace(' этаж', '');
    }
    const cell = (word, value, go) => h(go ? 'button' : 'div', { class: 'fact', type: go ? 'button' : null, onclick: go }, h('small', null, word), h('b', null, value));
    const edit = apts[0] ? () => openFlat(s, apts[0], after) : null;
    facts = h('div', { class: 'facts' }, cell('квартира', apts[0] || 'нет', null), cell('подъезд', door, edit), cell('этаж', floor, edit));
  }
  const code = apts.length === 1 && apts[0] ? (flatInfo(s, apts[0]).match(/код ([^,]+)/) || [])[1] : '';
  return h('section', { class: 'now', 'aria-label': 'Сейчас' },
    h('div', { class: 'now-tag' }, 'Сейчас'),
    h('div', { class: 'now-head' },
      h('div', { class: 'now-no' }, String(s.no), h('small', null, `из ${total}`)),
      h('div', null, h('div', { class: 'now-addr' }, place(s)), h('div', { class: 'now-sub' }, sub))),
    s.far ? h('span', { class: 'stop-far' }, icon('away', 16), s.zone ? `Это ${db.numOf(s.zone)}` : 'Не наша') : null,
    facts || parcelLines(s, after),
    code ? h('div', { class: 'now-code' }, icon('key', 18), 'код ' + code) : null,
    stopTags(s),
    s.num ? noteChip(s, after) : null,
    firmStrip(s, after),
    photoStrip(s, after),
    handRow(s),
    ...extra,
  );
}

/** "Дальше": the next few stops, small; a tap opens one; the whole run opens under them. */
function nextBlock(list, from, rest) {
  let prev = [from.lat, from.lon];
  const rows = list.map((s) => {
    const left = s.parcels.filter((p) => p.st !== 'done');
    const gap = dist(prev, [s.lat, s.lon]);
    prev = [s.lat, s.lon];
    const tags = [...new Set(left.flatMap((p) => p.tags || []))].map((t) => TAG_NAME.get(t) || t);
    const nail = Number.isFinite((state.run.pins || {})[s.key]) ? 'закреплён' : '';
    const meta = [nail, left.map((p) => (p.apt ? `кв. ${p.apt}` : '')).filter(Boolean).join(', ') || (s.num ? 'без квартиры' : ''), ...tags].filter(Boolean).join(' · ');
    return h('button', { class: 'next-row', type: 'button', onclick: () => openStop(s.key) },
      h('span', { class: 'next-n' }, String(s.no)),
      h('span', { class: 'next-main' }, h('b', null, place(s)), meta ? h('small', null, meta) : null),
      h('span', { class: 'next-d' }, h('b', null, far(gap)), packs(left.length)));
  });
  return h('section', { class: 'next-block', 'aria-label': 'Дальше' },
    h('div', { class: 'next-h' }, h('b', null, 'Дальше'),
      h('button', { class: 'link', type: 'button', onclick: () => { runAll = !runAll; renderRun(); if (runAll) setTimeout(() => { const el = $('run-all'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 50); } }, runAll ? 'Свернуть' : `Весь рейс · ещё ${rest}`)),
    ...rows);
}

// ---------- "Пачки": every parcel of the day ----------

let parcelFind = '';
let parcelShow = 'all';

function renderParcels() {
  const box = $('parcels');
  const all = state.parcels.filter((p) => db.sorting || !p.far || p.st !== 'pool');
  const stateOf = (p) => (p.st === 'done' ? (p.fail ? 'fail' : 'done') : p.st === 'run' ? 'run' : 'pool');
  const order = new Map(state.run ? runStops().filter((s) => !s.done).map((s, i) => [s.key, i]) : []);
  const nowKey = state.run ? (runStops().find((s) => !s.done) || {}).key : '';
  const rank = (p) => (p.st === 'done' ? 2e6 : p.st === 'run' && order.has(keyOf(p)) ? order.get(keyOf(p)) : 1e6);
  const counts = { all: all.length, run: 0, done: 0, nophoto: 0 };
  for (const p of all) {
    if (p.st === 'run') counts.run++;
    if (p.st === 'done') counts.done++;
    if (p.ph !== 2 && p.st !== 'done') counts.nophoto++;
  }
  const want = fold(parcelFind.trim());
  const shown = all
    .filter((p) => parcelShow === 'all' || (parcelShow === 'run' && p.st === 'run') || (parcelShow === 'done' && p.st === 'done') || (parcelShow === 'nophoto' && p.ph !== 2 && p.st !== 'done'))
    .filter((p) => !want || String(p.no) === want || fold(label(p)).includes(want))
    // in the order he drives: the one now first, then the run, then those not in it, the handed over last
    .sort((a, b) => rank(a) - rank(b) || a.no - b.no);
  const word = { run: 'в рейсе', pool: 'не в рейсе', done: 'отдал', fail: 'не отдал' };
  const row = (p) => {
    const st = keyOf(p) === nowKey && p.st === 'run' ? 'now' : stateOf(p);
    const ph = p.ph ? h('img', { class: 'prow-ph', alt: '' }) : h('span', { class: 'prow-ph none' }, icon('camera', 20));
    if (p.ph) photos.get(p.id).then((url) => { if (url) ph.src = url; });
    const tags = tagText(p);
    const meta = [p.apt ? `кв. ${p.apt}` : 'без кв.', tags, p.st === 'done' && p.fail ? failText(p).toLowerCase() : ''].filter(Boolean).join(' · ');
    return h('button', { class: 'prow', type: 'button', onclick: () => openPhoto(p, renderParcels) },
      ph,
      h('span', { class: 'prow-main' }, h('b', null, `№${p.no} · ${place(p)}`), h('small', null, meta)),
      h('span', { class: 'prow-st ' + st }, st === 'now' ? 'сейчас' : word[st]));
  };
  const input = h('input', { class: 'psearch-in', type: 'search', placeholder: 'Адрес или номер пачки', value: parcelFind, 'aria-label': 'Найти пачку' });
  input.addEventListener('input', () => {
    parcelFind = input.value;
    const at = input.selectionStart;
    renderParcels();
    const again = $('parcels').querySelector('.psearch-in');
    again.focus();
    again.setSelectionRange(at, at);
  });
  const chip = (id, text) => h('button', { class: 'pf' + (parcelShow === id ? ' on' : ''), type: 'button', onclick: () => { parcelShow = id; renderParcels(); } }, `${text} ${counts[id]}`);
  fill(box,
    h('div', { class: 'run-head' }, h('div', { class: 'run-top' }, h('h1', null, 'Пачки'), h('span', { class: 'run-count' }, `${packs(all.length)} сегодня`))),
    h('label', { class: 'psearch' }, icon('search', 20), input),
    h('div', { class: 'pfilters' }, chip('all', 'Все'), chip('run', 'В рейсе'), chip('done', 'Отдал'), chip('nophoto', 'Без фото')),
    shown.length
      ? h('div', { class: 'plist', id: 'parcel-list' }, ...shown.slice(0, 200).map(row))
      : h('p', { class: 'hint' }, all.length ? 'Ничего не нашёл.' : 'Пачек пока нет. Сними этикетки на погрузке.'),
    shown.length > 200 ? h('p', { class: 'hint' }, `Показаны первые 200 из ${shown.length}. Уточни поиск.`) : null,
    h('button', { class: 'pfab', type: 'button', onclick: () => setTab('scan') }, icon('scan', 22), 'Добавить пачку'),
  );
}

// ---------- "Ещё" ----------

function renderMore() {
  const row = (ico, title, note, onclick, cls = '') => h('button', { class: 'more-row' + (cls ? ' ' + cls : ''), type: 'button', onclick }, icon(ico, 22), h('span', null, h('b', null, title), note ? h('small', null, note) : null));
  const runs = dayLog().runs.length;
  fill($('more'),
    h('div', { class: 'run-head' }, h('div', { class: 'run-top' }, h('h1', null, 'Ещё'))),
    profile ? h('div', { class: 'more-me' }, h('b', null, profile.name || profile.login), h('small', null, [ROLE_NAME[profile.role] || '', homeNums(db.home)].filter(Boolean).join(' · '))) : null,
    h('div', { class: 'more-list' },
      row('list', 'Отчёт за день', runs ? `рейсов: ${runs}` : 'что отдано и что нет', openReport),
      row('settings', 'Настройки', 'тема, звук, карта, чтение этикеток', openSettings),
      isAdmin() ? row('key', 'Кабинет управляющего', 'люди, рейсы вживую, отчёты', () => { location.href = './admin.html'; }) : null,
      profile ? row('away', 'Выйти', profile.login, logOut, 'bad') : row('key', 'Войти', '', () => askHome()),
    ),
  );
}

// ---------- settings ----------

let installEvent = null;

/**
 * A label the app draws itself, for a house of the district. Reading it tries everything a real label
 * goes through: the key, the request, the answer and the house in the address base.
 */
function sampleLabel() {
  const plain = (s) => [...s.nums.keys()].find((n) => /^\d+$/.test(n));
  // a short one-word street name fits the label and cannot be confused with a neighbour
  const street = db.streets.filter((s) => plain(s) && !/\s/.test(s.name)).sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))[0] || db.streets.find(plain) || db.streets[0];
  const num = plain(street) || [...street.nums.keys()][0];
  const c = document.createElement('canvas');
  c.width = 960;
  c.height = 560;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, c.width, c.height);
  g.strokeStyle = '#000000';
  g.lineWidth = 4;
  g.strokeRect(22, 22, c.width - 44, c.height - 44);
  g.fillStyle = '#000000';
  g.font = '30px Arial, sans-serif';
  g.fillText('Odbiorca', 60, 100);
  g.font = 'bold 52px Arial, sans-serif';
  g.fillText('PACZKA PROBNA', 60, 190);
  g.fillText(`ul. ${street.name} ${num} m. 7`, 60, 270);
  g.fillText(`${[...street.postcodes][0] || ''} ${db.city}`.trim(), 60, 350);
  g.font = '30px Arial, sans-serif';
  g.fillText('Nr paczki 000000000000', 60, 460);
  return { canvas: c, street, num };
}

/**
 * Send Claude the sample label with this key. Costs as much as one real label.
 * Returns { ok, text } on an answer; a failure is thrown as it came (ReadError).
 */
async function proveClaude(apiKey) {
  const sample = sampleLabel();
  const t0 = performance.now();
  const fields = await aiRead(sample.canvas, { apiKey, model: state.settings.model, streets: db.streets.map((s) => s.name), city: db.city });
  const sec = ((performance.now() - t0) / 1000).toFixed(1).replace('.', ',');
  const res = resolveFields(fields, db);
  const ok = res.status === 'ok' && res.best.street === sample.street && res.best.num === sample.num;
  const read = [fields.street, fields.building].filter(Boolean).join(' ') || 'ничего';
  return { ok, text: ok ? `Claude работает: пробную этикетку прочитал за ${sec}${NB}с.` : `Claude ответил за ${sec}${NB}с, но на пробной этикетке прочитал «${read}» вместо «${sample.street.name} ${sample.num}». Нажми «Проверить Claude» ещё раз.` };
}

const DEAD_KEY = 'Ключ сохранён, но Claude его не принимает. Вставь новый ключ из Claude Console.';

function openSettings() {
  const key = store.getKey();
  const keyState = h('p', { class: 'state', role: 'status' });
  const say = (text, kind = '') => {
    keyState.className = 'state' + (kind ? ' ' + kind : '');
    keyState.textContent = text;
  };
  const input = h('input', { class: 'input', id: 'key-input', type: 'password', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: key ? 'ключ сохранён' : 'sk-ant-…' });
  const saveKey = h('button', { class: 'btn primary', type: 'button' }, 'Сохранить ключ');
  const dropKey = h('button', { class: 'btn', type: 'button', hidden: !key }, 'Удалить ключ');
  const proveKey = h('button', { class: 'btn wide', type: 'button', hidden: !key }, 'Проверить Claude');
  const busy = (on) => {
    for (const b of [saveKey, dropKey, proveKey]) b.disabled = on;
  };
  const hasKey = (on) => {
    dropKey.hidden = proveKey.hidden = !on;
    input.placeholder = on ? 'ключ сохранён' : 'sk-ant-…';
  };
  /** How the key is doing right now, in one line. */
  const keyNote = () => {
    if (!store.getKey()) say('Ключа нет: адрес читает сам телефон. Это бесплатно, но медленнее и хуже на мятых и рукописных этикетках.');
    else if (aiPause.kind === 'auth') say(DEAD_KEY, 'bad');
    else if (hardPause()) say('Ключ сохранён, но Claude не читает. ' + aiPause.text, 'bad');
    else if (aiResting()) say('Ключ сохранён, но последний запрос не прошёл. ' + aiPause.text, 'bad');
    else if (aiWorked) say('Ключ сохранён, Claude читает этикетки.', 'ok');
    else say('Ключ сохранён в этом телефоне. Нажми «Проверить Claude», чтобы убедиться, что он читает.');
  };
  keyNote();

  /** One sample label with this key; `fresh` is a key that has just been typed and is not stored yet. */
  const prove = async (apiKey, fresh) => {
    busy(true);
    say('Отправляю Claude пробную этикетку', 'busy');
    try {
      const got = await proveClaude(apiKey);
      if (fresh) store.setKey(apiKey);
      aiFine();
      say(got.text + (fresh && got.ok ? ' Ключ сохранён только в этом телефоне.' : ''), got.ok ? 'ok' : 'bad');
    } catch (e) {
      const wrongKey = e.kind === 'auth';
      // a key Claude turned down is not kept; any other trouble is not the key's fault
      if (fresh && !wrongKey) store.setKey(apiKey);
      if (!fresh || !wrongKey) aiHold(e);
      const why = e.message || 'Запрос к Claude не удался.';
      say(wrongKey ? (fresh ? 'Claude этот ключ не принял. Скопируй его целиком из Claude Console и вставь ещё раз.' : DEAD_KEY) : fresh ? 'Ключ сохранил, но проверка не прошла. ' + why : why, 'bad');
    }
    if (fresh && store.getKey() === apiKey) input.value = '';
    hasKey(!!store.getKey());
    busy(false);
    render();
  };
  saveKey.addEventListener('click', () => {
    const v = input.value.trim();
    if (v) prove(v, true);
    else say('Вставь ключ в поле выше.', 'bad');
  });
  proveKey.addEventListener('click', () => prove(store.getKey(), false));
  dropKey.addEventListener('click', () => {
    store.setKey('');
    aiPause = AI_FREE;
    aiWorked = false;
    hasKey(false);
    say('Ключ удалён из телефона.');
    render();
  });

  const modelState = h('p', { class: 'state bad', role: 'status', hidden: true });
  const model = h('select', { class: 'input', id: 'model-select' }, MODELS.map((m) => h('option', { value: m.id, selected: m.id === state.settings.model }, `${m.name}: ${m.note}`)));
  model.addEventListener('change', async () => {
    const chosen = model.value;
    state.settings.model = chosen;
    store.save(state);
    modelState.hidden = true;
    // a pause that the old model earned does not belong to the new one
    if (aiPause.kind === 'model') {
      aiPause = AI_FREE;
      keyNote();
    }
    render();
    const k = store.getKey();
    if (!k) return;
    try {
      await checkModel(k, chosen);
    } catch (e) {
      if (e.kind !== 'model' || state.settings.model !== chosen) return;
      aiHold(e);
      modelState.textContent = e.message;
      modelState.hidden = false;
      keyNote();
      render();
    }
  });

  const seg = (name, current, items, set) => {
    const box = h('div', { class: 'seg', role: 'group', 'aria-label': name });
    const draw = (now) => fill(box, ...items.map(([value, text]) => h('button', { type: 'button', 'aria-pressed': String(value === now), onclick: () => { set(value); draw(value); } }, text)));
    draw(current);
    return box;
  };
  const block = (title, ...kids) => h('div', { class: 'block' }, title ? h('h3', { class: 'block-title' }, title) : null, kids);
  const toggle = (text, on, set) => h('label', { class: 'check' }, text, h('input', { type: 'checkbox', checked: on, onchange: (e) => set(e.target.checked) }));

  const streets = db.streets.length;
  const houses = db.streets.reduce((n, s) => n + s.nums.size, 0);
  const noted = Object.keys(state.notes).length;
  const offline = h('p', { class: 'hint', role: 'status' }, 'Чтение на телефоне скачивается один раз, около 4 МБ, и потом работает без интернета.');
  const fetchReading = h('button', { class: 'btn', type: 'button', onclick: async (e) => { e.target.disabled = true; offline.textContent = 'Скачиваю чтение на телефон'; offline.textContent = (await Promise.all([warmLocalOcr(), warmCodes()])).every(Boolean) ?'Готово: чтение на телефоне скачано и работает без интернета.' : 'Не скачалось: нет связи. Попробуй ещё раз.'; e.target.disabled = false; } }, 'Скачать чтение на телефон');
  const admin = isAdmin();
  const body = [
    block(
      'Я',
      h('p', { class: 'lead' }, profile ? `${profile.name || profile.login} (${profile.login}), ${ROLE_NAME[profile.role] || profile.role}.` : 'Ты ещё не вошёл.'),
      loggedIn() ? h('p', { class: 'hint' }, db.sorting ? 'Ты сортируешь все районы.' : (db.home.length > 1 ? 'Твои районы: ' : 'Твой район: ') + homeNums() + '. Районы даёт управляющий в кабинете.') : null,
      profile
        ? h('button', { class: 'btn wide', type: 'button', onclick: () => { closeSheet(); logOut(); } }, 'Выйти')
        : h('button', { class: 'btn wide', type: 'button', onclick: () => { closeSheet(); askHome(); } }, 'Войти'),
    ),
    block(
      'Новый день',
      h('button', { class: 'btn danger wide', type: 'button', onclick: askFresh }, 'Начать заново'),
      h('p', { class: 'hint' }, (state.parcels.length ? `Сейчас пачек: ${state.parcels.length}. ` : '') + 'Стирает пачки и рейс, счёт снова с 1. Район, заметки и подъезды остаются.'),
    ),
    db.zones.length > 1 && loggedIn() && admin ? numBlock(block) : null,
    block(
      'Вид',
      seg('Тема', state.settings.theme, [['dark', 'Тёмная'], ['light', 'Светлая'], ['auto', 'Как в телефоне']], (v) => { state.settings.theme = v; store.save(state); applyTheme(); }),
      seg('Карта', state.settings.map === 'osm' ? 'osm' : 'plan', [['plan', 'Схема с номерами домов'], ['osm', 'Обычная карта']], (v) => { state.settings.map = v; store.save(state); syncBase(); syncLayerBtn(); }),
      h('p', { class: 'hint' }, 'Схема нарисована из данных OpenStreetMap и лежит в телефоне: на ней номер каждого дома, подъезды, шлагбаумы и проезды во дворах. Работает без интернета.'),
    ),
    block(
      'Звук',
      toggle('Сигнал при съёмке и проверке', state.settings.sound, (on) => {
        state.settings.sound = on;
        setSound(on);
        store.save(state);
        if (on) {
          wakeSound();
          setTimeout(() => play('ok'), 80);
        }
      }),
      h('p', { class: 'hint' }, 'Короткий сигнал: пачка встала на карту. Двойной: посмотри на экран. В режиме «Проверяю рейс» по звуку слышно, брать пачку или оставить.'),
    ),
    block(
      'Чтение этикеток',
      h('div', { class: 'field' }, h('label', { for: 'key-input' }, 'Ключ Claude API'), input),
      h('div', { class: 'row' }, saveKey, dropKey),
      keyState,
      proveKey,
      h('p', { class: 'hint' }, 'Проверка отправляет Claude этикетку, которую приложение рисует само, и говорит, прочитал ли он её. Она же запускается, когда сохраняешь ключ, и стоит как одна настоящая этикетка.'),
      h('p', { class: 'hint' }, 'Ключ выдаёт Claude Console: platform.claude.com, раздел API keys. Там же стоит поставить лимит расходов. С ключом фото этикетки уходит в Anthropic, и адрес читается точно, даже рукописный.'),
      h('div', { class: 'field' }, h('label', { for: 'model-select' }, 'Модель'), model),
      modelState,
      h('p', { class: 'hint' }, 'Одна этикетка через Claude стоит примерно: Opus 5.5 два цента, Sonnet 5.5 один цент, Haiku 5.5 меньше десятой цента. Если Opus или Sonnet откажется читать фото, запрос сам перейдёт к запасной модели.'),
      h('p', { class: 'hint' }, 'Сначала приложение читает квадратный код этикетки: в нём зашит адрес, это мгновенно, точно и бесплатно. Ниже выбор, кто читает этикетку, если код не разобрался.'),
      seg('Если код не прочитался', ['ai', 'local'].includes(state.settings.engine) ? state.settings.engine : 'auto', [['auto', 'Телефон, Claude в трудных случаях'], ['ai', 'Сразу Claude'], ['local', 'Только телефон']], (v) => { state.settings.engine = v; store.save(state); render(); }),
      toggle('Ловить этикетку самому, без кнопки',state.settings.shoot !== false, (on) => {
        state.settings.shoot = on;
        store.save(state);
        if (on) liveStart();
        else liveStop();
        render();
      }),
      h('p', { class: 'hint' }, tallyText()),
      fetchReading,
      offline,
    ),
    block(
      'Маршрут',
      h('p', { class: 'hint' }, 'Порядок объезда телефон считает сам, по дорогам района, и без интернета. Кроме длины он учитывает односторонние улицы, запреты поворотов, шлагбаумы, развороты и сторону улицы: к дому на большой дороге лучше подъехать так, чтобы он был справа. Соседние дома идут пешком. Адреса и порядок никуда не отправляются.'),
    ),
    block(
      'Подъезды и этажи',
      h('p', { class: 'hint' }, flatsCount()),
      toggle('Спрашивать подъезд и этаж после «Отдал»', state.settings.askFlat !== false, (on) => { state.settings.askFlat = on; store.save(state); }),
      h('p', { class: 'hint' }, 'После «Отдал» приложение один раз спросит подъезд и этаж квартиры и потом покажет их у пачки.'),
      admin
        ? h('button', { class: 'btn wide', type: 'button', onclick: () => { closeSheet(); openFlatsFile(); } }, 'Собрать общую базу для всех')
        : h('button', { class: 'btn wide', type: 'button', onclick: sendFlats }, 'Отправить мои записи администратору'),
      h('p', { class: 'hint' }, admin ? 'Курьеры присылают свои записи сообщением. Ты собираешь их в один файл на GitHub, и через минуту все телефоны видят подъезды и этажи друг друга. Коды домофонов в общий файл не попадают.' : 'Коды домофонов не отправляются: они остаются в этом телефоне.'),
    ),
    block(
      'Заметки к домам',
      h('p', { class: 'hint' }, noted ? `Заметок: ${noted}. Хранятся только в этом телефоне.` : 'Заметка к дому покажется сама, когда сюда придёт следующая пачка.'),
      noted ? h('button', { class: 'btn danger', type: 'button', onclick: () => ask({ title: 'Стереть заметки', text: `Сотрутся заметки ко всем домам (${noted}). Вернуть их будет нельзя.`, yes: 'Стереть заметки', danger: true, then: () => { state.notes = {}; commit(); toast('Заметки стёрты'); } }) }, 'Стереть все заметки') : null,
    ),
  ];
  // a courier sees only what he needs on the way; the look, the sound and the reading are the administrator's
  if (!admin) {
    const own = ['Вид', 'Звук', 'Чтение этикеток', 'Маршрут'];
    for (let i = body.length - 1; i >= 0; i--) {
      const t = body[i] && body[i].querySelector('.block-title');
      if (t && own.includes(t.textContent)) body.splice(i, 1);
    }
    body.push(block('Чтение без интернета', fetchReading, offline));
  }
  if (installEvent) {
    body.push(block('', h('button', { class: 'btn primary wide', type: 'button', onclick: async () => { const ev = installEvent; installEvent = null; closeSheet(); ev.prompt(); } }, 'Поставить на главный экран')));
  }
  const build = h('p', { class: 'hint', role: 'status' }, `Версия ${VERSION}. Обновляется сама.`);
  body.push(
    block(
      'Приложение',
      h('button', { class: 'btn', type: 'button', onclick: async (e) => {
        e.target.disabled = true;
        build.textContent = 'Спрашиваю сайт';
        try {
          const v = await siteVersion();
          if (v > VERSION) {
            build.textContent = `Есть версия ${v}: обновляю.`;
            location.reload();
            return;
          }
          build.textContent = `У тебя последняя версия: ${VERSION}.`;
        } catch {
          build.textContent = 'Сайт не ответил: похоже, нет связи. Попробуй позже.';
        }
        e.target.disabled = false;
      } }, 'Проверить обновление'),
      build,
      // the day's track lives here, out of the way, and under the report of the day
      h('button', { class: 'link track-link', type: 'button', onclick: openTrack }, dayTrack.on ? 'Запись маршрута: идёт' : 'Запись маршрута'),
    ),
    admin
      ? block(
          'Кабинет управляющего',
          h('a', { class: 'btn go wide', href: './admin.html', target: '_blank', rel: 'noopener' }, 'Открыть кабинет'),
          h('p', { class: 'hint' }, 'Люди и районы, рейсы вживую, отчёты за день и поиск пачки. Лучше открывать на компьютере.'),
        )
      : null,
  );
  body.push(
    block(
      '',
      h('p', { class: 'hint' }, `В базе ${db.zones.length > 1 ? 'районы ' + homeNums(db.zones.map((z) => z.id)) : 'район ' + db.numOf(db.zones[0].id)}: ${streets}${NB}${plural(streets, ['улица', 'улицы', 'улиц'])}, ${houses}${NB}${plural(houses, ['дом', 'дома', 'домов'])}. Карта и адреса: © участники OpenStreetMap (ODbL), недостающие дома ищутся в государственном реестре GUGiK и в двух поисках по OpenStreetMap (Nominatim, Photon). Пачки хранятся только в этом телефоне.`),
    ),
  );
  openSheet({ title: 'Настройки', body });
}

/**
 * The courier's own districts change: every parcel is told anew whose it is, and the app starts over,
 * so that the outline, the dimming of the map and the numbers of the houses follow.
 */
function setHome(ids) {
  const same = ids.length === db.home.length && ids.every((id) => db.home.includes(id));
  const first = !Array.isArray(state.settings.home);
  state.settings.home = ids;
  const said = (db.zones.length > 2 && ids.length === db.zones.length ? 'Ты сортируешь все районы.' : (ids.length > 1 ? 'Твои районы: ' : 'Твой район: ') + homeNums(ids) + '.');
  if (same) {
    store.save(state);
    render();
    if (first) toast(said, 'good');
    return;
  }
  db.setHome(ids);
  reflag();
  commit();
  // said once more after the app has started over
  try {
    sessionStorage.setItem(HELLO, said);
  } catch {}
  location.reload();
}
const HELLO = 'paczki.hello';

// ---------- the way in: one's own account, let in by the manager ----------
// A person makes an account once on the phone (name, login, password). Until the manager has let him in and
// given him his districts in the office, he waits. After that the phone remembers him: the app works without
// signal with the profile it saw last, and asks the base again when there is signal.
let profile = savedProfile();
let entering = false;

/** Let in and given districts: the app is worked with. */
const loggedIn = () => !!profile && profile.status === 'ok' && Array.isArray(state.settings.home) && state.settings.home.length > 0;

/** The manager: sees the office and may change the districts' numbers on the phone. */
const isAdmin = () => !!profile && profile.status === 'ok' && profile.role === 'admin';

const ROLE_NAME = { courier: 'курьер', sorter: 'сортировщик', admin: 'управляющий' };

/** The districts a profile works: a sorter (and the manager with none given) works all of them. */
function zonesOf(p) {
  const all = db.zones.map((z) => z.id);
  const own = (p.zones || []).filter((id) => all.includes(id));
  // the manager sees every district, and a scan tells him whose pile each parcel goes to
  if (p.role === 'sorter' || p.role === 'admin') return all;
  return own;
}

/**
 * The base has said who this phone is: let him in, keep him waiting, or let him out. `quiet` when it is the
 * check made in passing: nothing is said unless something changed.
 */
function applyProfile(p, quiet = false) {
  const was = profile;
  profile = p;
  if (!p) {
    if (was || !quiet) askHome();
    return;
  }
  if (p.status === 'off') {
    stopNav();
    openWait('Доступ выключен', 'Управляющий выключил твой вход. Если это ошибка, напиши ему.');
    return;
  }
  const ids = p.status === 'ok' ? zonesOf(p) : [];
  if (!ids.length && p.status === 'ok') {
    // let in, but with no district this phone knows: said plainly instead of "waiting" for ever
    const given = (p.zones || []).join(', ');
    openWait('Нужен район', given ? `Управляющий пустил тебя в район ${given}, но такого района нет в приложении. Попроси его выбрать район из списка: ${db.zones.map((z) => z.id).join(', ')}.` : 'Управляющий пустил тебя, но не отметил район. Попроси его отметить твой район в кабинете. Приложение откроется само.', true);
    return;
  }
  if (!ids.length) {
    openWait('Ждём подтверждения', `${p.name || p.login}, готово. Подожди, пока управляющий подтвердит. Приложение откроется само.`, true);
    return;
  }
  const same = Array.isArray(state.settings.home) && ids.length === state.settings.home.length && ids.every((id) => state.settings.home.includes(id));
  if (same) {
    if (sheetOpen() && !quiet) closeSheet();
    render();
    $('district').textContent = homeText();
    return;
  }
  entering = true;
  if (sheetOpen()) closeSheet();
  entering = false;
  setHome(ids); // starts the app over with the new districts
}

/** Asked of the base when there is signal: districts given, the account switched off, the password changed. */
async function checkAccess() {
  if (!profile || navigator.onLine === false) return;
  const got = await cloud.profile();
  if (got.error) return; // no signal or the base asleep: the phone goes on with what it knew
  const p = got.profile;
  const changed = !p || p.status !== profile.status || p.role !== profile.role || (p.zones || []).join() !== (profile.zones || []).join() || (p.status === 'ok' && zonesOf(p).join() !== (state.settings.home || []).join());
  if (changed) applyProfile(p, true);
}

async function logOut() {
  stopNav();
  await cloud.signOut();
  profile = null;
  state.settings.pass = null;
  store.save(state);
  render();
  askHome();
}

/** Waiting for the manager, or let out: one window with "Проверить" and "Выйти". */
let waitTimer = 0;

function openWait(title, text, waiting = false) {
  const said = h('p', { class: 'hint', role: 'status' }, waiting ? 'Проверяю сам каждые 10 секунд.' : '');
  const again = h('button', { class: waiting ? 'btn light wide' : 'btn go wide', type: 'button' }, 'Проверить');
  let asking = false;
  const ask = async (quiet) => {
    if (asking) return;
    asking = true;
    if (!quiet) {
      again.disabled = true;
      said.textContent = 'Спрашиваю управляющего';
    }
    const got = await cloud.profile();
    asking = false;
    again.disabled = false;
    if (got.error) {
      if (!quiet) said.textContent = got.error;
      return;
    }
    const p = got.profile;
    if (p && p.status === 'ok' && zonesOf(p).length) {
      clearInterval(waitTimer);
      toast('Управляющий подтвердил. Можно работать.');
      applyProfile(p);
      return;
    }
    if (!p) {
      clearInterval(waitTimer);
      applyProfile(null);
      return;
    }
    if (p.status === 'ok' && !zonesOf(p).length && title !== 'Нужен район') {
      applyProfile(p); // let in without a district: the window says so
      return;
    }
    if (!quiet) said.textContent = p.status === 'off' ? 'Доступ всё ещё выключен.' : p.status === 'ok' ? 'Пущен, но района всё ещё нет.' : 'Пока не подтвердил. Приложение откроется само, как только подтвердит.';
  };
  again.onclick = () => ask(false);
  clearInterval(waitTimer);
  // the manager's tap reaches the phone by itself: asked every 10 seconds while this window is up
  waitTimer = setInterval(() => {
    if (!document.hidden && navigator.onLine !== false) ask(true);
  }, 10000);
  entering = true;
  if (sheetOpen()) closeSheet();
  entering = false;
  openSheet({
    title,
    body: [
      h('p', { class: 'lead' }, text),
      said,
      again,
      h('button', { class: 'btn light wide', type: 'button', onclick: () => { clearInterval(waitTimer); entering = true; closeSheet(); entering = false; logOut(); } }, 'Выйти'),
    ],
    closed: () => {
      if (!loggedIn() && !entering && profile) setTimeout(() => openWait(title, text, waiting), 250);
      else if (loggedIn() || !profile) clearInterval(waitTimer);
    },
  });
}

/**
 * The way in: a login and a password, and under them a quiet link to register. Asked until he has entered:
 * the app is not used without it.
 */
function askHome(reason = '') {
  let fresh = false;
  const name = h('input', { class: 'input', id: 'in-name', type: 'text', autocomplete: 'name', maxlength: '40', placeholder: 'Например: Иван Петров' });
  const login = h('input', { class: 'input', id: 'in-login', type: 'text', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', maxlength: '24', placeholder: 'например: ivan' });
  const word = h('input', { class: 'input', id: 'in-pass', type: 'password', autocomplete: 'current-password', enterkeyhint: 'go' });
  const nameRow = h('div', { class: 'field', hidden: true }, h('label', { for: 'in-name' }, 'Имя и фамилия'), name);
  const said = h('p', { class: 'hint', role: 'status' }, reason);
  const go = h('button', { class: 'btn go wide', type: 'button' }, 'Войти');
  const other = h('p', { class: 'auth-switch' });
  const setMode = (v) => {
    fresh = v;
    nameRow.hidden = !v;
    word.autocomplete = v ? 'new-password' : 'current-password';
    go.textContent = v ? 'Зарегистрироваться' : 'Войти';
    said.textContent = v ? 'Логин латинскими буквами, пароль от 6 знаков. Потом управляющий подтвердит тебя и даст район.' : reason;
    said.classList.remove('bad-text');
    const head = document.querySelector('.sheet-head h2');
    if (head) head.textContent = v ? 'Регистрация' : 'Вход';
    fill(other, v ? 'Уже есть вход? ' : 'Нет входа? ', h('button', { class: 'link', type: 'button', onclick: () => setMode(!v) }, v ? 'Войти' : 'Зарегистрироваться'));
  };
  const enter = async () => {
    go.disabled = true;
    said.classList.remove('bad-text');
    said.textContent = 'Проверяю';
    const got = fresh ? await cloud.signUp(login.value, name.value, word.value) : await cloud.signIn(login.value, word.value);
    go.disabled = false;
    if (got.error || !got.profile) {
      said.textContent = got.error || 'Не получилось войти. Попробуй ещё раз.';
      said.classList.add('bad-text');
      signal('bad');
      return;
    }
    word.value = '';
    applyProfile(got.profile);
  };
  go.onclick = enter;
  word.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') enter();
  });
  $('district').textContent = homeText();
  entering = true;
  if (sheetOpen()) closeSheet();
  entering = false;
  openSheet({
    title: 'Вход',
    body: [
      nameRow,
      h('div', { class: 'field' }, h('label', { for: 'in-login' }, 'Логин'), login),
      h('div', { class: 'field' }, h('label', { for: 'in-pass' }, 'Пароль'), word),
      said,
      go,
      other,
    ],
    // without entering the app is not used: the window comes back
    closed: () => {
      if (!loggedIn() && !entering && !profile) setTimeout(() => askHome(reason), 250);
    },
  });
  setMode(false);
  if (reason) said.classList.add('bad-text');
}
/** How the run goes, for the manager's office: done, not done, left, the next address and where the van is. */
function pushLive() {
  if (!loggedIn()) return;
  const stops = state.run ? runStops() : [];
  const ps = state.run ? runParcels() : [];
  const next = stops.find((s) => !s.done);
  cloud.live({
    on_run: !!state.run,
    done: ps.filter((p) => p.st === 'done' && !p.fail).length,
    fail: ps.filter((p) => p.st === 'done' && p.fail).length,
    total: ps.length,
    next_addr: next ? place(next) : null,
    lat: me ? me.lat : null,
    lon: me ? me.lon : null,
  });
}

/** What happened at a stop, one line per parcel, for the reports and the search of a parcel. */
function pushStop(stop, status, reason = '') {
  if (!loggedIn() || !stop) return;
  for (const p of stop.parcels) {
    cloud.event({
      zone_id: p.zone || null,
      parcel_no: p.no,
      code: p.code || null,
      address: place(stop),
      apt: p.apt || null,
      status,
      reason: reason || null,
      lat: stop.lat || p.lat || null,
      lon: stop.lon || p.lon || null,
    });
  }
  pushLive();
}

/** The courier's own number for his district, when the depot renumbers it (1250 becomes 3400). */
function numBlock(block) {
  const rows = db.home.map((id) => {
    const input = h('input', { id: 'num-' + id, type: 'text', inputmode: 'numeric', autocomplete: 'off', maxlength: '10', value: db.numOf(id) });
    return { id, input, row: h('div', { class: 'field' }, h('label', { for: 'num-' + id }, db.home.length > 1 ? zoneLabel(id) : 'Номер района'), input) };
  });
  const said = h('p', { class: 'hint', role: 'status' }, 'Если район перенумеровали (был 1250, стал 3400), впиши новый номер. Граница района не меняется.');
  const save = () => {
    const names = { ...(state.settings.names || {}) };
    for (const { id, input } of rows) {
      const v = input.value.trim();
      if (v && !/^[0-9A-Za-z-]{1,10}$/.test(v)) {
        said.textContent = 'Номер района — цифры и буквы, до 10 знаков.';
        said.classList.add('bad-text');
        input.focus();
        return;
      }
      if (!v || v === id) delete names[id];
      else names[id] = v;
    }
    state.settings.names = names;
    db.labels = names;
    commit();
    $('district').textContent = homeText();
    toast('Номер района: ' + homeNums(), 'good');
    closeSheet();
    openSettings();
  };
  return block(db.home.length > 1 ? 'Номера районов' : 'Номер района', ...rows.map((r) => r.row), said, h('button', { class: 'btn wide', type: 'button', onclick: save }, 'Сохранить номер'));
}

/** "Записано квартир: 12 твоих, 40 в общей базе." */
function flatsCount() {
  const mine = Object.values(ownFlats()).filter((r) => r.door !== undefined || r.floor !== undefined || r.lat !== undefined || r.code).length;
  const all = Object.keys(sharedFlats()).length;
  return mine || all ? `Записано: твоих ${mine}, в общей базе ${all}.` : 'Пока ничего не записано.';
}

/** What a courier has written down, without the door codes: as a message to the administrator. */
async function sendFlats() {
  const mine = {};
  for (const [k, v] of Object.entries(ownFlats())) {
    const r = shareable(v);
    if (r) mine[k] = r;
  }
  if (!Object.keys(mine).length) {
    toast('Отправлять пока нечего: запиши подъезд и этаж хотя бы одной квартиры', 'bad');
    return;
  }
  const text = sharedText(mine);
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Подъезды и этажи', text });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('Скопировал. Вставь в сообщение администратору.', 'good');
  } catch {
    toast('Не получилось скопировать', 'bad');
  }
}

/** The administrator gathers the couriers' records and his own into doors.json on GitHub. */
function openFlatsFile() {
  let book = mergeBooks(sharedFlats(), ownFlats());
  const said = h('p', { class: 'hint', role: 'status' });
  const tell = () => { said.textContent = `В файле будет квартир: ${Object.keys(book).length} (общая база и твои записи).`; };
  tell();
  const paste = h('textarea', { class: 'pin-file', rows: '5', id: 'flats-paste', placeholder: 'Вставь сюда то, что прислал курьер' });
  const out = h('div', { class: 'pin-out', hidden: true });
  const add = () => {
    const got = readShared(paste.value);
    if (!got) {
      said.textContent = 'Это не записи из приложения. Вставь сообщение курьера целиком.';
      return;
    }
    const before = Object.keys(book).length;
    book = mergeBooks(book, got);
    paste.value = '';
    said.textContent = `Добавил: квартир было ${before}, стало ${Object.keys(book).length}.`;
  };
  const make = async () => {
    const text = sharedText(book);
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {}
    const area = h('textarea', { class: 'pin-file', readonly: true, rows: '8', 'aria-label': 'Новый файл doors.json' });
    area.value = text;
    area.addEventListener('focus', () => area.select());
    fill(out,
      h('p', { class: 'lead' }, copied ? 'Файл скопирован. Теперь:' : 'Скопируй текст ниже (выдели всё и «Копировать»). Потом:'),
      h('ol', { class: 'steps' },
        h('li', null, 'Открой файл на GitHub кнопкой ниже и войди в GitHub, если попросит.'),
        h('li', null, 'Выдели в файле всё и вставь скопированное.'),
        h('li', null, 'Нажми «Commit changes».'),
      ),
      h('a', { class: 'btn go wide', href: FLATS_EDIT, target: '_blank', rel: 'noopener' }, 'Открыть doors.json на GitHub'),
      area,
      h('p', { class: 'hint' }, 'Через минуту телефоны курьеров подхватят базу при следующем открытии приложения.'),
    );
    out.hidden = false;
  };
  openSheet({
    title: 'Общая база подъездов',
    body: [
      h('div', { class: 'field' }, h('label', { for: 'flats-paste' }, 'Записи курьера'), paste),
      h('button', { class: 'btn wide', type: 'button', onclick: add }, 'Добавить записи курьера'),
      said,
      h('button', { class: 'btn primary wide', type: 'button', onclick: make }, 'Подготовить файл'),
      out,
    ],
  });
}

function wipe() {
  state.parcels = [];
  state.run = null;
  state.seq = 0;
  jobs = [];
  pick = null;
  placing = null;
  found = null;
  scanMode = 'add';
  routeToken++;
  // the camera forgets what it has taken: the same labels may be shot anew at once
  caught.clear();
  sight = null;
  taken = null;
  hideStamp();
  commit();
  toast('Начали заново: куча пустая, счёт пойдёт с 1', 'good');
}

/** A new day, or a new load in the middle of one: every parcel and the run go, the count starts from 1. */
function askFresh() {
  const n = state.parcels.length;
  ask({
    title: 'Начать заново',
    text: (n ? `Сотрутся все пачки (${n})${state.run ? ' и рейс' : ''}, счёт пойдёт снова с 1.` : 'Куча уже пустая; счёт пойдёт снова с 1.') + ' Район, настройки, ключ и заметки к домам останутся. Вернуть пачки будет нельзя.',
    yes: 'Стереть и начать заново',
    danger: true,
    then: wipe,
  });
}

// ---------- a newer build ----------

// The files of the app come fresh from the site at every start, but a phone keeps the app open for days.
// So the site is asked for its build number now and then, and when it has a newer one the page reloads
// itself at a moment when nothing is in hand: parcels, run and waiting labels all live in the phone's store.
let newer = 0; // the build number the site has, when it is above this one
let versionAsked = 0;

async function siteVersion() {
  const res = await fetch('./version.json', { cache: 'no-store' });
  const v = res.ok ? Number((await res.json()).v) : 0;
  return Number.isFinite(v) ? v : 0;
}

async function askVersion() {
  if (Date.now() - versionAsked < 10 * 60000 || navigator.onLine === false) return;
  versionAsked = Date.now();
  try {
    const v = await siteVersion();
    if (v > VERSION) newer = v;
  } catch {}
  checkAccess();
  loadSharedFlats();
  freshen();
}

const idle = () => !sheetOpen() && !placing && !pick && !busy && !queue.length && !looking && !retrying && !nav;

/** Reload into the newer build when that disturbs nothing: the app has just been left or come back to. */
function freshen() {
  if (!newer || !idle()) return;
  // the site may go on serving the old files for some minutes after a release: no second try before they are gone
  try {
    const [v, at] = (sessionStorage.getItem('paczki.fresh') || '').split(':').map(Number);
    if (v >= newer && Date.now() - at < 15 * 60000) return;
    sessionStorage.setItem('paczki.fresh', newer + ':' + Date.now());
  } catch {
    return;
  }
  location.reload();
}

// ---------- start ----------

function bind() {
  $('settings-btn').append(icon('settings'));
  $('torch-btn').append(icon('torch', 22));
  $('type-btn').prepend(icon('pen', 20));
  $('shutter').prepend(icon('camera', 28));
  $('find-btn').prepend(icon('search', 20));
  $('locate-btn').append(icon('locate'));
  $('fit-btn').append(icon('frame'));
  $('layer-btn').append(icon('layers'));
  $('far-btn').prepend(icon('away', 18));
  $('far-btn').addEventListener('click', showStrangers);
  const tabIcons = { scan: 'scan', map: 'map', run: 'route', parcels: 'box', more: 'menu' };
  for (const b of document.querySelectorAll('.tabs button')) b.prepend(h('span', { class: 'tab-ico' }, icon(tabIcons[b.dataset.tab])));

  $('settings-btn').addEventListener('click', openSettings);
  $('heap-btn').addEventListener('click', () => setTab('map'));
  $('engine-chip').addEventListener('click', openSettings);
  $('stamp').addEventListener('click', () => {
    const go = stampGo;
    hideStamp();
    if (go) go();
  });
  $('shutter').addEventListener('click', shoot);
  $('box-btn').addEventListener('click', shootBox);
  $('torch-btn').addEventListener('click', toggleTorch);
  $('type-btn').addEventListener('click', () => openFix(null));
  $('find-btn').addEventListener('click', openFind);
  $('locate-btn').addEventListener('click', locate);
  $('layer-btn').addEventListener('click', toggleLayer);
  $('fit-btn').addEventListener('click', () => {
    if (!ensureMap()) return;
    const stops = [...groupStops(poolParcels()), ...runStops()];
    map.fitBounds(bounds([...db.rings.flat(), ...stops.map((s) => [s.lat, s.lon])]), { padding: [14, 14] });
  });
  $('file').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    for (const f of files) {
      try {
        await enqueueFile(f);
      } catch {
        toast('Это фото не открылось', 'bad');
      }
    }
  });
  for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => setTab(b.dataset.tab));
  for (const b of document.querySelectorAll('#mode button')) {
    b.addEventListener('click', () => {
      scanMode = b.dataset.mode;
      renderScan();
    });
  }
  // a page may sound only after a touch, and a phone silences it again while the app sleeps
  document.addEventListener('pointerdown', wakeSound, { passive: true });
  document.addEventListener('pointerdown', () => (liveSeen = Date.now()), { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopCamera();
      if (map) map.stopLocate(); // the dot is not watched while nobody looks (leading has a watch of its own)
    } else if (tab === 'scan') startCamera();
    if (!document.hidden && nav) navWakeOn(); // the lock of the screen is let go while the app is hidden
    if (!document.hidden) {
      retryAway();
      askVersion();
    }
    freshen();
  });
  // strangers that wait for a connection get their marks as soon as there is one
  window.addEventListener('online', retryAway);
  setInterval(() => !document.hidden && retryAway(), 60000);
  if (darkQuery) {
    if (darkQuery.addEventListener) darkQuery.addEventListener('change', applyTheme);
    else if (darkQuery.addListener) darkQuery.addListener(applyTheme);
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
  });
}

/**
 * The addresses and the drawing are kept by the phone and renewed behind the scenes: right after a release the
 * app is handed the copy of the build before, while the new one is on its way. Asked again a moment later,
 * the phone has it. → the parsed file, the newest that could be had; offline, the one at hand.
 */
async function loadData(url, waits, onWait = null) {
  const get = async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(String(res.status));
    return res.json();
  };
  let data = await get();
  for (const ms of waits) {
    if ((data.rev || 0) >= DATA || navigator.onLine === false) break;
    if (onWait) onWait();
    await new Promise((r) => setTimeout(r, ms));
    try {
      data = await get();
    } catch {
      break;
    }
  }
  return data;
}

async function boot() {
  state = store.load();
  setSound(state.settings.sound);
  dropOldPhotos();
  dayTrack.resume(); // a new build reloads the app: a day being written goes on being written
  // build 19 made black with orange the look of the app: a phone that only had the old default moves to it once
  if (!state.settings.night) {
    state.settings.night = true;
    if (state.settings.theme === 'auto') state.settings.theme = 'dark';
    store.save(state);
  }
  applyTheme();
  try {
    const json = await loadData('./data/district.json', [900, 1800, 3000], () => {
      $('district').textContent = 'обновляю адреса';
    });
    db = new AddressDb(json, state.settings.home);
    db.labels = state.settings.names || {};
  } catch {
    fill($('app'), h('p', { class: 'fatal' }, 'База адресов не загрузилась. Проверь интернет и открой приложение ещё раз.'));
    return;
  }
  $('district').textContent = homeText();
  // the outlines may have moved with a new build, and parcels kept from before do not say which district they are of
  if (reflag()) store.save(state);
  jobs = state.todo.map((t) => ({ ...t, id: ++jobSeq, thumb: '', mode: 'add' }));
  bind();
  setTab(state.run ? 'run' : 'scan');
  loadPlan();
  setTimeout(retryAway, 1500);
  if (!loggedIn()) {
    if (profile) applyProfile(profile);
    else askHome();
  } else if (profile) applyProfile(profile, true); // the districts the profile gives may have changed with a new build
  checkAccess();
  // the manager's office sees how the run goes: every three minutes while there is one
  setInterval(() => {
    if (state.run && document.visibilityState === 'visible') pushLive();
  }, 180000);
  loadSharedFlats();
  try {
    const hello = sessionStorage.getItem(HELLO);
    sessionStorage.removeItem(HELLO);
    if (hello) toast(hello, 'good');
  } catch {}

  // for testing from the console: feed a photo (Blob or File) as if it had been shot, look at what the app holds
  window.paczki = { addPhoto: (blob) => enqueueFile(blob), peek: () => ({ map, plan, planTiles, state, jobs }) };

  // the code reader is fetched once and then kept by the service worker: after that it works without signal
  setTimeout(warmCodes, 2500);

  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || local)) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

boot();