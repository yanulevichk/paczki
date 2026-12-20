// The manager's office: who may work and where, how the runs go now, what the day gave, where a parcel went.
// Everything is read from the base with the manager's own account; the rules of the base let no one else in.
import { cloud, tidyLogin, loginFrom } from './cloud.js';
import { h, fill } from './ui.js';

const root = document.getElementById('root');
const ROLES = [['courier', 'Курьер'], ['sorter', 'Сортировщик'], ['admin', 'Управляющий']];
const STATUS = { done: 'Отдал', fail: 'Не отдал', back: 'Вернул в рейс', go: 'Поехал', end: 'Закрыл рейс' };
let me = null;
let people = [];
let zones = [];
let tab = 'people';
let liveSub = null;
let map = null;
let marks = null;
let peopleNote = null; // the last word of the People tab, kept over its redraws
let peopleTimer = 0;
let adding = false; // the form "Добавить работника" is open
let made = null; // the worker just made: { name, login, password }, shown until "Готово"

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' }); // YYYY-MM-DD
const timeOf = (iso) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
const dayTime = (iso) => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
const nameOf = (id) => {
  const p = people.find((x) => x.user_id === id);
  return p ? p.name || p.login : '—';
};
function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'только что';
  if (m < 60) return `${m} мин назад`;
  const hrs = Math.round(m / 60);
  return hrs < 24 ? `${hrs} ч назад` : dayTime(iso);
}

// ---------- the way in ----------
async function start() {
  const got = await cloud.profile();
  if (got.error && !got.profile) return loginForm(got.error);
  me = got.profile;
  if (!me) return loginForm('');
  if (me.role !== 'admin' || me.status !== 'ok') return notManager();
  try {
    [people, zones] = await Promise.all([cloud.people(), cloud.zones()]);
  } catch (e) {
    return fill(root, h('p', { class: 'bad' }, e.message));
  }
  show();
}

function loginForm(reason) {
  let fresh = false;
  const name = h('input', { class: 'input', id: 'a-name', autocomplete: 'name', maxlength: '40' });
  const login = h('input', { class: 'input', id: 'a-login', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', maxlength: '24' });
  const word = h('input', { class: 'input', id: 'a-pass', type: 'password', autocomplete: 'current-password' });
  const nameRow = h('div', { class: 'field', hidden: true }, h('label', { for: 'a-name' }, 'Имя'), name);
  const said = h('p', { class: 'hint', role: 'status' }, reason);
  const go = h('button', { class: 'btn go', type: 'submit' }, 'Войти');
  const seg = h('div', { class: 'seg' });
  const setMode = (v) => {
    fresh = v;
    nameRow.hidden = !v;
    go.textContent = v ? 'Зарегистрироваться' : 'Войти';
    word.autocomplete = v ? 'new-password' : 'current-password';
    for (const b of seg.children) b.setAttribute('aria-pressed', String((b.dataset.v === '1') === v));
  };
  fill(seg, h('button', { type: 'button', 'data-v': '0', onclick: () => setMode(false) }, 'Вход'), h('button', { type: 'button', 'data-v': '1', onclick: () => setMode(true) }, 'Регистрация'));
  const form = h('form', { class: 'panel login' },
    h('h2', null, 'Кабинет управляющего'),
    seg, nameRow,
    h('div', { class: 'field' }, h('label', { for: 'a-login' }, 'Логин'), login),
    h('div', { class: 'field' }, h('label', { for: 'a-pass' }, 'Пароль'), word),
    said, go);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    go.disabled = true;
    said.className = 'hint';
    said.textContent = 'Проверяю';
    const got = fresh ? await cloud.signUp(login.value, name.value, word.value) : await cloud.signIn(login.value, word.value);
    go.disabled = false;
    if (got.error) {
      said.className = 'hint bad';
      said.textContent = got.error;
      return;
    }
    start();
  });
  setMode(false);
  fill(root, form);
}

