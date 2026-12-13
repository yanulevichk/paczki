// The district drawn by the app itself from data/map.json: no map tiles, no network, sharp on any screen.
// A Leaflet grid layer paints it on canvas tiles. House numbers and street names are laid out once per zoom
// for the whole district, so a label that crosses the border of two tiles comes out the same in both.
import { inPolygon } from './geo.js';

const FONT = '"Sofia Sans Condensed", "Roboto Condensed", "Arial Narrow", Arial, sans-serif';

export const PALETTES = {
  light: {
    ground: '#eef0f4',
    green: ['#dcebd0', '#cfe4c1', '#e6efc6'],
    water: '#bcdcf3',
    lot: '#e3e7ed',
    plaza: '#f6f1e6',
    path: '#b4bdca',
    steps: '#929dae',
    casing: '#c7ced9',
    casingMajor: '#b4bdca',
    road: '#ffffff',
    roadMajor: '#ffffff',
    rail: '#8f99a8',
    arrow: '#9ca7b6',
    build: '#e4d9c6',
    buildLine: '#c6b79c',
    buildShade: '#cdbfa6',
    small: '#ece5d8',
    smallLine: '#d8cdb9',
    passage: 'rgba(255, 255, 255, 0.72)',
    street: '#353d4a',
    streetHalo: '#ffffff',
    number: '#17409f',
    numberHalo: '#efe7d8',
    door: '#17409f',
    gate: '#4b5565',
    barrier: '#d8342b',
  },
  dark: {
    ground: '#12161d',
    green: ['#16251c', '#182b1f', '#1f2c1b'],
    water: '#12283d',
    lot: '#181d26',
    plaza: '#1c212a',
    path: '#3d4656',
    steps: '#566174',
    casing: '#0b0e13',
    casingMajor: '#0b0e13',
    road: '#303947',
    roadMajor: '#3a4454',
    rail: '#5d6879',
    arrow: '#6f7b8d',
    build: '#222a36',
    buildLine: '#3d4758',
    buildShade: '#0d1016',
    small: '#1b212b',
    smallLine: '#2c3441',
    passage: 'rgba(48, 57, 71, 0.8)',
    street: '#b3bdcc',
    streetHalo: '#12161d',
    number: '#9ec2ff',
    numberHalo: '#222a36',
    door: '#9ec2ff',
    gate: '#8a94a6',
    barrier: '#ff6a5e',
  },
};

// road classes, as tools/build-map.mjs writes them:
// 0 main, 1 secondary, 2 tertiary, 3 street, 4 yard road, 5 driveway, 6 pedestrian street, 7 path, 8 steps
const ROAD_M = [15, 13, 11, 8, 5.5, 3.8, 7]; // metres wide
const ROAD_MIN = [3.4, 3, 2.5, 1.7, 1.1, 0.8, 1.4]; // pixels on the screen, never thinner
const ROAD_FROM = [0, 0, 0, 0, 14, 15, 14]; // the zoom a class appears at

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// letter sizes in pixels on the screen, by the zoom the map is seen at; 0 means "not written at this zoom"
const SIZE = {
  main: (zz) => clamp(12 + (zz - 14) * 1.1, 11.5, 18),
  street: (zz) => (zz < 14.5 ? 0 : clamp(11.5 + (zz - 15) * 1.2, 11, 17)),
  yard: (zz) => (zz < 16.5 ? 0 : clamp(12 + (zz - 17), 11.5, 15)),
  number: (zz) => (zz < 16 ? 0 : clamp(11 + (zz - 16) * 2, 11, 19)),
  door: (zz) => (zz < 18 ? 0 : clamp(11.5 + (zz - 18) * 1.5, 11.5, 14)),
};

