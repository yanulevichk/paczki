// The way in and the office: accounts, who may work where, and what happened to the parcels.
// One Supabase project. The key here is the public one: what each person may read or write is decided by the
// rules of the base (row level security), not by this file. The library is fetched on first use only.

const URL_ = 'https://uwdddnvdiieuqcwlupkf.supabase.co';
const KEY = 'sb_publishable_b6BJ5yX41gpChPjGwgrx9w_wd5UqrGH';
const LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
// a login is not an e-mail: it is turned into an address that never receives mail
const DOMAIN = 'login.paczki.invalid';
const inPage = typeof window !== 'undefined';
// The cabinet keeps its own sign-in, so registering or signing in a worker
// in the app on the same browser never pushes the manager out of the cabinet.
const SPOT = inPage && /admin\.html$/.test(location.pathname) ? '.admin' : '';
const PROFILE = 'paczki.profile' + SPOT; // the last profile seen, for working without signal
let client = null;

async function sb() {
  if (client) return client;
  const { createClient } = await import(LIB);
  client = createClient(URL_, KEY, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'paczki.auth' + SPOT } });
  return client;
}

/** "Ivan.K " → "ivan.k": latin letters, digits, dot, dash and underscore, 3 to 24. */
export function tidyLogin(text) {
  const v = String(text || '').trim().toLowerCase();
  return /^[a-z0-9._-]{3,24}$/.test(v) ? v : '';
}

const LATIN = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g', ł: 'l' };

/** "Женя К." → "zhenya.k", "Łukasz" → "lukasz": a login made of a name, or '' when nothing is left of it. */
export function loginFrom(name) {
  const words = String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split('').map((c) => (c in LATIN ? LATIN[c] : c)).join('')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  let v = words.join('.').slice(0, 24).replace(/\.$/, '');
  if (!v) return '';
  while (v.length < 3) v += '1';
  return tidyLogin(v);
}

/** n random digits: a password a worker types with one thumb. */
function digits(n) {
  const a = new Uint32Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => String(x % 10)).join('');
}

const say = (e) => {
  const m = String((e && (e.message || e.error_description)) || e || '');
  if (/invalid login credentials/i.test(m)) return 'Логин или пароль не подошёл.';
  if (/already registered|already exists|duplicate/i.test(m)) return 'Такой логин уже занят. Придумай другой.';
  if (/password/i.test(m) && /6|short|weak/i.test(m)) return 'Пароль слишком короткий: нужно хотя бы 6 знаков.';
  if (/fetch|network|failed to|load failed/i.test(m)) return 'Нет связи. Проверь интернет и попробуй ещё раз.';
  if (/rate|too many/i.test(m)) return 'Слишком много попыток. Подожди минуту.';
  return 'Не получилось: ' + m;
};

/** The profile kept on the phone: the app works with it without signal. */
export function savedProfile() {
  if (!inPage) return null;
  try {
    return JSON.parse(localStorage.getItem(PROFILE)) || null;
  } catch {
    return null;
  }
}
function keepProfile(p) {
  try {
    if (p) localStorage.setItem(PROFILE, JSON.stringify(p));
    else localStorage.removeItem(PROFILE);
  } catch {}
}