function notManager() {
  fill(root,
    h('div', { class: 'panel login' },
      h('h2', null, 'Это не вход управляющего'),
      h('p', null, `Ты вошёл как «${me.login}». Кабинет открыт только управляющему.`),
      h('p', { class: 'hint' }, 'Если это твой вход и ты управляющий, один раз выполни в Supabase → SQL Editor:'),
      h('pre', { class: 'sql' }, `update public.profiles set role = 'admin', status = 'ok' where login = '${tidyLogin(me.login)}';`),
      h('div', { class: 'row' },
        h('button', { class: 'btn go', type: 'button', onclick: start }, 'Проверить ещё раз'),
        h('button', { class: 'btn', type: 'button', onclick: async () => { await cloud.signOut(); start(); } }, 'Выйти'))));
}

// ---------- the office ----------
function show() {
  const waiting = people.filter((p) => p.status === 'wait').length;
  const tabBtn = (id, text, n = 0) => h('button', { type: 'button', 'aria-pressed': String(tab === id), onclick: () => { tab = id; show(); } }, text, n ? h('span', { class: 'n' }, String(n)) : null);
  const body = h('div');
  fill(root,
    h('header', { class: 'top' },
      h('h1', null, 'Пачки — кабинет'),
      h('span', { class: 'who' }, `${me.name || me.login}`),
      h('button', { class: 'btn', type: 'button', onclick: async () => { await cloud.signOut(); me = null; start(); } }, 'Выйти')),
    h('nav', { class: 'tabs' }, tabBtn('people', 'Люди', waiting), tabBtn('live', 'Вживую'), tabBtn('day', 'Отчёт за день'), tabBtn('find', 'Поиск пачки')),
    body);
  if (tab !== 'live' && liveSub) {
    liveSub.unsubscribe();
    liveSub = null;
  }
  map = null;
  clearInterval(peopleTimer);
  // a new person appears by himself: the list is asked again while the tab is open
  if (tab === 'people') peopleTimer = setInterval(refreshPeople, 15000);
  ({ people: peopleTab, live: liveTab, day: dayTab, find: findTab })[tab](body);
}

async function reloadPeople() {
  people = await cloud.people();
  show();
}

async function refreshPeople() {
  // not while a district is being chosen or a role picked
  if (document.hidden || adding || made || root.querySelector('.acts .ask') || (document.activeElement && document.activeElement.tagName === 'SELECT')) return;
  try {
    const fresh = await cloud.people();
    if (JSON.stringify(fresh) === JSON.stringify(people)) return;
    people = fresh;
    show();
  } catch {}
}

