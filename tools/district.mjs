// What both builders need: the districts of tools/district.json, their geometry and the download from OpenStreetMap.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** tools/district.json: { name, city, zones: [{ id, route, polygon: [[lat, lon], ...] }] }. */
export const district = JSON.parse(await readFile(path.join(here, 'district.json'), 'utf8'));
export const zones = district.zones;
/** Every point of every outline: the builders take their bounding box from it. */
export const corners = zones.flatMap((z) => z.polygon);

const lat0 = corners.reduce((s, p) => s + p[0], 0) / corners.length;
const lon0 = corners.reduce((s, p) => s + p[1], 0) / corners.length;
const KX = 111320 * Math.cos((lat0 * Math.PI) / 180);
const KY = 110574;
const toXY = (lat, lon) => [(lon - lon0) * KX, (lat - lat0) * KY];
const rings = zones.map((z) => z.polygon.map(([lat, lon]) => toXY(lat, lon)));

function inRing(pt, ring) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** The district a point lies in: 1 for the first of tools/district.json, 2 for the second, 0 for none. */
export function zoneAt(lat, lon) {
  const pt = toXY(lat, lon);
  return rings.findIndex((r) => inRing(pt, r)) + 1;
}

/** Metres from a point to the nearest outline. */
export function distToOutline(lat, lon) {
  const pt = toXY(lat, lon);
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j], [bx, by] = ring[i];
      const dx = bx - ax, dy = by - ay;
      const t = Math.max(0, Math.min(1, ((pt[0] - ax) * dx + (pt[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(pt[0] - ax - t * dx, pt[1] - ay - t * dy));
    }
  }
  return best;
}

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

/** The answer of an Overpass server to a query, as text. The servers are often busy: each is asked in turn, three rounds. */
export async function overpass(query, timeoutMs = 220000) {
  for (let round = 1; round <= 3; round++) {
    for (const ep of ENDPOINTS) {
      try {
        const r = await fetch(ep, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'district-data-builder/1.0' },
          body: 'data=' + encodeURIComponent(query),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = r.ok ? await r.text() : '';
        // a busy server may answer 200 with a page of excuses instead of data
        if (text.trimStart().startsWith('{') && text.includes('"elements"')) return text;
        console.error(ep, 'HTTP', r.status, r.ok ? 'no data in the answer' : '');
      } catch (e) {
        console.error(ep, String(e));
      }
    }
    if (round < 3) await new Promise((done) => setTimeout(done, 15000 * round));
  }
  throw new Error('Overpass is not reachable');
}
