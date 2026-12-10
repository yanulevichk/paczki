// Пачки: photograph parcel labels, see them on the district map, pick the N that lie closest together
// and deliver them in a sensible order. Everything lives on the phone; see README for what goes online.
import { AddressDb, fold, norm, parseHouse, STREET_PREFIX } from './addressdb.js';
import { resolveFields } from './matcher.js';
import { parseAnyAddress, houseReadings, ownRows, choosePlace, sameStreet, nearStreet, plainStreet, tidyNum, tidyPostcode } from './away.js';
import { readOnPhone } from './reader.js';
import { groupStops, stopKey, pickClusters, optimizeOrder, matrixOf, pathLength } from './planner.js';
import { dist, distToPolygon, bounds } from './geo.js';
import { store } from './store.js';
import { aiRead, checkModel, warmLocalOcr, MODELS } from './ocr.js';
import { registryFind, osmFind, roadMatrix, roadLegs } from './services.js';
import { Plan, planLayer, labelFonts } from './plan.js';
import { doorFor, doorName } from './doors.js';
import { play, wakeSound, setSound } from './sound.js';
import { h, fill, icon, openSheet, closeSheet, ask, toast, plural } from './ui.js';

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
  if (meta) meta.content = name === 'dark' ? '#161a21' : '#ffffff';
  store.saveTheme(want);
  paintMap();
}

// ---------- notes ----------

/** The courier's own note for a house: door code, entrance, floor. It outlives the parcels. */
// The key of a house is the key of its stop: for a stop ({ key }), for a parcel ({ s, n }), for a house picked on the map ({ street, num }).
const noteKey = (x) => x.key || (x.s !== undefined ? stopKey(x) : x.street + '|' + (x.num ?? ''));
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
const doorsOf = (where) => (plan && plan.flats[noteKey(where)]) || null;

/** The entrances of a house as a row of small tags; the ones that lead to these flats are marked. */
function doorTags(where, apts = []) {
  const list = doorsOf(where);
  if (!list) return null;
  const mine = new Set(apts.map((a) => doorFor(list, a)).filter(Boolean).map((d) => d.ref + '|' + d.range));
  return h('div', { class: 'doors', 'aria-label': 'Подъезды и квартиры' }, list.map((d) => h('span', { class: mine.has((d[0] || '') + '|' + d[1]) ? 'on' : null }, (d[0] ? `подъезд ${d[0]}: ` : '') + `кв. ${d[1]}`)));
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
const isFar = (lat, lon) => !db.isInside(lat, lon) && distToPolygon([lat, lon], db.polygon) > NEAR;
const NOT_OURS = 'не из твоего района';
const label = (p) => place(p) + (p.apt ? ', кв. ' + p.apt : '');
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
  });
  return ordered;
}

/** c: the town, when it is not the district's own; far: the parcel is not of the district at all; pc: the postcode of such a house. */
function addParcel({ s, n, apt = '', c = '', pc = '', lat, lon, approx = false, out = false, far = false, code = '' }) {
  if (!state.parcels.length) state.seq = 0;
  if (far && n) {
    // the same house found once more (by another source, or put on the map by hand again) stays one stop
    const same = state.parcels.filter((p) => p.far && p.s === s && p.n === n && (p.c || '') === c && dist([p.lat, p.lon], [lat, lon]) < 300);
    const twin = same.find((p) => (p.pc || '') === pc) || same[0];
    if (twin) [pc, lat, lon] = [twin.pc || '', twin.lat, twin.lon];
  }
  const p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), no: ++state.seq, s, n, apt, c, pc, lat, lon, st: 'pool', approx, out, far, code, t: Date.now() };
  // a parcel for an address that is already in the run goes with it
  if (state.run && state.run.keys.includes(keyOf(p))) p.st = 'run';
  state.parcels.push(p);
  return p;
}

const fromCand = (c) => ({ s: c.street.name, n: c.num, apt: c.apt || '', lat: c.entry.lat, lon: c.entry.lon, out: !c.entry.inside });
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
    .map(({ state: st, title, note, why, guess, options, read, code, spot, asks, places }) => ({ state: st, title, note, why, guess, options, read, code, spot, asks, places }));
  if (!store.save(state)) toast('Память телефона переполнена: изменения могут не сохраниться', 'bad');
  render();
}

// ---------- screens ----------

function setTab(next) {
  if (tab === next) return;
  tab = next;
  $('app').dataset.tab = tab;
  for (const name of ['scan', 'map', 'run']) $('screen-' + name).hidden = name !== tab;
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

function render() {
  $('count').textContent = poolParcels().length;
  // the badge counts the addresses still ahead; with none left it goes away
  $('tab-run-n').textContent = String(runStops().filter((s) => !s.done).length || '');
  if (tab === 'scan') renderScan();
  if (tab === 'map') renderMap();
  if (tab === 'run') renderRun();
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
function grabFrame() {
  const v = $('video');
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return null;
  const box = v.getBoundingClientRect();
  const scale = Math.max(box.width / vw, box.height / vh) || 1;
  const sw = Math.min(vw, box.width / scale), sh = Math.min(vh, box.height / scale);
  const k = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.round(sw * k);
  c.height = Math.round(sh * k);
  c.getContext('2d').drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, c.width, c.height);
  return c;
}

async function fileToCanvas(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    bmp = await createImageBitmap(file);
  }
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return c;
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
  if (camState !== 'live') {
    $('file').click();
    return;
  }
  const canvas = grabFrame();
  if (!canvas) {
    toast('Камера ещё не готова', 'bad');
    return;
  }
  const flash = $('flash');
  flash.classList.remove('on');
  void flash.offsetWidth;
  flash.classList.add('on');
  signal('shot');
  enqueue(canvas);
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

function enqueue(canvas) {
  const job = { id: ++jobSeq, state: 'reading', title: 'Читаю этикетку', note: '', why: '', thumb: thumbOf(canvas), mode: state.run ? scanMode : 'add', guess: '', options: [], read: null, code: '' };
  jobs.unshift(job);
  trimJobs();
  renderFeed();
  queue.push({ job, canvas });
  pump();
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
    const { job, canvas } = queue.shift();
    busy++;
    readLabel(job, canvas)
      .catch((e) => failed(job, e && e.kind === 'network' ? e.message : 'Сними ещё раз или впиши адрес руками'))
      .finally(() => {
        busy--;
        commit();
        pump();
      });
  }
}

