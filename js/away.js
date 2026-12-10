// Addresses that are not of the district. The district's own streets are a closed list (addressdb.js);
// any other address is looked up in the state registry and in OpenStreetMap. Both answer loosely, so
// what they return is checked here before a parcel is put on the map.
import { fold, norm, editDistance, maxErr, parseHouse, STREET_PREFIX } from './addressdb.js';
import { labelLines, FORM_WORDS } from './matcher.js';
import { dist } from './geo.js';

const bare = (s) => norm(s).replace(STREET_PREFIX, '');
const lastOf = (s) => s.slice(s.lastIndexOf(' ') + 1);

/** A house number as it is compared: "12 a" and "12A" are one house. */
export const tidyNum = (n) => fold(n).replace(/\s+/g, '');

/** "02 620", "02-620" → "02-620"; anything else → ''. */
export const tidyPostcode = (text) => {
  const m = String(text || '').match(/(\d{2})\s?[-–—~._]?\s?(\d{3})/);
  return m ? m[1] + '-' + m[2] : '';
};

// "ul. Puławska", "ulica Puławska", and as a reader glues it: "ul.Puławska", "ULpuławska" (but never "Ulrychowska")
const noUl = (s) => s.replace(/^(?:ul(?:ica)?\.?\s+|ul\.(?=\p{L}))/iu, '').replace(/^UL(?=\p{Ll})/u, '');

/** The registry's "ulica Puławska" is "Puławska" on a label; "Aleja" and "Plac" belong to the name. */
export const plainStreet = (s) => noUl(String(s).trim());

/**
 * Are two spellings one street? 2: the same name. 1: the same last word, as when a label prints the surname
 * alone ("Andersa" for "gen. Władysława Andersa"). 0: different streets.
 */
export function sameStreet(a, b) {
  const x = bare(a), y = bare(b);
  if (!x || !y) return 0;
  if (x === y) return 2;
  const tail = lastOf(x);
  return tail === lastOf(y) && tail.length >= 5 && !/\d/.test(tail) ? 1 : 0;
}

/** The same street but for a letter or two, as the phone's own reader may have it. */
export function nearStreet(a, b) {
  const x = bare(a).replace(/ /g, ''), y = bare(b).replace(/ /g, '');
  if (!x || !y) return false;
  const allow = maxErr(y.length);
  return editDistance(x, y, allow) <= allow;
}

const ANY_HOUSE = { nums: { get: (num) => ({ num }) } };

/**
 * Every way to read a house number on a street whose houses are not known: "10/16" is one building,
 * or building 10 with flat 16. The likelier reading comes first. → [{ num, apt }]
 */
export function houseReadings(text) {
  const rest = ' ' + fold(text);
  const short = parseHouse(rest, null);
  if (!short) return [];
  const long = parseHouse(rest, ANY_HOUSE);
  const out = [];
  const add = (r) => {
    if (r && !out.some((o) => o.num === r.num)) out.push({ num: r.num, apt: r.apt || '' });
  };
  // a flat named outright ("10/16 m. 5") leaves the slash to the building
  for (const r of long && long.apt ? [long, short] : [short, long]) add(r);
  return out;
}

