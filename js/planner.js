// Picks the parcels that lie closest together and puts their stops in a sensible order.
import { dist } from './geo.js';

const spotOf = (p) => Number(p.lat).toFixed(5) + ',' + Number(p.lon).toFixed(5);

/**
 * What makes two parcels one stop: the same street and house (and town, for a parcel that goes to another one).
 * A house that is not of the district may share street and number with one that is, or with a namesake in
 * another part of the town: its postcode tells it apart, or the spot itself when no postcode is known.
 * A point put on the map by hand without a house number is a stop of its own, wherever else such points lie.
 */
export const stopKey = (p) => {
  const house = p.s + '|' + p.n + (p.c ? '|' + p.c : '');
  if (!p.n) return house + '@' + spotOf(p);
  // a house of a district the app knows (p.zone) is one stop under its street and number, whoever's district it is:
  // the choice of "my district" changes what is said about the house, not where its notes are kept
  return p.far && !p.zone ? house + '|' + (p.pc || spotOf(p)) : house;
};

/** Parcels going to the same building form one stop. */
export function groupStops(parcels) {
  const map = new Map();
  for (const p of parcels) {
    const key = stopKey(p);
    let st = map.get(key);
    if (!st) {
      st = { key, street: p.s, num: p.n, city: p.c || '', pc: p.pc || '', lat: p.lat, lon: p.lon, count: 0, parcels: [], approx: false, rough: '', out: false, far: false, zone: p.zone || '' };
      map.set(key, st);
    }
    st.parcels.push(p);
    st.count++;
    st.approx = st.approx || !!p.approx;
    st.rough = st.rough || p.rough || ''; // the house was not found: the point shows only about where it is
    st.out = st.out || !!p.out;
    st.far = st.far || !!p.far; // not of the district at all
  }
  return [...map.values()];
}

export function matrixOf(points) {
  return points.map((a) => points.map((b) => dist(a, b)));
}

/**
 * Order of visiting for a cost matrix (may be asymmetric, e.g. driving times).
 * Open path: it does not return to the start. With fixedFirst, index 0 stays first.
 * Nearest-neighbour start, then 2-opt reversals and single-stop moves until nothing improves.
 */
export function optimizeOrder(M, fixedFirst = false) {
  const n = M.length;
  if (n <= 2) return [...Array(n).keys()];
  const cost = (o) => {
    let s = 0;
    for (let i = 1; i < o.length; i++) s += M[o[i - 1]][o[i]];
    return s;
  };
  const nearestFirst = (start) => {
    const o = [start];
    const used = new Uint8Array(n);
    used[start] = 1;
    for (let k = 1; k < n; k++) {
      const last = o[k - 1];
      let b = -1, bd = Infinity;
      for (let j = 0; j < n; j++) if (!used[j] && M[last][j] < bd) { bd = M[last][j]; b = j; }
      used[b] = 1;
      o.push(b);
    }
    return o;
  };
  // few stops: every order is weighed and the very best is taken
  if (fixedFirst && n <= 13) return exactFrom0(M);
  const improve = (o) => {
    const lo = fixedFirst ? 1 : 0;
    let best = cost(o);
    for (let pass = 0, improved = true; improved && pass < 40; pass++) {
      improved = false;
      // a run of two or three stops moved elsewhere whole, either way round
      for (let len = 2; len <= 3; len++) {
        for (let i = lo; i + len <= n; i++) {
          const seg = o.slice(i, i + len);
          const rest = o.slice(0, i).concat(o.slice(i + len));
          for (let j = lo; j <= rest.length; j++) {
            if (j === i) continue;
            for (const s of [seg, [...seg].reverse()]) {
              const cand = rest.slice(0, j).concat(s, rest.slice(j));
              const c = cost(cand);
              if (c < best - 1e-9) { o = cand; best = c; improved = true; break; }
            }
            if (improved) break;
          }
          if (improved) break;
        }
        if (improved) break;
      }
      if (improved) continue;
      for (let i = lo; i < n - 1; i++) {
        for (let j = i + 1; j < n; j++) {
          const cand = o.slice(0, i).concat(o.slice(i, j + 1).reverse(), o.slice(j + 1));
          const c = cost(cand);
          if (c < best - 1e-9) { o = cand; best = c; improved = true; }
        }
      }
      for (let i = lo; i < n; i++) {
        for (let j = lo; j < n; j++) {
          if (i === j) continue;
          const cand = o.slice();
          const [x] = cand.splice(i, 1);
          cand.splice(j, 0, x);
          const c = cost(cand);
          if (c < best - 1e-9) { o = cand; best = c; improved = true; }
        }
      }
    }
    return { o, best };
  };

  if (fixedFirst) {
    // from the start, the way may go first to any of the nearest few stops: each is tried, the shortest kept
    const nearestFirstVia = (second) => {
      const o = nearestFirst(second).filter((x) => x !== 0);
      return [0, ...o];
    };
    const seconds = [...Array(n).keys()].slice(1).sort((a, b) => M[0][a] - M[0][b]).slice(0, n <= 60 ? 6 : 1);
    let win = improve(nearestFirst(0));
    for (const s of seconds) {
      const r = improve(nearestFirstVia(s));
      if (r.best < win.best - 1e-9) win = r;
    }
    return win.o;
  }
  // free start: a good open path begins at an outlying stop, so try the most remote few
  const remote = [...Array(n).keys()]
    .map((i) => ({ i, far: M[i].reduce((s, v) => s + v, 0) }))
    .sort((a, b) => b.far - a.far)
    .slice(0, Math.min(n, 5))
    .map((x) => x.i);
  let win = null;
  for (const start of remote) {
    const r = improve(nearestFirst(start));
    if (!win || r.best < win.best) win = r;
  }
  return win.o;
}

