// Everything is kept on this phone only (localStorage). The Claude API key is stored
// separately so it never travels with the rest of the state.
const STATE = 'paczki.state.v1';
const API_KEY = 'paczki.apikey';
const THEME = 'paczki.theme'; // read by a line in index.html before the first paint

const fresh = () => ({
  v: 1,
  seq: 0, // the last parcel number handed out
  // code: the track ID or the parcel number off the label; sig: the fingerprint of its address code (see codes.js)
  // tags: the courier's marks (heavy, big, fragile...), memo: his comment
  parcels: [], // { id, no, s: street, n: house number, apt, lat, lon, st: 'pool' | 'run' | 'done', approx, out, code, sig, t, tags, memo, fail, failNote, failT }
  // fail: why the parcel was not handed over (nohome, refuse, later, access, address, damaged, other)
  todo: [], // labels that were photographed but whose address still has to be confirmed
  // fixed: how many of the stops still to do are in the courier's own order; the rest follow on, worked out
  run: null, // { keys: [stop key in visiting order], line: [[lat, lon]] | null, meters, road, t, fixed }
  day: null, // the runs finished today, for the report: { date, runs: [{ t0, t1, given, addrs, plan, fails }] }
  notes: {}, // 'street|house number' -> the courier's own note: door code, entrance, floor
  // how the labels were read: today { day, code, phone, ai } and Claude's answers this month { month, calls, usd }
  tally: null,
  // theme: auto | light | dark; map: plan (the app's own drawing) | osm (ordinary map tiles)
  // engine, for a label its codes do not settle: auto - the phone, Claude only when the phone is not sure;
  //   ai - Claude at once; local - never Claude. shoot: the camera takes a label by itself when it sees its code.
  // voice: the leading to the next stop says the turns aloud
  // home: the districts entered; pass: the fingerprints of the pins they were entered with; names: own numbers of districts
  settings: { want: 40, model: 'claude-opus-5-5', engine: 'auto', shoot: true, roads: true, theme: 'dark', sound: true, map: 'plan', voice: true },
});

export const store = {
  load() {
    try {
      const s = JSON.parse(localStorage.getItem(STATE));
      if (s && s.v === 1 && Array.isArray(s.parcels)) {
        const base = fresh();
        return {
          ...base,
          ...s,
          todo: Array.isArray(s.todo) ? s.todo : [],
          notes: s.notes && typeof s.notes === 'object' && !Array.isArray(s.notes) ? s.notes : {},
          settings: { ...base.settings, ...s.settings },
        };
      }
    } catch {}
    return fresh();
  },
  save(state) {
    try {
      localStorage.setItem(STATE, JSON.stringify(state));
      return true;
    } catch {
      return false;
    }
  },
  saveTheme(name) {
    try {
      if (name === 'light' || name === 'dark' || name === 'auto') localStorage.setItem(THEME, name);
      else localStorage.removeItem(THEME);
    } catch {}
  },
  getKey() {
    try {
      return localStorage.getItem(API_KEY) || '';
    } catch {
      return '';
    }
  },
  setKey(key) {
    try {
      if (key) localStorage.setItem(API_KEY, key);
      else localStorage.removeItem(API_KEY);
    } catch {}
  },
};
