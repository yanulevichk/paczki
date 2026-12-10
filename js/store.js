// Everything is kept on this phone only (localStorage). The Claude API key is stored
// separately so it never travels with the rest of the state.
const STATE = 'paczki.state.v1';
const API_KEY = 'paczki.apikey';
const THEME = 'paczki.theme'; // read by a line in index.html before the first paint

const fresh = () => ({
  v: 1,
  seq: 0, // the last parcel number handed out
  parcels: [], // { id, no, s: street, n: house number, apt, lat, lon, st: 'pool' | 'run' | 'done', approx, out, code, t }
  todo: [], // labels that were photographed but whose address still has to be confirmed
  run: null, // { keys: [stop key in visiting order], line: [[lat, lon]] | null, meters, road, t }
  notes: {}, // 'street|house number' -> the courier's own note: door code, entrance, floor
  // theme: auto | light | dark; map: plan (the app's own drawing) | osm (ordinary map tiles)
  settings: { want: 40, model: 'claude-opus-5-5', engine: 'auto', roads: true, theme: 'auto', sound: true, map: 'plan' },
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
      if (name === 'light' || name === 'dark') localStorage.setItem(THEME, name);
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
