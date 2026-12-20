// Driving in the district, worked out on the phone itself from data/roads.json (made by tools/build-map.mjs).
// Nothing about the stops leaves the phone: no routing server is asked.
//
// What a good order of stops is, for a courier with a van, is more than the shortest line:
//  - one-way streets, closed yards, posts and gates, and the turns the junctions forbid;
//  - a turn left across a busy road costs more than a turn right, turning the van back costs a lot,
//    on a main road it is next to impossible;
//  - the house should be on the right as the van comes to it: on a busy road a house across the street
//    means walking to a crossing and back, on a quiet one it costs nothing to speak of;
//  - a door 60 metres on is walked to, not driven to.
// So every stop can be reached in two ways, driving along its street in one direction or in the other, and the
// order and the direction at every stop are chosen together.

const RAD = Math.PI / 180;

/** Metres a second by class of road (0 main roads … 5 yard and parking lanes), lights and traffic counted in. */
export const SPEED = [10, 8, 7, 5.5, 4, 2.5];
/** Seconds: stopping, parking and getting out with the parcel, at every stop driven to. */
export const PARK = 45;
const WALK = 1.2; // metres a second on foot with a parcel
const WALK_DETOUR = 1.4; // walking is never a straight line
// Only a door close by is walked to: along the same street by the pavement, or round the corner. Between two
// streets stand houses, yards and fences, and a straight line on the map is no way to walk.
const WALK_SAME_STREET = 120;
const WALK_OTHER_STREET = 50;
const WALK_FROM_VAN = 250; // going on from door to door on foot, never further than this from the van
const sameStreet = (a, b) => !!a.street && !!b.street && a.street.toLowerCase() === b.street.toLowerCase();
const walkable = (a, b, d) => d <= (sameStreet(a, b) ? WALK_SAME_STREET : WALK_OTHER_STREET);
/** Seconds lost when the house is on the left, by class of road: two-way streets, one-way streets. */
export const FAR_SIDE = [240, 120, 35, 8, 0, 0];
export const FAR_SIDE_ONE_WAY = [240, 240, 0, 0, 0, 0];
/** Seconds for turning the van back in the middle of a street, by class of road. */
export const UTURN = [600, 400, 120, 50, 35, 25];
const UTURN_END = 25; // at a dead end there is room for it
const LEFT = 8, RIGHT = 3, MAJOR = 12; // turning left, turning right, crossing or joining a main road
const CLOSED_IN = 45; // into a yard closed to traffic: a gate, an intercom, a barrier arm
const GATE = 60; // through a gate on the way
const SHARP = 150 * RAD, TURN = 35 * RAD;

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v;
    const top = v[0], key = k[0];
    const lk = k.pop(), lv = v.pop();
    if (k.length) {
      let i = 0;
      const n = k.length;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    this.lastKey = key;
    return top;
  }
}