/**
 * Order of visiting where some stops are nailed to their places by the courier ("the big box third").
 * pins: Map(position in the order -> node). With fixedFirst node 0 is the start and stays at position 0.
 * The free stops are put in the best order found around the nailed ones: a good order of the free stops alone,
 * the nailed ones put in, then the free stops moved about (single moves and reversals) while every nailed one
 * keeps its place. → node indices, length n
 */
export function optimizeAround(M, pins, fixedFirst = false) {
  const n = M.length;
  const at = new Map();
  for (const [pos, node] of pins) if (pos >= 0 && pos < n && !(fixedFirst && (pos === 0 || node === 0))) at.set(pos, node);
  if (!at.size) return optimizeOrder(M, fixedFirst);
  const nailed = new Set(at.values());
  const free = [...Array(n).keys()].filter((i) => !nailed.has(i));
  // the free stops on their own first
  const sub = free.map((a) => free.map((b) => M[a][b]));
  let F = optimizeOrder(sub, fixedFirst && free[0] === 0).map((i) => free[i]);
  const slots = [...Array(n).keys()].filter((p) => !at.has(p));
  const merge = (f) => {
    const o = new Array(n);
    for (const [p, node] of at) o[p] = node;
    for (let k = 0; k < slots.length; k++) o[slots[k]] = f[k];
    return o;
  };
  const cost = (f) => {
    const o = merge(f);
    let s = 0;
    for (let i = 1; i < n; i++) s += M[o[i - 1]][o[i]];
    return s;
  };
  const lo = fixedFirst ? 1 : 0;
  const m = F.length;
  let best = cost(F);
  for (let pass = 0, improved = true; improved && pass < 30; pass++) {
    improved = false;
    for (let i = lo; i < m - 1; i++) {
      for (let j = i + 1; j < m; j++) {
        const cand = F.slice(0, i).concat(F.slice(i, j + 1).reverse(), F.slice(j + 1));
        const c = cost(cand);
        if (c < best - 1e-9) { F = cand; best = c; improved = true; }
      }
    }
    for (let i = lo; i < m; i++) {
      for (let j = lo; j < m; j++) {
        if (i === j) continue;
        const cand = F.slice();
        const [x] = cand.splice(i, 1);
        cand.splice(j, 0, x);
        const c = cost(cand);
        if (c < best - 1e-9) { F = cand; best = c; improved = true; }
      }
    }
  }
  return merge(F);
}

/** The shortest open path from stop 0 through all the others, found by weighing every order (Held–Karp). */
function exactFrom0(M) {
  const n = M.length;
  const k = n - 1; // stops besides the start
  const full = (1 << k) - 1;
  const cost = new Float64Array((full + 1) * k).fill(Infinity);
  const from = new Int8Array((full + 1) * k).fill(-1);
  for (let j = 0; j < k; j++) cost[(1 << j) * k + j] = M[0][j + 1];
  for (let mask = 1; mask <= full; mask++) {
    for (let j = 0; j < k; j++) {
      const here = cost[mask * k + j];
      if (!(mask & (1 << j)) || here === Infinity) continue;
      for (let t = 0; t < k; t++) {
        if (mask & (1 << t)) continue;
        const next = mask | (1 << t);
        const c = here + M[j + 1][t + 1];
        if (c < cost[next * k + t]) { cost[next * k + t] = c; from[next * k + t] = j; }
      }
    }
  }
  let end = 0;
  for (let j = 1; j < k; j++) if (cost[full * k + j] < cost[full * k + end]) end = j;
  const back = [];
  for (let mask = full, j = end; j >= 0; ) {
    back.push(j + 1);
    const p = from[mask * k + j];
    mask &= ~(1 << j);
    j = p;
  }
  return [0, ...back.reverse()];
}

