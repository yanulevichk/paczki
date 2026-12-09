// Пачки: photograph parcel labels, see them on the district map, pick the N that lie closest together
// and deliver them in a sensible order. Everything lives on the phone; see README for what goes online.
import { AddressDb, fold, norm, parseHouse, STREET_PREFIX } from './addressdb.js';
import { resolveFields } from './matcher.js';
import { readOnPhone } from './reader.js';
import { groupStops, stopKey, pickClusters, optimizeOrder, matrixOf, pathLength } from './planner.js';
import { dist, distToPolygon, bounds } from './geo.js';
import { store } from './store.js';
import { aiRead, checkKey, warmLocalOcr, MODELS } from './ocr.js';
import { registryFind, roadMatrix, roadLegs } from './services.js';
import { h, fill, icon, openSheet, closeSheet, ask, toast, plural } from './ui.js';

const $ = (id) => document.getElementById(id);
// a number never parts from its word at a line break: "550 м", "5 пачек"
const NB = ' ';
const packs = (n) => `${n}${NB}${plural(n, ['пачка', 'пачки', 'пачек'])}`;
const addrs = (n) => `${n}${NB}${plural(n, ['адрес', 'адреса', 'адресов'])}`;
const onAddrs = (n) => `${n}${NB}${n % 10 === 1 && n % 100 !== 11 ? 'адресе' : 'адресах'}`;
const far = (m) => (m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)}${NB}м` : `${(m / 1000).toFixed(1).replace('.', ',')}${NB}км`);
const buzz = (pattern) => {
  try {
    // before the first tap the browser refuses to vibrate and complains in the console
    if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) navigator.vibrate(pattern);
  } catch {}
};

let db = null;
let state = null;
let tab = '';

// ---------- parcels ----------

const keyOf = stopKey;
/** "Sielecka 10" for a parcel ({ s, n }) or for a stop ({ street, num }). */
const place = (x) => {
  const street = x.s ?? x.street, num = x.n ?? x.num;
  return street + (num ? ' ' + num : '');
};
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

function addParcel({ s, n, apt = '', lat, lon, approx = false, out = false, code = '' }) {
  if (!state.parcels.length) state.seq = 0;
  const p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), no: ++state.seq, s, n, apt, lat, lon, st: 'pool', approx, out, code, t: Date.now() };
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
    .map(({ state: st, title, note, why, guess, options, read, code, spot }) => ({ state: st, title, note, why, guess, options, read, code, spot }));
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
  $('tab-run-n').textContent = state.run ? String(runStops().filter((s) => !s.done).length) : '';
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
  buzz(25);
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

// Claude is skipped while this says so: a wrong key or an empty balance until settings change, lost signal for a while.
let aiPause = { kind: '', until: 0 };
const hardPause = () => aiPause.kind === 'auth' || aiPause.kind === 'billing';
const aiOn = () => state.settings.engine !== 'local' && !!store.getKey() && !hardPause();

function aiTrouble(e) {
  const kind = e.kind || 'network';
  const again = aiPause.kind === kind && Date.now() < aiPause.until;
  const pause = kind === 'auth' || kind === 'billing' ? Infinity : kind === 'network' || kind === 'server' ? 45000 : kind === 'rate' ? 20000 : 0;
  aiPause = { kind, until: Date.now() + pause };
  if (!again) toast(e.message + ' Читаю сам, на телефоне.', 'bad');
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
      aiPause = { kind: '', until: 0 };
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

  if (res.status === 'outside') {
    // Claude names the street and the town; the phone's own reader only knows that the postcode is a stranger
    const r = res.read;
    job.state = 'foreign';
    job.read = r;
    job.guess = [r.street, r.building].filter(Boolean).join(' ');
    job.title = job.guess || `Индекс ${r.postcode}`;
    job.note = 'Не из твоего района' + (r.city ? ': ' + r.city : '');
    buzz([90, 60, 90]);
    return;
  }
  if (res.status === 'none') return failed(job, 'Сними ещё раз или впиши адрес руками');

  job.state = 'ask';
  job.title = place({ s: best.street.name, n: best.num || '' });
  job.why = res.status === 'number' ? 'number' : best.pcBad ? 'postcode' : !best.entry ? (registry === 'offline' ? 'unchecked' : 'unknown') : best.sender ? 'sender' : 'rival';
  job.note = { number: 'Не вижу номер дома', postcode: 'Индекс не из этого района', unknown: 'Такого дома нет в базе', unchecked: 'Такого дома нет в базе', sender: 'Это адрес отправителя?', rival: 'Проверь адрес' }[job.why];
  buzz([60, 50, 60]);
}

function accept(job, spot, note = '') {
  const twin = job.code && state.parcels.find((p) => p.code && p.code === job.code);
  if (twin && !job.forced) {
    job.state = 'dup';
    job.title = label(twin);
    job.note = `Эта пачка уже снята, номер ${twin.no}`;
    job.spot = spot;
    buzz([60, 50, 60]);
    return;
  }
  finish(job, addParcel({ ...spot, code: job.code }), note);
}

function finish(job, p, note = '') {
  job.state = 'ok';
  job.parcelId = p.id;
  job.title = label(p);
  job.note = [`пачка ${p.no}`, p.st === 'run' ? 'сразу в рейс' : '', note, p.approx ? 'точка поставлена руками' : p.out ? 'у границы района' : ''].filter(Boolean).join(', ');
  job.thumb = '';
  buzz(40);
}

function failed(job, note) {
  job.state = 'fail';
  job.title = 'Адрес не прочитался';
  job.note = note;
  buzz([90, 60, 90]);
}

/** "Проверяю рейс": does the parcel in front of the camera belong to the run? */
function verdict(job, res) {
  const best = res.best;
  job.thumb = '';
  if (res.status === 'outside') {
    const where = [res.read.street, res.read.building].filter(Boolean).join(' ') || `Индекс ${res.read.postcode}`;
    job.state = 'leave';
    job.title = 'Оставь';
    job.note = `${where} не из твоего района`;
    buzz([80, 60, 80, 60, 80]);
    showVerdict('leave', 'Оставь', job.note);
    return;
  }
  if (!best || !best.num) {
    failed(job, 'Сними ещё раз');
    showVerdict('unsure', '?', 'Адрес не прочитался');
    return;
  }
  const where = place({ s: best.street.name, n: best.num });
  const stop = runStops().find((s) => s.key === best.street.name + '|' + best.num);
  if (stop) {
    job.state = 'take';
    job.title = `Бери, остановка ${stop.no}`;
    job.note = where;
    buzz(120);
    showVerdict('take', 'Бери', `остановка ${stop.no}, ${where}`);
  } else {
    job.state = 'leave';
    job.title = 'Оставь';
    job.note = `${where} не в рейсе`;
    buzz([80, 60, 80, 60, 80]);
    showVerdict('leave', 'Оставь', `${where} не в рейсе`);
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
  $('shutter').textContent = camState === 'live' ? (check ? 'Проверить этикетку' : 'Снять этикетку') : 'Открыть камеру';
  const chip = $('engine-chip');
  chip.textContent = aiOn() ? 'Читает Claude' : 'Читает телефон';
  chip.className = 'chip' + (aiOn() ? '' : ' off');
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
  const mark = { ok: 'check', take: 'check', ask: 'ask', dup: 'twice', fail: 'cross', foreign: 'cross', leave: 'cross' }[job.state];
  const button = (text, fn, strong) => h('button', { class: 'job-act' + (strong ? ' strong' : ''), type: 'button', onclick: fn }, text);
  let act = null;
  if (job.state === 'ok' && job.parcelId) act = button('Убрать', () => undo(job));
  else if (job.state === 'ask') act = button('Уточнить', () => openFix(job), true);
  else if (job.state === 'fail') act = button('Вписать', () => openFix(job), true);
  else if (job.state === 'foreign') act = button('Решить', () => openFix(job));
  else if (job.state === 'dup') act = button('Решить', () => openFix(job));
  return h(
    'div',
    { class: 'job ' + job.state },
    h('div', { class: 'job-mark' }, mark ? icon(mark, 28) : null),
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
  if (job) finish(job, p, note);
  else {
    jobs.unshift({ id: ++jobSeq, state: 'ok', title: label(p), note: `пачка ${p.no}` + (p.st === 'run' ? ', сразу в рейс' : ''), parcelId: p.id, thumb: '', guess: '', options: [], code: '' });
    trimJobs();
    buzz(40);
  }
  closeSheet();
  commit();
  toast(`Добавил: ${label(p)}`, 'good');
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

function openFix(job) {
  const input = h('input', { class: 'input', id: 'fix-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'done', placeholder: 'например, Sielecka 10', value: job ? job.guess + (job.why === 'number' ? ' ' : '') : '' });
  const list = h('div', { class: 'opts' });
  const refresh = () => fill(list, ...fixOptions(job, input, refresh));
  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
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
  }[job.why] || {
    fail: 'Адрес на фото не разобрал. Впиши улицу и дом.',
    foreign: job.guess
      ? `На этикетке «${job.guess}». Такой улицы в районе нет: похоже, пачка не твоя.`
      : `На этикетке индекс ${job.read ? job.read.postcode : ''}, он не из твоего района: похоже, пачка не твоя. Если это ошибка, впиши адрес сам.`,
    dup: `Пачка с таким номером уже снята: ${job.title}. Если это другая пачка на тот же адрес, добавь её.`,
  }[job.state] || '';

  const body = [];
  if (job && job.thumb) body.push(h('img', { class: 'shot', src: job.thumb, alt: 'Снятая этикетка' }));
  if (why) body.push(h('p', { class: 'lead' }, why));
  if (job && job.state === 'dup' && job.spot) {
    body.push(h('button', { class: 'btn primary wide', type: 'button', onclick: () => { job.forced = true; settled(job, addParcel({ ...job.spot, code: '' })); } }, 'Добавить ещё одну пачку'));
  } else {
    body.push(h('div', { class: 'field' }, h('label', { for: 'fix-input' }, 'Улица и дом'), input), list);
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

  // what the reader itself proposed, while the field still shows its guess
  if (job && q === job.guess) for (const o of job.options) { const c = candOf(o); if (c) offer(c); }

  for (const s of db.suggest(q, 6)) {
    if (s.entry) offer(s);
    else add(s.street.name, 'допиши номер дома', () => { input.value = s.street.name + ' '; input.focus(); refresh(); });
  }

  const parsed = parseQuery(q);
  if (parsed && !parsed.house.entry) {
    const { street, house } = parsed;
    add(`Найти ${street.name} ${house.num} в реестре`, 'в базе района такого дома нет, нужен интернет', () => viaRegistry(job, street.name, house.num, house.apt), 'alt');
    for (const e of db.nearestNumbers(street, house.num, 3)) offer({ street, num: e.num, apt: house.apt, entry: e }, 'соседний дом');
  }
  if (job && job.state === 'foreign' && job.read && job.read.building && q === job.guess) {
    add(`Добавить всё равно: ${job.guess}`, 'найду дом в реестре и поставлю на карту', () => viaRegistry(job, job.read.street, fold(job.read.building), job.read.apartment, { anywhere: true, city: job.read.city }), 'alt');
  }
  if (!rows.length && q.length >= 3) rows.push(h('p', { class: 'hint' }, 'Такой улицы в районе не вижу. Проверь буквы или поставь точку на карте.'));
  return rows;
}

async function viaRegistry(job, streetName, num, apt, opts = {}) {
  toast('Ищу дом в реестре');
  let hit;
  try {
    hit = await findInRegistry(streetName, num, opts);
  } catch {
    toast('Реестр не отвечает: похоже, нет связи. Поставь точку на карте.', 'bad');
    return;
  }
  if (!hit) {
    toast('В реестре такого дома нет. Проверь номер или поставь точку на карте.', 'bad');
    return;
  }
  const known = db.findStreet(streetName);
  settled(job, addParcel({ s: known ? known.street.name : streetName, n: num, apt: apt || '', lat: hit.lat, lon: hit.lon, out: !hit.inside, code: job ? job.code : '' }), 'дом нашёл в реестре');
}

function placeByHand(job, text) {
  if (!ensureMap()) {
    toast('Карта не загрузилась: нет связи', 'bad');
    return;
  }
  const t = text.trim();
  const parsed = parseQuery(t);
  const street = !parsed && t ? db.findStreet(t) : null;
  placing = parsed ? { s: parsed.street.name, n: parsed.house.num, apt: parsed.house.apt, job } : { s: street ? street.street.name : t || 'Без адреса', n: '', apt: '', job };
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
let placing = null; // { s, n, apt, job }: a point is being put on the map by hand

function ensureMap() {
  if (map) return true;
  const L = window.L;
  if (!L) return false;
  map = L.map('map', { zoomControl: false, attributionControl: false, zoomSnap: 0.5, minZoom: 11, maxZoom: 19 });
  L.control.attribution({ prefix: false, position: 'bottomleft' }).addAttribution('© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>').addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: 'anonymous' }).addTo(map);
  // everything outside the district is washed out, the outline is inked like a label frame
  const world = [[85, -179], [85, 179], [-85, 179], [-85, -179]];
  L.polygon([world, db.polygon], { stroke: false, fillColor: '#ffffff', fillOpacity: 0.66, interactive: false }).addTo(map);
  L.polygon(db.polygon, { color: '#000000', weight: 4, fill: false, interactive: false, lineJoin: 'miter' }).addTo(map);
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
  map.on('zoomend', () => $('map').classList.toggle('far', map.getZoom() < 15.5));
  map.fitBounds(bounds(db.polygon), { padding: [14, 14] });
  return true;
}

function showMap() {
  if (!ensureMap()) {
    fill($('map'), h('p', { class: 'map-off' }, 'Карта не загрузилась: нет связи. Съёмка и список рейса работают и без неё.'));
    return;
  }
  requestAnimationFrame(() => {
    map.invalidateSize();
    if (!fitted) {
      fitted = true;
      map.fitBounds(bounds(db.polygon), { padding: [14, 14] });
    }
  });
}

function fitStops(stops) {
  if (!map || !stops.length) return;
  map.fitBounds(bounds(stops.map((s) => [s.lat, s.lon])), { padding: [56, 56], maxZoom: 17 });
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

function renderMap() {
  drawPins();
  renderPanel();
}

function drawPins() {
  if (!map) return;
  const L = window.L;
  pinLayer.clearLayers();
  lineLayer.clearLayers();
  const pin = (stop, kinds, text, size, z) => {
    const el = h('div', { class: 'pin ' + kinds.map((k) => 'pin-' + k).join(' ') + (stop.approx ? ' pin-approx' : '') }, text);
    const m = L.marker([stop.lat, stop.lon], { icon: L.divIcon({ className: 'pin-box', html: el, iconSize: [size, size], iconAnchor: [size / 2, size / 2] }), zIndexOffset: z, keyboard: false });
    m.on('click', () => openStop(stop.key));
    m.addTo(pinLayer);
  };
  const line = (points, dashed) => {
    if (points.length < 2) return;
    L.polyline(points, { color: '#000000', weight: 8, interactive: false, lineCap: 'butt', lineJoin: 'miter' }).addTo(lineLayer);
    L.polyline(points, { color: '#ff6a00', weight: 4, interactive: false, lineCap: 'butt', lineJoin: 'miter', dashArray: dashed ? '10 8' : null }).addTo(lineLayer);
  };

  const shown = pick ? pick.variants[pick.i] : null;
  const order = new Map(shown ? shown.stops.map((s, i) => [s.key, i + 1]) : []);
  for (const s of groupStops(poolParcels())) {
    const n = order.get(s.key);
    if (n) pin(s, ['pick'], String(n), 32, 600 + n);
    else pin(s, shown ? ['pool', 'faded'] : ['pool'], s.count > 1 ? String(s.count) : '', 30, 0);
  }
  const stops = runStops();
  const next = stops.find((s) => !s.done);
  for (const s of stops) {
    if (s.done) pin(s, ['done'], '', 22, 100);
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
  if (typing && !placing && !pick && !state.run) return;

  if (placing) {
    fill(panel, 
      h('p', { class: 'lead' }, 'Подвинь карту так, чтобы крестик встал на дом: ', h('b', null, place(placing))),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: placeHere }, 'Поставить здесь'), h('button', { class: 'btn', type: 'button', onclick: () => { placing = null; renderMap(); } }, 'Отмена')),
    );
    return;
  }

  if (pick) {
    const v = pick.variants[pick.i];
    const want = state.settings.want;
    const kids = [h('p', { class: 'lead' }, h('b', null, packs(v.count)), ` на ${onAddrs(v.stops.length)}, путь между ними ${far(v.length)}`)];
    if (v.count < want) kids.push(h('p', { class: 'hint' }, poolParcels().length < want ? `Просил ${want}, но в куче больше нет.` : `Просил ${want}: ровно столько рядом не набирается, беру ближайшее меньшее.`));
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
      h('p', { class: 'lead' }, left.length ? h('b', null, `Рейс идёт: осталось ${addrs(left.length)}`) : h('b', null, 'Всё отдано')),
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
    h('p', { class: 'hint' }, `В куче ${packs(pool.length)} на ${onAddrs(groupStops(pool).length)}. Нажми на точку на карте, чтобы собрать пачки вокруг неё.`),
  );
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
  const { s, n, apt, job } = placing;
  placing = null;
  const p = addParcel({ s, n, apt, lat: c.lat, lon: c.lng, approx: true, out: !db.isInside(c.lat, c.lng), code: job ? job.code : '' });
  settled(job && jobs.includes(job) ? job : null, p);
}

function navLink(stop, text = 'Вести') {
  return h('a', { class: 'btn go', href: `https://www.google.com/maps/dir/?api=1&destination=${stop.lat.toFixed(6)},${stop.lon.toFixed(6)}&travelmode=driving`, target: '_blank', rel: 'noopener' }, text);
}