export class Roads {
  /** data: the parsed data/roads.json */
  constructor(data) {
    const q = data.q, [la0, lo0] = data.o;
    const n = data.nodes.length / 2;
    this.la0 = la0; this.lo0 = lo0;
    const KX = (this.KX = 111320 * Math.cos((la0 + 0.03) * RAD)), KY = (this.KY = 110574);
    const x = (this.x = new Float64Array(n)), y = (this.y = new Float64Array(n));
    for (let i = 0, X = 0, Y = 0; i < n; i++) {
      X += data.nodes[2 * i]; Y += data.nodes[2 * i + 1];
      x[i] = X * q * KX; y[i] = Y * q * KY;
    }
    this.names = data.names;
    const E = data.edges.length;
    this.E = E;
    this.ea = new Int32Array(E); this.eb = new Int32Array(E);
    this.cls = new Uint8Array(E); this.fl = new Uint8Array(E); this.nm = new Int32Array(E);
    this.geo = new Array(E); // [x0, y0, x1, y1, …] from a to b, metres
    this.cum = new Array(E); // metres along the edge at every point
    this.len = new Float64Array(E);
    const deg = (this.deg = new Uint8Array(n));
    const major = (this.major = new Uint8Array(n));
    for (let e = 0; e < E; e++) {
      const [a, b, c, f, name, mid] = data.edges[e];
      this.ea[e] = a; this.eb[e] = b; this.cls[e] = c; this.fl[e] = f; this.nm[e] = name;
      const g = [x[a], y[a]];
      let X = x[a] / (q * KX), Y = y[a] / (q * KY);
      for (let i = 0; i < mid.length; i += 2) { X += mid[i]; Y += mid[i + 1]; g.push(X * q * KX, Y * q * KY); }
      g.push(x[b], y[b]);
      const cum = new Float64Array(g.length / 2);
      for (let i = 1; i < cum.length; i++) cum[i] = cum[i - 1] + Math.hypot(g[2 * i] - g[2 * i - 2], g[2 * i + 1] - g[2 * i - 1]);
      this.geo[e] = Float64Array.from(g);
      this.cum[e] = cum;
      this.len[e] = Math.max(cum[cum.length - 1], 0.5);
      deg[a]++; deg[b]++;
      if (c <= 1) { major[a] = 1; major[b] = 1; }
    }
    // arcs: 2e runs a -> b, 2e + 1 runs b -> a
    const A = 2 * E;
    this.ok = new Uint8Array(A);
    this.time = new Float64Array(A);
    this.hx0 = new Float64Array(A); this.hy0 = new Float64Array(A); // heading where the arc starts
    this.hx1 = new Float64Array(A); this.hy1 = new Float64Array(A); // and where it ends
    const outCount = new Int32Array(n + 1);
    for (let e = 0; e < E; e++) {
      const g = this.geo[e], m = g.length;
      const unit = (dx, dy) => { const l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l]; };
      const s = unit(g[2] - g[0], g[3] - g[1]), t = unit(g[m - 2] - g[m - 4], g[m - 1] - g[m - 3]);
      const speed = SPEED[this.cls[e]] * (this.fl[e] & 2 ? 0.6 : 1);
      for (const d of [0, 1]) {
        const arc = 2 * e + d;
        this.ok[arc] = d === 0 || !(this.fl[e] & 1) ? 1 : 0;
        this.time[arc] = this.len[e] / speed;
        if (d === 0) { this.hx0[arc] = s[0]; this.hy0[arc] = s[1]; this.hx1[arc] = t[0]; this.hy1[arc] = t[1]; }
        else { this.hx0[arc] = -t[0]; this.hy0[arc] = -t[1]; this.hx1[arc] = -s[0]; this.hy1[arc] = -s[1]; }
        if (this.ok[arc]) outCount[this.tail(arc) + 1]++;
      }
    }
    for (let i = 0; i < n; i++) outCount[i + 1] += outCount[i];
    this.outStart = outCount;
    this.outArcs = new Int32Array(outCount[n]);
    const fillAt = outCount.slice(0, n);
    for (let arc = 0; arc < A; arc++) if (this.ok[arc]) this.outArcs[fillAt[this.tail(arc)]++] = arc;
    this.gate = new Uint8Array(n); // 1 a gate, 2 posts
    for (const [node, kind] of data.gates || []) this.gate[node] = kind ? 2 : 1;
    this.rules = new Map(); // from edge, node -> { only: edge | -1, no: Set }
    for (const [from, via, to, only] of data.turns || []) {
      const key = from * 65536 + via;
      if (!this.rules.has(key)) this.rules.set(key, { only: -1, no: new Set() });
      const r = this.rules.get(key);
      if (only) r.only = to;
      else r.no.add(to);
    }
    // a grid of the edges, for finding the street of a house
    this.cell = 80;
    this.grid = new Map();
    for (let e = 0; e < E; e++) {
      const g = this.geo[e];
      for (let i = 0; i + 3 < g.length; i += 2) {
        const c0 = Math.floor(Math.min(g[i], g[i + 2]) / this.cell), c1 = Math.floor(Math.max(g[i], g[i + 2]) / this.cell);
        const r0 = Math.floor(Math.min(g[i + 1], g[i + 3]) / this.cell), r1 = Math.floor(Math.max(g[i + 1], g[i + 3]) / this.cell);
        for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) {
          const k = c * 4096 + r;
          const list = this.grid.get(k);
          if (!list) this.grid.set(k, [e]);
          else if (list[list.length - 1] !== e) list.push(e);
        }
      }
    }
    this.P = new Float64Array(A);
    this.parent = new Int32Array(A);
    this.done = new Uint8Array(A);
  }

  tail(arc) { return arc & 1 ? this.eb[arc >> 1] : this.ea[arc >> 1]; }
  head(arc) { return arc & 1 ? this.ea[arc >> 1] : this.eb[arc >> 1]; }
  speed(arc) { return this.len[arc >> 1] / this.time[arc]; }

  /** Metres from the corner of the data. */
  xy(lat, lon) { return [(lon - this.lo0) * this.KX, (lat - this.la0) * this.KY]; }
  latlon(x, y) { return [this.la0 + y / this.KY, this.lo0 + x / this.KX]; }

  /** Seconds for going from the end of arc u into arc w, Infinity when not allowed. */
  turn(u, w) {
    const v = this.head(u);
    if (this.gate[v] === 2) return Infinity;
    const eu = u >> 1, ew = w >> 1;
    const rule = this.rules.get(eu * 65536 + v);
    if (rule && ((rule.only !== -1 && rule.only !== ew) || rule.no.has(ew))) return Infinity;
    const cu = this.cls[eu], cw = this.cls[ew];
    let c = 0;
    if (eu === ew) c = this.deg[v] === 1 ? UTURN_END : UTURN[Math.min(cu, cw)];
    else {
      const ex = this.hx1[u], ey = this.hy1[u], sx = this.hx0[w], sy = this.hy0[w];
      const ang = Math.atan2(ex * sy - ey * sx, ex * sx + ey * sy); // > 0: to the left
      if (Math.abs(ang) > SHARP) c = cu <= 1 && cw <= 1 ? 60 : UTURN[Math.min(cu, cw)] * 0.7; // round and back
      else if (ang > TURN) c = LEFT + (this.major[v] ? MAJOR : 0);
      else if (ang < -TURN) c = RIGHT;
      else if (this.major[v] && cu > 1 && cw > 1) c = MAJOR; // straight across a main road
    }
    if (this.gate[v] === 1) c += GATE;
    if (!(this.fl[eu] & 2) && this.fl[ew] & 2) c += CLOSED_IN;
    return c;
  }

  /**
   * The street of a house: the nearest stretch of road a van can stand on, the one carrying the house's own street
   * name when there is one close by. -> { e, t: metres from the edge's start, left: is the house on the left of
   * a -> b, d: metres to the road, x, y: the foot point } | null
   */
  snap(lat, lon, street = '') {
    const [px, py] = this.xy(lat, lon);
    let best = null;
    for (let R = this.cell; R <= 640 && !best; R *= 2) {
      const c0 = Math.floor((px - R) / this.cell), c1 = Math.floor((px + R) / this.cell);
      const r0 = Math.floor((py - R) / this.cell), r1 = Math.floor((py + R) / this.cell);
      const seen = new Set();
      for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) {
        for (const e of this.grid.get(c * 4096 + r) || []) {
          if (seen.has(e)) continue;
          seen.add(e);
          const g = this.geo[e];
          let bd = Infinity, bt = 0, bl = false, fx = 0, fy = 0;
          for (let i = 0; i + 3 < g.length; i += 2) {
            const ax = g[i], ay = g[i + 1], dx = g[i + 2] - ax, dy = g[i + 3] - ay;
            const L2 = dx * dx + dy * dy || 1;
            const s = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2));
            const qx = ax + s * dx, qy = ay + s * dy, d = Math.hypot(px - qx, py - qy);
            if (d < bd) { bd = d; bt = this.cum[e][i / 2] + s * Math.sqrt(L2); bl = dx * (py - ay) - dy * (px - ax) > 0; fx = qx; fy = qy; }
          }
          if (bd > R) continue;
          const own = street && this.names[this.nm[e]] === street;
          const score = bd + (this.cls[e] === 5 ? 15 : 0) + (this.fl[e] & 2 ? 20 : 0) - (own ? 35 : 0);
          if (!best || score < best.score) best = { e, t: Math.min(Math.max(bt, 0), this.len[e]), left: bl, d: bd, x: fx, y: fy, score };
        }
      }
    }
    return best;
  }

  /** Seconds lost at a stop when coming along this arc: the house across the street. */
  farSide(spot, arc) {
    const left = arc & 1 ? !spot.left : spot.left;
    if (!left || spot.d < 4) return 0;
    const c = this.cls[spot.e];
    return this.fl[spot.e] & 1 ? FAR_SIDE_ONE_WAY[c] : FAR_SIDE[c];
  }

  /** Metres along an arc to a spot on its edge. */
  along(spot, arc) { return arc & 1 ? this.len[spot.e] - spot.t : spot.t; }

  /**
   * Shortest times from the seeds over the arcs. seeds: [{ arc, at }] - standing on arc at `at` metres along it,
   * or [{ node, cost }] - at a node with no way of coming in. Settles arcs until every arc in `want` is settled.
   * Leaves the answer in this.P (seconds at the start of every arc) and this.parent.
   */
  search(seeds, want = null, box = null) {
    const { P, parent, done, outStart, outArcs, time } = this;
    P.fill(Infinity);
    parent.fill(-1);
    done.fill(0);
    const heap = new Heap();
    const inBox = (node) => !box || (this.x[node] >= box[0] && this.x[node] <= box[2] && this.y[node] >= box[1] && this.y[node] <= box[3]);
    const offer = (arc, cost, from) => {
      if (cost < P[arc]) { P[arc] = cost; parent[arc] = from; heap.push(cost, arc); }
    };
    for (const s of seeds) {
      if (s.node !== undefined) {
        for (let k = outStart[s.node]; k < outStart[s.node + 1]; k++) offer(outArcs[k], s.cost || 0, -2);
      } else {
        // the rest of the seed's arc, then on from its end
        const end = (s.cost || 0) + (time[s.arc] * (this.len[s.arc >> 1] - s.at)) / this.len[s.arc >> 1];
        const v = this.head(s.arc);
        for (let k = outStart[v]; k < outStart[v + 1]; k++) {
          const w = outArcs[k];
          const c = this.turn(s.arc, w);
          if (c < Infinity) offer(w, end + c, -3 - s.arc);
        }
      }
    }
    let left = want ? want.size : Infinity;
    while (heap.size) {
      const u = heap.pop();
      const pu = heap.lastKey;
      if (done[u] || pu > P[u]) continue;
      done[u] = 1;
      if (want && want.has(u) && --left === 0) break;
      const v = this.head(u);
      if (!inBox(v)) continue;
      const end = pu + time[u];
      for (let k = outStart[v]; k < outStart[v + 1]; k++) {
        const w = outArcs[k];
        if (done[w]) continue;
        const c = this.turn(u, w);
        if (c < Infinity) offer(w, end + c, u);
      }
    }
  }

  /** Seconds to reach a spot along an arc after search(); `from` is the seed spot when the search began at one. */
  reach(spot, arc, from = null, fromArc = -1) {
    const at = this.along(spot, arc);
    let best = this.P[arc] + (this.time[arc] * at) / this.len[spot.e];
    if (from && fromArc === arc) {
      const a0 = this.along(from, arc);
      if (at >= a0) best = Math.min(best, (this.time[arc] * (at - a0)) / this.len[spot.e]);
    }
    return best;
  }

  /** The arcs a van may stand on at a spot: 0 and/or 1, as arc numbers. */
  arcsOf(spot) {
    return [2 * spot.e, 2 * spot.e + 1].filter((a) => this.ok[a]);
  }

  /** Seconds for turning the van back at a spot. */
  uturnAt(spot) {
    return UTURN[this.cls[spot.e]];
  }

  /**
   * Work out the order of stops.
   *   stops: [{ lat, lon, street }]
   *   start: { depot: [lat, lon] } | { here: [lat, lon] } | null
   *   opts: { first: index of the stop that must come first, keep: true to keep the given order, sides: false to
   *           leave the side of the street and the turns out (for comparison), pins: Map(place -> stop) nailed by
   *           the courier, seeds: full orders to start the search from when there are pins }
   * -> { order: [stop indices], arcs: [arc at every stop], seconds, legs }
   */
  async plan(stops, start = null, opts = {}) {
    const n = stops.length;
    const spots = stops.map((s) => this.snap(s.lat, s.lon, s.street || ''));
    const box = this.boxOf(stops, start);
    // the states: every stop with every direction it can be driven to
    const states = []; // { i, arc }
    const stateOf = stops.map(() => []);
    spots.forEach((sp, i) => {
      if (!sp) { stateOf[i].push(states.length); states.push({ i, arc: -1 }); return; }
      for (const arc of this.arcsOf(sp)) { stateOf[i].push(states.length); states.push({ i, arc }); }
    });
    const S = states.length;
    const want = new Set(states.filter((s) => s.arc >= 0).map((s) => s.arc));
    const straight = (a, b) => Math.hypot((a.lon - b.lon) * this.KX, (a.lat - b.lat) * this.KY);
    const sides = opts.sides !== false;
    const arrive = (j) => (sides && states[j].arc >= 0 ? this.farSide(spots[states[j].i], states[j].arc) : 0);
    // drive[s][t]: seconds from state s to state t, without parking
    const C = Array.from({ length: S }, () => new Float64Array(S).fill(Infinity));
    const rows = new Map(); // arc of a stop -> Float64Array of the times to every state, no turning back at the stop
    const yieldNow = () => new Promise((r) => setTimeout(r, 0));
    let since = Date.now();
    for (let i = 0; i < n; i++) {
      const sp = spots[i];
      if (!sp) continue;
      for (const arc of this.arcsOf(sp)) {
        this.search([{ arc, at: this.along(sp, arc) }], want, box);
        const row = new Float64Array(S);
        for (let t = 0; t < S; t++) row[t] = states[t].arc < 0 ? Infinity : this.reach(spots[states[t].i], states[t].arc, sp, arc);
        rows.set(i * 2 + (arc & 1), row);
        if (Date.now() - since > 40) { await yieldNow(); since = Date.now(); }
      }
    }
    for (let s = 0; s < S; s++) {
      const { i, arc } = states[s];
      for (let t = 0; t < S; t++) {
        const j = states[t].i;
        if (i === j) continue;
        let drive = Infinity;
        if (arc >= 0) {
          drive = rows.get(i * 2 + (arc & 1))[t];
          const back = rows.get(i * 2 + 1 - (arc & 1)); // turning the van back at the stop first
          if (back && sides) drive = Math.min(drive, this.uturnAt(spots[i]) + back[t]);
          else if (back) drive = Math.min(drive, back[t]);
        }
        const d = straight(stops[i], stops[j]);
        if (!(drive < Infinity)) drive = (d * 1.6) / 5 + 60; // no road found: a rough guess
        const walk = walkable(stops[i], stops[j], d) ? (d * WALK_DETOUR) / WALK : Infinity;
        C[s][t] = Math.min(drive + PARK + arrive(t), walk);
      }
    }
    // from the start to every state
    const C0 = new Float64Array(S).fill(0);
    if (start) {
      let seeds = [];
      const from = start.depot || start.here;
      const at = { lat: from[0], lon: from[1] };
      let spot = null;
      if (start.here) {
        spot = this.snap(at.lat, at.lon);
        if (spot && spot.d < 60) seeds = this.arcsOf(spot).map((arc) => ({ arc, at: this.along(spot, arc) }));
      }
      if (!seeds.length) seeds = this.entries(at).map(({ node, d }) => ({ node, cost: (d * 1.35) / 9 }));
      this.search(seeds, want, null);
      for (let t = 0; t < S; t++) {
        const st = states[t];
        let c = st.arc < 0 ? Infinity : this.reach(spots[st.i], st.arc);
        // a stop further along the very street the van stands on
        if (spot && st.arc >= 0) for (const sd of seeds) if (sd.arc === st.arc && this.along(spots[st.i], st.arc) >= sd.at) c = Math.min(c, (this.time[st.arc] * (this.along(spots[st.i], st.arc) - sd.at)) / this.len[spots[st.i].e]);
        const d = straight(at, stops[st.i]);
        if (!(c < Infinity)) c = (d * 1.6) / 5 + 60;
        C0[t] = Math.min(c + PARK + arrive(t), start.here && d <= WALK_OTHER_STREET ? (d * WALK_DETOUR) / WALK : Infinity);
      }
    }
    const order = opts.keep ? [...Array(n).keys()] : opts.pins && opts.pins.size ? solveAround(n, stateOf, C0, C, opts.pins, opts.seeds) : solve(n, stateOf, C0, C, opts.first ?? -1);
    const pick = bestStates(order, stateOf, C0, C);
    return { order, arcs: pick.states.map((s) => states[s].arc), seconds: pick.cost, spots, states: pick.states.map((s) => states[s]), C, C0, stateOf };
  }

  /** The area worth searching: the stops and a margin round them. */
  boxOf(stops, start) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const pts = stops.map((s) => [s.lat, s.lon]);
    if (start && start.here) pts.push(start.here);
    for (const [la, lo] of pts) {
      const [x, y] = this.xy(la, lo);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    const m = 1500;
    return [x0 - m, y0 - m, x1 + m, y1 + m];
  }

  /** Where a van coming from far away (the depot) gets onto the roads of the data: the nearest main-road nodes. */
  entries(at) {
    const [px, py] = this.xy(at.lat, at.lon);
    const list = [];
    for (let v = 0; v < this.x.length; v++) {
      let main = false;
      for (let k = this.outStart[v]; k < this.outStart[v + 1]; k++) if (this.cls[this.outArcs[k] >> 1] <= 2) main = true;
      if (main) list.push({ node: v, d: Math.hypot(this.x[v] - px, this.y[v] - py) });
    }
    list.sort((a, b) => a.d - b.d);
    return list.slice(0, 4);
  }

  /**
   * The roads of a worked-out plan, leg by leg, for the map and for counting:
   * -> [{ line: [[lat, lon]...], walk, meters, seconds, uturns, left: turns left, far: house across the street }]
   */
  legs(plan, stops, start = null) {
    const out = [];
    const { spots, states } = plan;
    let prev = null; // where the van is: { spot, arc, point }
    let last = null; // the door the courier was at last: after a walk the van stayed behind, he did not
    if (start) {
      const from = start.depot || start.here;
      prev = { point: from, spot: null, arc: -1, depot: !!start.depot };
    }
    // the van's way from where it stands to the k-th stop of the order: { drive: seconds, path } (this.P is left
    // set for drawing it)
    const driveTo = (van, k) => {
      const i = plan.order[k], st = states[k], sp = spots[i];
      if (!sp || st.arc < 0) return { drive: Infinity, path: null };
      let seeds;
      if (van.spot && van.arc >= 0) {
        seeds = [{ arc: van.arc, at: this.along(van.spot, van.arc), cost: 0 }];
        const back = van.arc ^ 1;
        if (this.ok[back]) seeds.push({ arc: back, at: this.along(van.spot, back), cost: this.uturnAt(van.spot) });
      } else {
        const at = { lat: van.point[0], lon: van.point[1] };
        const s0 = van.depot ? null : this.snap(at.lat, at.lon);
        seeds = s0 && s0.d < 60 ? this.arcsOf(s0).map((arc) => ({ arc, at: this.along(s0, arc), cost: 0 })) : this.entries(at).map(({ node, d: dd }) => ({ node, cost: (dd * 1.35) / 9 }));
      }
      this.search(seeds, new Set([st.arc]), null);
      let drive = this.P[st.arc] + (this.time[st.arc] * this.along(sp, st.arc)) / this.len[sp.e];
      let direct = null;
      for (const s of seeds) if (s.arc === st.arc && this.along(sp, st.arc) >= s.at) {
        const c = s.cost + (this.time[st.arc] * (this.along(sp, st.arc) - s.at)) / this.len[sp.e];
        if (c <= drive) { drive = c; direct = s; }
      }
      return { drive, path: { seeds, direct } };
    };
    const metres = (a, b) => Math.hypot((b[1] - a[1]) * this.KX, (b[0] - a[0]) * this.KY);
    /** May the courier walk from the door `from` to the k-th stop, the van standing at `van`? */
    const onFoot = (van, from, k) => {
      const s = stops[plan.order[k]], to = [s.lat, s.lon];
      return !van.depot && walkable(from.stop || {}, s, metres(from.point, to)) && metres(van.point, to) <= WALK_FROM_VAN;
    };
    plan.order.forEach((i, k) => {
      const st = states[k];
      const to = [stops[i].lat, stops[i].lon];
      const leg = { line: [], walk: false, meters: 0, seconds: 0, uturns: 0, ends: 0, left: 0, far: 0, farBusy: 0, farMain: 0 };
      if (!prev) { prev = last = { point: to, spot: spots[i], arc: st.arc, stop: stops[i] }; out.push(null); return; }
      const d = metres(prev.point, to);
      const sp = spots[i];
      let { drive, path } = driveTo(prev, k);
      // on foot from the last door, as the order was worked out: the next house of the same street, or the one round
      // the corner; the van waits where it stands
      const from = last && !prev.depot ? last : prev;
      const dl = metres(from.point, to);
      const walkL = (dl * WALK_DETOUR) / WALK;
      let foot = onFoot(prev, from, k) && walkL <= drive + PARK;
      const here = { point: to, spot: sp, arc: st.arc, stop: stops[i] };
      if (foot && k + 1 < plan.order.length && !onFoot(prev, here, k + 1)) {
        // the walk ends here and the van drives on: from where it waited, or moved up to this house first, as is
        // quicker (round a one-way block the van may be far behind the courier)
        const stay = walkL + driveTo(prev, k + 1).drive;
        const move = drive + PARK + driveTo(here, k + 1).drive;
        if (move < stay) foot = false;
        ({ drive, path } = driveTo(prev, k)); // the searches above moved this.P on
      }
      if (foot) {
        leg.walk = true;
        leg.line = [from.point, to];
        leg.meters = dl * WALK_DETOUR;
        leg.seconds = walkL;
      } else if (path && drive < Infinity) {
        leg.seconds = drive + PARK;
        this.trace(path, st.arc, sp, leg);
        const far = this.farSide(sp, st.arc);
        leg.far = far > 0 ? 1 : 0;
        leg.farBusy = far >= 30 ? 1 : 0; // across a busy street
        leg.farMain = far >= 100 ? 1 : 0; // across a main road: worth a word to the courier
        if (prev.depot) {
          // from the depot to where the van joins the roads of the data: a guess, as for the order
          const [la, lo] = leg.line[0] || to;
          leg.meters += Math.hypot((la - prev.point[0]) * this.KY, (lo - prev.point[1]) * this.KX) * 1.35;
          leg.line.unshift(prev.point);
        }
        leg.line.push(to);
      } else {
        leg.line = [prev.point, to];
        leg.meters = d;
        leg.seconds = (d * 1.6) / 5 + 60;
      }
      out.push(leg);
      // after walking the van stays where it was
      if (!leg.walk || !prev.spot) prev = here;
      last = here;
    });
    return out;
  }

  /** Follow the parents of the last search back to its seed and draw the way, counting turns as it goes. */
  trace({ seeds, direct }, arc, spot, leg) {
    const arcs = [];
    let seedArc = -1, seedAt = 0;
    if (direct) { seedArc = direct.arc; seedAt = direct.at; if (direct.cost > 0) leg.uturns++; }
    else {
      for (let a = arc; ; ) {
        arcs.push(a);
        const p = this.parent[a];
        if (p === -2) break; // from a node
        if (p <= -3) { seedArc = -3 - p; break; }
        a = p;
      }
      arcs.reverse();
      if (seedArc >= 0) {
        const s = seeds.find((x) => x.arc === seedArc);
        seedAt = s ? s.at : 0;
        if (s && s.cost > 0) leg.uturns++;
      }
    }
    const pts = [];
    let meters = 0;
    // what to do and where, for leading the courier: a turn at a junction, a change of street, turning back
    const steps = [];
    const nameOf = (a) => this.names[this.nm[a >> 1]] || '';
    const step = (u, w) => {
      const v = this.head(u);
      let kind = '';
      if (u >> 1 === w >> 1) kind = 'back';
      else {
        const ex = this.hx1[u], ey = this.hy1[u], sx = this.hx0[w], sy = this.hy0[w];
        const ang = Math.atan2(ex * sy - ey * sx, ex * sx + ey * sy);
        // where two stretches of one road meet there is nothing to choose: only a junction is a turn
        if (this.deg[v] <= 2) kind = Math.abs(ang) > SHARP ? 'back' : '';
        else if (Math.abs(ang) > SHARP) kind = 'back';
        else if (ang > 55 * RAD) kind = 'left';
        else if (ang > 20 * RAD) kind = 'slight-left';
        else if (ang < -55 * RAD) kind = 'right';
        else if (ang < -20 * RAD) kind = 'slight-right';
        else if (nameOf(w) && nameOf(w) !== nameOf(u)) kind = 'straight';
      }
      if (kind) steps.push({ m: meters, kind, name: nameOf(w), at: pts[pts.length - 1] });
    };
    const piece = (a, from, to) => {
      const e = a >> 1, g = this.geo[e], cum = this.cum[e], L = this.len[e];
      // positions along the edge from a
      const f = a & 1 ? L - from : from, t = a & 1 ? L - to : to;
      const lo = Math.min(f, t), hi = Math.max(f, t);
      const seg = [];
      const at = (s) => {
        let i = 1;
        while (i < cum.length - 1 && cum[i] < s) i++;
        const r = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
        return [g[2 * i - 2] + r * (g[2 * i] - g[2 * i - 2]), g[2 * i - 1] + r * (g[2 * i + 1] - g[2 * i - 1])];
      };
      seg.push(at(lo));
      for (let i = 0; i < cum.length; i++) if (cum[i] > lo && cum[i] < hi) seg.push([g[2 * i], g[2 * i + 1]]);
      seg.push(at(hi));
      if (f > t) seg.reverse();
      meters += hi - lo;
      for (const [x, y] of seg) pts.push(this.latlon(x, y));
    };
    // the van stood facing the other way and has to turn back first
    const backFirst = direct ? direct.cost > 0 : seedArc >= 0 && (seeds.find((x) => x.arc === seedArc) || {}).cost > 0;
    if (direct) piece(arc, seedAt, this.along(spot, arc));
    else {
      if (seedArc >= 0) {
        piece(seedArc, seedAt, this.len[seedArc >> 1]);
        if (arcs.length) { this.count(seedArc, arcs[0], leg); step(seedArc, arcs[0]); }
      }
      arcs.forEach((a, k) => {
        piece(a, 0, k === arcs.length - 1 ? this.along(spot, a) : this.len[a >> 1]);
        if (k + 1 < arcs.length) { this.count(a, arcs[k + 1], leg); step(a, arcs[k + 1]); }
      });
    }
    if (backFirst && pts.length) steps.unshift({ m: 0, kind: 'back', name: '', at: pts[0] });
    if (pts.length) steps.push({ m: meters, kind: 'arrive', name: '', at: pts[pts.length - 1] });
    leg.line = pts;
    leg.meters = meters;
    leg.steps = steps;
  }

  /**
   * The way for the van from where it is now to one stop, for leading the courier there.
   *   from: [lat, lon]; heading: degrees from north the van is moving in, or null; stop: { lat, lon, street }
   * -> { line, meters, seconds, steps: [{ m, kind, name, at }] } | null when the roads do not reach it
   */
  drive(from, heading, stop) {
    const sp = this.snap(stop.lat, stop.lon, stop.street || '');
    if (!sp) return null;
    const at = { lat: from[0], lon: from[1] };
    const s0 = this.snap(at.lat, at.lon);
    let seeds;
    if (s0 && s0.d < 60) {
      seeds = this.arcsOf(s0).map((arc) => {
        let cost = 0;
        if (heading != null && Number.isFinite(heading)) {
          // the van goes the way it is facing; the other way along this street means turning it back
          const g = this.geo[s0.e], cum = this.cum[s0.e];
          let i = 1;
          while (i < cum.length - 1 && cum[i] < s0.t) i++;
          let dx = g[2 * i] - g[2 * i - 2], dy = g[2 * i + 1] - g[2 * i - 1];
          if (arc & 1) { dx = -dx; dy = -dy; }
          const hx = Math.sin(heading * RAD), hy = Math.cos(heading * RAD);
          if (dx * hx + dy * hy < 0) cost = this.uturnAt(s0);
        }
        return { arc, at: this.along(s0, arc), cost };
      });
    } else seeds = this.entries(at).map(({ node, d }) => ({ node, cost: (d * 1.35) / 9 }));
    const arcs = this.arcsOf(sp);
    if (!arcs.length) return null;
    const best = this.bestArrival(seeds, sp, arcs) || this.bestArrival((seeds = this.nearNodes(at)), sp, arcs);
    if (!best) return null;
    const leg = { line: [], meters: 0, uturns: 0, ends: 0, left: 0, steps: [] };
    this.search(seeds, new Set([best.arc]), null);
    this.trace({ seeds, direct: best.direct }, best.arc, sp, leg);
    const onRoad = !!seeds[0] && seeds[0].arc !== undefined;
    if (!onRoad && leg.line.length) {
      // from off the roads of the data: a straight stroke to the first one
      const [la, lo] = leg.line[0];
      const d = Math.hypot((la - from[0]) * this.KY, (lo - from[1]) * this.KX);
      leg.line.unshift(from);
      leg.meters += d;
      for (const s of leg.steps) s.m += d;
    }
    leg.line.push([stop.lat, stop.lon]);
    return { line: leg.line, meters: leg.meters, seconds: best.cost, steps: leg.steps };
  }

  /** Nodes close to a point, of any road, as seeds: where the van stands on a stretch that leads nowhere. */
  nearNodes(at, k = 6) {
    const [px, py] = this.xy(at.lat, at.lon);
    const list = [];
    for (let v = 0; v < this.x.length; v++) if (this.outStart[v + 1] > this.outStart[v]) list.push({ node: v, d: Math.hypot(this.x[v] - px, this.y[v] - py) });
    list.sort((a, b) => a.d - b.d);
    return list.slice(0, k).map(({ node, d }) => ({ node, cost: (d * 1.35) / 5 }));
  }

  /** The cheapest way of standing at a spot after a search from the seeds: { arc, cost, direct } | null */
  bestArrival(seeds, sp, arcs) {
    if (!seeds.length) return null;
    this.search(seeds, new Set(arcs), null);
    let best = null;
    for (const arc of arcs) {
      let cost = this.P[arc] + (this.time[arc] * this.along(sp, arc)) / this.len[sp.e];
      let direct = null;
      for (const s of seeds) if (s.arc === arc && this.along(sp, arc) >= s.at) {
        const c = s.cost + (this.time[arc] * (this.along(sp, arc) - s.at)) / this.len[sp.e];
        if (c <= cost) { cost = c; direct = s; }
      }
      cost += this.farSide(sp, arc);
      if (cost < Infinity && (!best || cost < best.cost)) best = { arc, cost, direct };
    }
    return best;
  }

  count(u, w, leg) {
    if (u >> 1 === w >> 1) {
      if (this.deg[this.head(u)] === 1) leg.ends++; // back out of a dead end: no way round it
      else leg.uturns++;
      return;
    }
    const ex = this.hx1[u], ey = this.hy1[u], sx = this.hx0[w], sy = this.hy0[w];
    const ang = Math.atan2(ex * sy - ey * sx, ex * sx + ey * sy);
    if (Math.abs(ang) > SHARP) leg.uturns++;
    else if (ang > TURN) leg.left++;
  }
}