const wx = (lon) => ((lon + 180) / 360) * 256;
const wy = (lat) => {
  const s = Math.sin((lat * Math.PI) / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256;
};

/** Is the point inside the shape? Rings are flat [x, y, x, y, ...]; the first is the outline, the rest are holes. */
function within(rings, x, y) {
  let inside = false;
  for (const p of rings) {
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const yi = p[i + 1], yj = p[j + 1];
      if (yi > y !== yj > y && x < ((p[j] - p[i]) * (y - yi)) / (yj - yi) + p[i]) inside = !inside;
    }
  }
  return inside;
}

/** How far the point is from the outline of a ring, in the units of the ring. */
function wallDist(p, x, y) {
  let best = Infinity;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
    const ax = p[j], ay = p[j + 1], dx = p[i] - ax, dy = p[i + 1] - ay;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len)) : 0;
    const d = Math.hypot(x - ax - dx * t, y - ay - dy * t);
    if (d < best) best = d;
  }
  return best;
}

// what one cell of the lookup grid holds; three of the kinds are split further (by cover, road class, size)
const bucket = () => ({ green: [[], [], []], water: [], streams: [], lots: [], plaza: [], roads: [[], [], [], [], [], [], [], [], []], rails: [], build: [[], []], doors: [], gates: [] });
const NESTED = new Set(['green', 'roads', 'build']);