function peopleTab(body) {
  const order = { wait: 0, ok: 1, off: 2 };
  const list = people.slice().sort((a, b) => order[a.status] - order[b.status] || (a.name || a.login).localeCompare(b.name || b.login, 'ru'));
  const said = h('p', { class: peopleNote && peopleNote.bad ? 'hint bad' : 'hint', role: 'status' }, peopleNote ? peopleNote.text : '');
  const note = (text, bad = false) => {
    peopleNote = { text, bad };
    said.className = bad ? 'hint bad' : 'hint';
    said.textContent = text;
  };
  const save = async (p, patch, what) => {
    note('Сохраняю');
    try {
      await cloud.setPerson(p.user_id, patch);
      Object.assign(p, patch);
      note(patch.status === 'ok' ? `${p.name || p.login}: ${what}. У него приложение откроется само за несколько секунд.` : `${p.name || p.login}: ${what}.`);
      return true;
    } catch (e) {
      note(e.message, true);
      return false;
    }
  };
  // a courier is let in with a district: the tap on "Пустить" asks which one, the next tap lets him in
  const letIn = (p, acts) => {
    if (p.role === 'sorter' || p.role === 'admin' || (p.zones || []).length) {
      save(p, { status: 'ok' }, 'пущен').then((ok) => ok && show());
      return;
    }
    fill(acts,
      h('span', { class: 'ask' }, 'Какой район?'),
      ...zones.map((z) => h('button', { class: 'btn go', type: 'button', title: z.name || '', onclick: async () => {
        if (await save(p, { zones: [z.id], status: 'ok' }, `пущен, район ${z.id}`)) show();
      } }, z.id)),
      h('button', { class: 'btn', type: 'button', onclick: () => show() }, 'Отмена'));
  };
  const row = (p) => {
    const role = h('select', { class: 'input', 'aria-label': `Роль: ${p.name || p.login}`, disabled: p.user_id === me.user_id },
      ...ROLES.map(([v, t]) => h('option', { value: v, selected: p.role === v }, t)));
    role.addEventListener('change', () => save(p, { role: role.value }, 'роль ' + role.selectedOptions[0].textContent.toLowerCase()));
    const zoneBox = h('div', { class: 'zones' }, ...zones.map((z) => {
      const box = h('input', { type: 'checkbox', checked: (p.zones || []).includes(z.id) });
      box.addEventListener('change', () => {
        const next = zones.map((x) => x.id).filter((id) => (id === z.id ? box.checked : (p.zones || []).includes(id)));
        save(p, { zones: next }, next.length ? 'районы ' + next.join(', ') : 'районы сняты');
      });
      return h('label', { title: z.name || '' }, box, z.id);
    }));
    const acts = h('div', { class: 'acts' });
    if (p.status === 'wait') {
      acts.append(h('button', { class: 'btn go', type: 'button', onclick: () => letIn(p, acts) }, 'Пустить'));
      acts.append(h('button', { class: 'btn danger', type: 'button', onclick: async () => { await save(p, { status: 'off' }, 'отказано'); show(); } }, 'Отказать'));
    } else if (p.user_id !== me.user_id) {
      acts.append(p.status === 'ok'
        ? h('button', { class: 'btn danger', type: 'button', onclick: async () => { await save(p, { status: 'off' }, 'выключен'); show(); } }, 'Выключить')
        : h('button', { class: 'btn', type: 'button', onclick: async () => { await save(p, { status: 'ok' }, 'включён'); show(); } }, 'Включить'));
    }
    return h('div', { class: 'person' },
      h('div', null, h('b', null, p.name || p.login, p.status === 'wait' ? h('span', { class: 'badge wait' }, 'ждёт') : p.status === 'off' ? h('span', { class: 'badge off' }, 'выключен') : null), h('small', null, `логин ${p.login} · с ${dayTime(p.created_at)}`)),
      role, zoneBox, acts);
  };
  fill(body,
    made ? madeCard() : adding ? addForm() : null,
    h('section', { class: 'panel' },
      h('div', { class: 'head-row' },
        h('h2', null, 'Люди'),
        adding || made ? null : h('button', { class: 'btn go', type: 'button', onclick: () => { adding = true; show(); } }, '+ Добавить работника')),
      h('p', { class: 'hint' }, 'Добавь работника: имя и район. Логин и пароль приложение придумает само, ты передашь их работнику. Ещё человек может зарегистрироваться сам в приложении: тогда он появится здесь с пометкой «ждёт», нажми «Пустить» и выбери район. Забыл пароль — выключи старый вход и добавь его заново.'),
      said,
      ...(list.length ? list.map(row) : [h('p', null, 'Пока никого.')]),
      h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: reloadPeople }, 'Обновить список'))));
}

