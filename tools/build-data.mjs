// Builds data/district.json: every address (street + house number + coordinates) of the districts.
//
//   node tools/build-data.mjs                 -> downloads addresses from OpenStreetMap (Overpass)
//   node tools/build-data.mjs raw-addr.json   -> uses an already downloaded Overpass response
//   node tools/build-data.mjs --save raw.json -> downloads and keeps the raw answer as well
//
// The outlines of the districts live in tools/district.json. To change a district,
// replace its polygon there and run this script again, then tools/build-map.mjs.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { district, zones, corners, zoneAt, distToOutline, overpass, sameHouse } from './district.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BUFFER_M = 120; // addresses this close to an outline are kept too (they belong to no district)

async function download() {
  const lats = corners.map((p) => p[0]), lons = corners.map((p) => p[1]);
  const pad = 0.003;
  const bbox = [Math.min(...lats) - pad, Math.min(...lons) - pad, Math.max(...lats) + pad, Math.max(...lons) + pad].join(',');
  return overpass(`[out:json][timeout:120];nwr["addr:housenumber"](${bbox});out center tags;`, 150000);
}

const args = process.argv.slice(2);
let text;
if (args[0] === '--save') {
  text = await download();
  await writeFile(args[1], text);
} else text = args[0] ? await readFile(args[0], 'utf8') : await download();
const raw = JSON.parse(text);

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
  const zone = zoneAt(lat, lon);
  if (!zone && distToOutline(lat, lon) > BUFFER_M) continue;
  // "12;14" style values describe several numbers at one point
  for (const one of num.split(/[;,]/).map((s) => normNum(s)).filter(Boolean)) {
    const key = street + '|' + one;
    if (!byKey.has(key)) byKey.set(key, { street, num: one, nodes: [], areas: [], postcodes: new Set() });
    const rec = byKey.get(key);
    (el.type === 'node' ? rec.nodes : rec.areas).push({ lat, lon, zone });
    if (t['addr:postcode']) rec.postcodes.add(t['addr:postcode']);
  }
}

/**
 * An address is written as [number, lat, lon, 1 or 0, district]. The fourth value says whether the house is of
 * the first district: builds of the app made before there were two districts read only that. The fifth is the
 * number of the district in tools/district.json, counted from 1, and is left out when the fourth says it all.
 */
const row = (num, lat, lon, zone) => (zone > 1 ? [num, lat, lon, 0, zone] : [num, lat, lon, zone]);

const streets = new Map();
const count = zones.map(() => 0);
let total = 0;
for (const rec of byKey.values()) {
  const src = rec.nodes.length ? rec.nodes : rec.areas;
  const lat = src.reduce((s, p) => s + p.lat, 0) / src.length;
  const lon = src.reduce((s, p) => s + p.lon, 0) / src.length;
  const zone = (src.find((p) => p.zone) || { zone: 0 }).zone;
  if (!streets.has(rec.street)) streets.set(rec.street, { n: rec.street, p: new Set(), a: [] });
  const s = streets.get(rec.street);
  for (const pc of rec.postcodes) s.p.add(pc);
  s.a.push(row(rec.num, +lat.toFixed(6), +lon.toFixed(6), zone));
  total++;
  if (zone) count[zone - 1]++;
}

for (const s of streets.values()) sameHouse(s.a);
count.fill(0);
for (const s of streets.values()) for (const a of s.a) if (a[4] || a[3]) count[(a[4] || a[3]) - 1]++;

const numKey = (n) => [parseInt(n, 10) || 0, n];
const out = {
  name: district.name,
  city: district.city,
  rev: district.rev || 1, // the revision of the outlines: the app asks again for files older than the one it was made for
  generated: new Date().toISOString().slice(0, 10),
  source: '© OpenStreetMap contributors, ODbL',
  zones: zones.map((z) => ({ id: z.id, route: z.route, mark: z.mark || '', name: z.name || '', polygon: z.polygon })),
  ...(district.depot ? { depot: district.depot } : {}),
  polygon: zones[0].polygon, // for the builds of the app that knew one district only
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
console.log(`streets: ${out.streets.length} | addresses: ${total} (${zones.map((z, i) => `${z.id}: ${count[i]}`).join(', ')}, near an outline: ${total - count.reduce((a, b) => a + b, 0)}) | no street tag: ${skippedNoStreet}`);
console.log('Next: node tools/build-map.mjs  (draws the map and moves every address onto its own house)');
for (const s of out.streets) {
  const per = zones.map((z, i) => s.a.filter((a) => (a[4] || a[3]) === i + 1).length);
  console.log(`${s.n.padEnd(34)} ${String(s.a.length).padStart(4)} (${per.join(' + ')} in)  ${s.p.join(' ')}`);
}
