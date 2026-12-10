// Builds data/district.json: every address (street + house number + coordinates) of the district.
//
//   node tools/build-data.mjs                 -> downloads addresses from OpenStreetMap (Overpass)
//   node tools/build-data.mjs raw-addr.json   -> uses an already downloaded Overpass response
//
// The district outline lives in tools/district.json. To switch to another district,
// replace the polygon there and run this script again.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BUFFER_M = 120; // addresses this close to the outline are kept too (marked as outside)

const district = JSON.parse(await readFile(path.join(here, 'district.json'), 'utf8'));
const poly = district.polygon;

const lat0 = poly.reduce((s, p) => s + p[0], 0) / poly.length;
const lon0 = poly.reduce((s, p) => s + p[1], 0) / poly.length;
const KX = 111320 * Math.cos((lat0 * Math.PI) / 180);
const KY = 110574;
const toXY = ([lat, lon]) => [(lon - lon0) * KX, (lat - lat0) * KY];
const polyXY = poly.map(toXY);

function inside(pt) {
  let c = false;
  for (let i = 0, j = polyXY.length - 1; i < polyXY.length; j = i++) {
    const [xi, yi] = polyXY[i], [xj, yj] = polyXY[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function distToOutline(pt) {
  let best = Infinity;
  for (let i = 0, j = polyXY.length - 1; i < polyXY.length; j = i++) {
    const [ax, ay] = polyXY[j], [bx, by] = polyXY[i];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((pt[0] - ax) * dx + (pt[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(pt[0] - ax - t * dx, pt[1] - ay - t * dy));
  }
  return best;
}

async function download() {
  const lats = poly.map((p) => p[0]), lons = poly.map((p) => p[1]);
  const pad = 0.003;
  const bbox = [Math.min(...lats) - pad, Math.min(...lons) - pad, Math.max(...lats) + pad, Math.max(...lons) + pad].join(',');
  const query = `[out:json][timeout:120];nwr["addr:housenumber"](${bbox});out center tags;`;
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  for (const ep of endpoints) {
    try {
      const r = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'district-data-builder/1.0' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(150000),
      });
      if (r.ok) return await r.json();
      console.error(ep, 'HTTP', r.status);
    } catch (e) {
      console.error(ep, String(e));
    }
  }
  throw new Error('Overpass is not reachable');
}

const raw = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : await download();

const normNum = (s) => s.toUpperCase().replace(/\s+/g, '');
const byKey = new Map();
let skippedNoStreet = 0;

for (const el of raw.elements) {
  const t = el.tags || {};
  const num = t['addr:housenumber'];
  const street = t['addr:street'] || t['addr:place'];
  if (!num) continue;
  if (!street) { skippedNoStreet++; continue; }
  const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
  if (lat == null) continue;
  const xy = toXY([lat, lon]);
  const isIn = inside(xy);
  if (!isIn && distToOutline(xy) > BUFFER_M) continue;
  // "12;14" style values describe several numbers at one point
  for (const one of num.split(/[;,]/).map((s) => normNum(s)).filter(Boolean)) {
    const key = street + '|' + one;
    if (!byKey.has(key)) byKey.set(key, { street, num: one, nodes: [], areas: [], postcodes: new Set() });
    const rec = byKey.get(key);
    (el.type === 'node' ? rec.nodes : rec.areas).push({ lat, lon, isIn });
    if (t['addr:postcode']) rec.postcodes.add(t['addr:postcode']);
  }
}

const streets = new Map();
let total = 0, totalIn = 0;
for (const rec of byKey.values()) {
  const src = rec.nodes.length ? rec.nodes : rec.areas;
  const lat = src.reduce((s, p) => s + p.lat, 0) / src.length;
  const lon = src.reduce((s, p) => s + p.lon, 0) / src.length;
  const isIn = src.some((p) => p.isIn) ? 1 : 0;
  if (!streets.has(rec.street)) streets.set(rec.street, { n: rec.street, p: new Set(), a: [] });
  const s = streets.get(rec.street);
  for (const pc of rec.postcodes) s.p.add(pc);
  s.a.push([rec.num, +lat.toFixed(6), +lon.toFixed(6), isIn]);
  total++; totalIn += isIn;
}

const numKey = (n) => [parseInt(n, 10) || 0, n];
const out = {
  name: district.name,
  city: district.city,
  generated: new Date().toISOString().slice(0, 10),
  source: '© OpenStreetMap contributors, ODbL',
  polygon: poly,
  streets: [...streets.values()]
    .map((s) => ({
      n: s.n,
      p: [...s.p].sort(),
      a: s.a.sort((x, y) => { const a = numKey(x[0]), b = numKey(y[0]); return a[0] - b[0] || (a[1] < b[1] ? -1 : 1); }),
    }))
    .sort((a, b) => a.n.localeCompare(b.n, 'pl')),
};

const file = path.join(here, '..', 'data', 'district.json');
await writeFile(file, JSON.stringify(out));
console.log(`streets: ${out.streets.length} | addresses: ${total} (inside outline: ${totalIn}) | no street tag: ${skippedNoStreet}`);
console.log('Next: node tools/build-map.mjs  (draws the map and moves every address onto its own house)');
for (const s of out.streets) {
  const ins = s.a.filter((a) => a[3]).length;
  console.log(`${s.n.padEnd(34)} ${String(s.a.length).padStart(4)} (${ins} in)  ${s.p.join(' ')}`);
}