/** The sheet of one point on the map: what lies there and what can be done with it. */
function openStop(key) {
  if (placing) return;
  const stops = runStops();
  const inRun = stops.find((s) => s.key === key);
  const stop = inRun || groupStops(poolParcels()).find((s) => s.key === key);
  if (!stop) return;
  const body = [];
  const notes = [inRun ? `Остановка ${inRun.no} в рейсе` : '', stop.approx ? 'точка поставлена руками' : '', stop.out ? 'дом у границы района' : ''].filter(Boolean);
  if (notes.length) body.push(h('p', { class: 'hint' }, notes.join(', ')));
  body.push(
    h(
      'div',
      null,
      stop.parcels.map((p) =>
        h(
          'div',
          { class: 'parcel' },
          h('span', null, `Пачка ${p.no}` + (p.apt ? `, кв. ${p.apt}` : '') + (p.st === 'done' ? ', отдана' : '')),
          h('button', { class: 'job-act', type: 'button', onclick: () => { removeParcel(p.id); closeSheet(); commit(); toast(`Убрал: ${label(p)}`); } }, 'Убрать'),
        ),
      ),
    ),
  );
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
  buzz(30);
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

  const item = (s, isNext) => {
    const open = isNext || expanded === s.key;
    const meta = packs(s.count) + ': ' + s.parcels.map((p) => `№${p.no}` + (p.apt ? ` кв. ${p.apt}` : '')).join(', ');
    const main = [h('button', { class: 'stop-tap', type: 'button', 'aria-expanded': String(open), onclick: () => { expanded = expanded === s.key ? '' : s.key; renderRun(); } }, h('span', { class: 'stop-addr' }, place(s)), h('span', { class: 'stop-meta' }, meta + (s.approx ? ', точка поставлена руками' : '')))];
    if (open && !s.done) {
      main.push(h('div', { class: 'stop-act' }, navLink(s), h('button', { class: 'btn primary', type: 'button', onclick: () => deliver(s.key, true) }, 'Отдал')));
      if (!isNext) main.push(h('button', { class: 'link', type: 'button', onclick: () => { expanded = ''; reroute({ first: s.key }); toast(`Начинаю с ${place(s)}`, 'good'); } }, 'Начать с этого адреса'));
    }
    if (open && s.done) main.push(h('div', { class: 'stop-act' }, h('button', { class: 'btn', type: 'button', onclick: () => deliver(s.key, false) }, 'Вернуть в рейс')));
    return h('li', { class: 'stop' + (isNext ? ' next' : '') + (s.done ? ' done' : '') }, h('div', { class: 'stop-no' }, s.done ? icon('check', 34) : String(s.no)), h('div', { class: 'stop-main' }, main));
  };

  fill(box, 
    h(
      'div',
      { class: 'run-head' },
      h('h1', null, todo.length ? 'Рейс' : 'Всё отдано'),
      h('p', { class: 'lead' }, todo.length ? `Осталось ${addrs(todo.length)}, ${packs(left)}.${way}` : `Отдано ${packs(runParcels().length)} на ${onAddrs(done.length)}.`),
      todo.length > 1 ? h('div', { class: 'run-tools' }, h('button', { class: 'btn', type: 'button', onclick: fromMe }, 'От меня'), h('button', { class: 'btn', type: 'button', onclick: reverseRun }, 'Развернуть'), h('button', { class: 'btn', type: 'button', onclick: () => { setTab('map'); fitStops(todo); } }, 'На карте')) : null,
      todo.length ? null : h('button', { class: 'btn go wide', type: 'button', onclick: finishRun }, 'Завершить рейс'),
    ),
    h('ol', { class: 'stops' }, todo.map((s, i) => item(s, i === 0))),
    done.length ? h('h2', { class: 'run-sub' }, `Отдано: ${done.length}`) : null,
    done.length ? h('ol', { class: 'stops' }, done.map((s) => item(s, false))) : null,
    todo.length ? h('div', { class: 'run-foot' }, h('button', { class: 'btn danger wide', type: 'button', onclick: finishRun }, 'Завершить рейс')) : null,
  );
}