async function readLabel(job, canvas) {
  let res = null;
  if (aiOn() && Date.now() >= aiPause.until) {
    try {
      const fields = await aiRead(canvas, { apiKey: store.getKey(), model: state.settings.model, streets: db.streets.map((s) => s.name), city: db.city });
      aiFine();
      job.read = fields;
      job.code = fold(fields.parcel).replace(/[^A-Z0-9]/g, '');
      res = resolveFields(fields, db);
    } catch (e) {
      aiTrouble(e);
    }
  }
  if (!res) {
    res = await readOnPhone(canvas, db);
    if (!job.code) job.code = res.code;
  }
  await settle(job, res);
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
    job.note = 'Ищу дом в реестре';
    renderFeed();
    const hit = await findInRegistry(best.street.name, best.num).catch(() => 'offline');
    if (hit && hit !== 'offline') return accept(job, { s: best.street.name, n: best.num, apt: best.apt || '', lat: hit.lat, lon: hit.lon, out: !hit.inside }, 'дом нашёл в реестре');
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
  let asked = 0, silent = 0;
  for (const find of named ? [...byTown, ...byCode] : [...byCode, ...byTown]) {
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
  const stranger = isFar(r.lat, r.lon);
  // by the border the street may be one of the district's, spelled its way ("Polna" is not "Dolna", though)
  const own = stranger ? null : db.findStreet(r.street);
  return { s: own && sameStreet(own.street.name, r.street) ? own.street.name : plainStreet(r.street), n: tidyNum(r.number), apt: got.house.apt || '', c: db.isHomeCity(r.city) ? '' : r.city, pc: stranger ? tidyPostcode(r.code) : '', lat: r.lat, lon: r.lon, out: !db.isInside(r.lat, r.lon), far: stranger };
}

/** A label of another district: find the house wherever it stands, put the parcel on the map and say it is not ours. */
async function away(job, res) {
  job.read = res.read;
  job.asks = awayAsks(res);
  job.places = null;
  job.guess = job.asks.length ? askText(job.asks[0]) : '';
  if (!job.asks.length) return foreign(job, 'blind');
  if (navigator.onLine === false) return foreign(job, 'offline');
  job.title = job.guess;
  job.note = 'Не из твоего района. Ищу этот дом';
  renderFeed();
  let offline = false;
  for (const a of job.asks) {
    let got = null;
    try {
      got = await findAway(a);
    } catch {
      offline = true;
      break;
    }
    if (!got) continue;
    // a postcode of the district on a house far from it: something was misread, and the person decides
    const doubt = !!got.place && isFar(got.place.lat, got.place.lon) && !got.place.pcOk && !!a.postcode && db.knowsPostcode(a.postcode);
    if (got.place && !doubt) return accept(job, spotOf(got));
    job.asks = [a];
    job.guess = askText(a);
    job.places = (got.places || [got.place]).map(({ street, number, code, city, lat, lon }) => ({ street, number, code, city, lat, lon, apt: got.house.apt || '' }));
    return foreign(job, doubt ? 'doubt' : 'many');
  }
  return foreign(job, offline ? 'offline' : 'miss');
}

/** The parcel is a stranger and could not be put on the map without the person. */
function foreign(job, why) {
  job.state = 'foreign';
  job.why = why;
  job.title = job.guess || `Индекс ${(job.read && job.read.postcode) || 'не твой'}`;
  job.note = {
    blind: 'Не из твоего района. Адрес не разобрал',
    offline: 'Не из твоего района. Нет связи, чтобы найти дом',
    miss: 'Не из твоего района. Такого дома не нашёл',
    many: 'Не из твоего района. Таких адресов несколько',
    doubt: 'Индекс твой, а дом вне района. Проверь адрес',
  }[why];
  signal('bad');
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
  const twin = job.code && state.parcels.find((p) => p.code && p.code === job.code);
  if (twin && !job.forced) {
    job.state = 'dup';
    job.title = label(twin);
    job.note = `Эта пачка уже снята, номер ${twin.no}`;
    job.spot = spot;
    signal('ask');
    return;
  }
  const p = addParcel({ ...spot, code: job.code });
  finish(job, p, note);
  if (p.far) toast(`${label(p)}: ${NOT_OURS}. Метку на карту поставил.`);
}

function finish(job, p, note = '') {
  job.state = 'ok';
  job.far = !!p.far;
  job.parcelId = p.id;
  job.title = label(p);
  job.note = [`пачка ${p.no}`, p.far ? NOT_OURS + (p.pc ? ', ' + pcText(p.pc) : '') : '', p.st === 'run' ? 'сразу в рейс' : '', note, p.approx ? 'точка поставлена руками' : p.out && !p.far ? 'у границы района' : '', noteOf(p) ? 'есть заметка' : ''].filter(Boolean).join(', ');
  job.thumb = '';
  // a stranger is worth a look at the screen even though it went onto the map by itself
  signal(p.far ? 'ask' : 'ok');
}

function failed(job, note) {
  job.state = 'fail';
  job.title = 'Адрес не прочитался';
  job.note = note;
  signal('bad');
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
    const mine = fits.find((s) => s.pc && asks.some((a) => a.postcode === s.pc)) || fits[0];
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
  let stop = stops.find((s) => s.key === best.street.name + '|' + best.num) || null;
  let why = `${where} не в рейсе`;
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

/** A building of this street in the state registry, close enough to the district to be believable. */
async function findInRegistry(streetName, num, { anywhere = false, city = '' } = {}) {
  const rows = await registryFind(city || db.city, streetName, num);
  const want = norm(streetName).replace(STREET_PREFIX, '');
  const tail = want.split(' ').pop();
  const wantNum = fold(num).replace(/\s+/g, '');
  for (const r of rows) {
    const got = norm(r.street).replace(STREET_PREFIX, '');
    if (got !== want && got.split(' ').pop() !== tail) continue;
    if (fold(r.number).replace(/\s+/g, '') !== wantNum) continue;
    const inside = db.isInside(r.lat, r.lon);
    if (!anywhere && !inside && distToPolygon([r.lat, r.lon], db.polygon) > 400) continue;
    return { lat: r.lat, lon: r.lon, inside };
  }
  return null;
}

// ---------- scan screen ----------

function renderFinder() {
  const msg = $('finder-msg');
  msg.hidden = camState === 'live';
  msg.textContent = {
    off: 'Включаю камеру',
    denied: 'Камера для этого сайта закрыта. Разреши её в настройках браузера или нажми кнопку внизу: она откроет камеру телефона.',
    none: 'Камера здесь не включилась. Кнопка внизу откроет камеру телефона или выбор фото.',
  }[camState] || '';
  const caps = camState === 'live' && track && track.getCapabilities ? track.getCapabilities() : {};
  $('torch-btn').hidden = !caps.torch;
  const check = state.run && scanMode === 'check';
  $('shutter-text').textContent = camState === 'live' ? (check ? 'Проверить этикетку' : 'Снять этикетку') : 'Открыть камеру';
  const chip = $('engine-chip');
  const claude = aiOn() && !aiResting();
  chip.textContent = claude ? 'Читает Claude' : aiResting() ? 'Читает телефон, Claude молчит' : 'Читает телефон';
  chip.className = 'chip' + (claude ? '' : ' off');
}

function renderScan() {
  renderFinder();
  const mode = $('mode');
  mode.hidden = !state.run;
  for (const b of mode.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === scanMode));
  renderFeed();
}

function renderFeed() {
  const feed = $('feed');
  feed.dataset.empty = aiOn()
    ? 'Наведи камеру на этикетку так, чтобы адрес получателя попал в кадр, и нажми кнопку.'
    : 'Наведи камеру на этикетку так, чтобы адрес получателя попал в кадр, и нажми кнопку. Чтобы читало точнее, добавь ключ Claude в настройках.';
  fill(feed, ...jobs.slice(0, 14).map(jobRow));
}

function jobRow(job) {
  const mark = job.state === 'ok' && job.far ? 'away' : { ok: 'check', take: 'check', ask: 'ask', dup: 'twice', fail: 'cross', foreign: 'away', leave: 'cross' }[job.state];
  const button = (text, fn, strong) => h('button', { class: 'job-act' + (strong ? ' strong' : ''), type: 'button', onclick: fn }, text);
  let act = null;
  if (job.state === 'ok' && job.parcelId) act = button('Убрать', () => undo(job));
  else if (job.state === 'ask') act = button('Уточнить', () => openFix(job), true);
  else if (job.state === 'fail') act = button('Вписать', () => openFix(job), true);
  else if (job.state === 'foreign') act = button('Решить', () => openFix(job));
  else if (job.state === 'dup') act = button('Решить', () => openFix(job));
  return h(
    'div',
    { class: 'job ' + job.state + (job.state === 'ok' && job.far ? ' stranger' : '') },
    h('div', { class: 'job-mark' }, mark ? icon(mark, 22) : null),
    h('div', { class: 'job-text' }, h('div', { class: 'job-title' }, job.title), job.note ? h('div', { class: 'job-note' }, job.note) : null),
    act,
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
  if (!job) {
    job = { id: ++jobSeq, state: 'ok', title: '', note: '', thumb: '', guess: '', options: [], code: '' };
    jobs.unshift(job);
    trimJobs();
  }
  finish(job, p, note);
  closeSheet();
  commit();
  toast(`Добавил: ${label(p)}` + (p.far ? `. Пачка ${NOT_OURS}.` : ''), 'good');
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
    unknown: `Прочитал «${job.guess}». Такого дома нет ни в базе района, ни в реестре. Проверь номер по фото.`,
    unchecked: `Прочитал «${job.guess}». В базе района такого дома нет, а реестр без связи не ответил. Проверь номер по фото.`,
    sender: `«${job.guess}» стоит на этикетке в блоке отправителя, а адрес получателя я не разобрал. Проверь, куда пачка.`,
    rival: 'На этикетке несколько похожих адресов. Выбери адрес получателя.',
    // a parcel of another district that did not get onto the map by itself
    blind: `На этикетке индекс ${job.read ? job.read.postcode : ''}: это не твой район. Адрес я не разобрал. Впиши улицу и дом, и пачка встанет на карту с пометкой.`,
    offline: `На этикетке «${job.guess}»: это не твой район. Без связи этот дом не найти. Нажми «Найти», когда связь появится, или поставь точку на карте сам.`,
    miss: `На этикетке «${job.guess}»: это не твой район. Такого дома я не нашёл. Поправь адрес по фото или поставь точку на карте.`,
    many: `На этикетке «${job.guess}»: это не твой район, и таких адресов несколько. Выбери нужный.`,
    doubt: `На этикетке «${job.guess}» и индекс твоего района, но этот дом стоит вне района. Проверь адрес по фото.`,
  }[job.why] || {
    fail: 'Адрес на фото не разобрал. Впиши улицу и дом.',
    foreign: job.guess ? `На этикетке «${job.guess}»: это не твой район. Нажми «Найти», и пачка встанет на карту с пометкой.` : 'Это не твой район. Впиши улицу и дом, и пачка встанет на карту с пометкой.',
    dup: `Пачка с таким номером уже снята: ${job.title}. Если это другая пачка на тот же адрес, добавь её.`,
  }[job.state] || '';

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
  if (job) body.push(h('button', { class: 'btn danger wide', type: 'button', onclick: () => { closeSheet(); dropJob(job); } }, 'Выбросить это фото'));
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
    add(label({ s: c.street.name, n: c.num, apt: c.apt }), small || (c.entry.inside ? '' : 'у границы района'), () => settled(job, addParcel({ ...fromCand(c), code: job ? job.code : '' })));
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
  const off = (pl) => (db.isInside(pl.lat, pl.lon) ? 0 : distToPolygon([pl.lat, pl.lon], db.polygon));
  for (const pl of [...(many || [])].sort((x, y) => off(x) - off(y))) {
    const spot = spotOf({ place: pl, house: { num: pl.number, apt: pl.apt || '' } });
    const where = off(pl) ? `${far(off(pl))} от района` : 'в твоём районе';
    add(label(spot), [pl.code ? pcText(pl.code) : '', where].filter(Boolean).join(', '), () => settled(job, addParcel({ ...spot, code: job ? job.code : '' })));
  }

  const parsed = elsewhere ? null : parseQuery(q);
  if (parsed && !parsed.house.entry) {
    const { street, house } = parsed;
    add(`Найти ${street.name} ${house.num} в реестре`, 'в базе района такого дома нет, нужен интернет', () => lookAway(job, { street: street.name, houses: [{ num: house.num, apt: house.apt || '' }], city: '', postcode: '', loose: false }, q, refresh), 'alt');
    for (const e of db.nearestNumbers(street, house.num, 3)) offer({ street, num: e.num, apt: house.apt, entry: e }, 'соседний дом');
  }
  // A street the district does not have: the parcel is a stranger, and it goes on the map all the same.
  // (Offered too when the typed name only resembles a street of the district: "Polna" is not "Dolna".)
  const a = mine && job.asks && job.asks.length ? job.asks[0] : any ? { street: any.street, houses: any.houses, city: any.city, postcode: any.postcode, loose: false } : null;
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
  let got;
  looking = true;
  try {
    got = await findAway(a);
  } catch {
    toast('Справочники адресов не отвечают: похоже, нет связи. Поставь точку на карте.', 'bad');
    return;
  } finally {
    looking = false;
  }
  if (!got) {
    toast('Такого дома не нашёл. Проверь улицу и номер или поставь точку на карте.', 'bad');
    return;
  }
  if (got.places) {
    offered = { q, places: got.places.map((pl) => ({ ...pl, apt: got.house.apt || '' })) };
    refresh();
    toast('Таких адресов несколько: выбери нужный');
    return;
  }
  const spot = spotOf(got);
  settled(job, addParcel({ ...spot, code: job ? job.code : '' }), spot.far ? '' : 'дом нашёл в реестре');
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
  else placing = { s: street ? street.street.name : t || 'Без адреса', n: '', apt: '', c: '', job };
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
  wash = L.polygon([world, db.polygon], { stroke: false, fillOpacity: 0.55, interactive: false }).addTo(map);
  outline = L.polygon(db.polygon, { weight: 3, fill: false, interactive: false, dashArray: '2 7', lineCap: 'round' }).addTo(map);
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
  map.fitBounds(bounds(db.polygon), { padding: [14, 14] });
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
  found = { street, num, lat, lon, ring: spot, known: !!entry, out: entry ? !entry.inside : !db.isInside(lat, lon) };
  pick = null;
  if (tab !== 'map') setTab('map');
  if (!map) return;
  if (move) map.setView(spot, Math.max(map.getZoom(), 18));
  renderMap();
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
        const note = state.notes[s.street.name + '|' + s.num] || (s.entry.inside ? '' : 'у границы района');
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
  wash.setStyle({ fillColor: dark ? '#0c0f14' : '#eef1f5' });
  outline.setStyle({ color: dark ? '#ff8a33' : '#ff6a00' });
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
    const res = await fetch('./data/map.json');
    if (!res.ok) return;
    plan = new Plan(await res.json(), { polygon: db.polygon });
  } catch {
    return;
  }
  await labelFonts();
  paintMap();
  syncBase();
  // the lettering is measured with the face at hand: when a face of the family arrives later, measure again
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener('loadingdone', (e) => {
      if (![...(e.fontfaces || [])].some((f) => /Sofia/.test(f.family))) return;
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
      else map.fitBounds(bounds(db.polygon), { padding: [14, 14] });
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
  if (!navigator.geolocation) {
    toast('В этом браузере нет геолокации', 'bad');
    return;
  }
  if (me && Date.now() - me.t < 30000) panToMe();
  else follow = true;
  map.locate({ watch: true, enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}

function panToMe() {
  const away = db.isInside(me.lat, me.lon) ? 0 : distToPolygon([me.lat, me.lon], db.polygon);
  if (away > 3000) toast(`Ты в ${far(away)} от района`);
  map.setView([me.lat, me.lon], Math.max(map.getZoom(), away > 3000 ? 13 : 16));
}

function drawMe() {
  const L = window.L;
  meLayer.clearLayers();
  if (!me) return;
  L.circle([me.lat, me.lon], { radius: Math.min(me.acc || 0, 250), color: '#1e6bff', weight: 1, fillColor: '#1e6bff', fillOpacity: 0.12, interactive: false }).addTo(meLayer);
  L.marker([me.lat, me.lon], { icon: L.divIcon({ className: 'pin-box', html: h('div', { class: 'me' }), iconSize: [20, 20], iconAnchor: [10, 10] }), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(meLayer);
}

/** Parcels that are not of the district and are still to be dealt with. */
const strangers = () => state.parcels.filter((p) => p.far && p.st !== 'done');

function renderMap() {
  drawPins();
  renderPanel();
  // strangers usually lie off the picture of the district: the button counts them and brings them into view
  const n = strangers().length;
  const btn = $('far-btn');
  btn.hidden = !n || !!placing || !!pick;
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
    const el = h('div', { class: 'pin ' + kinds.map((k) => 'pin-' + k).join(' ') + (stop.approx ? ' pin-approx' : '') + (stop.far ? ' pin-stranger' : '') }, text);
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

  const shown = pick ? pick.variants[pick.i] : null;
  const order = new Map(shown ? shown.stops.map((s, i) => [s.key, i + 1]) : []);
  for (const s of groupStops(poolParcels())) {
    const n = order.get(s.key);
    if (n) pin(s, ['pick'], String(n), 32, 600 + n);
    else pin(s, shown ? ['pool', 'faded'] : ['pool'], s.count > 1 ? String(s.count) : '', 28, 0);
  }
  const stops = runStops();
  const next = stops.find((s) => !s.done);
  for (const s of stops) {
    if (s.done) pin(s, ['done'], icon('check', 14), 24, 100);
    else if (s === next) pin(s, ['run', 'next'], String(s.no), 44, 900);
    else pin(s, ['run'], String(s.no), 32, 800 - s.no); // the sooner the stop, the higher it lies in a pile of pins
  }
  if (shown) line(shown.stops.map((s) => [s.lat, s.lon]), true);
  else if (state.run) {
    const road = state.run.road && state.run.line && state.run.line.length > 1;
    line(road ? state.run.line : stops.filter((s) => !s.done).map((s) => [s.lat, s.lon]), !road);
  }
}

const clampWant = (v) => Math.max(1, Math.min(999, Math.round(Number(v)) || 1));

function renderPanel() {
  const panel = $('panel');
  $('aim').hidden = !placing;
  // do not rebuild the panel under the finger while the number of parcels is being typed
  const typing = document.activeElement && document.activeElement.classList.contains('want');
  if (typing && !placing && !pick && !found && !state.run) return;

  if (found && !placing) {
    const here = state.parcels.filter((p) => keyOf(p) === noteKey(found) && p.st !== 'done');
    const again = () => renderMap();
    const info = [found.known ? '' : 'этого дома нет в базе района', found.out ? 'дом за границей района' : '', here.length ? `здесь ${packs(here.length)}` + (here.some((p) => p.st === 'run') ? ' из рейса' : ' из кучи') : ''].filter(Boolean).join(', ');
    fill(panel,
      h('div', { class: 'panel-head' }, h('div', { class: 'panel-title' }, place(found)), h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Закрыть', onclick: () => { found = null; renderMap(); } }, icon('close', 22))),
      info ? h('p', { class: 'hint' }, info.charAt(0).toUpperCase() + info.slice(1)) : null,
      doorTags(found, here.map((p) => p.apt)),
      noteChip(found, again),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: addAtFound }, icon('plus', 20), 'Пачка сюда'), navLink(here.length ? { ...found, parcels: here } : found, 'Вести')),
      noteOf(found) ? null : h('button', { class: 'link', type: 'button', onclick: () => openNote(found, again) }, 'Добавить заметку: код, подъезд, этаж'),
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
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: () => setTab('run') }, 'Открыть рейс'), left.length ? navLink(left[0], `Вести к №${NB}${left[0].no}`) : null),
    );
    return;
  }

  const pool = poolParcels();
  if (!pool.length) {
    fill(panel, h('p', { class: 'lead' }, 'На карте пока пусто. Сними этикетки, и пачки появятся здесь.'), h('button', { class: 'btn primary wide', type: 'button', onclick: () => setTab('scan') }, 'Снимать этикетки'));
    return;
  }
  // The number can be typed or stepped by fives. It is updated in place: rebuilding the panel here would
  // swallow the tap on "Подобрать ближайшие" that follows right after typing.
  const forms = ['пачку', 'пачки', 'пачек'];
  const input = h('input', { class: 'want', type: 'number', inputmode: 'numeric', min: '1', max: '999', value: String(state.settings.want), 'aria-label': 'Сколько пачек взять' });
  const word = h('span', { class: 'take-word' }, plural(state.settings.want, forms));
  const set = (v) => {
    const n = clampWant(v);
    state.settings.want = n;
    store.save(state);
    input.value = String(n);
    word.textContent = plural(n, forms);
  };
  input.addEventListener('focus', () => input.select());
  input.addEventListener('input', () => {
    if (input.value !== '') word.textContent = plural(clampWant(input.value), forms);
  });
  input.addEventListener('change', () => set(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
  });
  fill(panel, 
    h(
      'div',
      { class: 'take' },
      h('span', { class: 'take-word' }, 'Взять'),
      h(
        'div',
        { class: 'stepper' },
        h('button', { class: 'step', type: 'button', 'aria-label': 'На пять меньше', onclick: () => set((Math.ceil(state.settings.want / 5) - 1) * 5) }, '−'),
        input,
        h('button', { class: 'step', type: 'button', 'aria-label': 'На пять больше', onclick: () => set((Math.floor(state.settings.want / 5) + 1) * 5) }, '+'),
      ),
      word,
    ),
    h('button', { class: 'btn primary wide', type: 'button', onclick: () => startPick() }, 'Подобрать ближайшие'),
    h('p', { class: 'hint' }, `В куче ${packs(pool.length)} на ${onAddrs(groupStops(pool).length)}. Нажми на пачку, чтобы собрать рейс вокруг неё, или на дом, чтобы увидеть его адрес.`),
  );
}

/** One more parcel for the house that is picked on the map: no photo, no typing. */
function addAtFound() {
  const { street, num, lat, lon, out } = found;
  const p = addParcel({ s: street, n: num, lat, lon, out });
  jobs.unshift({ id: ++jobSeq, state: 'ok', title: label(p), note: `пачка ${p.no}` + (p.st === 'run' ? ', сразу в рейс' : ''), parcelId: p.id, thumb: '', guess: '', options: [], code: '' });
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
  state.run = { keys, line: null, meters: v.length, road: false, t: Date.now() };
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
  const p = addParcel({ s, n, apt, c: town || '', lat: c.lat, lon: c.lng, approx: true, out: !db.isInside(c.lat, c.lng), far: isFar(c.lat, c.lng), code: job ? job.code : '' });
  settled(job && jobs.includes(job) ? job : null, p);
}

/** ", подъезд 2" for a parcel whose flat the map can place behind an entrance; '' otherwise. */
const doorText = (p) => {
  const d = doorFor(doorsOf(p), p.apt);
  return d ? ', ' + doorName(d) : '';
};

/** Where to lead: the entrance, when every parcel still to hand over here goes through the same known one. */
function target(stop) {
  const list = doorsOf(stop);
  if (!list || !stop.parcels) return stop;
  const doors = new Map();
  for (const p of stop.parcels) {
    if (p.st === 'done') continue;
    const d = doorFor(list, p.apt);
    if (!d) return stop;
    doors.set(d.ref + '|' + d.range, d);
  }
  return doors.size === 1 ? [...doors.values()][0] : stop;
}

function navLink(stop, text = 'Вести') {
  const to = target(stop);
  return h('a', { class: 'btn go', href: `https://www.google.com/maps/dir/?api=1&destination=${to.lat.toFixed(6)},${to.lon.toFixed(6)}&travelmode=driving`, target: '_blank', rel: 'noopener' }, icon('nav', 20), text);
}

/** The sheet of one point on the map: what lies there and what can be done with it. */
function openStop(key) {
  if (placing) return;
  const stops = runStops();
  const inRun = stops.find((s) => s.key === key);
  const stop = inRun || groupStops(poolParcels()).find((s) => s.key === key);
  if (!stop) return;
  const body = [];
  if (stop.far) body.push(h('p', { class: 'state bad' }, `Не из твоего района: ${far(distToPolygon([stop.lat, stop.lon], db.polygon))} от его границы` + (stop.pc ? `, ${pcText(stop.pc)}.` : '.')));
  const notes = [inRun ? `Остановка ${inRun.no} в рейсе` : '', stop.approx ? 'точка поставлена руками' : '', stop.out && !stop.far ? 'дом у границы района' : ''].filter(Boolean);
  if (notes.length) body.push(h('p', { class: 'hint' }, notes.join(', ')));
  body.push(
    h(
      'div',
      null,
      stop.parcels.map((p) =>
        h(
          'div',
          { class: 'parcel' },
          h('span', null, `Пачка ${p.no}` + (p.apt ? `, кв. ${p.apt}` : '') + doorText(p) + (p.st === 'done' ? ', отдана' : '')),
          h('button', { class: 'job-act', type: 'button', onclick: () => { removeParcel(p.id); closeSheet(); commit(); toast(`Убрал: ${label(p)}`); } }, 'Убрать'),
        ),
      ),
    ),
  );
  body.push(doorTags(stop, stop.parcels.map((p) => p.apt)));
  // a note belongs to a house, so a point without a house number cannot carry one
  if (stop.num) body.push(noteChip(stop, () => openStop(key)) || h('button', { class: 'link', type: 'button', onclick: () => openNote(stop, () => openStop(key)) }, 'Добавить заметку: код, подъезд, этаж'));
  if (inRun) {
    body.push(h('div', { class: 'row' }, navLink(stop), inRun.done ? h('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); deliver(key, false); } }, 'Вернуть в рейс') : h('button', { class: 'btn primary', type: 'button', onclick: () => { closeSheet(); deliver(key, true); } }, 'Отдал')));
  } else if (!state.run) {
    body.push(h('button', { class: 'btn primary wide', type: 'button', onclick: () => { closeSheet(); startPick([stop.lat, stop.lon]); } }, `Собрать ${packs(state.settings.want)} вокруг этого адреса`));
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

/**
 * Put the stops that are still to do in order. Straight-line distances give the first answer at once;
 * then, if allowed and online, real driving times from the routing server improve it and draw the road.
 *   from  - [lat, lon] to start from (the courier's position)
 *   first - key of the stop that has to be first
 *   keep  - true: do not reorder, only redraw the road for the present order
 */
async function reroute({ from = null, first = '', keep = false } = {}) {
  if (!state.run) return;
  const token = ++routeToken;
  let todo = runStops().filter((s) => !s.done);
  if (first) todo = [...todo.filter((s) => s.key === first), ...todo.filter((s) => s.key !== first)];
  const all = [...(from ? [from] : []), ...todo.map((s) => [s.lat, s.lon])];
  const solve = (M) => {
    if (keep) return todo;
    const order = from ? optimizeOrder(M, true).slice(1).map((i) => i - 1) : optimizeOrder(M, !!first);
    return order.map((i) => todo[i]);
  };
  const through = (stops) => [...(from ? [from] : []), ...stops.map((s) => [s.lat, s.lon])];
  const set = (stops, extra) => {
    // with `keep` the stop numbers stay exactly as they are: they may already be written on the parcels
    if (keep) state.run = { ...state.run, ...extra };
    else applyOrder(stops.map((s) => s.key), extra);
    commit();
  };

  let ordered = solve(matrixOf(all));
  set(ordered, { line: null, road: false, meters: pathLength(through(ordered)) });

  if (!state.settings.roads || all.length < 2 || all.length > 70 || navigator.onLine === false) return;
  try {
    if (!keep) {
      const drive = await roadMatrix(all);
      if (token !== routeToken || !state.run) return;
      ordered = solve(drive.map((row, i) => row.map((seconds, j) => (i === j ? 0 : hop(dist(all[i], all[j]), seconds).cost))));
    }
    const points = through(ordered);
    const legs = await roadLegs(points);
    if (token !== routeToken || !state.run) return;
    // the line on the map: the road where the van is moved, a straight stroke where it is quicker to walk
    const line = [points[0]];
    let meters = 0;
    legs.forEach((leg, i) => {
      const way = hop(dist(points[i], points[i + 1]), leg.seconds);
      if (!way.walk) line.push(...leg.line);
      line.push(points[i + 1]);
      meters += way.walk ? way.meters : leg.meters;
    });
    set(ordered, { line, road: true, meters });
  } catch {}
}

/**
 * Getting from one door to the next: walk, or move the van? Whichever is quicker.
 * A courier does not drive round the block to a house 40 metres back up a one-way street.
 *   straight - metres as the crow flies, seconds - the drive as the routing server sees it (null: no road)
 */
function hop(straight, seconds) {
  const meters = straight * 1.4; // walking is never a straight line
  const walk = meters / 1.2; // seconds at an unhurried pace with a parcel
  const drive = seconds == null ? Infinity : seconds + 45; // starting, parking and getting out again
  return walk <= drive ? { walk: true, cost: walk, meters } : { walk: false, cost: drive, meters };
}

function deliver(key, yes) {
  for (const p of state.parcels) if (p.st !== 'pool' && keyOf(p) === key) p.st = yes ? 'done' : 'run';
  expanded = '';
  signal('done');
  commit();
  if (yes && tab === 'run') $('run').scrollTo({ top: 0 });
  if (yes && runStops().every((s) => s.done)) toast('Всё отдано. Заверши рейс и бери следующие пачки.', 'good');
  reroute({ keep: true }); // the road and its length now cover only what is left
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

function reverseRun() {
  const todo = runStops().filter((s) => !s.done).map((s) => s.key).reverse();
  applyOrder(todo, { line: null, road: false });
  commit();
  reroute({ keep: true });
}

function finishRun() {
  const all = runParcels();
  const back = all.filter((p) => p.st === 'run').length;
  const gone = all.length - back;
  ask({
    title: 'Завершить рейс',
    text: back ? `Отдано: ${packs(gone)}. Не отдано: ${packs(back)}, они вернутся в кучу, их можно взять в следующий рейс.` : `Отдано: ${packs(gone)}. Список рейса очистится.`,
    yes: 'Завершить рейс',
    then: () => {
      state.parcels = state.parcels.filter((p) => p.st !== 'done');
      for (const p of state.parcels) if (p.st === 'run') p.st = 'pool';
      state.run = null;
      scanMode = 'add';
      routeToken++;
      commit();
      setTab(poolParcels().length ? 'map' : 'scan');
    },
  });
}

function renderRun() {
  const box = $('run');
  if (!state.run) {
    const n = poolParcels().length;
    fill(box,
      h(
        'div',
        { class: 'empty' },
        h('div', { class: 'empty-art' }, icon('route', 38)),
        h('h1', null, 'Рейса пока нет'),
        h('p', { class: 'lead' }, n ? `В куче ${packs(n)}. На карте выбери, сколько взять, и приложение соберёт те, что лежат ближе всего друг к другу.` : 'Сначала сними этикетки пачек. Потом на карте выбери, сколько взять, и приложение соберёт самые близкие друг к другу.'),
        h('button', { class: 'btn primary wide', type: 'button', onclick: () => setTab(n ? 'map' : 'scan') }, n ? 'Открыть карту' : 'Снимать этикетки'),
      ),
    );
    return;
  }

  const stops = runStops();
  const todo = stops.filter((s) => !s.done);
  const done = stops.filter((s) => s.done);
  const left = todo.reduce((n, s) => n + s.parcels.filter((p) => p.st !== 'done').length, 0);
  const way = state.run.meters ? ` Путь ${far(state.run.meters)}${state.run.road ? ' с учётом дорог' : ' по прямой'}.` : '';
  const again = () => renderRun();
  const meta = (s) => packs(s.count) + ': ' + s.parcels.map((p) => `№${p.no}` + (p.apt ? ` кв. ${p.apt}` : '') + doorText(p)).join('; ') + (s.approx ? '. Точка поставлена руками' : '');
  // a stop that is not of the district says so in the same red as on the map
  const alien = (s) => (s.far ? h('span', { class: 'stop-far' }, icon('away', 16), 'Не из твоего района' + (s.pc ? ', ' + pcText(s.pc) : '')) : null);
  const flats = (s) => s.parcels.map((p) => p.apt);
  const addNote = (s) => h('button', { class: 'link', type: 'button', onclick: () => openNote(s, again) }, 'Добавить заметку: код, подъезд, этаж');

  // the stop to go to now: one large card with everything needed at the door
  const hero = (s) =>
    h(
      'section',
      { class: 'next', 'aria-label': 'Следующая остановка' },
      h('div', { class: 'next-top' }, h('div', { class: 'next-no' }, String(s.no)), h('div', null, h('div', { class: 'next-addr' }, place(s)), h('div', { class: 'next-meta' }, meta(s)), alien(s))),
      doorTags(s, flats(s)),
      s.num ? noteChip(s, again) : null,
      h('div', { class: 'row' }, navLink(s), h('button', { class: 'btn light', type: 'button', onclick: () => deliver(s.key, true) }, icon('check', 20), 'Отдал')),
      s.num && !noteOf(s) ? addNote(s) : null,
    );

  const item = (s) => {
    const open = expanded === s.key;
    const note = s.num ? noteOf(s) : '';
    const main = [
      h(
        'button',
        { class: 'stop-tap', type: 'button', 'aria-expanded': String(open), onclick: () => { expanded = open ? '' : s.key; renderRun(); } },
        h('span', { class: 'stop-addr' }, place(s)),
        h('span', { class: 'stop-meta' }, meta(s)),
        alien(s),
        note && !open ? h('span', { class: 'stop-key' }, icon('key', 16), note) : null,
      ),
    ];
    if (open) {
      main.push(doorTags(s, flats(s)));
      if (s.num) main.push(noteChip(s, again) || addNote(s));
      if (s.done) main.push(h('div', { class: 'stop-act' }, h('button', { class: 'btn', type: 'button', onclick: () => deliver(s.key, false) }, 'Вернуть в рейс')));
      else {
        main.push(h('div', { class: 'stop-act' }, navLink(s), h('button', { class: 'btn primary', type: 'button', onclick: () => deliver(s.key, true) }, icon('check', 20), 'Отдал')));
        main.push(h('button', { class: 'link', type: 'button', onclick: () => { expanded = ''; reroute({ first: s.key }); toast(`Начинаю с ${place(s)}`, 'good'); } }, 'Начать с этого адреса'));
      }
    }
    return h('li', { class: 'stop' + (s.done ? ' done' : '') }, h('div', { class: 'stop-no' }, s.done ? icon('check', 22) : String(s.no)), h('div', { class: 'stop-main' }, main));
  };
  const tool = (ico, text, fn) => h('button', { class: 'tool', type: 'button', onclick: fn }, icon(ico, 18), text);
  const share = stops.length ? Math.round((done.length / stops.length) * 100) : 0;

  fill(box,
    h(
      'div',
      { class: 'run-head' },
      h('div', { class: 'run-top' }, h('h1', null, todo.length ? 'Рейс' : 'Всё отдано'), h('span', { class: 'run-count' }, `отдано ${done.length} из ${stops.length}`)),
      h('div', { class: 'bar' + (todo.length ? '' : ' full'), role: 'progressbar', 'aria-label': 'Сколько адресов отдано', 'aria-valuemin': '0', 'aria-valuemax': String(stops.length), 'aria-valuenow': String(done.length) }, h('i', { style: `width: ${share}%` })),
      h('p', { class: 'hint' }, todo.length ? `Осталось ${addrs(todo.length)}, ${packs(left)}.${way}` : `Отдано ${packs(runParcels().length)} на ${onAddrs(done.length)}.`),
      todo.length > 1 ? h('div', { class: 'run-tools' }, tool('locate', 'От меня', fromMe), tool('swap', 'Развернуть', reverseRun), tool('map', 'На карте', () => { setTab('map'); fitStops(todo); })) : null,
      todo.length ? null : h('button', { class: 'btn go wide', type: 'button', onclick: finishRun }, 'Завершить рейс'),
    ),
    todo.length ? hero(todo[0]) : null,
    todo.length > 1 ? h('ol', { class: 'stops' }, todo.slice(1).map(item)) : null,
    done.length ? h('h2', { class: 'run-sub' }, `Отдано: ${done.length}`) : null,
    done.length ? h('ol', { class: 'stops' }, done.map(item)) : null,
    todo.length ? h('div', { class: 'run-foot' }, h('button', { class: 'btn danger wide', type: 'button', onclick: finishRun }, 'Завершить рейс')) : null,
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
  const body = [
    block(
      'Вид',
      seg('Тема', state.settings.theme, [['auto', 'Как в телефоне'], ['light', 'Светлая'], ['dark', 'Тёмная']], (v) => { state.settings.theme = v; store.save(state); applyTheme(); }),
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
      h('p', { class: 'hint' }, 'Одна этикетка на Opus 5.5 стоит один-два цента, сорок пачек выйдут дешевле доллара. Если Opus или Sonnet откажется читать фото, запрос сам перейдёт к запасной модели.'),
      seg('Кто читает этикетки', state.settings.engine, [['auto', 'Claude, если есть ключ'], ['local', 'Только телефон']], (v) => { state.settings.engine = v; store.save(state); render(); }),
      h('button', { class: 'btn', type: 'button', onclick: async (e) => { e.target.disabled = true; offline.textContent = 'Скачиваю чтение на телефон'; offline.textContent = (await warmLocalOcr()) ? 'Готово: чтение на телефоне скачано и работает без интернета.' : 'Не скачалось: нет связи. Попробуй ещё раз.'; e.target.disabled = false; } }, 'Скачать чтение на телефон'),
      offline,
    ),
    block(
      'Маршрут',
      toggle('Считать порядок по дорогам', state.settings.roads, (on) => { state.settings.roads = on; store.save(state); }),
      h('p', { class: 'hint' }, 'Порядок объезда считает открытый сервис маршрутов OSRM. Ему уходят только координаты домов, без имён и квартир. Без этого порядок считается по прямой.'),
    ),
    block(
      'Заметки к домам',
      h('p', { class: 'hint' }, noted ? `Заметок: ${noted}. Они хранятся только в этом телефоне и остаются, когда пачки и рейс стёрты.` : 'Нажми на дом на карте или открой остановку и запиши код домофона, подъезд, этаж. Заметка покажется сама, когда на этот адрес придёт следующая пачка.'),
      noted ? h('button', { class: 'btn danger', type: 'button', onclick: () => ask({ title: 'Стереть заметки', text: `Сотрутся заметки ко всем домам (${noted}). Вернуть их будет нельзя.`, yes: 'Стереть заметки', danger: true, then: () => { state.notes = {}; commit(); toast('Заметки стёрты'); } }) }, 'Стереть все заметки') : null,
    ),
  ];
  if (installEvent) {
    body.push(block('', h('button', { class: 'btn primary wide', type: 'button', onclick: async () => { const ev = installEvent; installEvent = null; closeSheet(); ev.prompt(); } }, 'Поставить на главный экран')));
  }
  body.push(
    block(
      '',
      h('button', { class: 'btn danger wide', type: 'button', onclick: () => ask({ title: 'Стереть всё', text: `Сотрутся все пачки (${state.parcels.length}) и рейс. Ключ, настройки и заметки останутся.`, yes: 'Стереть пачки и рейс', danger: true, then: wipe }) }, 'Стереть все пачки и рейс'),
      h('p', { class: 'hint' }, `Район ${db.name}: ${streets}${NB}${plural(streets, ['улица', 'улицы', 'улиц'])}, ${houses}${NB}${plural(houses, ['дом', 'дома', 'домов'])}. Карта и адреса: © участники OpenStreetMap (ODbL), недостающие дома ищутся в государственном реестре GUGiK. Пачки хранятся только в этом телефоне.`),
    ),
  );
  openSheet({ title: 'Настройки', body });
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
  commit();
  toast('Всё стёрто');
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
  const tabIcons = { scan: 'scan', map: 'map', run: 'route' };
  for (const b of document.querySelectorAll('.tabs button')) b.prepend(h('span', { class: 'tab-ico' }, icon(tabIcons[b.dataset.tab])));

  $('settings-btn').addEventListener('click', openSettings);
  $('heap-btn').addEventListener('click', () => setTab('map'));
  $('engine-chip').addEventListener('click', openSettings);
  $('shutter').addEventListener('click', shoot);
  $('torch-btn').addEventListener('click', toggleTorch);
  $('type-btn').addEventListener('click', () => openFix(null));
  $('find-btn').addEventListener('click', openFind);
  $('locate-btn').addEventListener('click', locate);
  $('layer-btn').addEventListener('click', toggleLayer);
  $('fit-btn').addEventListener('click', () => {
    if (!ensureMap()) return;
    const stops = [...groupStops(poolParcels()), ...runStops()];
    map.fitBounds(bounds([...db.polygon, ...stops.map((s) => [s.lat, s.lon])]), { padding: [14, 14] });
  });
  $('file').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    for (const f of files) {
      try {
        enqueue(await fileToCanvas(f));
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
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCamera();
    else if (tab === 'scan') startCamera();
  });
  if (darkQuery) {
    if (darkQuery.addEventListener) darkQuery.addEventListener('change', applyTheme);
    else if (darkQuery.addListener) darkQuery.addListener(applyTheme);
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
  });
}

async function boot() {
  state = store.load();
  setSound(state.settings.sound);
  applyTheme();
  try {
    const res = await fetch('./data/district.json');
    if (!res.ok) throw new Error(String(res.status));
    db = new AddressDb(await res.json());
  } catch {
    fill($('app'), h('p', { class: 'fatal' }, 'База адресов не загрузилась. Проверь интернет и открой приложение ещё раз.'));
    return;
  }
  $('district').textContent = db.name;
  document.title = `Пачки ${db.name}`;
  jobs = state.todo.map((t) => ({ ...t, id: ++jobSeq, thumb: '', mode: 'add' }));
  bind();
  setTab(state.run ? 'run' : 'scan');
  loadPlan();

  // for testing from the console: feed a photo (Blob or File) as if it had been shot, look at what the app holds
  window.paczki = { addPhoto: async (blob) => enqueue(await fileToCanvas(blob)), peek: () => ({ map, plan, planTiles, state }) };

  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || local)) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

boot();