const WORD = /^\p{L}[\p{L}.'’-]*$/u;
const NAME_WORD = /^\p{L}{3,}[.,]?$/u;
const HAS_WORD = /\p{L}{2}/u;
const FLAT_MARK = new Set(['M', 'L', 'LOK', 'LOKAL', 'MIESZK', 'APT', 'AP', 'NR']);
// words that show a line is not a street: form headings, phone and company marks
const NOT_STREET = new Set([...FORM_WORDS, 'TEL', 'KOM', 'FAX', 'REF', 'ZIP', 'CODE', 'ID', 'KG', 'GLS', 'NIP', 'EMAIL', 'MAIL', 'WWW', 'SP', 'OO', 'SA']);
const TOWN_STOP = new Set(['TEL', 'TELEFON', 'KOM', 'KONTAKT', 'PL', 'POLSKA', 'POLAND']);
const letters = (w) => fold(w).replace(/[^A-Z0-9]/g, '');
const isTown = (w) => /^\p{L}[\p{L}'’-]{2,}[.,]?$/u.test(w) && !FLAT_MARK.has(letters(w));
const tidyTown = (t) => String(t).replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, '').replace(/\s+/g, ' ');

/**
 * A street of any town with a house number, as typed or as it stands on a label:
 * "ul. Puławska 100 m. 5, Piaseczno" → { street: 'Puławska', houses: [{ num: '100', apt: '5' }], city: 'Piaseczno', postcode: '' }.
 * `houses` lists every way to read the number, the likeliest first; `number` is the number as it was written,
 * with what follows it ("100 m. 5"). Null when the text is not such an address.
 */
export function parseAnyAddress(text) {
  let t = String(text);
  const postcode = tidyPostcode((t.match(/(?:^|[^\d])(\d{2}-\d{3})(?!\d)/) || [])[1]);
  t = t.replace(/(^|[^\d])\d{2}-\d{3}(?!\d)/g, '$1 ').replace(/\s+/g, ' ').trim();
  let city = '';
  const cut = t.lastIndexOf(',');
  if (cut > 0 && !/\d/.test(t.slice(cut + 1)) && HAS_WORD.test(t.slice(cut + 1))) {
    city = tidyTown(t.slice(cut + 1));
    t = t.slice(0, cut).trim();
  }
  const tokens = noUl(t).split(' ').filter(Boolean);
  // The house number is the first token that opens with a digit and has a word before it. A number with a
  // word after it and another number further on belongs to the name: "3 Maja 12", "Aleja 3 Maja 12".
  const numberAt = (k) => /^\d/.test(tokens[k]) && tokens.slice(0, k).some((w) => HAS_WORD.test(w));
  let at = -1;
  for (let k = 1; k < tokens.length && at === -1; k++) {
    if (!numberAt(k)) continue;
    const inName = k + 1 < tokens.length && NAME_WORD.test(tokens[k + 1]) && !FLAT_MARK.has(letters(tokens[k + 1])) && tokens.some((_, j) => j > k + 1 && numberAt(j));
    if (!inName) at = k;
  }
  if (at === -1) return null;
  const words = tokens.slice(0, at).map((w) => w.replace(/[,;:]+$/, ''));
  while (words.length > 1 && /^nr\.?$/i.test(words[words.length - 1])) words.pop(); // "Puławska nr 100"
  if (words.length > 6 || !words.every((w, k) => (/^\d{1,2}$/.test(w) && k < words.length - 1) || WORD.test(w))) return null;
  if (!words.some((w) => /\p{L}{3}/u.test(w)) || words.some((w) => NOT_STREET.has(letters(w)))) return null;
  // the town may follow the house without a comma: "Puławska 5 Piaseczno"
  const rest = tokens.slice(at);
  if (!city) {
    let k = rest.length;
    while (k > 1 && isTown(rest[k - 1])) k--;
    if (k < rest.length) city = tidyTown(rest.splice(k).join(' '));
  }
  const number = rest.join(' ').replace(/[\s,;:.-]+$/, '');
  const houses = houseReadings(number);
  return houses.length ? { street: words.join(' '), houses, city, postcode, number } : null;
}

const POSTCODE = /(?:^|[^\d])(\d{2})\s?[-–—~._]\s?(\d{3})(?!\d)/g;

/** The town printed after a postcode: "02-620 WARSZAWA tel. 600..." → "WARSZAWA". */
function townAfter(text) {
  const words = [];
  for (const w of text.replace(/^[\s,;:.-]+/, '').split(/\s+/)) {
    if (!/^\p{L}[\p{L}'’-]*$/u.test(w) || TOWN_STOP.has(fold(w)) || words.length === 3) break;
    words.push(w);
  }
  return words.join(' ');
}

/**
 * What the phone's own reader can tell about a label of another district: for every postcode on it,
 * the line that stands where a street belongs (in front of the postcode, or right above it).
 * Lines of the sender's block are never taken. → [{ postcode, street, houses, city, zone }]
 */
export function awayGuesses(text) {
  const lines = labelLines(text);
  const out = [];
  lines.forEach((line, i) => {
    for (const m of line.raw.matchAll(POSTCODE)) {
      const start = m.index + m[0].search(/\d/);
      const tries = [{ raw: line.raw.slice(0, start), zone: line.zone }];
      if (i > 0) tries.push(lines[i - 1]);
      for (const t of tries) {
        if (t.zone === -1) continue;
        const a = parseAnyAddress(t.raw.replace(/[\s,;:.-]+$/, ''));
        if (!a) continue;
        out.push({ postcode: m[1] + '-' + m[2], street: a.street, houses: a.houses, city: townAfter(line.raw.slice(m.index + m[0].length)) || a.city, zone: t.zone });
        break;
      }
    }
  });
  return out;
}

/**
 * The rows of a geocoder's answer that are this very address. Geocoders answer loosely ("Markowska 8" for
 * "Marszałkowska 8", a street of the same name in the next town), so street, number and town are checked.
 *   home(text) - is this the district's own town, however it is spelled?
 *   loose      - the street was read by the phone and may be a letter or two off: then only the label's
 *                own postcode can vouch for a name that differs
 * A row is { street, number, code, city, lat, lon }. The town may differ only when the postcode is the label's.
 */
export function ownRows(rows, { street, num, city = '', postcode = '', loose = false, home = () => false }) {
  const town = (t) => (home(t) ? '*' : norm(t));
  const wantTown = town(city), wantNum = tidyNum(num);
  const hits = [];
  let best = 0;
  for (const r of rows) {
    if (tidyNum(r.number) !== wantNum) continue;
    const pcOk = !!postcode && r.code === postcode;
    const cityOk = town(r.city) === wantTown;
    if (!pcOk && !cityOk) continue;
    let rank = sameStreet(r.street, street);
    if (!rank && loose && pcOk && nearStreet(street, r.street)) rank = 0.5;
    if (!rank) continue;
    hits.push({ ...r, rank, pcOk, cityOk });
    best = Math.max(best, rank);
  }
  return hits.filter((h) => h.rank === best);
}

/**
 * The street itself out of a geocoder's rows, for a house that was not found on it: the rows carry no house
 * number. Towns around have streets of the same name, so a row passes under the label's own postcode, or in
 * the label's town (`city`, '' when none is known) and not in another postal region. A name that is a letter
 * or two off (`loose`) passes only under the label's own postcode. → the row to show the parcel at, or null.
 */
export function ownStreet(rows, { street, city = '', postcode = '', loose = false, home = () => false }) {
  const town = (t) => (home(t) ? '*' : norm(t));
  const wantTown = city ? town(city) : '';
  let best = null, top = 0;
  for (const r of rows) {
    const pcOk = !!postcode && r.code === postcode;
    const cityOk = !!wantTown && town(r.city) === wantTown && (!postcode || !r.code || r.code.slice(0, 2) === postcode.slice(0, 2));
    if (!pcOk && !cityOk) continue;
    let rank = sameStreet(r.street, street);
    if (!rank && loose && pcOk && nearStreet(street, r.street)) rank = 0.5;
    if (!rank) continue;
    rank += (pcOk ? 0.25 : 0) + (cityOk ? 0.1 : 0);
    if (rank > top) [best, top] = [r, rank];
  }
  return best;
}

/**
 * The houses that stand next to one no registry has, the likeliest neighbour first: the number without
 * its letter, then the numbers on the same side of the street, then those across it.
 * "12A" → 12, 10, 14, 11; "300" → 298, 302, 299, 301.
 */
export function nextDoors(num) {
  const m = tidyNum(num).match(/^(\d+)(.*)$/);
  if (!m) return [];
  const n = Number(m[1]);
  const out = m[2] ? [n] : [];
  for (const step of [-2, 2, -1, 1]) if (n + step > 0) out.push(n + step);
  return out.slice(0, 4).map(String);
}

const SAME_SPOT = 300; // metres: address points closer than this are one place

/**
 * One place out of the rows that passed ownRows. The label's postcode tells namesakes apart, and a row
 * from another postal region is not this address.
 * → { place } when the rows agree, { places } when they do not, null when nothing is left.
 */
export function choosePlace(hits, postcode = '') {
  let pool = hits.filter((h) => h.pcOk && h.cityOk);
  if (!pool.length) pool = hits.filter((h) => h.pcOk);
  if (!pool.length) pool = hits.filter((h) => h.cityOk && (!postcode || !h.code || h.code.slice(0, 2) === postcode.slice(0, 2)));
  const places = [];
  for (const h of pool) if (!places.some((p) => dist([p.lat, p.lon], [h.lat, h.lon]) < SAME_SPOT)) places.push(h);
  if (!places.length) return null;
  return places.length === 1 ? { place: places[0] } : { places };
}