// ---------- settings ----------

let installEvent = null;

function openSettings() {
  const key = store.getKey();
  const keyState = h('p', { class: 'hint', role: 'status' }, key ? (hardPause() ? 'Ключ сохранён, но Claude его не принял. Вставь новый.' : 'Ключ сохранён в этом телефоне.') : 'Ключа нет: адрес читает сам телефон. Это бесплатно, но медленнее и хуже на мятых и рукописных этикетках.');
  const input = h('input', { class: 'input', id: 'key-input', type: 'password', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: key ? 'ключ сохранён' : 'sk-ant-…' });
  const saveKey = h('button', { class: 'btn primary', type: 'button' }, 'Сохранить ключ');
  saveKey.addEventListener('click', async () => {
    const v = input.value.trim();
    if (!v) {
      keyState.textContent = 'Вставь ключ в поле выше.';
      return;
    }
    saveKey.disabled = true;
    keyState.textContent = 'Проверяю ключ';
    try {
      await checkKey(v, state.settings.model);
      store.setKey(v);
      aiPause = { kind: '', until: 0 };
      input.value = '';
      input.placeholder = 'ключ сохранён';
      keyState.textContent = 'Ключ работает. Он сохранён только в этом телефоне.';
    } catch (e) {
      if (e.kind === 'auth') keyState.textContent = 'Claude этот ключ не принял. Скопируй его целиком из Claude Console и вставь ещё раз.';
      else {
        store.setKey(v);
        aiPause = { kind: '', until: 0 };
        input.value = '';
        keyState.textContent = 'Ключ сохранил, но проверить не смог: ' + e.message + ' Проверю на первой этикетке.';
      }
    }
    saveKey.disabled = false;
    render();
  });
  const dropKey = h('button', { class: 'btn', type: 'button', onclick: () => { store.setKey(''); aiPause = { kind: '', until: 0 }; input.placeholder = 'sk-ant-…'; keyState.textContent = 'Ключ удалён из телефона.'; render(); } }, 'Удалить ключ');

  const model = h('select', { class: 'input', id: 'model-select' }, MODELS.map((m) => h('option', { value: m.id, selected: m.id === state.settings.model }, `${m.name}: ${m.note}`)));
  model.addEventListener('change', () => {
    state.settings.model = model.value;
    store.save(state);
  });

  const seg = (current, items, set) => {
    const box = h('div', { class: 'seg', role: 'group' });
    const draw = (now) => fill(box, ...items.map(([value, text]) => h('button', { type: 'button', 'aria-pressed': String(value === now), onclick: () => { set(value); draw(value); } }, text)));
    draw(current);
    return box;
  };

  const streets = db.streets.length;
  const houses = db.streets.reduce((n, s) => n + s.nums.size, 0);
  const offline = h('p', { class: 'hint', role: 'status' }, 'Чтение на телефоне скачивается один раз, около 4 МБ, и потом работает без интернета.');
  const body = [
    h(
      'div',
      { class: 'block' },
      h('div', { class: 'field' }, h('label', { for: 'key-input' }, 'Ключ Claude API'), input),
      h('div', { class: 'row' }, saveKey, key ? dropKey : null),
      keyState,
      h('p', { class: 'hint' }, 'Ключ выдаёт Claude Console: platform.claude.com, раздел API keys. Там же стоит поставить лимит расходов. С ключом фото этикетки уходит в Anthropic, и адрес читается точно, даже рукописный.'),
    ),
    h('div', { class: 'block' }, h('div', { class: 'field' }, h('label', { for: 'model-select' }, 'Модель'), model), h('p', { class: 'hint' }, 'Одна этикетка на Opus 5.5 стоит один-два цента, сорок пачек выйдут дешевле доллара. Если Opus или Sonnet откажется читать фото, запрос сам перейдёт к запасной модели.')),
    h(
      'div',
      { class: 'block' },
      h('span', { class: 'label' }, 'Кто читает этикетки'),
      seg(state.settings.engine, [['auto', 'Claude, если есть ключ'], ['local', 'Только телефон']], (v) => { state.settings.engine = v; store.save(state); render(); }),
      h('button', { class: 'btn', type: 'button', onclick: async (e) => { e.target.disabled = true; offline.textContent = 'Скачиваю чтение на телефон'; offline.textContent = (await warmLocalOcr()) ? 'Готово: чтение на телефоне скачано и работает без интернета.' : 'Не скачалось: нет связи. Попробуй ещё раз.'; e.target.disabled = false; } }, 'Скачать чтение на телефон'),
      offline,
    ),
    h(
      'div',
      { class: 'block' },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.settings.roads, onchange: (e) => { state.settings.roads = e.target.checked; store.save(state); } }), 'Считать порядок по дорогам'),
      h('p', { class: 'hint' }, 'Порядок объезда считает открытый сервис маршрутов OSRM. Ему уходят только координаты домов, без имён и квартир. Без галочки порядок считается по прямой.'),
    ),
  ];
  if (installEvent) {
    body.push(h('div', { class: 'block' }, h('button', { class: 'btn primary wide', type: 'button', onclick: async () => { const ev = installEvent; installEvent = null; closeSheet(); ev.prompt(); } }, 'Поставить на главный экран')));
  }
  body.push(
    h(
      'div',
      { class: 'block' },
      h('button', { class: 'btn danger wide', type: 'button', onclick: () => ask({ title: 'Стереть всё', text: `Сотрутся все пачки (${state.parcels.length}) и рейс. Ключ и настройки останутся.`, yes: 'Стереть пачки и рейс', danger: true, then: wipe }) }, 'Стереть все пачки и рейс'),
      h('p', { class: 'hint' }, `Район ${db.name}: ${streets}${NB}${plural(streets, ['улица', 'улицы', 'улиц'])}, ${houses}${NB}${plural(houses, ['дом', 'дома', 'домов'])}. Адреса: © OpenStreetMap contributors (ODbL), недостающие дома ищутся в государственном реестре GUGiK. Пачки хранятся только в этом телефоне.`),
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
  scanMode = 'add';
  routeToken++;
  commit();
  toast('Всё стёрто');
}

// ---------- start ----------

function bind() {
  $('settings-btn').append(icon('settings'));
  $('torch-btn').append(icon('torch'));
  $('locate-btn').append(icon('locate'));
  $('fit-btn').append(icon('frame'));
  $('settings-btn').addEventListener('click', openSettings);
  $('engine-chip').addEventListener('click', openSettings);
  $('shutter').addEventListener('click', shoot);
  $('torch-btn').addEventListener('click', toggleTorch);
  $('type-btn').addEventListener('click', () => openFix(null));
  $('locate-btn').addEventListener('click', locate);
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
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCamera();
    else if (tab === 'scan') startCamera();
  });
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
  });
}

async function boot() {
  state = store.load();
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

  // for testing from the console: feed a photo (Blob or File) as if it had been shot
  window.paczki = { addPhoto: async (blob) => enqueue(await fileToCanvas(blob)) };

  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || local)) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

boot();