/** The cheapest choice of directions for an order of stops, and its cost (Viterbi over the two ways of each stop). */
export function bestStates(order, stateOf, C0, C) {
  if (!order.length) return { cost: 0, states: [] };
  let f = stateOf[order[0]].map((s) => C0[s]);
  const back = [];
  for (let k = 1; k < order.length; k++) {
    const prev = stateOf[order[k - 1]], cur = stateOf[order[k]];
    const g = [], b = [];
    for (const t of cur) {
      let best = Infinity, arg = 0;
      for (let a = 0; a < prev.length; a++) {
        const c = f[a] + C[prev[a]][t];
        if (c < best) { best = c; arg = a; }
      }
      g.push(best); b.push(arg);
    }
    back.push(b);
    f = g;
  }
  let arg = 0;
  for (let a = 1; a < f.length; a++) if (f[a] < f[arg]) arg = a;
  const cost = f[arg];
  const pick = [];
  for (let k = order.length - 1; k >= 0; k--) {
    pick.push(stateOf[order[k]][arg]);
    if (k > 0) arg = back[k - 1][arg];
  }
  return { cost, states: pick.reverse() };
}

/** Cost of an order with its best directions, cheaper than bestStates: no way back kept. */
function costOf(order, stateOf, C0, C) {
  let f = stateOf[order[0]].map((s) => C0[s]);
  for (let k = 1; k < order.length; k++) {
    const prev = stateOf[order[k - 1]], cur = stateOf[order[k]];
    const g = new Array(cur.length);
    for (let b = 0; b < cur.length; b++) {
      let best = Infinity;
      for (let a = 0; a < prev.length; a++) { const c = f[a] + C[prev[a]][cur[b]]; if (c < best) best = c; }
      g[b] = best;
    }
    f = g;
  }
  return Math.min(...f);
}

