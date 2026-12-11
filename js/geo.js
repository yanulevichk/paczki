// Small geometry helpers. Points are [lat, lon].
const RAD = Math.PI / 180;

/** Distance in metres. Equirectangular approximation: exact enough inside one city district. */
export function dist(a, b) {
  const x = (b[1] - a[1]) * RAD * Math.cos(((a[0] + b[0]) / 2) * RAD);
  const y = (b[0] - a[0]) * RAD;
  return Math.sqrt(x * x + y * y) * 6371000;
}

export function inPolygon(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [yi, xi] = poly[i], [yj, xj] = poly[j];
    if (yi > pt[0] !== yj > pt[0] && pt[1] < ((xj - xi) * (pt[0] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Shortest distance in metres from a point to the outline of a polygon. */
export function distToPolygon(pt, poly) {
  const k = Math.cos(pt[0] * RAD);
  const px = pt[1] * k, py = pt[0];
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = poly[j][1] * k, ay = poly[j][0], bx = poly[i][1] * k, by = poly[i][0];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
  }
  return best * RAD * 6371000;
}

/** The nearest point of a polygon's outline, seen from pt: { d: metres, x, y: metres east and north of pt }. */
export function nearestOnPolygon(pt, poly) {
  const k = Math.cos(pt[0] * RAD) * RAD * 6371000, m = RAD * 6371000;
  let best = { d: Infinity, x: 0, y: 0 };
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = (poly[j][1] - pt[1]) * k, ay = (poly[j][0] - pt[0]) * m;
    const bx = (poly[i][1] - pt[1]) * k, by = (poly[i][0] - pt[0]) * m;
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, (-ax * dx - ay * dy) / (dx * dx + dy * dy || 1)));
    const x = ax + t * dx, y = ay + t * dy, d = Math.hypot(x, y);
    if (d < best.d) best = { d, x, y };
  }
  return best;
}

// A border between two districts runs down the middle of a street: the houses on one side are of one district,
// the houses across the street of the other. The outlines were drawn by hand from pictures, so here and there
// the two drawings of one border street stand a few metres apart and a house falls between them, in neither.
// Such a house is given to the district whose outline is nearer, so long as it really lies between two of them
// (their outlines on opposite sides of it), not merely outside the area near a corner.
export const GAP_NEAR = 25; // the nearer outline at most this far
export const GAP_FAR = 70; // the outline on the other side at most this far

/** The index of the polygon a point belongs to, -1 for none: the one it lies in, or the nearer of two it lies between. */
export function polygonOf(pt, polys) {
  const i = polys.findIndex((p) => inPolygon(pt, p));
  if (i !== -1) return i;
  const near = polys.map((p, k) => ({ k, ...nearestOnPolygon(pt, p) })).sort((a, b) => a.d - b.d);
  const a = near[0];
  if (!a || a.d > GAP_NEAR) return -1;
  for (const b of near.slice(1)) {
    if (b.d > GAP_FAR) break;
    // the two outlines are on opposite sides when the directions to them differ by more than 110°
    if (a.d < 0.5 || (a.x * b.x + a.y * b.y) / (a.d * b.d || 1) < -0.34) return a.k;
  }
  return -1;
}

export function bounds(points) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [lat, lon] of points) {
    if (lat < s) s = lat;
    if (lat > n) n = lat;
    if (lon < w) w = lon;
    if (lon > e) e = lon;
  }
  return [[s, w], [n, e]];
}
