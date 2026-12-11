// What both builders need: the districts of tools/district.json, their geometry and the download from OpenStreetMap.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { polygonOf } from '../js/geo.js';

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

/**
 * The district a point belongs to: 1 for the first of tools/district.json, 2 for the second, 0 for none.
 * The very rule the app uses (js/geo.js): a house in a gap between two outlines goes to the nearer one.
 */
export function zoneAt(lat, lon) {
  return polygonOf([lat, lon], zones.map((z) => z.polygon)) + 1;
}

/**
 * Houses of one number on one street (28, 28A, 28B, 28C) stand together, on one side of the street: they are of
 * one district. One of them that an outline leaves in another district, close to a border and next to the rest,
 * goes with the rest. rows: a street's addresses, [number, lat, lon, 1 | 0, district]; changed in place.
 * → how many changed
 */
export const SAME_HOUSE_BORDER_M = 40; // the odd one out lies at most this far from a border
export const SAME_HOUSE_NEAR_M = 80; // and this close to a house of the rest
export function sameHouse(rows) {
  const zoneOf = (a) => a[4] || a[3] || 0;
  const apart = (a, b) => Math.hypot((a[2] - b[2]) * KX, (a[1] - b[1]) * KY);
  const groups = new Map();
  for (const a of rows) {
    const m = /^(\d+)/.exec(a[0]);
    if (!m) continue;
    if (!groups.has(m[1])) groups.set(m[1], []);
    groups.get(m[1]).push(a);
  }
  let changed = 0;
  for (const g of groups.values()) {
    if (g.length < 3) continue; // two houses of a number give no majority
    const count = new Map();
    for (const a of g) count.set(zoneOf(a), (count.get(zoneOf(a)) || 0) + 1);
    const [top, n] = [...count].sort((x, y) => y[1] - x[1])[0];
    if (!top || n * 2 <= g.length) continue;
    for (const a of g) {
      if (zoneOf(a) === top) continue;
      if (distToOutline(a[1], a[2]) > SAME_HOUSE_BORDER_M) continue;
      if (!g.some((b) => zoneOf(b) === top && apart(a, b) < SAME_HOUSE_NEAR_M)) continue;
      a.length = 4;
      if (top === 1) a[3] = 1;
      else { a[3] = 0; a[4] = top; }
      changed++;
    }
  }
  return changed;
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