export class Plan {
  /** data: the parsed data/map.json; rings (or one polygon): the outlines of the courier's districts, their houses get their numbers first. */
  constructor(data, { polygon = null, rings = polygon ? [polygon] : null } = {}) {
    const [lat0, lon0] = data.o;
    const q = data.q;
    const lat1 = lat0 + data.size[1] * q, lon1 = lon0 + data.size[0] * q;
    this.bounds = [[lat0, lon0], [lat1, lon1]];
    this.rect = [wx(lon0), wy(lat1), wx(lon1), wy(lat0)];
    this.mpp0 = 156543.03392 * Math.cos((((lat0 + lat1) / 2) * Math.PI) / 180); // metres in a pixel at zoom 0
    this.names = data.names;
    this.flats = data.flats || {};
    this.levels = data.levels || {}; // 'Street|10' -> storeys of the house
    this.pal = PALETTES.light;
    // Leaflet shows a half zoom step (15.5, 16.5 ...) by shrinking the tiles of the next whole zoom.
    // The drawing then makes its letters and thin lines bigger by as much, so they look the same on screen.
    this.half = false;
    this.cells = new Map();
    this.stamp = 0;
    this.labels = new Map();
    this.widths = new Map();
    this.named = [];

    const pad = 30 / this.mpp0;
    const put = (f, list) => {
      const x0 = Math.floor((f.b[0] - pad) * 256), x1 = Math.floor((f.b[2] + pad) * 256);
      const y0 = Math.floor((f.b[1] - pad) * 256), y1 = Math.floor((f.b[3] + pad) * 256);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const key = cx * 131072 + cy;
          let c = this.cells.get(key);
          if (!c) this.cells.set(key, (c = bucket()));
          list(c).push(f);
        }
      }
    };
    const line = (arr) => {
      const p = new Float64Array(arr.length);
      let X = 0, Y = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < arr.length; i += 2) {
        X += arr[i];
        Y += arr[i + 1];
        const x = wx(lon0 + X * q), y = wy(lat0 + Y * q);
        p[i] = x;
        p[i + 1] = y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      return { p, b: [x0, y0, x1, y1], s: 0 };
    };
    const shape = (rings) => {
      const all = rings.map(line);
      return { rings: all.map((r) => r.p), b: all[0].b, s: 0 };
    };
    const point = (X, Y) => {
      const lat = lat0 + Y * q, lon = lon0 + X * q;
      const x = wx(lon), y = wy(lat);
      return { x, y, lat, lon, b: [x, y, x, y], s: 0 };
    };

    for (const [kind, ...rings] of data.green) put(shape(rings), (c) => c.green[kind]);
    for (const rings of data.water) put(shape(rings), (c) => c.water);
    for (const pts of data.streams) put(line(pts), (c) => c.streams);
    for (const rings of data.lots) put(shape(rings), (c) => c.lots);
    for (const rings of data.plaza) put(shape(rings), (c) => c.plaza);
    for (const pts of data.rails) put(line(pts), (c) => c.rails);
    for (const [cls, flags, name, pts] of data.roads) {
      const f = line(pts);
      f.cls = cls;
      f.flags = flags;
      f.name = name;
      put(f, (c) => c.roads[cls]);
      if (name >= 0 && cls <= 6) this.named.push(f);
    }
    for (const [kind, ...rings] of data.build) put(shape(rings), (c) => c.build[kind]);
    for (const [X, Y, dir, text] of data.doors) put({ ...point(X, Y), dir, text }, (c) => c.doors);
    for (const [X, Y, kind, dir] of data.gates) put({ ...point(X, Y), kind, dir }, (c) => c.gates);
    this.doors = data.doors.filter((d) => d[3]).map(([X, Y, dir, text]) => ({ ...point(X, Y), dir, text }));
    this.nums = data.nums.map(([X, Y, text, name]) => {
      const p = point(X, Y);
      return { x: p.x, y: p.y, lat: p.lat, lon: p.lon, text, street: data.names[name] || '', home: rings ? rings.some((r) => inPolygon([p.lat, p.lon], r)) : true };
    });
    // the district's own houses are lettered first, their neighbours across the border get what room is left
    this.nums.sort((a, b) => Number(b.home) - Number(a.home));
    this.named.sort((a, b) => a.cls - b.cls);

    // which building a number belongs to: the one its point lies in, or the one whose wall it is pinned to
    const near = 6 / this.mpp0;
    for (const n of this.nums) {
      n.roof = null;
      const cell = this.cells.get(Math.floor(n.x * 256) * 131072 + Math.floor(n.y * 256));
      if (!cell) continue;
      let best = near;
      for (const f of [...cell.build[0], ...cell.build[1]]) {
        if (n.x < f.b[0] - near || n.x > f.b[2] + near || n.y < f.b[1] - near || n.y > f.b[3] + near) continue;
        if (within(f.rings, n.x, n.y)) {
          n.roof = f;
          break;
        }
        const d = wallDist(f.rings[0], n.x, n.y);
        if (d < best) {
          best = d;
          n.roof = f;
        }
      }
    }
  }

  setTheme(name) {
    this.pal = PALETTES[name] || PALETTES.light;
  }

  /** Forget the label layout, e.g. once the proper font has arrived and widths have changed. */
  relabel() {
    this.labels.clear();
    this.widths.clear();
  }

  /** The house number nearest to a point: { street, text, lat, lon, meters } or null. */
  houseNear(lat, lon) {
    const kx = Math.cos((lat * Math.PI) / 180) * 111320, ky = 110574;
    let best = null, bd = Infinity;
    for (const n of this.nums) {
      const d = Math.hypot((n.lon - lon) * kx, (n.lat - lat) * ky);
      if (d < bd) {
        bd = d;
        best = n;
      }
    }
    return best ? { street: best.street, text: best.text, lat: best.lat, lon: best.lon, meters: bd } : null;
  }

  /**
   * The house under a finger: the building that was touched and the number written on it,
   * or the nearest number when the touch landed beside a building. { street, text, lat, lon } or null.
   */
  houseAt(lat, lon, reach = 22) {
    const x = wx(lon), y = wy(lat);
    const cell = this.cells.get(Math.floor(x * 256) * 131072 + Math.floor(y * 256));
    let roof = null;
    if (cell) {
      for (const f of [...cell.build[0], ...cell.build[1]]) {
        if (x < f.b[0] || x > f.b[2] || y < f.b[1] || y > f.b[3] || !within(f.rings, x, y)) continue;
        roof = f;
        break;
      }
    }
    const kx = Math.cos((lat * Math.PI) / 180) * 111320, ky = 110574;
    const nearest = (ok) => {
      let best = null, bd = Infinity;
      for (const n of this.nums) {
        const d = Math.hypot((n.lon - lon) * kx, (n.lat - lat) * ky);
        if (d < bd && ok(n, d)) {
          bd = d;
          best = n;
        }
      }
      return best;
    };
    // a touched building answers with its own number or stays silent; open ground answers with a number right beside
    const hit = roof ? nearest((n) => n.roof === roof) : nearest((n, d) => d <= reach);
    return hit ? { street: hit.street, text: hit.text, lat: hit.lat, lon: hit.lon } : null;
  }

  /**
   * Where the number of this house is written on the drawing: [lat, lon] or null. An address that several
   * far-apart buildings carry is written on each of them: `near` picks the one closest to that point.
   */
  spotOf(street, num, near = null) {
    const all = this.nums.filter((x) => x.street === street && x.text.split(',').includes(num));
    if (!all.length) return null;
    const off = (x) => (x.lat - near[0]) ** 2 + ((x.lon - near[1]) * Math.cos((near[0] * Math.PI) / 180)) ** 2;
    const n = near ? all.reduce((a, b) => (off(a) <= off(b) ? a : b)) : all[0];
    return [n.lat, n.lon];
  }

  collect(v0, v1, v2, v3) {
    const out = bucket();
    const stamp = ++this.stamp;
    const take = (from, to) => {
      for (const f of from) {
        if (f.s === stamp || f.b[0] > v2 || f.b[2] < v0 || f.b[1] > v3 || f.b[3] < v1) continue;
        f.s = stamp;
        to.push(f);
      }
    };
    for (let cx = Math.floor(v0 * 256); cx <= Math.floor(v2 * 256); cx++) {
      for (let cy = Math.floor(v1 * 256); cy <= Math.floor(v3 * 256); cy++) {
        const c = this.cells.get(cx * 131072 + cy);
        if (!c) continue;
        for (const key of Object.keys(c)) {
          if (NESTED.has(key)) c[key].forEach((list, i) => take(list, out[key][i]));
          else take(c[key], out[key]);
        }
      }
    }
    return out;
  }

  /** Paint one tile. ctx is already scaled so that the tile is `size` units wide. */
  draw(ctx, z, tx, ty, size = 256) {
    const pal = this.pal;
    const k = 2 ** z;
    const u = this.half ? Math.SQRT2 : 1; // one screen pixel, in the units of this tile
    const zz = z - (this.half ? 0.5 : 0); // the zoom the map is really seen at
    const ox = tx * size, oy = ty * size;
    const mpp = this.mpp0 / k;
    const R = this.rect;
    const rx0 = Math.max(0, R[0] * k - ox), ry0 = Math.max(0, R[1] * k - oy);
    const rx1 = Math.min(size, R[2] * k - ox), ry1 = Math.min(size, R[3] * k - oy);
    if (rx1 <= rx0 || ry1 <= ry0) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(rx0, ry0, rx1 - rx0, ry1 - ry0);
    ctx.clip();
    ctx.fillStyle = pal.ground;
    ctx.fillRect(rx0, ry0, rx1 - rx0, ry1 - ry0);

    const m = (14 * u) / k;
    const got = this.collect(ox / k - m, oy / k - m, (ox + size) / k + m, (oy + size) / k + m);
    const trace = (p) => {
      ctx.moveTo(p[0] * k - ox, p[1] * k - oy);
      for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i] * k - ox, p[i + 1] * k - oy);
    };
    const rings = (list) => {
      ctx.beginPath();
      for (const f of list) {
        for (const r of f.rings) {
          trace(r);
          ctx.closePath();
        }
      }
    };
    const fillAll = (list, color) => {
      if (!list.length) return;
      rings(list);
      ctx.fillStyle = color;
      ctx.fill();
    };
    const outline = (list, color, width) => {
      if (!list.length) return;
      rings(list);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };
    const strokeAll = (list, color, width, dash) => {
      if (!list.length) return;
      ctx.beginPath();
      for (const f of list) trace(f.p);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash ? dash.map((d) => d * u) : []);
      ctx.stroke();
      ctx.setLineDash([]);
    };

    // ground cover
    got.green.forEach((list, kind) => fillAll(list, pal.green[kind]));
    fillAll(got.water, pal.water);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    strokeAll(got.streams, pal.water, Math.max(1.2 * u, 3 / mpp));
    if (zz >= 15) fillAll(got.lots, pal.lot);
    fillAll(got.plaza, pal.plaza);

    // paths and steps lie under the roads they join
    if (zz >= 16) {
      ctx.lineCap = 'butt';
      strokeAll(got.roads[7], pal.path, (zz >= 18 ? 1.7 : 1.2) * u, zz >= 18 ? [5, 4] : [3.5, 3]);
      if (zz >= 17) strokeAll(got.roads[8], pal.steps, (zz >= 18 ? 4.5 : 3.2) * u, [1.6, 1.6]);
      ctx.lineCap = 'round';
    }

    // roads: every casing first, then every surface, so that crossings merge
    const width = (cls) => Math.max(ROAD_MIN[cls] * u, ROAD_M[cls] / mpp);
    const edge = (zz >= 17 ? 1.3 : zz >= 15 ? 1 : 0.7) * u;
    const order = [6, 5, 4, 3, 2, 1, 0].filter((cls) => zz >= ROAD_FROM[cls]);
    for (const cls of order) strokeAll(got.roads[cls], cls <= 2 ? pal.casingMajor : pal.casing, width(cls) + edge * 2);
    for (const cls of order) strokeAll(got.roads[cls], cls === 6 ? pal.plaza : cls <= 2 ? pal.roadMajor : pal.road, width(cls));
    if (zz >= 15) strokeAll(got.rails, pal.rail, (zz >= 17 ? 1.5 : 1) * u);

    // buildings, with a thin shade on one side: it lifts them off the ground
    if (zz >= 15) {
      const small = zz >= 15.5 ? got.build[1] : [];
      const drop = (zz >= 18 ? 2.2 : zz >= 16.5 ? 1.5 : 0) * u;
      if (drop) {
        ctx.save();
        ctx.translate(drop, drop);
        fillAll([...small, ...got.build[0]], pal.buildShade);
        ctx.restore();
      }
      const lineW = (zz >= 17 ? 1 : 0.7) * u;
      fillAll(small, pal.small);
      outline(small, pal.smallLine, lineW);
      fillAll(got.build[0], pal.build);
      outline(got.build[0], pal.buildLine, lineW);
    } else fillAll(got.build[0], pal.build);

    // a road that runs through a gateway under a building stays visible
    if (zz >= 16) for (const cls of [5, 4, 3]) strokeAll(got.roads[cls].filter((f) => f.flags & 4), pal.passage, width(cls));

    if (zz >= 16) this.arrows(ctx, got, k, ox, oy, size, width, u);
    if (zz >= 17) this.marks(ctx, got, zz, k, ox, oy, mpp, u);
    this.letter(ctx, z, ox, oy, size, u);
    ctx.restore();
  }

  /** Small arrowheads along one-way streets. They are counted from the start of the street, so tiles agree. */
  arrows(ctx, got, k, ox, oy, size, width, u) {
    ctx.fillStyle = this.pal.arrow;
    const gap = 150 * u;
    for (const cls of [0, 1, 2, 3, 4, 5]) {
      const w = width(cls);
      if (w < 6 * u) continue;
      const h = Math.min(7 * u, w * 0.42);
      for (const f of got.roads[cls]) {
        if (!(f.flags & 1)) continue;
        const p = f.p;
        let next = gap / 2, run = 0;
        for (let i = 0; i + 2 < p.length; i += 2) {
          const ax = p[i] * k - ox, ay = p[i + 1] * k - oy, bx = p[i + 2] * k - ox, by = p[i + 3] * k - oy;
          const len = Math.hypot(bx - ax, by - ay);
          while (next <= run + len) {
            const t = (next - run) / len;
            const x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
            if (x > -8 && y > -8 && x < size + 8 && y < size + 8) {
              ctx.save();
              ctx.translate(x, y);
              ctx.rotate(Math.atan2(by - ay, bx - ax));
              ctx.beginPath();
              ctx.moveTo(h, 0);
              ctx.lineTo(-h * 0.7, h * 0.7);
              ctx.lineTo(-h * 0.25, 0);
              ctx.lineTo(-h * 0.7, -h * 0.7);
              ctx.closePath();
              ctx.fill();
              ctx.restore();
            }
            next += gap;
          }
          run += len;
        }
      }
    }
  }

  /** Gates across the yard roads and the doors of the buildings. */
  marks(ctx, got, zz, k, ox, oy, mpp, u) {
    const pal = this.pal;
    for (const g of got.gates) {
      const along = (g.dir / 8) * Math.PI; // the way runs like this, counted on the ground (north is up)
      const half = clamp(2.6 / mpp, 4 * u, 9 * u);
      ctx.save();
      ctx.translate(g.x * k - ox, g.y * k - oy);
      ctx.rotate(-along + Math.PI / 2);
      ctx.lineCap = 'round';
      for (const [color, w] of [[pal.streetHalo, 5 * u], [g.kind ? pal.barrier : pal.gate, 2.6 * u]]) {
        ctx.strokeStyle = color;
        ctx.lineWidth = w;
        ctx.beginPath();
        ctx.moveTo(-half, 0);
        ctx.lineTo(half, 0);
        ctx.stroke();
      }
      ctx.restore();
    }
    if (zz < 17.5) return;
    ctx.lineWidth = 1.4 * u;
    for (const d of got.doors) {
      ctx.beginPath();
      ctx.arc(d.x * k - ox, d.y * k - oy, (zz >= 19 ? 3.6 : 3) * u, 0, Math.PI * 2);
      ctx.fillStyle = pal.door;
      ctx.fill();
      ctx.strokeStyle = pal.numberHalo;
      ctx.stroke();
    }
  }

  measure(font, text) {
    const key = font + '|' + text;
    let w = this.widths.get(key);
    if (w === undefined) {
      if (!this.ruler) this.ruler = document.createElement('canvas').getContext('2d');
      this.ruler.font = font;
      w = this.ruler.measureText(text).width;
      this.widths.set(key, w);
    }
    return w;
  }

  /** Every label of one zoom level, placed so that none lies on another. Positions are in pixels of that zoom. */
  labelsAt(z) {
    const cacheKey = z * 2 - (this.half ? 1 : 0);
    const ready = this.labels.get(cacheKey);
    if (ready) return ready;
    const k = 2 ** z;
    const u = this.half ? Math.SQRT2 : 1;
    const zz = z - (this.half ? 0.5 : 0);
    const out = [];
    const taken = new Map();
    const CELL = 36 * u;
    const free = (circles) => {
      for (const c of circles) {
        const cx = Math.floor(c.x / CELL), cy = Math.floor(c.y / CELL);
        for (let i = cx - 1; i <= cx + 1; i++) {
          for (let j = cy - 1; j <= cy + 1; j++) {
            const list = taken.get(i * 4194304 + j);
            if (!list) continue;
            for (const o of list) if ((c.x - o.x) ** 2 + (c.y - o.y) ** 2 < (c.r + o.r) ** 2) return false;
          }
        }
      }
      return true;
    };
    const take = (circles) => {
      for (const c of circles) {
        const key = Math.floor(c.x / CELL) * 4194304 + Math.floor(c.y / CELL);
        if (!taken.has(key)) taken.set(key, []);
        taken.get(key).push(c);
      }
    };
    /** A row of circles that covers a level piece of text w wide, letters `size` high. */
    const row = (x, y, w, size) => {
      const r = size * 0.47;
      const count = Math.max(1, Math.round(w / (r * 1.8)));
      const circles = [];
      for (let i = 0; i < count; i++) circles.push({ x: x + (count === 1 ? 0 : (i / (count - 1) - 0.5) * (w - r * 1.6)), y, r });
      return circles;
    };

    // street names run along the straightest stretch of the street
    const byName = new Map();
    for (const f of this.named) {
      const size = (f.cls <= 2 ? SIZE.main(zz) : f.cls === 3 || f.cls === 6 ? SIZE.street(zz) : SIZE.yard(zz)) * u;
      if (!size) continue;
      const text = this.names[f.name];
      const font = `600 ${size.toFixed(2)}px ${FONT}`;
      const w = this.measure(font, text);
      const n = f.p.length / 2;
      const xs = new Float64Array(n), ys = new Float64Array(n), cum = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        xs[i] = f.p[i * 2] * k;
        ys[i] = f.p[i * 2 + 1] * k;
        if (i) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
      }
      const total = cum[n - 1];
      if (total < w * 1.12) continue;
      const at = (s) => {
        let i = 1;
        while (i < n - 1 && cum[i] < s) i++;
        const t = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
        return [xs[i - 1] + (xs[i] - xs[i - 1]) * t, ys[i - 1] + (ys[i] - ys[i - 1]) * t];
      };
      const reps = Math.max(1, Math.round(total / (560 * u)));
      for (let rep = 0; rep < reps; rep++) {
        const target = (total * (rep + 0.5)) / reps;
        for (const shift of [0, 0.5, -0.5, 1, -1, 1.6, -1.6]) {
          const s = target + shift * w;
          if (s - w / 2 < 0 || s + w / 2 > total) continue;
          const a = at(s - w / 2), b = at(s + w / 2);
          const dx = b[0] - a[0], dy = b[1] - a[1];
          const chord = Math.hypot(dx, dy) || 1;
          // the text is straight: it must not leave a bending street
          let bend = 0;
          for (let i = 1; i < 6; i++) {
            const q = at(s - w / 2 + (w * i) / 6);
            bend = Math.max(bend, Math.abs((q[0] - a[0]) * dy - (q[1] - a[1]) * dx) / chord);
          }
          if (bend > size * 0.38) continue;
          let angle = Math.atan2(dy, dx);
          if (angle > Math.PI / 2 || angle < -Math.PI / 2) angle += Math.PI;
          const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2;
          const twins = byName.get(text) || [];
          if (twins.some((t) => Math.hypot(t[0] - x, t[1] - y) < 330 * u)) continue;
          const r = size * 0.56;
          const count = Math.max(1, Math.ceil(w / (r * 1.7)));
          const circles = [];
          for (let i = 0; i < count; i++) {
            const t = count === 1 ? 0 : (i / (count - 1) - 0.5) * (w - r * 2);
            circles.push({ x: x + Math.cos(angle) * t, y: y + Math.sin(angle) * t, r });
          }
          if (!free(circles)) continue;
          take(circles);
          twins.push([x, y]);
          byName.set(text, twins);
          const span = w / 2 + size;
          out.push({ kind: 0, x, y, angle, text, font, size, x0: x - span, y0: y - span, x1: x + span, y1: y + span });
          break;
        }
      }
    }

    // house numbers: every one that finds room, the district's own first
    const numSize = SIZE.number(zz) * u;
    if (numSize) {
      const font = `700 ${numSize.toFixed(2)}px ${FONT}`;
      for (const n of this.nums) {
        const x = n.x * k, y = n.y * k;
        const w = this.measure(font, n.text);
        const circles = row(x, y, w, numSize);
        if (!free(circles)) continue;
        take(circles);
        out.push({ kind: 1, x, y, text: n.text, font, size: numSize, x0: x - w / 2 - 3 * u, y0: y - numSize, x1: x + w / 2 + 3 * u, y1: y + numSize });
      }
    }

    // entrances with their flats, written just inside the wall
    const doorSize = SIZE.door(zz) * u;
    if (doorSize) {
      const font = `600 ${doorSize.toFixed(2)}px ${FONT}`;
      for (const d of this.doors) {
        const w = this.measure(font, d.text);
        const a = d.dir < 0 ? Math.PI / 2 : (d.dir / 16) * Math.PI * 2;
        const ux = Math.cos(a), uy = -Math.sin(a); // on the ground north is up, on the screen it is down
        const off = 6 * u + Math.abs(ux) * (w / 2) + Math.abs(uy) * (doorSize / 2);
        const x = d.x * k + ux * off, y = d.y * k + uy * off;
        const circles = row(x, y, w, doorSize);
        if (!free(circles)) continue;
        take(circles);
        out.push({ kind: 2, x, y, text: d.text, font, size: doorSize, x0: x - w / 2 - 3 * u, y0: y - doorSize, x1: x + w / 2 + 3 * u, y1: y + doorSize });
      }
    }

    this.labels.set(cacheKey, out);
    return out;
  }

  letter(ctx, z, ox, oy, size, u) {
    const pal = this.pal;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    for (const l of this.labelsAt(z)) {
      if (l.x1 < ox || l.x0 > ox + size || l.y1 < oy || l.y0 > oy + size) continue;
      ctx.font = l.font;
      if (l.kind === 0) {
        ctx.save();
        ctx.translate(l.x - ox, l.y - oy);
        ctx.rotate(l.angle);
        ctx.lineWidth = Math.max(3 * u, l.size * 0.3);
        ctx.strokeStyle = pal.streetHalo;
        ctx.strokeText(l.text, 0, 0.5 * u);
        ctx.fillStyle = pal.street;
        ctx.fillText(l.text, 0, 0.5 * u);
        ctx.restore();
      } else {
        ctx.lineWidth = l.kind === 1 ? Math.max(2.6 * u, l.size * 0.24) : 2.4 * u;
        ctx.strokeStyle = pal.numberHalo;
        ctx.strokeText(l.text, l.x - ox, l.y - oy + 0.5 * u);
        ctx.fillStyle = l.kind === 1 ? pal.number : pal.door;
        ctx.fillText(l.text, l.x - ox, l.y - oy + 0.5 * u);
      }
    }
  }
}