/** The form of a new worker: a name, a login made of it (may be changed), the role and the district. */
function addForm() {
  const name = h('input', { class: 'input', id: 'w-name', autocomplete: 'off', maxlength: '40', placeholder: 'Например: Иван' });
  const login = h('input', { class: 'input', id: 'w-login', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '24', placeholder: 'появится сам из имени' });
  let touched = false;
  name.addEventListener('input', () => { if (!touched) login.value = loginFrom(name.value); });
  login.addEventListener('input', () => { touched = !!login.value; });
  let role = 'courier';
  let zone = '';
  const roleSeg = h('div', { class: 'seg' });
  const zoneRow = h('div', { class: 'field' });
  const zoneSeg = h('div', { class: 'seg' });
  const paint = () => {
    for (const b of roleSeg.children) b.setAttribute('aria-pressed', String(b.dataset.v === role));
    for (const b of zoneSeg.children) b.setAttribute('aria-pressed', String(b.dataset.v === zone));
    zoneRow.hidden = role !== 'courier';
  };
  fill(roleSeg, ...[['courier', 'Курьер'], ['sorter', 'Сортировщик']].map(([v, t]) => h('button', { type: 'button', 'data-v': v, onclick: () => { role = v; paint(); } }, t)));
  fill(zoneSeg, ...zones.map((z) => h('button', { type: 'button', 'data-v': z.id, title: z.name || '', onclick: () => { zone = z.id; paint(); } }, z.id)));
  fill(zoneRow, h('label', null, 'Район'), zoneSeg);
  const said = h('p', { class: 'hint', role: 'status' });
  const go = h('button', { class: 'btn go', type: 'submit' }, 'Создать вход');
  const form = h('form', { class: 'panel add' },
    h('h2', null, 'Новый работник'),
    h('div', { class: 'field' }, h('label', { for: 'w-name' }, 'Имя'), name),
    h('div', { class: 'field' }, h('label', null, 'Кто он'), roleSeg),
    zoneRow,
    h('div', { class: 'field' }, h('label', { for: 'w-login' }, 'Логин'), login),
    said,
    h('div', { class: 'row' }, go, h('button', { class: 'btn', type: 'button', onclick: () => { adding = false; show(); } }, 'Отмена')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    go.disabled = true;
    said.className = 'hint';
    said.textContent = 'Создаю вход';
    const got = await cloud.createWorker({ name: name.value, login: touched ? login.value : '', role, zones: role === 'courier' && zone ? [zone] : [] });
    go.disabled = false;
    if (got.error) {
      said.className = 'hint bad';
      said.textContent = got.error;
      return;
    }
    adding = false;
    made = { name: name.value.trim(), login: got.login, password: got.password, role, zone };
    try { people = await cloud.people(); } catch {}
    show();
  });
  paint();
  setTimeout(() => name.focus(), 0);
  return form;
}

/** The login and password of the worker just made, to pass on: shown once, until "Готово". */
function madeCard() {
  const site = new URL('./', location.href).href;
  const text = `Пачки: ${site}\nЛогин: ${made.login}\nПароль: ${made.password}`;
  const said = h('p', { class: 'hint', role: 'status' });
  return h('section', { class: 'panel made' },
    h('h2', null, `${made.name}: вход готов`),
    h('p', null, made.role === 'courier' ? `Курьер, район ${made.zone}. Уже пущен: подтверждать не надо.` : 'Сортировщик, все районы. Уже пущен: подтверждать не надо.'),
    h('dl', { class: 'creds' },
      h('dt', null, 'Сайт'), h('dd', null, site),
      h('dt', null, 'Логин'), h('dd', null, made.login),
      h('dt', null, 'Пароль'), h('dd', null, made.password)),
    h('p', { class: 'hint' }, 'Передай это работнику. Пароль показан только сейчас: потом его не увидеть.'),
    said,
    h('div', { class: 'row' },
      h('button', { class: 'btn go', type: 'button', onclick: async () => {
        try {
          await navigator.clipboard.writeText(text);
          said.textContent = 'Скопировал. Вставь в сообщение работнику.';
        } catch {
          said.textContent = 'Не скопировалось: перепиши логин и пароль вручную.';
        }
      } }, 'Скопировать'),
      h('button', { class: 'btn', type: 'button', onclick: () => { made = null; show(); } }, 'Готово')));
}

