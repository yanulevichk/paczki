// Turns what was read from a label into an address of the district.
// Two inputs are supported: raw OCR text (on-device reading) and structured fields (Claude).
// (A label that is not of the district is dealt with in away.js.)
import { fold, editDistance, maxErr, parseHouse } from './addressdb.js';

// Written without lookbehind on purpose: an older iPhone cannot parse one, and then nothing starts at all.
const POSTCODE = /(?:^|[^\d])(\d{2})\s?[-–—~._]\s?(\d{3})(?!\d)/g;
const STREET_MARK = new Set(['UL', 'ULICA', 'AL', 'ALEJA', 'ALEJE', 'PL', 'PLAC', 'OS']);
const RECIPIENT = ['ODBIORCA', 'ADRESAT', 'RECEIVER', 'DOSTAWA'];
const SENDER = ['NADAWCA', 'SENDER', 'ZWROT'];
// Words every label carries. A misread one must not pass for a street ("Track ID" once read as "Tracka 10"
// and matched Turecka), so a name that is at least as close to one of these as to the street is dropped.
export const FORM_WORDS = [
  'TRACK', 'TRACKID', 'SEKCJA', 'ODBIORCA', 'NADAWCA', 'KONTAKT', 'TELEFON', 'UWAGI', 'CUSTOMER', 'CONTACT', 'CUSTREF',
  'ZIPCODE', 'INFORMACJE', 'OCHRONIE', 'DANYCH', 'OSOBOWYCH', 'GRUPIE', 'STRONIE', 'ZNAJDUJA', 'WARSZAWA', 'WARSAW',
  'POLSKA', 'POLAND', 'PACZKA', 'PACZEK', 'CENTRUM', 'ADRESAT', 'DOSTAWA', 'ZWROT', 'POBRANIE', 'WAGA', 'DATA',
];

/** Does the line open a block ("Odbiorca", "Nadawca: ...")? One misread letter is tolerated. */
function heads(up, tokens, words) {
  const first = tokens[0];
  if (!first || !words.some((w) => Math.abs(first.t.length - w.length) <= 1 && editDistance(first.t, w, 1) <= 1)) return false;
  return tokens.length <= 4 || /^\s*[:;.-]/.test(up.slice(first.e));
}

/**
 * The lines of OCR text, each with the block it stands in:
 * zone 1 after an "Odbiorca" heading, -1 after "Nadawca", 0 before either.
 */
export function labelLines(text) {
  let zone = 0;
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((raw) => {
      const up = fold(raw);
      const tokens = [...up.matchAll(/[A-Z0-9]+/g)].map((m) => ({ t: m[0], e: m.index + m[0].length }));
      if (heads(up, tokens, RECIPIENT)) zone = 1;
      else if (heads(up, tokens, SENDER)) zone = -1;
      return { raw, up, tokens, zone };
    });
}

/**
 * Find district addresses in OCR text. A label carries a lot of other text (sender, depot codes,
 * names that look like streets), so every hit is scored: how well the street name matches, whether
 * a house number follows and really exists on that street, whether a district postcode is nearby,
 * and whether the line stands in the recipient's or in the sender's block.
 */
