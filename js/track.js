// The day's track: where the phone was, while the courier asked for it to be written down.
// Only on the phone, until the courier saves the file and sends it on himself. A site writes only while it is
// open with the screen on: a gap in the track says so, by the "hide" and "show" marks.

const KEY = 'paczki.track.v1';
const DRIVE = 4; // m/s, about 14 km/h: faster than this is the van, not feet
const STAY_R = 35; // m: standing within this is one place
const STAY_T = 90; // s: and for at least this long

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
/** Metres between two [lat, lon]. */
export function meters(a, b) {
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

const dayOf = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

let rec = load(); // { day, on, pts: [[t s, lat, lon, acc, speed]], ev: [[t s, kind, text, lat, lon]], saved }
let watch = null;
let wake = null;
let dirty = false;
let onChange = () => {};

function load() {
  try {
    const r = JSON.parse(localStorage.getItem(KEY) || 'null');
    return r && Array.isArray(r.pts) ? r : null;
  } catch {
    return null;
  }
}
function store() {
  dirty = false;
  try {
    localStorage.setItem(KEY, JSON.stringify(rec));
  } catch {
    // the phone is full: the oldest half of the points goes, the day's marks stay
    if (rec && rec.pts.length > 200) {
      rec.pts = rec.pts.filter((_, i) => i % 2 === 0);
      try {
        localStorage.setItem(KEY, JSON.stringify(rec));
      } catch {}
    }
  }
}
const inPage = typeof document !== 'undefined'; // the tests read days without a page
if (inPage) setInterval(() => dirty && store(), 20000);

const now = () => Math.round(Date.now() / 1000);
const last = () => (rec && rec.pts.length ? rec.pts[rec.pts.length - 1] : null);

function fix(pos) {
  if (!rec || !rec.on) return;
  const c = pos.coords;
  const t = Math.round((pos.timestamp || Date.now()) / 1000);
  const p = [t, +c.latitude.toFixed(6), +c.longitude.toFixed(6), Math.round(c.accuracy || 0), Number.isFinite(c.speed) && c.speed != null ? +c.speed.toFixed(1) : null];
  if (p[3] > 80) return; // a point a block wide says nothing about where the van stood
  const l = last();
  // a point is kept when the phone moved more than it can be wrong by, or half a minute passed
  if (l && t - l[0] < 30 && meters([l[1], l[2]], [p[1], p[2]]) < Math.max(8, p[3] / 2)) return;
  rec.pts.push(p);
  dirty = true;
  onChange();
}

async function wakeOn() {
  try {
    if (navigator.wakeLock && !wake && !document.hidden) {
      wake = await navigator.wakeLock.request('screen');
      wake.addEventListener('release', () => (wake = null), { once: true });
    }
  } catch {
    wake = null;
  }
}

function listen() {
  if (watch != null || !navigator.geolocation) return;
  watch = navigator.geolocation.watchPosition(fix, () => {}, { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
  wakeOn();
}
function quiet() {
  if (watch != null) navigator.geolocation.clearWatch(watch);
  watch = null;
  if (wake) wake.release().catch(() => {});
  wake = null;
}

if (inPage) {
  document.addEventListener('visibilitychange', () => {
    if (!rec || !rec.on) return;
    mark(document.hidden ? 'hide' : 'show');
    if (document.hidden) store();
    else wakeOn();
  });
  window.addEventListener('pagehide', () => rec && dirty && store());
}

export const track = {
  get on() {
    return !!(rec && rec.on);
  },
  get rec() {
    return rec;
  },
  set changed(fn) {
    onChange = fn || (() => {});
  },
  /** A recording of another day that was never saved to a file. */
  get stale() {
    return !!(rec && rec.day !== dayOf(Date.now()) && rec.pts.length && !rec.saved);
  },
  start() {
    if (!navigator.geolocation) return false;
    if (!rec || rec.day !== dayOf(Date.now())) rec = { day: dayOf(Date.now()), on: true, pts: [], ev: [] };
    rec.on = true;
    mark('start');
    listen();
    store();
    return true;
  },
  stop() {
    if (!rec) return;
    mark('stop');
    rec.on = false;
    quiet();
    store();
  },
  /** After a reload (a new version comes in that way) the recording goes on by itself. */
  resume() {
    if (!rec || !rec.on) return;
    if (rec.day !== dayOf(Date.now())) {
      rec.on = false;
      store();
      return;
    }
    mark('reload');
    listen();
  },
  clear() {
    quiet();
    rec = null;
    try {
      localStorage.removeItem(KEY);
    } catch {}
  },
  /** A moment of the day: "go", "done", "fail", "end" and so on, with the address. Only while recording. */
  note(kind, text = '', at = null) {
    if (!rec || !rec.on) return;
    mark(kind, text, at);
  },
  savedNow() {
    if (rec) {
      rec.saved = Date.now();
      store();
    }
  },
};

function mark(kind, text = '', at = null) {
  const l = last();
  const e = [now(), kind];
  if (text) e.push(text);
  const pos = at || (l ? [l[1], l[2]] : null);
  if (pos) {
    if (!text) e.push('');
    e.push(+pos[0].toFixed(6), +pos[1].toFixed(6));
  }
  rec.ev.push(e);
  dirty = true;
  onChange();
}

// ---------- reading the day ----------

/** Points with their speed over the last ~20 s, which says better than one fix whether the van goes. */
function speeds(pts) {
  const out = [];
  let j = 0;
  for (let i = 0; i < pts.length; i++) {
    while (j < i && pts[i][0] - pts[j][0] > 25) j++;
    const k = j < i ? j : Math.max(0, i - 1);
    const dt = pts[i][0] - pts[k][0];
    const v = dt > 0 ? meters([pts[k][1], pts[k][2]], [pts[i][1], pts[i][2]]) / dt : 0;
    out.push(Math.max(v, pts[i][4] != null && dt < 60 ? pts[i][4] : 0));
  }
  return out;
}

/**
 * What the day was: driven and walked, where the van was parked and for how long, what was done from there,
 * and the places stood at for long. Pure: the tests feed it made-up days.
 */
export function readDay(r) {
  const pts = (r && r.pts) || [];
  const ev = (r && r.ev) || [];
  const res = { from: pts.length ? pts[0][0] : null, to: pts.length ? pts[pts.length - 1][0] : null, driveM: 0, walkM: 0, parks: [], stays: [], gaps: [] };
  if (pts.length < 2) return res;
  const v = speeds(pts);
  // the van moves: fast points, with short slow stretches between them (lights, a turn) counted in
  const fast = v.map((x) => x >= DRIVE);
  for (let i = 0; i < pts.length; i++) {
    if (fast[i]) continue;
    let k = i;
    while (k < pts.length && !fast[k]) k++;
    const before = i > 0 && fast[i - 1], after = k < pts.length;
    if (before && after && pts[k][0] - pts[i - 1][0] < 60) for (let m = i; m < k; m++) fast[m] = true;
    i = k - 1;
  }
  // drives shorter than 150 m are a jump of the GPS or a van moved a few metres, not a drive
  const runs = [];
  for (let i = 0; i < pts.length; i++) {
    if (!fast[i]) continue;
    let k = i;
    let m = 0;
    while (k + 1 < pts.length && fast[k + 1]) {
      m += meters([pts[k][1], pts[k][2]], [pts[k + 1][1], pts[k + 1][2]]);
      k++;
    }
    if (m >= 150) runs.push({ a: i, b: k, m });
    i = k;
  }
  const inDrive = new Array(pts.length).fill(false);
  for (const d of runs) for (let m = d.a; m <= d.b; m++) inDrive[m] = true;
  // the way between two points goes to whichever it is; walking counts only steps longer than the GPS can lie
  for (let i = 1; i < pts.length; i++) {
    const d = meters([pts[i - 1][1], pts[i - 1][2]], [pts[i][1], pts[i][2]]);
    if (pts[i][0] - pts[i - 1][0] > 300) {
      res.gaps.push({ from: pts[i - 1][0], to: pts[i][0] });
      continue;
    }
    if (inDrive[i] && inDrive[i - 1]) res.driveM += d;
    else if (d > Math.max(5, (pts[i][3] + pts[i - 1][3]) / 3)) res.walkM += d;
  }
  // parked: from the end of one drive to the start of the next
  const evIn = (t0, t1) => ev.filter((e) => e[0] >= t0 && e[0] < t1 && (e[1] === 'done' || e[1] === 'fail'));
  runs.forEach((d, n) => {
    const at = pts[d.b];
    const next = runs[n + 1];
    const end = next ? pts[next.a][0] : pts[pts.length - 1][0];
    let walk = 0, away = 0;
    const until = next ? next.a : pts.length;
    for (let m = d.b + 1; m < until; m++) {
      away = Math.max(away, meters([at[1], at[2]], [pts[m][1], pts[m][2]]));
      const s = meters([pts[m - 1][1], pts[m - 1][2]], [pts[m][1], pts[m][2]]);
      if (s > Math.max(5, (pts[m][3] + pts[m - 1][3]) / 3)) walk += s;
    }
    if (end - at[0] < 30) return; // a stop at the lights is no parking
    const did = evIn(at[0], end);
    res.parks.push({ t0: at[0], t1: end, lat: at[1], lon: at[2], walkM: Math.round(walk), awayM: Math.round(away), done: did.filter((e) => e[1] === 'done').map((e) => e[2] || ''), fail: did.filter((e) => e[1] === 'fail').map((e) => e[2] || '') });
  });
  // long stands in one place: at a door, in a firm, in a queue
  for (let i = 0; i < pts.length; ) {
    let sLat = pts[i][1], sLon = pts[i][2], n = 1, k = i + 1;
    while (k < pts.length && meters([sLat / n, sLon / n], [pts[k][1], pts[k][2]]) <= STAY_R && pts[k][0] - pts[k - 1][0] <= 300) {
      sLat += pts[k][1];
      sLon += pts[k][2];
      n++;
      k++;
    }
    const t0 = pts[i][0], t1 = pts[k - 1][0];
    if (t1 - t0 >= STAY_T) res.stays.push({ t0, t1, lat: +(sLat / n).toFixed(6), lon: +(sLon / n).toFixed(6) });
    i = k > i + 1 ? k : i + 1;
  }
  res.driveM = Math.round(res.driveM);
  res.walkM = Math.round(res.walkM);
  return res;
}

const hm = (t) => {
  const d = new Date(t * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const mins = (s) => `${Math.round(s / 60)} мин`;

/** The file the courier sends into the chat: what the day was, then every point and mark as it was written. */
export function dayFile(r, extra = {}) {
  const day = readDay(r);
  return {
    what: 'Пачки: запись маршрута за день',
    day: r.day,
    app: extra.app || null,
    district: extra.district || null,
    from: day.from ? hm(day.from) : null,
    to: day.to ? hm(day.to) : null,
    km: { drive: +(day.driveM / 1000).toFixed(1), walk: +(day.walkM / 1000).toFixed(1) },
    parks: day.parks.map((p) => ({ from: hm(p.t0), to: hm(p.t1), min: Math.round((p.t1 - p.t0) / 60), lat: p.lat, lon: p.lon, walk_m: p.walkM, farthest_m: p.awayM, done: p.done, not_done: p.fail })),
    long_stands: day.stays.map((s) => ({ from: hm(s.t0), to: hm(s.t1), min: Math.round((s.t1 - s.t0) / 60), lat: s.lat, lon: s.lon })),
    gaps: day.gaps.map((g) => ({ from: hm(g.from), to: hm(g.to), min: Math.round((g.to - g.from) / 60) })),
    marks: r.ev.map((e) => ({ time: hm(e[0]), what: e[1], text: e[2] || undefined, lat: e[3], lon: e[4] })),
    points_format: ['unix time, s', 'lat', 'lon', 'accuracy, m', 'speed, m/s or null'],
    points: r.pts,
  };
}

/** One line for the screen: how much is written so far. */
export function dayLine(r) {
  if (!r || !r.pts.length) return 'Пока ни одной точки.';
  const d = readDay(r);
  const span = d.to - d.from;
  return `${hm(d.from)}–${hm(d.to)}, ${Math.floor(span / 3600)} ч ${Math.round((span % 3600) / 60)} мин · проехал ${(d.driveM / 1000).toFixed(1).replace('.', ',')} км, прошёл ${(d.walkM / 1000).toFixed(1).replace('.', ',')} км · стоянок ${d.parks.length}`;
}
export { mins };