/**
 * The order of stops and directions that costs least. Exact for up to 14 stops (every subset, every direction);
 * above that, nearest-first from several starts, then moving stops and runs of stops and turning runs round
 * until nothing gets better.
 */
export function solve(n, stateOf, C0, C, first = -1) {
  if (n <= 1) return [...Array(n).keys()];
  if (n <= 14) return exact(n, stateOf, C0, C, first);
  return search(n, stateOf, C0, C, first);
}

/** The quick way, for many stops: not always the very best order, but close to it. */
export function search(n, stateOf, C0, C, first = -1) {
  const cost = (o) => costOf(o, stateOf, C0, C);
  const greedy = (start) => {
    const used = new Uint8Array(n);
    const o = [start];
    used[start] = 1;
    // where the van is: the cheapest state of the last stop given the way so far
    let here = stateOf[start].reduce((a, s) => (C0[s] < C0[a] ? s : a), stateOf[start][0]);
    for (let k = 1; k < n; k++) {
      let bestJ = -1, bestS = -1, best = Infinity;
      for (let j = 0; j < n; j++) if (!used[j]) for (const s of stateOf[j]) if (C[here][s] < best) { best = C[here][s]; bestJ = j; bestS = s; }
      used[bestJ] = 1;
      o.push(bestJ);
      here = bestS;
    }
    return o;
  };
  const firsts = [];
  if (first >= 0) firsts.push(first);
  else {
    const near = [...Array(n).keys()].map((i) => [i, Math.min(...stateOf[i].map((s) => C0[s]))]).sort((a, b) => a[1] - b[1]);
    for (const [i] of near.slice(0, n <= 40 ? 5 : 2)) firsts.push(i);
  }
  let best = null, bestCost = Infinity;
  const began = Date.now();
  const budget = n <= 25 ? 500 : n <= 50 ? 1000 : 1800; // milliseconds: a slower phone simply tries fewer times
  const deadline = began + 3 * budget;
  for (const f of firsts) {
    const o = improve(greedy(f), cost, first >= 0, deadline);
    const c = cost(o);
    if (c < bestCost) { bestCost = c; best = o; }
  }
  // then shake the best order a little and settle it again, as long as time allows: a way out of a dead end of
  // the moves above (two stretches swapped, which no single move can do without first making it worse)
  let seed = 12345;
  const rnd = (k) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % k);
  const lo = first >= 0 ? 1 : 0;
  while (Date.now() - began < budget && n - lo >= 8) {
    const cut = [lo + 1 + rnd(n - lo - 3), 0, 0];
    cut[1] = cut[0] + 1 + rnd(n - cut[0] - 2);
    cut[2] = cut[1] + 1 + rnd(n - cut[1] - 1);
    cut.sort((a, b) => a - b);
    const [a, b, c] = cut;
    if (!(a < b && b < c && c < n)) continue;
    const kicked = best.slice(0, a).concat(best.slice(b, c), best.slice(a, b), best.slice(c));
    const o = improve(kicked, cost, first >= 0, began + budget);
    const oc = cost(o);
    if (oc < bestCost - 1e-6) { bestCost = oc; best = o; }
  }
  return best;
}