async function liveTab(body) {
  const listBox = h('div');
  const mapBox = h('div', { id: 'live-map' });
  fill(body, h('section', { class: 'panel' }, h('h2', null, 'Рейсы вживую'), h('p', { class: 'hint' }, 'Телефон курьера сообщает, как идёт рейс, после каждого адреса и раз в три минуты, пока приложение открыто.'), mapBox, listBox));
  if (window.L) {
    map = L.map(mapBox, { zoomControl: true }).setView([52.2, 21.03], 12);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
    marks = L.layerGroup().addTo(map);
  }
  let rows = [];
  const draw = () => {
    const shown = rows.filter((r) => people.some((p) => p.user_id === r.user_id)).sort((a, b) => Number(b.on_run) - Number(a.on_run) || new Date(b.at) - new Date(a.at));
    fill(listBox, shown.length
      ? h('table', null,
          h('thead', null, h('tr', null, h('th', null, 'Кто'), h('th', null, 'Рейс'), h('th', null, 'Отдал'), h('th', { class: 'hide-s' }, 'Не отдал'), h('th', { class: 'hide-s' }, 'Дальше'), h('th', null, 'Когда'))),
          h('tbody', null, ...shown.map((r) => h('tr', null,
            h('td', null, nameOf(r.user_id)),
            h('td', null, r.on_run ? 'в рейсе' : 'нет рейса'),
            h('td', { class: 'num' }, r.total ? h('div', null, `${r.done} из ${r.total}`, h('div', { class: 'bar' }, h('i', { style: `width:${Math.round(((r.done + r.fail) / r.total) * 100)}%` }))) : '—'),
            h('td', { class: 'num hide-s' }, r.fail ? h('span', { class: 'st-fail' }, String(r.fail)) : '0'),
            h('td', { class: 'hide-s' }, r.next_addr || '—'),
            h('td', { class: 'num' }, ago(r.at))))))
      : h('p', null, 'Пока ни один телефон не сообщил о рейсе.'));
    if (marks) {
      marks.clearLayers();
      const pts = [];
      for (const r of shown) {
        if (r.lat == null || r.lon == null) continue;
        pts.push([r.lat, r.lon]);
        L.marker([r.lat, r.lon], { icon: L.divIcon({ className: '', html: `<span class="pin">${nameOf(r.user_id)}</span>`, iconAnchor: [20, 10] }) }).addTo(marks);
      }
      if (pts.length) map.fitBounds(pts, { padding: [40, 40], maxZoom: 15 });
    }
  };
  try {
    rows = await cloud.liveRows();
  } catch (e) {
    fill(listBox, h('p', { class: 'bad' }, e.message));
    return;
  }
  draw();
  if (!liveSub) {
    liveSub = await cloud.onLive((change) => {
      const row = change.new;
      if (!row || !row.user_id) return;
      rows = rows.filter((r) => r.user_id !== row.user_id).concat(row);
      if (tab === 'live') draw();
    });
  }
}

