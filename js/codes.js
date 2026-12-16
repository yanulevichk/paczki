// The two square codes of a GLS label (Data Matrix). A phone reads them in a moment, exactly and for nothing:
//   the address code - "A|name|street and house|town||reference||", each field cut at 20 characters
//   the routing code - fixed columns: the depots, the track ID of the parcel, the recipient's postcode
// They are read before anything else; a photo is read as text (reader.js, ocr.js) only when the codes do not
// settle the address. A person's name is never taken out of a code; a business's name is (firms.js firmFromCode),
// so that the app can tell the courier how to get into that firm.
import { resolveFields } from './matcher.js';
import { parseAnyAddress } from './away.js';
import { firmFromCode } from './firms.js';

const LIB = 'https://cdn.jsdelivr.net/npm/zxing-wasm@3.1.8/dist';
const FIELD = 20; // the address code holds this many characters of a line at most

// ---------- what the codes say ----------

/** A fingerprint of a text: enough to know a label again; nothing of what the text says can be read back from it. */
export function fingerprint(text) {
  let a = 0x811c9dc5, b = 0x9e3779b1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b + c, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return '#' + (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

/**
 * The address code. Only the street line and the town are taken out of it. A line that fills its field may
 * have lost its end ("Jana Sobieskiego 100" may have been "...100A"): then only what stands before its last
 * space or comma is believed.
 * → { street, number, city }, `number` as it was written ("26/79", "100 m. 5"); null when the line gives no
 *   street with a house number that is certain.
 */
export function parseAddressCode(text) {
  if (!/^A\|/.test(text)) return null;
  const f = text.split('|');
  if (f.length < 4) return null;
  let line = f[2];
  if (line.length >= FIELD) {
    const cut = Math.max(line.lastIndexOf(' '), line.lastIndexOf(','), line.lastIndexOf(';'));
    line = cut > 0 ? line.slice(0, cut + 1) : '';
  }
  const a = parseAnyAddress(line.trim());
  return a ? { street: a.street, number: a.number, city: f[3].trim() } : null;
}

/**
 * The routing code, by its columns:
 *   A PL5400 PL5100 6160110995 616aaabbZe ZFA6XU9Y ...  2 B   1203 04-128 ...
 *   0 1      7      13         23         33            53 54  57   61
 * → { track, postcode }, each '' when its columns hold something else; null when this is not such a code.
 */
export function parseRoutingCode(text) {
  if (!/^A[A-Z]{2}\d{4}[A-Z]{2}\d{4}/.test(text) || text.length < 67) return null;
  const track = text.slice(33, 41);
  const postcode = text.slice(61, 67);
  return { track: /^[A-Z0-9]{8}$/.test(track) ? track : '', postcode: /^\d{2}-\d{3}$/.test(postcode) ? postcode : '' };
}

/**
 * The codes found on one picture → what they say of the label the camera is held at.
 * `found`: [{ text, x, y, size }] - the middle and the side of each code in the picture, 0 when not known.
 * With several labels in sight the address code nearest to `centre` counts, with the routing code that
 * stands by it (on a label the two are three or four code widths apart).
 * → { address, sig, track, postcode, routed } | null when no code of a label is there.
 *   address - { street, number, city } | null; sig - the fingerprint of the address code, '' without one;
 *   routed - a routing code was found.
 */
export function labelCodes(found, centre = null) {
  const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const nearest = (list, to) => (to ? [...list].sort((a, b) => far(a, to) - far(b, to)) : list)[0] || null;
  const addr = nearest(found.filter((c) => /^A\|/.test(c.text)), centre);
  const routes = found.map((c) => ({ ...c, route: parseRoutingCode(c.text) })).filter((c) => c.route);
  const placed = (c) => c && c.size > 0;
  // the routing code of another label in the same picture is not this label's
  const mine = addr ? routes.filter((c) => !placed(addr) || !placed(c) || far(c, addr) <= 7 * Math.max(addr.size, c.size)) : routes;
  const route = nearest(mine, addr && placed(addr) ? addr : centre);
  if (!addr && !route) return null;
  const firm = addr ? firmFromCode(addr.text) : '';
  return {
    ...(firm ? { firm } : {}),
    address: addr ? parseAddressCode(addr.text) : null,
    sig: addr ? fingerprint(addr.text.trimEnd()) : '',
    track: route ? route.route.track : '',
    postcode: route ? route.route.postcode : '',
    routed: !!route,
  };
}

/** Two readings of one label put together; when they are of different labels, the first one stands. */
export function mergeCodes(a, b) {
  if (!a || !b) return a || b || null;
  if (a.sig && b.sig && a.sig !== b.sig) return a;
  if (a.track && b.track && a.track !== b.track) return a;
  const firm = a.firm || b.firm || '';
  return { ...(firm ? { firm } : {}), address: a.address || b.address, sig: a.sig || b.sig, track: a.track || b.track, postcode: a.postcode || b.postcode, routed: a.routed || b.routed };
}

/**
 * The address the codes give, settled against the district's base the way resolveFields() settles Claude's
 * answer, with `read` (the fields, no name among them) added. Null when the codes do not settle it and the
 * photo has to be read as text:
 *   - there is no address code, or its line has no certain house number;
 *   - the street is only close to one of the district's and no postcode vouches for it. A code is exact
 *     text, not a reading: a name that differs by a letter is rather another street ("Polna" is not "Dolna").
 */
export function resolveCodes(codes, db) {
  const a = codes && codes.address;
  if (!a) return null;
  const read = { found: true, street: a.street, building: a.number, apartment: '', postcode: codes.postcode || '', city: a.city, parcel: codes.track || '' };
  const res = resolveFields(read, db);
  if (res.status === 'none' || res.status === 'number') return null;
  if (res.best && res.best.sim < 1 && !(codes.postcode && res.best.street.postcodes.has(codes.postcode))) return null;
  return { ...res, read };
}

// ---------- reading them off a picture ----------

let lib = null;

function loadLib() {
  if (!lib) {
    lib = import(LIB + '/es/reader/index.js')
      .then(async (m) => {
        // The library would fetch its engine from another host of the same CDN; this is the host the app keeps for use without signal.
        await m.prepareZXingModule({ overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? LIB + '/reader/' + path : prefix + path) }, fireImmediately: true });
        return m.readBarcodes;
      })
      .catch((e) => {
        lib = null;
        throw e;
      });
  }
  return lib;
}