/**
 * The best order when some stops are nailed by the courier: pins Map(place in the order -> stop). Only the free
 * stops move, the nailed keep their places. Started from each of the given orders (`seeds`: full orders, e.g. the
 * present one and a straight-line answer), then shaken and settled again while time allows.
 */
export function solveAround(n, stateOf, C0, C, pins, seeds = []) {
  const at = new Map([...pins].filter(([p, x]) => p >= 0 && p < n && x >= 0 && x < n));
  const nailed = new Set(at.values());
  const slots = [...Array(n).keys()].filter((p) => !at.has(p));
  const merge = (f) => {
    const o = new Array(n);
    for (const [p, x] of at) o[p] = x;
    slots.forEach((p, k) => (o[p] = f[k]));
    return o;
  };
  const cost = (f) => costOf(merge(f), stateOf, C0, C);
  // the best order with nothing nailed, turned so that the first nailed stop falls on its place: the way runs
  // on from it as before, and what lay before it is driven at the end (or the other way round)
  const open = search(n, stateOf, C0, C, -1);
  const [p0, x0] = [...at].sort((a, b) => a[0] - b[0])[0];
  const k = open.indexOf(x0);
  const turned = [open];
  if (k >= p0) turned.push(open.slice(k - p0).concat(open.slice(0, k - p0).reverse()));
  if (k + p0 < n) turned.push(open.slice(0, k + p0 + 1).reverse().concat(open.slice(k + p0 + 1)));
  const starts = [...turned, ...seeds].filter((s) => s.length === n).map((s) => s.filter((x) => !nailed.has(x)));
  if (!starts.length) starts.push([...Array(n).keys()].filter((x) => !nailed.has(x)));
  const began = Date.now();
  const budget = n <= 25 ? 600 : n <= 50 ? 1200 : 2400;
  let best = null, bestCost = Infinity;
  for (const [idx, f0] of starts.entries()) {
    // each start gets its share of the time
    const f = improve(f0, cost, false, began + (budget * (idx + 1)) / starts.length);
    const c = cost(f);
    if (c < bestCost) { bestCost = c; best = f; }
  }
  let seed = 4242;
  const rnd = (k) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % k);
  const m = best.length;
  while (Date.now() - began < budget * 1.5 && m >= 8) {
    const cut = [1 + rnd(m - 3), 0, 0];
    cut[1] = cut[0] + 1 + rnd(m - cut[0] - 2);
    cut[2] = cut[1] + 1 + rnd(m - cut[1] - 1);
    cut.sort((a, b) => a - b);
    const [a, b, c] = cut;
    if (!(a < b && b < c && c < m)) continue;
    const kicked = best.slice(0, a).concat(best.slice(b, c), best.slice(a, b), best.slice(c));
    const f = improve(kicked, cost, false, began + budget * 1.5);
    const fc = cost(f);
    if (fc < bestCost - 1e-6) { bestCost = fc; best = f; }
  }
  return merge(best);
}