async function dayTab(body) {
  const pick = h('input', { class: 'input', type: 'date', value: today(), style: 'max-width:200px' });
  const out = h('div');
  fill(body, h('section', { class: 'panel' }, h('h2', null, 'Отчёт за день'), h('div', { class: 'row' }, pick), out));
  const load = async () => {
    fill(out, h('p', { class: 'hint' }, 'Загружаю'));
    let ev;
    try {
      ev = await cloud.events(pick.value);
    } catch (e) {
      fill(out, h('p', { class: 'bad' }, e.message));
      return;
    }
    if (!ev.length) {
      fill(out, h('p', null, 'За этот день ничего нет.'));
      return;
    }
    const by = new Map();
    for (const e of ev) {
      if (!by.has(e.user_id)) by.set(e.user_id, []);
      by.get(e.user_id).push(e);
    }
    // a parcel counts once, by what happened to it last
    const last = (list) => {
      const m = new Map();
      for (const e of list) if (e.parcel_no != null && ['done', 'fail', 'back'].includes(e.status)) m.set(e.parcel_no + '|' + (e.code || e.address), e);
      return [...m.values()];
    };
    const blocks = [...by.entries()].map(([id, list]) => {
      const fin = last(list);
      const done = fin.filter((e) => e.status === 'done').length;
      const fails = fin.filter((e) => e.status === 'fail');
      const first = list[0].at;
      const end = list[list.length - 1].at;
      return h('div', { class: 'panel', style: 'background:var(--panel-2)' },
        h('h2', null, nameOf(id)),
        h('div', { class: 'sum' },
          h('div', null, h('b', null, String(done)), 'отдал'),
          h('div', null, h('b', { class: fails.length ? 'st-fail' : '' }, String(fails.length)), 'не отдал'),
          h('div', null, h('b', null, `${timeOf(first)}–${timeOf(end)}`), 'первая и последняя отметка')),
        fails.length
          ? h('table', null, h('thead', null, h('tr', null, h('th', null, 'Время'), h('th', null, '№'), h('th', null, 'Адрес'), h('th', null, 'Причина'))),
              h('tbody', null, ...fails.map((e) => h('tr', null, h('td', { class: 'num' }, timeOf(e.at)), h('td', { class: 'num' }, String(e.parcel_no ?? '')), h('td', null, e.address + (e.apt ? `, кв. ${e.apt}` : '')), h('td', { class: 'st-fail' }, e.reason || '—')))))
          : h('p', { class: 'hint' }, 'Всё отдано.'));
    });
    fill(out, ...blocks);
  };
  pick.addEventListener('change', load);
  load();
}

function findTab(body) {
  const q = h('input', { class: 'input', type: 'search', placeholder: 'Номер с этикетки или адрес, например: Grójecka 12', style: 'max-width:420px' });
  const out = h('div');
  const go = async () => {
    if (q.value.trim().length < 3) {
      fill(out, h('p', { class: 'hint' }, 'Впиши хотя бы 3 знака.'));
      return;
    }
    fill(out, h('p', { class: 'hint' }, 'Ищу'));
    let rows;
    try {
      rows = await cloud.findParcel(q.value);
    } catch (e) {
      fill(out, h('p', { class: 'bad' }, e.message));
      return;
    }
    fill(out, rows.length
      ? h('table', null,
          h('thead', null, h('tr', null, h('th', null, 'Когда'), h('th', null, 'Кто'), h('th', null, 'Что'), h('th', null, 'Адрес'), h('th', { class: 'hide-s' }, 'Номер с этикетки'), h('th', { class: 'hide-s' }, 'Причина'))),
          h('tbody', null, ...rows.map((e) => h('tr', null,
            h('td', { class: 'num' }, dayTime(e.at)),
            h('td', null, nameOf(e.user_id)),
            h('td', { class: 'st-' + e.status }, STATUS[e.status] || e.status),
            h('td', null, (e.address || '') + (e.apt ? `, кв. ${e.apt}` : '') + (e.parcel_no != null ? ` (пачка №${e.parcel_no})` : '')),
            h('td', { class: 'num hide-s' }, e.code || '—'),
            h('td', { class: 'hide-s' }, e.reason || '')))))
      : h('p', null, 'Ничего не нашёл.'));
  };
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') go();
  });
  fill(body, h('section', { class: 'panel' },
    h('h2', null, 'Поиск пачки'),
    h('p', { class: 'hint' }, 'Кто вёз, отдал ли, когда и почему нет. Фото коробок хранятся только в телефонах курьеров.'),
    h('div', { class: 'row' }, q, h('button', { class: 'btn go', type: 'button', onclick: go }, 'Найти')),
    out));
  q.focus();
}

start();
