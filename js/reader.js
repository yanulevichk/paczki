// Reading a label on the phone itself, without Claude: the text reader is run over the photo several
// times in different ways until an address of the district comes out for certain.
import { fold } from './addressdb.js';
import { readLabelText, decide, findParcelCode, labelLines } from './matcher.js';
import { awayGuesses, tidyNum } from './away.js';
import { localOcr, findLabel } from './ocr.js';

const RANK = { none: 0, number: 1, choose: 2, ok: 3 };
// Headings that stand the same way up as the recipient's address. (The sender's block does not count:
// GLS prints it sideways, so it reads well exactly when the label is lying on its side.)
const UPRIGHT = /ODB.ORCA|ADRESAT|TELEFON|KONTAKT|UWAGI|SEKCJA|TRACK/;
// what any label has, whichever way up: a postcode, a long number
const LABEL = /\d{2} ?[-–—] ?\d{3}(?!\d)|\d{9,}|NADAWCA|WARSZAWA/;
const POSTCODE = /(?:^|[^\d])(\d{2}) ?[-–—] ?(\d{3})(?!\d)/g; // no lookbehind: older iPhones cannot parse one
const ZIP = /Z[I1L]P ?C[O0]DE/; // the heading over the recipient's postcode, which GLS prints large

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Returns the decision of matcher.decide() plus `code`, the parcel number if one was seen.
 * One more outcome is added: status 'outside' with read.postcode, when the label reads well but
 * carries a postcode from another part of the country and no street of the district. `guesses` then
 * lists the lines that stand where the street belongs, the likeliest first (see away.awayGuesses);
 * the first of them is also spelled out in `read`. `guesses` also comes with a street of the district
 * that stands under a postcode from elsewhere (best.pcBad).
 * `trace`, when given, collects what every pass read (for tests).
 */
