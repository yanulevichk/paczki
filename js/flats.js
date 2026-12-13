// What the couriers know about the flats of a house: the entrance, the floor, the door code, where the way in is.
// No open map says on which floor a flat is, so the app guesses it from the flats of the entrance and the storeys
// of the house, and the courier puts it right once, on handing a parcel over. The next time it is shown at once.
//
// The book: { 'Street|10#12': { door: '2', floor: 3, code: '1234', lat, lon, t } }. 'Street|10#' is the house as
// a whole (where its way in is, for parcels with no flat). Door codes stay in the phone: the shared file is
// public, so it carries only the entrance, the floor and the way in.

/** "12 a" -> "12A". */
export const normApt = (apt) => String(apt ?? '').toUpperCase().replace(/\s+/g, '').replace(/^M\.?/, '');

/** The key of one flat of a house (the house itself when there is no flat). */
export const flatId = (house, apt) => house + '#' + normApt(apt);

const KEEP_FIELDS = ['door', 'floor', 'lat', 'lon'];

/** A record cut down to what may be put in the shared file. Null when nothing is left. */
export function shareable(rec) {
  if (!rec) return null;
  const out = {};
  for (const k of KEEP_FIELDS) if (rec[k] !== undefined && rec[k] !== '' && rec[k] !== null) out[k] = rec[k];
  if (!Object.keys(out).length) return null;
  out.t = rec.t || 0;
  return out;
}

/** What is known about a flat: the courier's own record over the shared one, field by field. */
export function recordOf(own, shared, house, apt) {
  const id = flatId(house, apt);
  const a = (own && own[id]) || null;
  const b = (shared && shared[id]) || null;
  if (!a && !b) return null;
  const out = { ...(b || {}) };
  for (const [k, v] of Object.entries(a || {})) if (v !== undefined && v !== '' && v !== null) out[k] = v;
  return out;
}

/** Is there anything worth showing in a record (a bare "asked" mark is not)? */
export const filled = (rec) => !!rec && (rec.door !== undefined && rec.door !== '' || rec.floor !== undefined && rec.floor !== '' || !!rec.code || rec.lat !== undefined);

const num = (t) => {
  const m = String(t ?? '').match(/^(\d{1,4})/);
  return m ? Number(m[1]) : NaN;
};

/**
 * About which floor a flat is on: from the flats of its entrance ("1-20") and the storeys of the house.
 * Flats are counted from the ground floor (parter, 0) up, the same number on each floor.
 * Returns the floor (0 = parter), or null when it cannot be told.
 */
export function guessFloor(range, levels, apt) {
  const want = num(normApt(apt));
  if (!range || !levels || !(levels > 1) || Number.isNaN(want)) return null;
  for (const part of String(range).split(/[;,]/)) {
    const ends = part.split(/\s*[-–—]\s*/);
    if (ends.length !== 2) continue;
    const from = num(ends[0]), to = num(ends[1]);
    if (Number.isNaN(from) || Number.isNaN(to) || want < from || want > to) continue;
    const count = to - from + 1;
    if (count < levels) return null; // fewer flats than floors: shops below, or the storeys are wrong
    const each = Math.max(1, Math.round(count / levels));
    return Math.min(levels - 1, Math.floor((want - from) / each));
  }
  return null;
}

/**
 * About which floor a flat is on, from the floors the couriers have written down for other flats of the same
 * entrance: two flats on different floors tell how many flats a floor has. known: [[apt, floor], ...].
 */
export function guessFromKnown(known, apt, levels = 0) {
  const want = num(normApt(apt));
  if (Number.isNaN(want)) return null;
  const pts = known.map(([a, f]) => [num(normApt(a)), Number(f)]).filter(([a, f]) => !Number.isNaN(a) && Number.isFinite(f) && a !== want);
  if (pts.length < 2) return null;
  pts.sort((x, y) => Math.abs(x[0] - want) - Math.abs(y[0] - want));
  const [a1, f1] = pts[0];
  const other = pts.find(([a, f]) => f !== f1 && a !== a1);
  if (!other) return null;
  const each = (other[0] - a1) / (other[1] - f1);
  if (!(each > 0) || each > 20) return null;
  let floor = Math.max(0, Math.round(f1 + (want - a1) / each)) || 0;
  if (levels > 1 && floor > levels - 1) floor = levels - 1;
  return floor;
}

/** 0 -> "партер", 3 -> "3 этаж". Floors are counted as in Poland: the one above the parter is the first. */
export const floorName = (n) => (Number(n) === 0 ? 'партер' : `${n} этаж`);

/** "подъезд 2, 3 этаж, код 1234" / "подъезд 2, примерно 3 этаж"; '' when nothing is known. */
export function flatText(rec, guess = null) {
  const out = [];
  if (rec && rec.door !== undefined && rec.door !== '') out.push(`подъезд ${rec.door}`);
  if (rec && rec.floor !== undefined && rec.floor !== '') out.push(floorName(rec.floor));
  else if (guess !== null && guess !== undefined) out.push('примерно ' + floorName(guess));
  if (rec && rec.code) out.push(`код ${rec.code}`);
  return out.join(', ');
}

/** Two books as one: for each flat the newer record wins. */
export function mergeBooks(base, add) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(add || {})) {
    const rec = shareable(v);
    if (!rec || typeof k !== 'string' || !k.includes('#')) continue;
    if (!out[k] || (out[k].t || 0) <= rec.t) out[k] = rec;
  }
  return out;
}

/** The shared file, one flat a line. */
export const sharedText = (book) =>
  '{\n  "v": 1,\n  "flats": {\n' +
  Object.keys(book)
    .sort()
    .map((k) => `    ${JSON.stringify(k)}: ${JSON.stringify(book[k])}`)
    .join(',\n') +
  '\n  }\n}\n';

/** The flats of a shared file, or of what a courier has sent; null when the text is not one. */
export function readShared(text) {
  try {
    const data = typeof text === 'string' ? JSON.parse(text.trim()) : text;
    const flats = data && typeof data === 'object' ? data.flats : null;
    return flats && typeof flats === 'object' && !Array.isArray(flats) ? mergeBooks({}, flats) : null;
  } catch {
    return null;
  }
}
