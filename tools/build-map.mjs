// Builds data/map.json: the drawing of the district that the app shows instead of ready-made map tiles.
// Buildings, streets, yard roads, paths, greenery, water, entrances with their flats, house numbers.
//
//   node tools/build-map.mjs                      -> downloads from OpenStreetMap (Overpass)
//   node tools/build-map.mjs raw-map.json         -> uses an already downloaded Overpass answer
//   node tools/build-map.mjs --save raw-map.json  -> downloads and keeps the raw answer as well
//
// The outlines of the districts live in tools/district.json, the same file build-data.mjs reads.
// The drawing covers all of them together.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { district, corners as poly, zoneAt, overpass, sameHouse } from './district.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const PAD_M = 250; // how far beyond the outlines the drawing goes
const Q = 2e-6; // one unit of the stored coordinates, in degrees (about 0.2 m)

const lats = poly.map((p) => p[0]), lons = poly.map((p) => p[1]);
const latMid = (Math.min(...lats) + Math.max(...lats)) / 2;
const KX = 111320 * Math.cos((latMid * Math.PI) / 180);
const KY = 110574;
const LAT0 = Math.min(...lats) - PAD_M / KY;
const LON0 = Math.min(...lons) - PAD_M / KX;
const LAT1 = Math.max(...lats) + PAD_M / KY;
const LON1 = Math.max(...lons) + PAD_M / KX;
const W = (LON1 - LON0) * KX, H = (LAT1 - LAT0) * KY; // the drawing in metres, x to the east, y to the north
const BOX = [-30, -30, W + 30, H + 30];

/** Metres from the south-west corner of the drawing. */
const toM = (p) => [(p.lon - LON0) * KX, (p.lat - LAT0) * KY];
const toLatLon = ([x, y]) => [LAT0 + y / KY, LON0 + x / KX];

async function download() {
  const bbox = [LAT0, LON0, LAT1, LON1].map((v) => v.toFixed(6)).join(',');
  const query = `[out:json][timeout:180];
(
  way["building"](${bbox});
  relation["building"](${bbox});
  way["highway"](${bbox});
  way["railway"~"^(rail|tram|light_rail)$"](${bbox});
  way["leisure"~"^(park|garden|pitch|playground|dog_park)$"](${bbox});
  relation["leisure"~"^(park|garden)$"](${bbox});
  way["landuse"~"^(grass|forest|meadow|cemetery|allotments|recreation_ground|village_green|flowerbed)$"](${bbox});
  relation["landuse"~"^(grass|forest|meadow|cemetery|allotments)$"](${bbox});
  way["natural"~"^(water|wood|scrub|grassland)$"](${bbox});
  relation["natural"~"^(water|wood)$"](${bbox});
  way["waterway"](${bbox});
  way["amenity"="parking"](${bbox});
  node["entrance"](${bbox});
  node["barrier"~"^(gate|lift_gate|swing_gate|sliding_gate|bollard|block|chain)$"](${bbox});
  nwr["addr:housenumber"](${bbox});
  relation["type"="restriction"](${bbox});
);
out body geom;`;
  return overpass(query, 220000);
}

const args = process.argv.slice(2);
let text;
if (args[0] === '--save') {
  text = await download();
  await writeFile(args[1], text);
} else text = args[0] ? await readFile(args[0], 'utf8') : await download();
const raw = JSON.parse(text);

// ---------- geometry ----------

const area = (ring) => {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  return s / 2; // positive when the ring runs counter-clockwise
};
const inRing = (pt, ring) => {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
const inShape = (pt, rings) => inRing(pt, rings[0]) && !rings.slice(1).some((h) => inRing(pt, h));
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
};
const edgeDist = (pt, rings) => {
  let best = Infinity;
  for (const ring of rings) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) best = Math.min(best, segDist(pt, ring[j], ring[i]));
  return best;
};
const boxOf = (pts) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
};
const touches = (b, c) => b[0] <= c[2] && b[2] >= c[0] && b[1] <= c[3] && b[3] >= c[1];
const within = (b, c) => b[0] >= c[0] && b[2] <= c[2] && b[1] >= c[1] && b[3] <= c[3];

/** Douglas-Peucker: drop the points that move the line by less than `tol` metres. */
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let far = -1, fd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = segDist(pts[i], pts[a], pts[b]);
      if (d > fd) { fd = d; far = i; }
    }
    if (far !== -1) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}
