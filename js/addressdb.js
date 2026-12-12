// The district's address base: every street with its house numbers and coordinates.
// Street matching is deliberately closed-vocabulary: a label can only resolve to a street
// that really exists in the district, which is what makes misread labels recoverable.
import { distToPolygon, polygonOf } from './geo.js';

/** Upper-case and strip Polish diacritics, keeping punctuation and length-preserving where possible. */
export function fold(s) {
  return String(s)
    .toUpperCase()
    .replace(/Ł/g, 'L')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** fold() plus: everything that is not a letter or digit becomes a single space. */
export function norm(s) {
  return fold(s).replace(/[^A-Z0-9]+/g, ' ').trim();
}

export const STREET_PREFIX = /^(?:ULICA|UL|ALEJA|ALEJE|AL|PLAC|PL|OSIEDLE|OS|SKWER|RONDO)\s+/;

/** How many character errors a name of this length may contain and still count as the same street. */
export const maxErr = (len) => (len <= 4 ? 0 : len <= 6 ? 1 : len <= 10 ? 2 : 3);

/** Edit distance with adjacent transpositions; gives up (returns max + 1) once it exceeds max. */
export function editDistance(a, b, max = Infinity) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prev2 = null;
  let prev = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    const cur = new Array(lb + 1);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a.charCodeAt(i - 1) === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[lb];
}