export async function readOnPhone(canvas, db, trace = null) {
  const { skew, box } = findLabel(canvas);
  const whole = { box: null, scale: clamp(2000 / Math.max(canvas.width, canvas.height), 1, 2) };
  // a courier label is about 150 mm long with 3 mm print: 1600 px along it makes the letters ~30 px tall
  const cut = box ? { box, scale: clamp(1600 / Math.max(box[2], box[3]), 1, 3) } : null;
  const view = cut || whole;

  let best = { status: 'none', options: [] };
  let code = '';
  const codes = new Map(); // postcode -> how many times it was read with the label the right way up
  const sent = new Map(); // postcode -> how many of those times it stood in the sender's block
  const routed = new Set(); // postcodes read under "Zip code": the recipient's for certain
  const strange = new Map(); // "postcode|street|house" -> a street of another district and how many passes read it so
  const votes = new Map(); // address -> in how many passes it came out on top
  const done = new Set();
  const keyOf = (c) => c.street.id + '|' + (c.num || '');
  // certain, or the same uncertain answer twice: reading it a third way will not change it
  const settled = () => best.status === 'ok' || (!!best.best && votes.get(keyOf(best.best)) >= 2);
  const pass = async (mode, v, quarter, grow = 1) => {
    const id = [mode, v === whole ? 'whole' : 'cut', quarter, grow].join();
    if (done.has(id)) return null;
    done.add(id);
    const t = performance.now();
    const text = await localOcr(canvas, { mode, box: v.box, scale: v.scale * grow, skew, quarter });
    const up = fold(text);
    if (!code) code = findParcelCode(text);
    const d = decide(readLabelText(text, db).candidates);
    if (d.best) votes.set(keyOf(d.best), (votes.get(keyOf(d.best)) || 0) + 1);
    if (RANK[d.status] > RANK[best.status]) best = d;
    if (trace) trace.push({ mode, view: v === whole ? 'whole' : 'cut', scale: v.scale * grow, quarter, skew, box, ms: Math.round(performance.now() - t), status: d.status, text });
    return { up, text, way: d.status !== 'none' || UPRIGHT.test(up), label: LABEL.test(up) };
  };
  const note = (r) => {
    if (!r) return;
    const lines = labelLines(r.text);
    lines.forEach((line, i) => {
      for (const m of line.up.matchAll(POSTCODE)) {
        const pc = m[1] + '-' + m[2];
        codes.set(pc, (codes.get(pc) || 0) + 1);
        if (line.zone === -1) sent.set(pc, (sent.get(pc) || 0) + 1);
        if (ZIP.test(line.up.slice(0, m.index)) || (i > 0 && ZIP.test(lines[i - 1].up))) routed.add(pc);
      }
    });
    const seen = new Set();
    for (const g of awayGuesses(r.text)) {
      const key = [g.postcode, fold(g.street).replace(/[^A-Z0-9]/g, ''), tidyNum(g.houses[0].num)].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const had = strange.get(key);
      if (had) had.times++;
      else strange.set(key, { ...g, times: 1 });
    }
  };
  /**
   * A label of another district: read twice with the same strange postcode and no known one.
   * Its street cannot be checked against a list as a street of the district can, so the lines that
   * may be the street are handed on: under the recipient's heading first, then the ones read most often.
   */
  const stranger = () => {
    if (best.status !== 'none' || [...codes.keys()].some((c) => db.knowsPostcode(c))) return null;
    // A postcode seen only in the sender's block says nothing about where the parcel goes.
    const theirs = ([pc, times]) => times >= 2 && (routed.has(pc) || (sent.get(pc) || 0) < times);
    const twice = [...codes].filter(theirs).sort((a, b) => routed.has(b[0]) - routed.has(a[0]) || b[1] - a[1])[0];
    if (!twice) return null;
    const guesses = [...strange.values()].filter((g) => g.postcode === twice[0]).sort((a, b) => b.zone - a.zone || b.times - a.times).slice(0, 3);
    const g = guesses[0];
    const read = { found: true, street: g ? g.street : '', building: g ? g.houses[0].num : '', apartment: g ? g.houses[0].apt : '', postcode: twice[0], city: g ? g.city : '', parcel: code };
    return { status: 'outside', options: [], read, guesses, code };
  };
  /** The same, once reading on would not help: the street came out the same way twice. */
  const strangerSure = () => {
    const s = stranger();
    return s && s.guesses.length && s.guesses[0].times >= 2 ? s : null;
  };
  /**
   * The answer about a label that is not such a stranger. A street of the district under a postcode from
   * elsewhere may be a namesake or a look-alike ("Polna" read as "Dolna"): the lines as they were read go along.
   */
  const answer = () => {
    const b = best.best;
    if (!b || !b.pcBad || !b.pc) return { ...best, code };
    const guesses = [...strange.values()].filter((g) => g.postcode === b.pc).sort((x, y) => y.zone - x.zone || y.times - x.times).slice(0, 2);
    return { ...best, code, guesses };
  };

  // 1. which way up is the label? As shot first, then on its sides, then upside down.
  const t0 = performance.now();
  let way = -1;
  let sawLabel = false;
  const tries = [['auto', view, 0], ...(cut ? [['auto', whole, 0]] : []), ['auto', view, 1], ['auto', view, 3], ['auto', view, 2]];
  for (const [mode, v, quarter] of tries) {
    // on a slow phone the turned tries would take too long: better to ask for another photo
    if (quarter && performance.now() - t0 > 9000) break;
    const r = await pass(mode, v, quarter);
    if (best.status === 'ok') return { ...best, code };
    if (r.way) {
      way = quarter;
      note(r);
      break;
    }
    if (!quarter) {
      note(r);
      sawLabel = sawLabel || r.label;
    }
  }
  if (way === -1 && sawLabel) way = 0; // no heading was recognised, but it is a label and no other way up was better
  if (way === -1) return answer();
  if (strangerSure()) return strangerSure();

  // 2. the same picture read in other ways until the address is certain
  let spare = 2; // more passes a stranger is worth, to see its street the same way twice
  for (const [mode, v, grow] of [['sparse', view, 1], ['auto', whole, 1], ['auto', view, 1.4], ['block', view, 1]]) {
    if (settled()) break;
    note(await pass(mode, v, way, grow));
    if (stranger() && (strangerSure() || --spare <= 0)) return stranger();
  }
  return stranger() || answer();
}