function improve(order, cost, keepFirst, deadline) {
  let o = order.slice();
  let cur = cost(o);
  const n = o.length;
  const lo = keepFirst ? 1 : 0;
  let better = true;
  while (better && Date.now() < deadline) {
    better = false;
    // move a run of 1-3 stops elsewhere, either way round
    for (let len = 1; len <= 3 && !better; len++) {
      for (let i = lo; i + len <= n && !better; i++) {
        const run = o.slice(i, i + len), rest = o.slice(0, i).concat(o.slice(i + len));
        for (let j = lo; j <= rest.length && !better; j++) {
          if (j === i) continue;
          for (const r of len > 1 ? [run, run.slice().reverse()] : [run]) {
            const t = rest.slice(0, j).concat(r, rest.slice(j));
            const c = cost(t);
            if (c < cur - 1e-6) { o = t; cur = c; better = true; break; }
          }
        }
      }
    }
    // turn a stretch round
    for (let i = lo; i < n - 1 && !better; i++) {
      for (let j = i + 1; j < n && !better; j++) {
        const t = o.slice(0, i).concat(o.slice(i, j + 1).reverse(), o.slice(j + 1));
        const c = cost(t);
        if (c < cur - 1e-6) { o = t; cur = c; better = true; }
      }
    }
  }
  return o;
}