export function readLabelText(text, db) {
  const lines = labelLines(text);

  const best = new Map();
  lines.forEach((line, li) => {
    const tk = line.tokens;
    for (let s = 0; s < tk.length; s++) {
      for (const a of db.aliases) {
        const allow = maxErr(a.join.length);
        for (let span = Math.max(1, a.words - 1); span <= a.words + 1 && s + span <= tk.length; span++) {
          let joined = '';
          for (let k = 0; k < span; k++) joined += tk[s + k].t;
          if (Math.abs(joined.length - a.join.length) > allow) continue;
          const d = editDistance(joined, a.join, allow);
          if (d > allow) continue;
          if (d > 0 && FORM_WORDS.some((word) => editDistance(joined, word, d) <= d)) continue;

          const rest = line.up.slice(tk[s + span - 1].e);
          let house = parseHouse(rest, a.street);
          const next = lines[li + 1];
          if (!house && !/[A-Z0-9]/.test(rest) && next && /^\s*\d/.test(next.up)) house = parseHouse(next.up, a.street);

          const context = [rest, next?.up || '', lines[li + 2]?.up || ''].join('\n');
          const codes = [...context.matchAll(POSTCODE)].map((m) => m[1] + '-' + m[2]);
          const pcStreet = codes.some((c) => a.street.postcodes.has(c));
          const pcDistrict = codes.some((c) => db.postcodes.has(c));
          const pcBad = codes.length > 0 && !codes.some((c) => db.knowsPostcode(c));
          const marked = s > 0 && STREET_MARK.has(tk[s - 1].t);

          // A misread name needs a number after it and something else to lean on: a house that exists on
          // that street, a postcode of the district next to it, or "ul." in front. A bare surname-like
          // short name ("Gagarina") needs a house that exists.
          if (d > 0 && !(house && (house.entry || pcStreet || pcDistrict || marked))) continue;
          if (!a.full && !(house && house.entry)) continue;

          const sim = 1 - d / a.join.length;
          let score = 60 * sim + (a.full ? 4 : 0) + (marked ? 8 : 0);
          if (house) score += 18 + (house.entry ? 26 : 0);
          if (pcStreet) score += 16;
          else if (pcDistrict) score += 10;
          if (pcBad) score -= 30;
          score += line.zone === 1 ? 6 : line.zone === -1 ? -12 : 0;

          const key = a.street.id + '|' + (house ? house.num : '');
          const prev = best.get(key);
          if (!prev || score > prev.score) {
            best.set(key, { street: a.street, num: house ? house.num : null, apt: house ? house.apt : '', entry: house ? house.entry : null, sim, score, pcBad, pc: pcBad ? codes[0] : '', sender: line.zone === -1 });
          }
        }
      }
    }
  });

  const candidates = [...best.values()].sort((x, y) => y.score - x.score);
  return { lines: lines.map((l) => l.raw), candidates };
}

/**
 * Decide what to do with the candidates:
 *  ok      - one address is clearly right: add it without asking
 *  choose  - a number was read but it is not in the base, two addresses compete, the postcode is from
 *            elsewhere, or the only address found stands in the sender's block
 *  number  - the street is certain, the house number is missing
 *  none    - nothing from the district was found
 */
export function decide(candidates) {
  if (!candidates.length) return { status: 'none', options: [] };
  const best = candidates[0];
  const rival = candidates.find((c) => c !== best && c.num && (c.street !== best.street || c.num !== best.num));
  const options = candidates.slice(0, 4);
  if (best.entry && best.sim >= 0.75 && !best.pcBad && !best.sender && (!rival || best.score - rival.score >= 10)) return { status: 'ok', best, options };
  if (best.num) return { status: 'choose', best, options };
  return { status: 'number', best, options };
}

/**
 * The parcel's own number in OCR text, used to notice that the same parcel was photographed twice.
 * GLS prints a 12-digit parcel number; longer runs are barcodes, shorter ones customer and reference numbers.
 */
export function findParcelCode(text) {
  const m = fold(text).match(/(?:^|[^A-Z0-9])(\d{12})(?![A-Z0-9])/);
  return m ? m[1] : '';
}

/**
 * Resolve an address already split into fields (as Claude returns it).
 *  outside - the street is not one of the district's streets, or the label names another town
 * A postcode from another part of the city never passes silently: the address then has to be confirmed.
 */
export function resolveFields(fields, db) {
  const streetText = String(fields.street || '').trim();
  if (!fields.found || !streetText) return { status: 'none', options: [] };
  const hit = db.findStreet(streetText);
  if (!hit || !db.isHomeCity(String(fields.city || ''))) return { status: 'outside', options: [], read: fields };

  const pc = String(fields.postcode || '').match(/(\d{2})\s?[-–—]?\s?(\d{3})/);
  const pcBad = !!pc && !db.knowsPostcode(pc[1] + '-' + pc[2]);

  const building = fold(String(fields.building || '')).trim();
  const flat = fold(String(fields.apartment || '')).trim();
  const house = building ? parseHouse(' ' + building + (flat ? ' M ' + flat : ''), hit.street) : null;
  const cand = {
    street: hit.street,
    num: house ? house.num : null,
    apt: house ? house.apt || flat : flat,
    entry: house ? house.entry : null,
    sim: hit.sim,
    score: 100 * hit.sim,
    pcBad,
    pc: pcBad ? pc[1] + '-' + pc[2] : '',
  };
  if (!cand.num) return { status: 'number', best: cand, options: [cand] };
  if (cand.entry && !pcBad) return { status: 'ok', best: cand, options: [cand] };
  return { status: 'choose', best: cand, options: [cand] };
}
