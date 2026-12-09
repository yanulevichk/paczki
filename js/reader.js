// Reading a label on the phone itself, without Claude: the text reader is run over the photo several
// times in different ways until an address of the district comes out for certain.
import { fold } from './addressdb.js';
import { readLabelText, decide, findParcelCode } from './matcher.js';
import { localOcr, findLabel } from './ocr.js';

const RANK = { none: 0, number: 1, choose: 2, ok: 3 };
// Headings that stand the same way up as the recipient's address. (The sender's block does not count:
// GLS prints it sideways, so it reads well exactly when the label is lying on its side.)
const UPRIGHT = /ODB.ORCA|ADRESAT|TELEFON|KONTAKT|UWAGI|SEKCJA|TRACK/;
// what any label has, whichever way up: a postcode, a long number
const LABEL = /\d{2} ?[-–—] ?\d{3}(?!\d)|\d{9,}|NADAWCA|WARSZAWA/;
const POSTCODE = /(?:^|[^\d])(\d{2}) ?[-–—] ?(\d{3})(?!\d)/g; // no lookbehind: older iPhones cannot parse one

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Returns the decision of matcher.decide() plus `code`, the parcel number if one was seen.
 * One more outcome is added: status 'outside' with read.postcode, when the label reads well but
 * carries a postcode from another part of the country and no street of the district.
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
    return { up, way: d.status !== 'none' || UPRIGHT.test(up), label: LABEL.test(up) };
  };
  const note = (r) => {
    if (r) for (const m of r.up.matchAll(POSTCODE)) codes.set(m[1] + '-' + m[2], (codes.get(m[1] + '-' + m[2]) || 0) + 1);
  };
  /** A label of another district: read twice with the same strange postcode and no known one. */
  const stranger = () => {
    if (best.status !== 'none' || [...codes.keys()].some((c) => db.knowsPostcode(c))) return null;
    const twice = [...codes].filter(([, times]) => times >= 2).sort((a, b) => b[1] - a[1])[0];
    return twice ? { status: 'outside', options: [], read: { found: true, street: '', building: '', apartment: '', postcode: twice[0], city: '', parcel: code }, code } : null;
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
  if (way === -1) return { ...best, code };
  if (stranger()) return stranger();

  // 2. the same picture read in other ways until the address is certain
  for (const [mode, v, grow] of [['sparse', view, 1], ['auto', whole, 1], ['auto', view, 1.4], ['block', view, 1]]) {
    if (settled()) break;
    note(await pass(mode, v, way, grow));
    if (stranger()) return stranger();
  }
  return { ...best, code };
}