export const cloud = {
  /** A new account; it waits until the manager lets it in. */
  async signUp(login, name, password) {
    const l = tidyLogin(login);
    if (!l) return { error: 'Логин: латинские буквы и цифры, от 3 до 24 знаков.' };
    if (!name.trim()) return { error: 'Впиши имя.' };
    if (String(password).length < 6) return { error: 'Пароль: хотя бы 6 знаков.' };
    try {
      const s = await sb();
      const { data, error } = await s.auth.signUp({ email: `${l}@${DOMAIN}`, password, options: { data: { login: l, name: name.trim() } } });
      if (error) return { error: say(error) };
      if (!data.session) return { error: 'Вход создан, но база просит подтвердить почту. Управляющему: выключи «Confirm email» в Supabase.' };
      return this.profile();
    } catch (e) {
      return { error: say(e) };
    }
  },

  async signIn(login, password) {
    const l = tidyLogin(login);
    if (!l || !password) return { error: 'Впиши логин и пароль.' };
    try {
      const s = await sb();
      const { error } = await s.auth.signInWithPassword({ email: `${l}@${DOMAIN}`, password });
      if (error) return { error: say(error) };
      return this.profile();
    } catch (e) {
      return { error: say(e) };
    }
  },

  async signOut() {
    keepProfile(null);
    try {
      const s = await sb();
      await s.auth.signOut();
    } catch {}
  },

  /** Who this phone is now, asked of the base: { profile } or { error }, { offline } without signal. */
  async profile() {
    try {
      const s = await sb();
      const { data: u } = await s.auth.getSession();
      if (!u.session) {
        keepProfile(null);
        return { profile: null };
      }
      const { data, error } = await s.from('profiles').select('user_id, login, name, role, zones, status').eq('user_id', u.session.user.id).maybeSingle();
      if (error) return { error: say(error), offline: /связи/.test(say(error)) };
      keepProfile(data);
      return { profile: data };
    } catch (e) {
      return { error: say(e), offline: true };
    }
  },

  /** One thing that happened to a parcel; lost quietly without signal (the phone keeps its own day). */
  async event(row) {
    const p = savedProfile();
    if (!p || p.status !== 'ok') return;
    try {
      const s = await sb();
      await s.from('events').insert({ ...row, user_id: p.user_id });
    } catch {}
  },

  /** Where the courier is and how the run goes: one row, written over. */
  async live(row) {
    const p = savedProfile();
    if (!p || p.status !== 'ok') return;
    try {
      const s = await sb();
      await s.from('live').upsert({ ...row, user_id: p.user_id, at: new Date().toISOString() });
    } catch {}
  },

  // ---------- the office: the rules of the base let only the manager through ----------
  async people() {
    const s = await sb();
    const { data, error } = await s.from('profiles').select('*').order('created_at');
    if (error) throw new Error(say(error));
    return data;
  },
  /**
   * The manager makes a worker's account himself: a login from the name, six digits for a password, let in at
   * once. It is made through a second client that keeps nothing, so the manager stays signed in as himself.
   * → { login, password, user_id } or { error }.
   */
  async createWorker({ name, login, role = 'courier', zones = [] }) {
    const nm = String(name || '').trim();
    if (!nm) return { error: 'Впиши имя.' };
    const base = tidyLogin(login) || loginFrom(nm);
    if (!base) return { error: 'Логин: латинские буквы и цифры, от 3 до 24 знаков.' };
    if (role === 'courier' && !zones.length) return { error: 'Выбери район.' };
    try {
      const { createClient } = await import(LIB);
      const side = createClient(URL_, KEY, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'paczki.side' } });
      const password = digits(6);
      // a login already taken gets a number at the end: ivan, ivan2, ivan3…
      for (let i = 1; i <= 9; i++) {
        const l = i === 1 ? base : (base.slice(0, 22) + i);
        const { data, error } = await side.auth.signUp({ email: `${l}@${DOMAIN}`, password, options: { data: { login: l, name: nm } } });
        if (error) {
          if (/already registered|already exists|duplicate/i.test(error.message || '') && !tidyLogin(login)) continue;
          return { error: say(error) };
        }
        if (!data.user) return { error: 'Сервер не создал вход. Попробуй ещё раз.' };
        if (!data.session) return { error: 'Вход создан, но база просит подтвердить почту. Выключи «Confirm email» в Supabase.' };
        // the trigger has made his row "waiting": the manager lets him in with his role and districts
        await this.setPerson(data.user.id, { status: 'ok', role, zones, name: nm });
        return { login: l, password, user_id: data.user.id };
      }
      return { error: 'Все похожие логины заняты. Впиши другой логин.' };
    } catch (e) {
      return { error: e.message ? say(e) : String(e) };
    }
  },
  async setPerson(userId, patch) {
    const s = await sb();
    const { data, error } = await s.from('profiles').update(patch).eq('user_id', userId).select('user_id, status, role, zones');
    if (error) throw new Error(say(error));
    // the rules of the base turn a change by someone who is not the manager into "nothing changed", without an error
    if (!data || !data.length) throw new Error('База не приняла изменение: этот вход не управляющий или работник удалён. Выйди и войди своим логином управляющего.');
    return data[0];
  },
  async zones() {
    const s = await sb();
    const { data, error } = await s.from('zones').select('*').order('id');
    if (error) throw new Error(say(error));
    return data;
  },
  async liveRows() {
    const s = await sb();
    const { data, error } = await s.from('live').select('*');
    if (error) throw new Error(say(error));
    return data;
  },
  async onLive(fn) {
    const s = await sb();
    return s.channel('live').on('postgres_changes', { event: '*', schema: 'public', table: 'live' }, fn).subscribe();
  },
  async events(day) {
    const s = await sb();
    const { data, error } = await s.from('events').select('*').eq('day', day).order('at');
    if (error) throw new Error(say(error));
    return data;
  },
  async findParcel(text) {
    const s = await sb();
    const q = String(text).trim().replace(/[%,()]/g, ' ');
    const { data, error } = await s.from('events').select('*').or(`code.ilike.%${q}%,address.ilike.%${q}%`).order('at', { ascending: false }).limit(60);
    if (error) throw new Error(say(error));
    return data;
  },
};