const APARTMENT = /^[\s,.;:]*(?:(?:MIESZK|LOK|APT|AP|M|L)(?![A-Z])[\s.:]*|#\s*)(\d{1,4}[A-Z]?)(?![A-Z0-9])/;
const POSTCODE_TAIL = /^\s?[-–—]\s?\d{3}(?!\d)/;

/**
 * Read a house number (and flat) from the text that follows a street name.
 * `rest` must already be fold()-ed. Warsaw building numbers may contain a slash themselves
 * ("Czerska 8/10" is one building), so "10/25" is ambiguous on its own: the street's real
 * numbers decide whether it is building 10/25 or building 10, flat 25.
 * Returns { num, apt, entry } where entry is the base record (or null when the number is unknown).
 */
export function parseHouse(rest, street) {
  const m = rest.match(/^[\s.,:;-]*(?:NR\.?\s*)?(\d{1,4})(\s?)([A-Z](?![A-Z0-9]))?((?:\s?[\/\\|]\s?\d{1,4}[A-Z]?(?![A-Z0-9]))*)([\s\S]*)$/);
  if (!m) return null;
  const base = m[1];
  const spaced = m[2] !== '';
  let letter = m[3] || '';
  const slash = m[4] ? m[4].split(/[\/\\|]/).map((s) => s.trim()).filter(Boolean) : [];
  const tail = m[5] || '';
  // "Sielecka 00-738 Warszawa": that is a postcode, not a house number
  if (base.startsWith('0') || (base.length === 2 && !m[3] && !slash.length && POSTCODE_TAIL.test(tail))) return null;
  const has = (n) => (street ? street.nums.get(n) : undefined);

  // "10 M 25" / "10 m. 25": the letter is the flat marker, not part of the number
  const markerLetter = spaced && (letter === 'M' || letter === 'L') && !slash.length && /^[\s.:]*\d/.test(tail);

  const tries = [];
  for (let k = slash.length; k >= 0; k--) {
    const parts = slash.slice(0, k);
    const withLetter = { num: [base + letter, ...parts].join('/'), used: k, letter: true };
    const bare = { num: [base, ...parts].join('/'), used: k, letter: false };
    if (!letter) tries.push(bare);
    else if (markerLetter) tries.push(bare, withLetter);
    else tries.push(withLetter, bare);
  }

  let pick = tries.find((t) => has(t.num));
  const entry = pick ? has(pick.num) : null;
  if (!pick) {
    // unknown number: keep a letter only when it was glued to the digits
    const keep = letter && !spaced && !markerLetter;
    pick = { num: base + (keep ? letter : ''), used: 0, letter: keep };
  }

  let apt = slash[pick.used] || '';
  if (!apt) {
    const droppedMarker = letter && !pick.letter && (letter === 'M' || letter === 'L');
    const a = (droppedMarker ? letter + ' ' + tail : tail).match(APARTMENT);
    if (a) apt = a[1];
  }
  return { num: pick.num, apt, entry };
}

export class AddressDb {
  /** data: the parsed data/district.json; home: the ids of the courier's own districts (the first one when none is given). */
  constructor(data, home = null) {
    this.name = data.name;
    this.city = data.city;
    // The districts the base knows: [{ id, route, polygon }], route being the number printed on the labels.
    // A base made before there were two districts holds a single outline, the one of 1240.
    this.zones = Array.isArray(data.zones) && data.zones.length ? data.zones : [{ id: '1240', route: '1001', polygon: data.polygon }];
    // the depot every run starts from: { name, lat, lon } | null
    this.depot = data.depot && Number.isFinite(data.depot.lat) && Number.isFinite(data.depot.lon) ? data.depot : null;
    this.postcodes = new Set();
    this.streets = data.streets.map((s, id) => {
      const nums = new Map();
      // [number, lat, lon, 1 when of the first district, the district counted from 1 when it is not the first]
      for (const [num, lat, lon, first, nth] of s.a) {
        const zone = this.zones[(nth || first || 0) - 1];
        nums.set(num, { num, lat, lon, zone: zone ? zone.id : '', inside: false });
      }
      for (const p of s.p) this.postcodes.add(p);
      return { id, name: s.n, key: norm(s.n).replace(STREET_PREFIX, ''), postcodes: new Set(s.p), nums, aliases: [] };
    });
    this.byName = new Map(this.streets.map((s) => [s.name, s]));
    this.setHome(home);

    // Every street answers to its full name. A multi-word name ("Jurija Gagarina") also answers to
    // its last word ("Gagarina"), as labels usually print it, unless that word is ambiguous.
    const lastWords = new Map();
    for (const st of this.streets) {
      const words = st.key.split(' ');
      st.aliases.push({ street: st, text: st.key, join: words.join(''), words: words.length, full: true });
      const last = words[words.length - 1];
      if (words.length >= 2 && last.length >= 6 && !/\d/.test(last)) {
        if (!lastWords.has(last)) lastWords.set(last, []);
        lastWords.get(last).push(st);
      }
    }
    for (const [last, owners] of lastWords) {
      const clash = this.streets.some((o) => !owners.includes(o) && o.key.split(' ').includes(last));
      if (owners.length === 1 && !clash) owners[0].aliases.push({ street: owners[0], text: last, join: last, words: 1, full: false });
    }
    this.aliases = this.streets.flatMap((s) => s.aliases);
  }

  /**
   * Which of the districts are the courier's own. The others stay known: a house of theirs is named by its
   * district, but it is not "inside". With nothing chosen the first district is the courier's.
   */
  setHome(ids) {
    const known = this.zones.map((z) => z.id);
    const mine = known.filter((id) => (ids || []).includes(id));
    this.home = mine.length ? mine : [known[0]];
    /** The outlines of the courier's districts. */
    this.rings = this.zones.filter((z) => this.home.includes(z.id)).map((z) => z.polygon);
    this.polygon = this.rings[0];
    for (const s of this.streets) for (const e of s.nums.values()) e.inside = this.home.includes(e.zone);
  }

  /** The id of the district a point lies in, '' when it lies in none. */
  zoneAt(lat, lon) {
    // a house of the base keeps the district written with it (28C goes with 28, 28A and 28B next to it)
    if (!this.spots) {
      this.spots = new Map();
      for (const s of this.streets) for (const e of s.nums.values()) this.spots.set(e.lat.toFixed(6) + ',' + e.lon.toFixed(6), e.zone);
    }
    const kept = this.spots.get(lat.toFixed(6) + ',' + lon.toFixed(6));
    if (kept !== undefined) return kept;
    const z = this.zones[polygonOf([lat, lon], this.zones.map((x) => x.polygon))];
    return z ? z.id : '';
  }

  /** Is the district with this id one of the courier's own? */
  isHome(id) {
    return !!id && this.home.includes(id);
  }

  /** Is the point inside one of the courier's own districts? */
  isInside(lat, lon) {
    return this.isHome(this.zoneAt(lat, lon));
  }

  /** Metres from a point to the nearest outline of the courier's districts. */
  distToHome(lat, lon) {
    return Math.min(...this.rings.map((r) => distToPolygon([lat, lon], r)));
  }

  /** Metres from a point to the nearest outline of any district the base knows. */
  distToZones(lat, lon) {
    return Math.min(...this.zones.map((z) => distToPolygon([lat, lon], z.polygon)));
  }

  /**
   * The number a district goes by on this phone: its id, or the number the courier has put in its place
   * in the settings (the depot renumbered 1250 as 3400). The id itself never changes: the pins and the
   * parcels hold on to it.
   */
  numOf(id) {
    return (this.labels && this.labels[id]) || id;
  }

  /** The id of a district by the number it goes by here, or by its id; '' when none. */
  idOfNum(num) {
    const z = this.zones.find((x) => this.numOf(x.id) === num) || this.zones.find((x) => x.id === num);
    return z ? z.id : '';
  }

  /** What is written on a parcel of a district when the heap is sorted ("1"), its id when nothing is set. */
  markOf(id) {
    const z = this.zones.find((x) => x.id === id);
    return z ? z.mark || z.id : '';
  }

  /** "Иван", "район 3": the district in words. */
  nameOf(id) {
    const z = this.zones.find((x) => x.id === id);
    return z ? z.name || 'район ' + (z.mark || this.numOf(z.id)) : '';
  }

  /** The courier has entered as the one who sorts the heap: every district of the base is theirs. */
  get sorting() {
    return this.zones.length > 2 && this.home.length === this.zones.length;
  }

  /** The route number printed on the labels of a district, '' when the district is not known. */
  routeOf(id) {
    const z = this.zones.find((x) => x.id === id);
    return z ? z.route || '' : '';
  }

  /** Is this postcode ("00-738") from the district or right next to it? Compared by its first four characters. */
  knowsPostcode(code) {
    if (this.postcodes.has(code)) return true;
    if (!this.areas) this.areas = new Set([...this.postcodes].map((p) => p.slice(0, 4)));
    return this.areas.has(code.slice(0, 4));
  }

  /** Is this the district's own city, however the label spells it? */
  isHomeCity(text) {
    const city = fold(text).trim();
    if (!city) return true;
    const home = fold(this.city);
    if (city.includes(home.slice(0, 6))) return true;
    return home === 'WARSZAWA' && /WARSAW|WARSCHAU|VARSOV|^W[\s.-]*WA\b|^WAW\b/.test(city);
  }

  /** Best street for a name typed or read by a model: exact first, then tolerant of small errors. */
  findStreet(text) {
    const key = norm(text).replace(STREET_PREFIX, '');
    if (!key) return null;
    const joined = key.replace(/ /g, '');
    let best = null;
    for (const a of this.aliases) {
      const allow = maxErr(a.join.length);
      const d = editDistance(joined, a.join, allow);
      if (d > allow) continue;
      const sim = 1 - d / a.join.length + (a.full ? 0.02 : 0);
      if (!best || sim > best.rank) best = { street: a.street, sim: 1 - d / a.join.length, rank: sim };
    }
    if (best) return best;
    // a longer phrase ("ul. Gagarina Jurija", "os. Sielce, Sielecka") may still end with a known name
    const words = key.split(' ');
    for (let i = 1; i < words.length; i++) {
      const sub = this.findStreetExact(words.slice(i).join(''));
      if (sub) return { street: sub, sim: 0.9, rank: 0.9 };
    }
    return null;
  }

  findStreetExact(joined) {
    const a = this.aliases.find((x) => x.join === joined);
    return a ? a.street : null;
  }

  /** Closest existing number on the street, preferring the same side (parity). */
  nearestNumbers(street, num, limit = 3) {
    const n = parseInt(num, 10);
    if (!Number.isFinite(n)) return [];
    return [...street.nums.values()]
      .map((e) => {
        const m = parseInt(e.num, 10);
        return { e, d: Math.abs(m - n) + ((m - n) % 2 !== 0 ? 0.5 : 0) };
      })
      .filter((x) => Number.isFinite(x.d))
      .sort((a, b) => a.d - b.d)
      .slice(0, limit)
      .map((x) => x.e);
  }

  /**
   * Suggestions for manual entry. "siel 10" -> Sielecka 10, "gag" -> streets starting with Gag…
   * Returns [{ street, num, apt, entry }] (num/entry are null while only a street is typed).
   */
  suggest(query, limit = 8) {
    const tokens = fold(query).replace(/^\s*(UL|AL)\.?\s+/, '').split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    const split = tokens.findIndex((t, i) => i > 0 && /^\d/.test(t));
    const streetPart = norm((split === -1 ? tokens : tokens.slice(0, split)).join(' '));
    const numPart = split === -1 ? '' : tokens.slice(split).join(' ');
    if (!streetPart) return [];

    const hits = [];
    for (const st of this.streets) {
      let rank = -1;
      for (const a of st.aliases) {
        if (a.text.startsWith(streetPart)) rank = Math.max(rank, a.full ? 4 : 3);
        else if ((' ' + a.text).includes(' ' + streetPart)) rank = Math.max(rank, 2);
        else if (streetPart.length >= 4 && editDistance(streetPart, a.text.slice(0, streetPart.length), 1) <= 1) rank = Math.max(rank, 1);
      }
      if (rank >= 0) hits.push({ st, rank });
    }
    hits.sort((a, b) => b.rank - a.rank || a.st.name.localeCompare(b.st.name, 'pl'));

    if (!numPart) return hits.slice(0, limit).map((h) => ({ street: h.st, num: null, apt: '', entry: null }));

    const out = [];
    const typed = numPart.replace(/\s+/g, '');
    for (const h of hits) {
      const house = parseHouse(numPart, h.st);
      if (house && house.entry) out.push({ street: h.st, num: house.num, apt: house.apt, entry: house.entry });
      const lead = typed.match(/^\d+[A-Z]?/)?.[0] || '';
      for (const e of h.st.nums.values()) {
        if (out.length >= limit * 2) break;
        if (house && house.entry === e) continue;
        if (lead && e.num.startsWith(lead)) out.push({ street: h.st, num: e.num, apt: '', entry: e });
      }
    }
    return out.slice(0, limit);
  }
}