/** The drawing as a Leaflet layer. */
export function planLayer(L, plan, options = {}) {
  const Layer = L.GridLayer.extend({
    createTile(coords) {
      const size = this.getTileSize();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const canvas = document.createElement('canvas');
      canvas.className = 'leaflet-tile';
      canvas.width = Math.round(size.x * dpr);
      canvas.height = Math.round(size.y * dpr);
      canvas.dataset.half = plan.half ? '1' : '0';
      const ctx = canvas.getContext('2d');
      ctx.scale(canvas.width / size.x, canvas.height / size.y);
      try {
        plan.draw(ctx, coords.z, coords.x, coords.y, size.x);
      } catch (e) {
        console.error(e);
      }
      return canvas;
    },
    /** Were some of the tiles on screen drawn for the other kind of zoom step (whole / half)? */
    stale() {
      const box = this.getContainer();
      return !!box && !!box.querySelector(`canvas[data-half="${plan.half ? '0' : '1'}"]`);
    },
  });
  // 13.5 and not 14: Leaflet rounds the zoom when it picks tiles, but not when it decides to drop them
  return new Layer({ minZoom: 13.5, maxZoom: 21, keepBuffer: 1, updateWhenZooming: false, bounds: plan.bounds, ...options });
}

/** Load the faces the labels are drawn with; resolves to false when they did not arrive in time. */
export function labelFonts(timeout = 2500) {
  if (!document.fonts || !document.fonts.load) return Promise.resolve(false);
  const want = ['600 14px "Sofia Sans Condensed"', '700 14px "Sofia Sans Condensed"'].map((f) => document.fonts.load(f, 'Żółć Sielecka 18A'));
  return Promise.race([Promise.all(want).then(() => true), new Promise((done) => setTimeout(() => done(false), timeout))]).catch(() => false);
}