/** Download and start the code reader ahead of time, so it also works later without signal. */
export function warmCodes() {
  return loadLib().then(() => true, () => false);
}

async function look(read, canvas, scale, binarizer) {
  let c = canvas;
  if (scale !== 1) {
    c = document.createElement('canvas');
    c.width = Math.round(canvas.width * scale);
    c.height = Math.round(canvas.height * scale);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(canvas, 0, 0, c.width, c.height);
  }
  const data = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);
  const res = await read(data, { formats: ['DataMatrix'], tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 6, textMode: 'Plain', binarizer });
  return res
    .filter((r) => r.isValid && r.text)
    .map((r) => {
      const p = r.position;
      const xs = [p.topLeft.x, p.topRight.x, p.bottomRight.x, p.bottomLeft.x];
      const ys = [p.topLeft.y, p.topRight.y, p.bottomRight.y, p.bottomLeft.y];
      const side = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      return { text: r.text, x: (xs[0] + xs[1] + xs[2] + xs[3]) / 4 / scale, y: (ys[0] + ys[1] + ys[2] + ys[3]) / 4 / scale, size: side / scale };
    });
}

// How a picture is looked at, the cheapest way first: [enlarged by, how grey is told into black and white].
// No single way reads every label: a tilted one wants the second, a small or far one the third.
const WAYS = [[1, 'LocalAverage'], [1, 'GlobalHistogram'], [1.5, 'GlobalHistogram'], [1.5, 'LocalAverage']];

/**
 * The codes of the label on a picture: see labelCodes(). The picture is looked at in up to four ways until
 * both codes are found; `quick` looks once (the live camera asks several times a second and takes turns
 * between all the ways with `turn`: a small code is caught by an enlarged look a moment later).
 * Throws when the reader itself could not be loaded: it is downloaded on its first use.
 */
export async function scanCodes(canvas, { quick = false, turn = 0 } = {}) {
  const read = await loadLib();
  const centre = { x: canvas.width / 2, y: canvas.height / 2 };
  const found = [];
  let best = null;
  for (const [scale, binarizer] of quick ? [WAYS[turn % WAYS.length]] : WAYS) {
    for (const c of await look(read, canvas, scale, binarizer)) if (!found.some((f) => f.text === c.text)) found.push(c);
    best = labelCodes(found, centre);
    if (best && best.sig && best.routed) break;
  }
  return best;
}