/** The same for a closed ring (given without its closing point). */
function simplifyRing(ring, tol) {
  if (ring.length < 5) return ring;
  // cut the ring at the point farthest from its first one, so that neither half is degenerate
  let far = 1, fd = 0;
  for (let i = 1; i < ring.length; i++) {
    const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
    if (d > fd) { fd = d; far = i; }
  }
  const a = simplify(ring.slice(0, far + 1), tol);
  const b = simplify([...ring.slice(far), ring[0]], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

/** A ring cut by the edges of the drawing (Sutherland-Hodgman). */
function clipRing(ring, box) {
  const cuts = [
    [(p) => p[0] >= box[0], (a, b) => [box[0], a[1] + ((b[1] - a[1]) * (box[0] - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= box[2], (a, b) => [box[2], a[1] + ((b[1] - a[1]) * (box[2] - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= box[1], (a, b) => [a[0] + ((b[0] - a[0]) * (box[1] - a[1])) / (b[1] - a[1]), box[1]]],
    [(p) => p[1] <= box[3], (a, b) => [a[0] + ((b[0] - a[0]) * (box[3] - a[1])) / (b[1] - a[1]), box[3]]],
  ];
  let out = ring;
  for (const [inside, cut] of cuts) {
    const src = out;
    out = [];
    for (let i = 0; i < src.length; i++) {
      const a = src[i], b = src[(i + 1) % src.length];
      const ia = inside(a), ib = inside(b);
      if (ia) out.push(a);
      if (ia !== ib) out.push(cut(a, b));
    }
    if (out.length < 3) return [];
  }
  return out;
}

/** The pieces of a line that lie inside the drawing (Liang-Barsky, segment by segment). */
function clipLine(pts, box) {
  const pieces = [];
  let cur = null;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    let t0 = 0, t1 = 1, out = false;
    for (const [p, q] of [[-dx, a[0] - box[0]], [dx, box[2] - a[0]], [-dy, a[1] - box[1]], [dy, box[3] - a[1]]]) {
      if (p === 0) { if (q < 0) out = true; continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) out = true; else if (r > t0) t0 = r; }
      else if (r < t0) out = true;
      else if (r < t1) t1 = r;
    }
    if (out || t0 > t1) { cur = null; continue; }
    const pa = t0 > 0 ? [a[0] + dx * t0, a[1] + dy * t0] : a;
    const pb = t1 < 1 ? [a[0] + dx * t1, a[1] + dy * t1] : b;
    if (cur && t0 === 0) cur.push(pb);
    else { cur = [pa, pb]; pieces.push(cur); }
    if (t1 < 1) cur = null;
  }
  return pieces;
}

/** The point inside a shape that lies farthest from its walls: where a label sits best. */
function pole(rings) {
  const [x0, y0, x1, y1] = boxOf(rings[0]);
  let best = null, bd = -1;
  const scan = (ax, ay, bx, by, n) => {
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= n; j++) {
        const pt = [ax + ((bx - ax) * i) / n, ay + ((by - ay) * j) / n];
        if (!inShape(pt, rings)) continue;
        const d = edgeDist(pt, rings);
        if (d > bd) { bd = d; best = pt; }
      }
    }
  };
  scan(x0, y0, x1, y1, 16);
  if (!best) return [(x0 + x1) / 2, (y0 + y1) / 2];
  const sx = (x1 - x0) / 16, sy = (y1 - y0) / 16;
  scan(best[0] - sx, best[1] - sy, best[0] + sx, best[1] + sy, 8);
  return best;
}

/** Pieces of a multipolygon's outline joined into closed rings. */
function stitch(parts) {
  const same = (a, b) => Math.abs(a[0] - b[0]) < 0.02 && Math.abs(a[1] - b[1]) < 0.02;
  const open = parts.map((p) => p.slice());
  const rings = [];
  while (open.length) {
    let cur = open.pop();
    let grew = true;
    while (grew && !same(cur[0], cur[cur.length - 1])) {
      grew = false;
      for (let i = 0; i < open.length; i++) {
        const o = open[i], end = cur[cur.length - 1];
        if (same(end, o[0])) cur = cur.concat(o.slice(1));
        else if (same(end, o[o.length - 1])) cur = cur.concat(o.slice(0, -1).reverse());
        else if (same(cur[0], o[o.length - 1])) cur = o.concat(cur.slice(1));
        else if (same(cur[0], o[0])) cur = o.slice().reverse().concat(cur.slice(1));
        else continue;
        open.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (same(cur[0], cur[cur.length - 1])) cur = cur.slice(0, -1);
    if (cur.length >= 3) rings.push(cur);
  }
  return rings;
}

/** Shapes of an element: [[outer, hole, ...], ...] in metres, without closing points. */
function shapesOf(el) {
  if (el.type === 'way') {
    if (!el.geometry || el.geometry.length < 4) return [];
    const ring = el.geometry.map(toM);
    const first = ring[0], last = ring[ring.length - 1];
    if (Math.abs(first[0] - last[0]) > 0.02 || Math.abs(first[1] - last[1]) > 0.02) return [];
    return [[ring.slice(0, -1)]];
  }
  if (el.type !== 'relation') return [];
  const outer = [], inner = [];
  for (const m of el.members || []) if (m.type === 'way' && m.geometry) (m.role === 'inner' ? inner : outer).push(m.geometry.map(toM));
  const outers = stitch(outer), inners = stitch(inner);
  return outers.map((o) => [o, ...inners.filter((h) => inRing(h[0], o))]);
}

/** Clip, tidy and orient a shape; null when nothing worth drawing is left. */
function tidy(rings, tol, minArea) {
  let [outer, ...holes] = rings;
  if (!within(boxOf(outer), BOX)) {
    outer = clipRing(outer, BOX);
    holes = holes.map((h) => clipRing(h, BOX));
  }
  outer = simplifyRing(outer, tol);
  if (outer.length < 3 || Math.abs(area(outer)) < minArea) return null;
  if (area(outer) < 0) outer.reverse();
  const out = [outer];
  for (let h of holes) {
    h = simplifyRing(h, tol);
    if (h.length < 3 || Math.abs(area(h)) < 4) continue;
    if (area(h) > 0) h.reverse();
    out.push(h);
  }
  return out;
}

// ---------- what is what ----------

const ROAD = {
  motorway: 0, motorway_link: 0, trunk: 0, trunk_link: 0, primary: 0, primary_link: 0,
  secondary: 1, secondary_link: 1,
  tertiary: 2, tertiary_link: 2,
  residential: 3, unclassified: 3, living_street: 3,
  service: 4, track: 4,
  pedestrian: 6,
  footway: 7, path: 7, bridleway: 7,
  steps: 8,
};
const MINOR_SERVICE = new Set(['driveway', 'parking_aisle', 'drive-through', 'emergency_access']);
const SIDEWALK = new Set(['sidewalk', 'crossing', 'traffic_island', 'link']);
const MINOR_BUILDING = new Set(['garage', 'garages', 'outbuilding', 'shed', 'roof', 'container', 'kiosk', 'allotment_house', 'farm_auxiliary', 'hut', 'service', 'shelter', 'tent', 'guardhouse', 'toilets', 'carport', 'ruins', 'construction', 'gatehouse']);
const GREEN = {
  grass: 0, meadow: 0, village_green: 0, flowerbed: 0, recreation_ground: 0, garden: 0, grassland: 0, scrub: 0, dog_park: 0, allotments: 0, cemetery: 0,
  park: 1, wood: 1, forest: 1,
  pitch: 2, playground: 2,
};
const no = (v) => v === 'private' || v === 'no';

const names = [];
const nameIds = new Map();
const nameId = (name) => {
  if (!name) return -1;
  if (!nameIds.has(name)) {
    nameIds.set(name, names.length);
    names.push(name);
  }
  return nameIds.get(name);
};

const els = raw.elements;
const dropped = { sidewalks: 0, underground: 0 };

// ---------- buildings ----------

const buildings = []; // { id, kind, rings, box, nodes, tags }
for (const el of els) {
  const t = el.tags || {};
  if (!t.building || t.building === 'no') continue;
  if (t.location === 'underground' || (t.layer && Number(t.layer) < 0)) { dropped.underground++; continue; }
  for (const shape of shapesOf(el)) {
    if (!touches(boxOf(shape[0]), BOX)) continue;
    const rings = tidy(shape, 0.25, 6);
    if (!rings) continue;
    buildings.push({ id: el.type + el.id, kind: MINOR_BUILDING.has(t.building) ? 1 : 0, rings, box: boxOf(rings[0]), nodes: el.type === 'way' ? el.nodes : [], tags: t });
  }
}
const buildingAt = (pt) => {
  let best = null;
  for (const b of buildings) {
    if (pt[0] < b.box[0] || pt[0] > b.box[2] || pt[1] < b.box[1] || pt[1] > b.box[3]) continue;
    if (inShape(pt, b.rings) && (!best || b.kind < best.kind)) best = b;
  }
  return best;
};
const ownerOfNode = new Map();
for (const b of buildings) for (const id of b.nodes) if (!ownerOfNode.has(id)) ownerOfNode.set(id, b);

// ---------- house numbers ----------

const normNum = (s) => s.toUpperCase().replace(/\s+/g, '');
const spots = new Map(); // "street|number" -> { key, street, num, nodes, areas, homes, at, marks, main }
for (const el of els) {
  const t = el.tags || {};
  const numText = t['addr:housenumber'];
  const street = t['addr:street'] || t['addr:place'];
  if (!numText || !street) continue;
  let pt = null, own = null;
  if (el.type === 'node') pt = toM(el);
  else {
    own = buildings.find((b) => b.id === el.type + el.id) || null;
    const shapes = shapesOf(el);
    if (own) pt = pole(own.rings);
    else if (shapes.length) pt = pole(shapes[0]);
    else if (el.bounds) pt = toM({ lat: (el.bounds.minlat + el.bounds.maxlat) / 2, lon: (el.bounds.minlon + el.bounds.maxlon) / 2 });
  }
  if (!pt || pt[0] < BOX[0] || pt[0] > BOX[2] || pt[1] < BOX[1] || pt[1] > BOX[3]) continue;
  for (const num of numText.split(/[;,]/).map(normNum).filter(Boolean)) {
    const key = street + '|' + num;
    if (!spots.has(key)) spots.set(key, { key, street, num, nodes: [], areas: [], homes: [], at: null, marks: [], main: null });
    const s = spots.get(key);
    if (el.type === 'node') s.nodes.push(pt);
    else {
      s.areas.push(pt);
      if (own && !s.homes.includes(own)) s.homes.push(own);
    }
  }
}
const mean = (pts) => [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const tenants = new Map(); // building -> the addresses that lie in it
for (const s of spots.values()) {
  s.at = mean(s.nodes.length ? s.nodes : s.areas);
  // the house is the building that carries the address itself; a shop or a door inside it only points at it
  if (!s.homes.length) {
    const b = buildingAt(s.at);
    if (b) s.homes.push(b);
  }
  for (const b of s.homes) {
    if (!tenants.has(b)) tenants.set(b, []);
    tenants.get(b).push(s);
  }
}
// A house that stands alone in its building gets its number in the middle of the building. Where one
// building carries several numbers, each stays at its own door. An address that several buildings carry
// is written on each of them, and once more where a far-off door or shop claims it too.
const FAR_M = 150;
const nums = [];
const seenSpot = new Set();
for (const s of spots.values()) {
  if (seenSpot.has(s.key)) continue;
  const mates = s.homes.length ? tenants.get(s.homes[0]) : [s];
  const sameSpot = mates.filter((m) => gap(m.at, s.at) < 1.5);
  for (const m of sameSpot) seenSpot.add(m.key);
  const text = sameSpot.map((m) => m.num).sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || (a < b ? -1 : 1)).join(',');
  const write = (at) => {
    for (const m of sameSpot) m.marks.push(at);
    nums.push({ at, text, name: nameId(s.street) });
  };
  if (!s.homes.length) write(s.at);
  for (const b of s.homes) {
    const alone = tenants.get(b).every((m) => sameSpot.includes(m));
    if (alone) write(pole(b.rings));
    else if (s.homes.length === 1) write(s.at);
    else {
      const inside = s.nodes.filter((p) => inShape(p, b.rings));
      write(inside.length ? mean(inside) : pole(b.rings));
    }
  }
  for (const p of s.nodes) if (s.marks.every((m) => gap(m, p) > FAR_M)) write(p);
}
// Where a parcel for the address is put: on the building its doors and shops are in, else on the biggest one.
const spread = (b) => (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]);
for (const s of spots.values()) {
  if (!s.marks.length) continue;
  const aim = s.nodes.length ? s.at : s.homes.length > 1 ? pole(s.homes.reduce((a, b) => (spread(a) >= spread(b) ? a : b)).rings) : s.marks[0];
  s.main = s.marks.reduce((a, b) => (gap(a, aim) <= gap(b, aim) ? a : b));
}

// ---------- entrances ----------

const doors = [];
const flats = {};
for (const el of els) {
  const t = el.tags || {};
  if (el.type !== 'node' || !t.entrance || ['garage', 'emergency', 'exit'].includes(t.entrance)) continue;
  const pt = toM(el);
  if (pt[0] < BOX[0] || pt[0] > BOX[2] || pt[1] < BOX[1] || pt[1] > BOX[3]) continue;
  const own = ownerOfNode.get(el.id) || null;
  const ref = (t.ref || '').trim();
  const range = (t['addr:flats'] || '').replace(/\s+/g, '').replace(/=/g, '-');
  let dir = -1;
  if (own) {
    const c = pole(own.rings);
    dir = Math.round((Math.atan2(c[1] - pt[1], c[0] - pt[0]) / (Math.PI * 2)) * 16 + 16) % 16; // sixteenths of a turn, towards the inside
  }
  const label = range ? (ref && ref.length <= 4 ? ref + ': ' : '') + range.replace(/-/g, '–').replace(/;/g, ', ') : ref.length <= 18 ? ref : '';
  doors.push({ at: pt, dir, text: label });
  if (!range) continue;
  let spot = null;
  if (t['addr:housenumber'] && (t['addr:street'] || t['addr:place'])) spot = spots.get((t['addr:street'] || t['addr:place']) + '|' + normNum(t['addr:housenumber'])) || null;
  if (!spot && own && tenants.has(own)) spot = tenants.get(own).reduce((a, b) => (Math.hypot(a.at[0] - pt[0], a.at[1] - pt[1]) <= Math.hypot(b.at[0] - pt[0], b.at[1] - pt[1]) ? a : b));
  if (!spot) continue;
  const [lat, lon] = toLatLon(pt);
  (flats[spot.key] = flats[spot.key] || []).push([ref, range, +lat.toFixed(6), +lon.toFixed(6)]);
}
for (const list of Object.values(flats)) list.sort((a, b) => parseInt(a[1], 10) - parseInt(b[1], 10));

// How many storeys a house has (building:levels of the buildings it stands in), to guess the floor of a flat.
const levels = {};
for (const s of spots.values()) {
  let most = 0;
  for (const b of s.homes) {
    const n = parseInt(String((b.tags || {})['building:levels'] || ''), 10);
    if (n > most && n < 60) most = n;
  }
  if (most > 1) levels[s.key] = most;
}

// ---------- roads ----------

const roadWays = [];
const plaza = [];
for (const el of els) {
  const t = el.tags || {};
  if (el.type !== 'way' || !t.highway || !el.geometry) continue;
  let cls = ROAD[t.highway];
  if (cls === undefined) continue;
  if (t.area === 'yes') {
    for (const shape of shapesOf(el)) {
      const rings = tidy(shape, 0.4, 20);
      if (rings) plaza.push(rings);
    }
    continue;
  }
  if (cls === 7 && SIDEWALK.has(t.footway)) { dropped.sidewalks++; continue; }
  if (cls === 4 && MINOR_SERVICE.has(t.service)) cls = 5;
  if (t.tunnel && t.tunnel !== 'building_passage' && t.tunnel !== 'no') continue; // underground: not on the picture
  let pts = el.geometry.map(toM);
  let nodes = el.nodes.slice();
  let oneway = t.oneway === 'yes' || t.oneway === '1' || t.oneway === 'true' || t.junction === 'roundabout';
  if (t.oneway === '-1') {
    oneway = true;
    pts.reverse();
    nodes.reverse();
  }
  if (cls >= 6) oneway = false;
  const closed = cls <= 5 && (no(t.access) || no(t.motor_vehicle) || no(t.vehicle));
  const flags = (oneway ? 1 : 0) | (closed ? 2 : 0) | (t.tunnel === 'building_passage' || t.covered === 'yes' ? 4 : 0);
  roadWays.push({ cls, flags, name: cls <= 6 ? nameId(t.name) : -1, pts, nodes });
}

// Pieces of one street are joined end to end: its name then runs along a long line, not a stub.
function chain(ways) {
  const list = ways.map((w) => ({ ...w }));
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < list.length; i++) {
      for (let j = 0; j < list.length; j++) {
        if (i === j) continue;
        const a = list[i], b = list[j];
        const aEnd = a.nodes[a.nodes.length - 1], aStart = a.nodes[0];
        const oneway = a.flags & 1;
        let pts = null, nodes = null;
        if (aStart === aEnd || b.nodes[0] === b.nodes[b.nodes.length - 1]) continue; // a ring: leave it alone
        if (aEnd === b.nodes[0]) { pts = a.pts.concat(b.pts.slice(1)); nodes = a.nodes.concat(b.nodes.slice(1)); }
        else if (!oneway && aEnd === b.nodes[b.nodes.length - 1]) { pts = a.pts.concat(b.pts.slice(0, -1).reverse()); nodes = a.nodes.concat(b.nodes.slice(0, -1).reverse()); }
        else if (!oneway && aStart === b.nodes[0]) { pts = b.pts.slice().reverse().concat(a.pts.slice(1)); nodes = b.nodes.slice().reverse().concat(a.nodes.slice(1)); }
        else continue;
        list[i] = { ...a, pts, nodes };
        list.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }
  return list;
}
const groups = new Map();
for (const w of roadWays) {
  const k = w.name === -1 ? 'solo' + groups.size : w.name + '/' + w.cls + '/' + w.flags;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(w);
}
const roads = [];
for (const [k, ways] of groups) {
  for (const w of k.startsWith('solo') ? ways : chain(ways)) {
    for (const piece of clipLine(w.pts, BOX)) {
      const pts = simplify(piece, w.cls >= 7 ? 0.7 : 0.4);
      if (pts.length >= 2) roads.push({ cls: w.cls, flags: w.flags, name: w.name, pts });
    }
  }
}
roads.sort((a, b) => b.cls - a.cls);

// gates and barriers across the ways a van can use
const vehicleNodes = new Map(); // node -> { way, index }
for (const w of roadWays) if (w.cls <= 5) w.nodes.forEach((id, i) => { if (!vehicleNodes.has(id)) vehicleNodes.set(id, { w, i }); });
const gates = [];
for (const el of els) {
  const t = el.tags || {};
  if (el.type !== 'node' || !t.barrier || !/gate/.test(t.barrier)) continue;
  const on = vehicleNodes.get(el.id);
  if (!on) continue;
  const pt = toM(el);
  if (pt[0] < 0 || pt[0] > W || pt[1] < 0 || pt[1] > H) continue;
  const a = on.w.pts[Math.max(0, on.i - 1)], b = on.w.pts[Math.min(on.w.pts.length - 1, on.i + 1)];
  const dir = Math.round((Math.atan2(b[1] - a[1], b[0] - a[0]) / Math.PI) * 8 + 16) % 8; // eighths of a half-turn: the way's direction
  gates.push({ at: pt, kind: t.barrier === 'gate' ? 0 : 1, dir });
}

// ---------- the rest of the picture ----------

const green = [], water = [], waterLines = [], lots = [], rails = [];
for (const el of els) {
  const t = el.tags || {};
  if (t.building || t.highway) continue;
  const g = GREEN[t.leisure] ?? GREEN[t.landuse] ?? GREEN[t.natural];
  if (g !== undefined) {
    for (const shape of shapesOf(el)) {
      if (!touches(boxOf(shape[0]), BOX)) continue;
      const rings = tidy(shape, 0.9, 40);
      if (rings) green.push({ kind: g, rings, size: Math.abs(area(rings[0])) });
    }
  } else if (t.natural === 'water') {
    for (const shape of shapesOf(el)) {
      if (!touches(boxOf(shape[0]), BOX)) continue;
      const rings = tidy(shape, 0.7, 12);
      if (rings) water.push(rings);
    }
  } else if (t.amenity === 'parking' && !['underground', 'multi-storey', 'rooftop'].includes(t.parking)) {
    for (const shape of shapesOf(el)) {
      if (!touches(boxOf(shape[0]), BOX)) continue;
      const rings = tidy(shape, 0.5, 40);
      if (rings) lots.push(rings);
    }
  } else if (el.type === 'way' && el.geometry && t.waterway && !t.tunnel) {
    for (const piece of clipLine(el.geometry.map(toM), BOX)) waterLines.push(simplify(piece, 0.8));
  } else if (el.type === 'way' && el.geometry && t.railway && !t.tunnel) {
    for (const piece of clipLine(el.geometry.map(toM), BOX)) rails.push(simplify(piece, 0.5));
  }
}
green.sort((a, b) => a.kind - b.kind || b.size - a.size); // big lawns first, so that a playground on a lawn stays visible

// ---------- the road graph: data/roads.json ----------
// The app works out the order of the stops on the phone itself, along these roads: nothing about the stops has
// to go to a routing server. Every way a van may use (tunnels too: they are not drawn, but they are driven),
// cut where ways meet, with one-way streets, ways closed to traffic, gates and the turn restrictions of junctions.
const RW = []; // { id, cls, oneway, closed, name, nodes, geo }
const roadNames = [], roadNameIds = new Map();
const roadName = (s) => {
  if (!s) return -1;
  if (!roadNameIds.has(s)) { roadNameIds.set(s, roadNames.length); roadNames.push(s); }
  return roadNameIds.get(s);
};
for (const el of els) {
  const t = el.tags || {};
  if (el.type !== 'way' || !t.highway || !el.geometry || t.area === 'yes') continue;
  let cls = ROAD[t.highway];
  if (cls === undefined || cls > 4) continue;
  if (cls === 4 && MINOR_SERVICE.has(t.service)) cls = 5;
  if (/^(construction|proposed|abandoned)$/.test(t.highway)) continue;
  let nodes = el.nodes.slice(), geo = el.geometry.map((g) => [g.lat, g.lon]);
  let oneway = t.oneway === 'yes' || t.oneway === '1' || t.oneway === 'true' || t.junction === 'roundabout' || t.junction === 'circular' || t.highway === 'motorway';
  if (t.oneway === 'no') oneway = false;
  if (t.oneway === '-1') { oneway = true; nodes.reverse(); geo.reverse(); }
  const closed = no(t.access) || no(t.motor_vehicle) || no(t.vehicle) || no(t.motorcar);
  RW.push({ id: el.id, cls, oneway, closed, name: roadName(t.name), nodes, geo });
}
// the nodes where the graph branches: ends of ways, nodes shared by ways, gates, the middle node of a restriction
const uses = new Map();
for (const w of RW) w.nodes.forEach((n, i) => uses.set(n, (uses.get(n) || 0) + (i === 0 || i === w.nodes.length - 1 ? 2 : 1)));
const gateIds = new Map(); // node -> 0 a gate or a barrier arm (it holds the van up), 1 posts or blocks (no van passes)
for (const el of els) {
  const b = (el.tags && el.tags.barrier) || '';
  if (el.type !== 'node' || !uses.has(el.id) || !/gate|bollard|block|chain/.test(b)) continue;
  if (/yes|permissive|designated|destination/.test(el.tags.motor_vehicle || el.tags.access || '')) continue;
  gateIds.set(el.id, /gate|chain/.test(b) ? 0 : 1);
}
const viaIds = new Set();
const rawTurns = [];
for (const el of els) {
  const t = el.tags || {};
  if (el.type !== 'relation' || t.type !== 'restriction' || !el.members) continue;
  const kind = t.restriction || t['restriction:motorcar'] || '';
  if (t.except && /motorcar|delivery/.test(t.except)) continue;
  const m = (role, type) => el.members.filter((x) => x.role === role && x.type === type);
  const from = m('from', 'way'), via = m('via', 'node'), to = m('to', 'way');
  if (from.length !== 1 || via.length !== 1 || to.length !== 1 || !/^(no_|only_)/.test(kind)) continue;
  viaIds.add(via[0].ref);
  rawTurns.push({ from: from[0].ref, via: via[0].ref, to: to[0].ref, only: kind.startsWith('only_') });
}
const isGraphNode = (n) => uses.get(n) > 1 || gateIds.has(n) || viaIds.has(n);
const gIndex = new Map(), gPts = [];
const gNode = (id, ll) => {
  if (!gIndex.has(id)) { gIndex.set(id, gPts.length); gPts.push(ll); }
  return gIndex.get(id);
};
const gEdges = []; // { a, b, cls, flags, name, pts: [[lat, lon]...] from a to b, way }
for (const w of RW) {
  let start = 0;
  for (let i = 1; i < w.nodes.length; i++) {
    if (i < w.nodes.length - 1 && !isGraphNode(w.nodes[i])) continue;
    const a = gNode(w.nodes[start], w.geo[start]), b = gNode(w.nodes[i], w.geo[i]);
    if (a !== b || i - start > 1) gEdges.push({ a, b, cls: w.cls, flags: (w.oneway ? 1 : 0) | (w.closed ? 2 : 0), name: w.name, pts: w.geo.slice(start, i + 1), way: w.id, na: w.nodes[start], nb: w.nodes[i] });
    start = i;
  }
}
const edgeAt = (way, node) => gEdges.findIndex((e) => e.way === way && (e.na === node || e.nb === node));
const gTurns = [];
for (const r of rawTurns) {
  const f = edgeAt(r.from, r.via), t = edgeAt(r.to, r.via);
  if (f !== -1 && t !== -1) gTurns.push([f, gIndex.get(r.via), t, r.only ? 1 : 0]);
}
{
  const ux = (lon) => Math.round((lon - LON0) / Q), uy = (lat) => Math.round((lat - LAT0) / Q);
  const flat = [];
  let px = 0, py = 0;
  for (const [lat, lon] of gPts) { const X = ux(lon), Y = uy(lat); flat.push(X - px, Y - py); px = X; py = Y; }
  const graph = {
    v: 1,
    rev: district.rev || 1,
    generated: new Date().toISOString().slice(0, 10),
    source: '© OpenStreetMap contributors, ODbL',
    o: [+LAT0.toFixed(7), +LON0.toFixed(7)],
    q: Q,
    names: roadNames,
    nodes: flat, // x, y of every node in units of q from o, each one from the one before it
    gates: [...gateIds].filter(([id]) => gIndex.has(id)).map(([id, kind]) => [gIndex.get(id), kind]), // [node, 0 gate | 1 posts]
    // [from node, to node, class, flags (1 one-way from → to, 2 closed to traffic), name, the bends between, each from the one before]
    edges: gEdges.map((e) => {
      const mid = [];
      let x = ux(gPts[e.a][1]), y = uy(gPts[e.a][0]);
      for (const [lat, lon] of e.pts.slice(1, -1)) { const X = ux(lon), Y = uy(lat); if (X !== x || Y !== y) mid.push(X - x, Y - y); x = X; y = Y; }
      return [e.a, e.b, e.cls, e.flags, e.name, mid];
    }),
    turns: gTurns, // [from edge, through node, to edge, 1: the only way allowed | 0: forbidden]
  };
  const gj = JSON.stringify(graph);
  await writeFile(path.join(here, '..', 'data', 'roads.json'), gj);
  console.log(`Written data/roads.json: ${(gj.length / 1024).toFixed(0)} KB, ${gPts.length} nodes, ${gEdges.length} edges (one-way ${gEdges.filter((e) => e.flags & 1).length}, closed ${gEdges.filter((e) => e.flags & 2).length}), gates ${graph.gates.filter((g) => !g[1]).length}, posts ${graph.gates.filter((g) => g[1]).length}, turn rules ${gTurns.length} of ${rawTurns.length}`);
}

// ---------- writing ----------

const UX = KX * Q, UY = KY * Q;
const enc = (pts) => {
  const out = [];
  let px = 0, py = 0;
  for (const [x, y] of pts) {
    const X = Math.round(x / UX), Y = Math.round(y / UY);
    if (out.length && X === px && Y === py) continue;
    out.push(X - px, Y - py);
    px = X;
    py = Y;
  }
  return out;
};
const pt = ([x, y]) => [Math.round(x / UX), Math.round(y / UY)];
const shape = (rings) => rings.map(enc);
const inBox = (p) => p[0] >= 0 && p[0] <= W && p[1] >= 0 && p[1] <= H;

const out = {
  v: 1,
  name: district.name,
  rev: district.rev || 1, // the revision of the outlines, as in data/district.json
  generated: new Date().toISOString().slice(0, 10),
  source: '© OpenStreetMap contributors, ODbL',
  o: [+LAT0.toFixed(7), +LON0.toFixed(7)],
  q: Q,
  size: [Math.round(W / UX), Math.round(H / UY)],
  names,
  roads: roads.map((r) => [r.cls, r.flags, r.name, enc(r.pts)]),
  rails: rails.map(enc),
  water: water.map(shape),
  streams: waterLines.map(enc),
  green: green.map((g) => [g.kind, ...shape(g.rings)]),
  lots: lots.map(shape),
  plaza: plaza.map(shape),
  build: buildings.map((b) => [b.kind, ...shape(b.rings)]),
  nums: nums.filter((n) => inBox(n.at)).map((n) => [...pt(n.at), n.text, n.name]),
  doors: doors.filter((d) => inBox(d.at)).map((d) => [...pt(d.at), d.dir, d.text]),
  gates: gates.map((g) => [...pt(g.at), g.kind, g.dir]),
  flats,
  levels,
};

const file = path.join(here, '..', 'data', 'map.json');
const json = JSON.stringify(out);
await writeFile(file, json);

const points = (list, at) => list.reduce((n, x) => n + at(x), 0);
console.log(`Written ${file}`);
console.log(`  ${(json.length / 1024).toFixed(0)} KB, drawing ${Math.round(W)} x ${Math.round(H)} m`);
console.log(`  buildings ${buildings.length} (${points(buildings, (b) => b.rings.reduce((n, r) => n + r.length, 0))} points), small ones ${buildings.filter((b) => b.kind).length}`);
console.log(`  roads ${roads.length} (${points(roads, (r) => r.pts.length)} points): ` + [0, 1, 2, 3, 4, 5, 6, 7, 8].map((c) => c + ':' + roads.filter((r) => r.cls === c).length).join(' '));
console.log(`  one-way ${roads.filter((r) => r.flags & 1).length}, closed to traffic ${roads.filter((r) => r.flags & 2).length}, under buildings ${roads.filter((r) => r.flags & 4).length}, sidewalks left out ${dropped.sidewalks}`);
console.log(`  street names ${names.length}, green ${green.length} (${points(green, (g) => g.rings[0].length)} points), water ${water.length}+${waterLines.length}, parking ${lots.length}, squares ${plaza.length}, rails ${rails.length}`);
console.log(`  house numbers ${out.nums.length}, entrances ${out.doors.length} (${doors.filter((d) => d.text).length} labelled), gates ${gates.length}, houses with flats by entrance ${Object.keys(flats).length}, houses with storeys ${Object.keys(levels).length}`);

// ---------- the address base takes the same points ----------
// The pin of a parcel must stand on the very house that carries its number on the drawing, so the address base
// (data/district.json, made by build-data.mjs) is given the points worked out here. Only the points change.
const baseFile = path.join(here, '..', 'data', 'district.json');
let base = null;
try {
  base = JSON.parse(await readFile(baseFile, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
  console.log('No data/district.json yet: run tools/build-data.mjs first, then this script once more.');
}
if (base) {
  let all = 0, moved = 0, farthest = 0, unknown = 0;
  for (const st of base.streets) {
    for (const a of st.a) {
      all++;
      const s = spots.get(st.n + '|' + a[0]);
      if (!s || !s.main || !inBox(s.main)) { unknown++; continue; }
      const [lat, lon] = toLatLon(s.main);
      const shift = Math.hypot((lat - a[1]) * KY, (lon - a[2]) * KX);
      if (shift > 1) moved++;
      if (shift > farthest) farthest = shift;
      a[1] = +lat.toFixed(6);
      a[2] = +lon.toFixed(6);
    }
  }
  // The district of a house is told by the point the app shows, so it is worked out anew for the moved points.
  let turned = 0;
  for (const st of base.streets) {
    st.a = st.a.map((a) => {
      const zone = zoneAt(a[1], a[2]);
      if (zone !== (a[4] || a[3])) turned++;
      return zone > 1 ? [a[0], a[1], a[2], 0, zone] : [a[0], a[1], a[2], zone];
    });
  }
  if (turned) console.log(`  ${turned} addresses changed their district with the move`);
  const fellows = base.streets.reduce((n, st) => n + sameHouse(st.a), 0);
  if (fellows) console.log(`  ${fellows} houses go with the others of their number (28C with 28, 28A, 28B)`);
  await writeFile(baseFile, JSON.stringify(base));
  console.log(`Address base ${baseFile}: ${all} addresses, ${moved} moved onto their houses (the farthest by ${Math.round(farthest)} m), ${unknown} not on the drawing`);
}