export function pathLength(points) {
  let s = 0;
  for (let i = 1; i < points.length; i++) s += dist(points[i - 1], points[i]);
  return s;
}

/** Order stops by straight-line distance. `start` ([lat, lon]) pins where the route begins. */
export function orderStops(stops, start = null) {
  const pts = stops.map((s) => [s.lat, s.lon]);
  let order;
  if (start) order = optimizeOrder(matrixOf([start, ...pts]), true).slice(1).map((i) => i - 1);
  else order = optimizeOrder(matrixOf(pts), false);
  const ordered = order.map((i) => stops[i]);
  return { stops: ordered, length: pathLength(ordered.map((s) => [s.lat, s.lon])) };
}

function spanningTree(pts) {
  const n = pts.length;
  if (n < 2) return 0;
  const inTree = new Uint8Array(n);
  const d = new Float64Array(n).fill(Infinity);
  d[0] = 0;
  let total = 0;
  for (let k = 0; k < n; k++) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!inTree[i] && (u === -1 || d[i] < d[u])) u = i;
    inTree[u] = 1;
    total += d[u];
    for (let v = 0; v < n; v++) if (!inTree[v]) { const w = dist(pts[u], pts[v]); if (w < d[v]) d[v] = w; }
  }
  return total;
}

/**
 * Choose `want` parcels whose stops lie closest together.
 * Every stop is tried as the heart of a group: take the nearest stops until the count is reached,
 * move the centre to the middle of what was taken and repeat. Groups are then compared by how
 * short their route is. Returns up to `variants` clearly different groups, best first.
 * With `anchor` ([lat, lon]) only the group around that point is built.
 */
export function pickClusters(stops, want, { anchor = null, variants = 4 } = {}) {
  const total = stops.reduce((s, x) => s + x.count, 0);
  const target = Math.min(want, total);
  if (!stops.length || target <= 0) return [];
  const pts = stops.map((s) => [s.lat, s.lon]);

  const fill = (center) => {
    const near = stops.map((s, i) => ({ i, d: dist(center, pts[i]) })).sort((a, b) => a.d - b.d);
    const sel = [];
    let cum = 0, reach = 0;
    for (const { i, d } of near) {
      if (cum >= target) break;
      if (cum + stops[i].count <= target) { sel.push(i); cum += stops[i].count; reach = Math.max(reach, d); }
      else if (d > reach * 1.5 + 80) break; // a stop too big for the room left: look a little further, not across the district
    }
    return { sel: sel.sort((a, b) => a - b), cum };
  };

  const seen = new Map();
  for (const seed of anchor ? [anchor] : pts) {
    let center = seed, cur = null;
    for (let it = 0; it < (anchor ? 1 : 5); it++) {
      const f = fill(center);
      if (cur && f.sel.join() === cur.sel.join()) break;
      cur = f;
      let la = 0, lo = 0, w = 0;
      for (const i of cur.sel) { la += pts[i][0] * stops[i].count; lo += pts[i][1] * stops[i].count; w += stops[i].count; }
      if (!w) break;
      center = [la / w, lo / w];
    }
    if (!cur || !cur.sel.length) continue;
    const key = cur.sel.join();
    if (!seen.has(key)) seen.set(key, { idx: cur.sel, count: cur.cum, tree: spanningTree(cur.sel.map((i) => pts[i])) });
  }

  let list = [...seen.values()];
  if (!list.length) return [];
  const fullest = Math.max(...list.map((c) => c.count));
  list = list.filter((c) => c.count === fullest).sort((a, b) => a.tree - b.tree).slice(0, 12);

  const routed = list
    .map((c) => ({ ...c, route: orderStops(c.idx.map((i) => stops[i])) }))
    .sort((a, b) => a.route.length - b.route.length);

  const overlap = (a, b) => {
    const A = new Set(a);
    const both = b.filter((x) => A.has(x)).length;
    return both / (a.length + b.length - both);
  };
  const out = [];
  for (const c of routed) {
    if (out.every((o) => overlap(o.idx, c.idx) < 0.6)) out.push(c);
    if (out.length >= variants) break;
  }
  return out.map((c) => ({ stops: c.route.stops, count: c.count, length: c.route.length }));
}