/** Every order of up to 14 stops, every direction at every stop: the very best one. */
export function exact(n, stateOf, C0, C, first = -1) {
  const states = [];
  stateOf.forEach((list, i) => list.forEach((s) => states.push({ i, s })));
  const S = states.length, full = (1 << n) - 1;
  const dp = new Float64Array((1 << n) * S).fill(Infinity);
  const from = new Int32Array((1 << n) * S).fill(-1);
  for (let k = 0; k < S; k++) if (first < 0 || states[k].i === first) dp[(1 << states[k].i) * S + k] = C0[states[k].s];
  for (let mask = 1; mask <= full; mask++) {
    for (let k = 0; k < S; k++) {
      const v = dp[mask * S + k];
      if (v === Infinity) continue;
      const sk = states[k].s;
      for (let m = 0; m < S; m++) {
        const j = states[m].i;
        if (mask & (1 << j)) continue;
        const nm = mask | (1 << j), c = v + C[sk][states[m].s];
        if (c < dp[nm * S + m]) { dp[nm * S + m] = c; from[nm * S + m] = k; }
      }
    }
  }
  let k = 0;
  for (let m = 1; m < S; m++) if (dp[full * S + m] < dp[full * S + k]) k = m;
  const order = [];
  for (let mask = full; mask; ) {
    order.push(states[k].i);
    const p = from[mask * S + k];
    mask &= ~(1 << states[k].i);
    k = p;
  }
  return order.reverse();
}
