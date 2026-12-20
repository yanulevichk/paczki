// Route check: does the phone's planner make runs a courier would call sensible?
// For each district: picks a day of houses from data/district.json (fixed seed, so runs repeat), plans the run from
// the depot exactly as the app does (js/roads.js, all on this machine) and looks for what a courier would curse:
//   - coming back to a street already done (the street split into several visits)
//   - driving past a house that is delivered later
//   - a leg far longer by road than the stops are apart
// and compares with the way a courier does it by hand: street after street, houses in number order.
// Writes design/routes/<district>.html (the map, nothing loaded from the web) and prints a summary.
//   node tools/route-check.mjs [houses per run, default 120] [seed]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Roads } from '../js/roads.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const N = Number(process.argv[2]) || 120;
let seed = Number(process.argv[3]) || 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

const db = JSON.parse(await readFile(path.join(root, 'data/district.json'), 'utf8'));
const roads = new Roads(JSON.parse(await readFile(path.join(root, 'data/roads.json'), 'utf8')));
const start = { depot: [db.depot.lat, db.depot.lon] };
const KX = roads.KX, KY = roads.KY;
const apart = (a, b) => Math.hypot((a.lon - b.lon) * KX, (a.lat - b.lat) * KY);

// every address with its district: rows are [number, lat, lon, 1 if the first district, district number]
const houses = [];
for (const s of db.streets) for (const a of s.a) {
  const z = a[4] || a[3] || 0;
  if (z) houses.push({ street: s.n, num: a[0], lat: a[1], lon: a[2], zone: db.zones[z - 1].id });
}
const numOf = (h) => parseInt(h.num, 10) || 0;

async function cost(stops, order) {
  const list = order.map((i) => stops[i]);
  const p = await roads.plan(list, start, { keep: true });
  const legs = roads.legs(p, list, start);
  return { seconds: p.seconds, meters: legs.reduce((s, l) => s + (l ? l.meters : 0), 0), legs, p, list };
}

/** By hand: the nearest street not yet done, its houses in number order from the nearer end. */
function byHand(stops) {
  const streets = new Map();
  stops.forEach((s, i) => { if (!streets.has(s.street)) streets.set(s.street, []); streets.get(s.street).push(i); });
  for (const l of streets.values()) l.sort((a, b) => numOf(stops[a]) - numOf(stops[b]));
  let at = { lat: start.depot[0], lon: start.depot[1] };
  const out = [];
  while (streets.size) {
    let best = null;
    for (const [n, l] of streets) for (const end of [0, l.length - 1]) {
      const d = apart(at, stops[l[end]]);
      if (!best || d < best.d) best = { d, n, rev: end > 0 };
    }
    const l = streets.get(best.n);
    out.push(...(best.rev ? l.slice().reverse() : l));
    at = stops[out[out.length - 1]];
    streets.delete(best.n);
  }
  return out;
}

/** What a courier would curse in an order. */
function faults(list, legs) {
  const found = [];
  // a street split into visits: count the visits of each street
  const visits = new Map();
  list.forEach((s, k) => {
    if (k && list[k - 1].street === s.street) return;
    if (!visits.has(s.street)) visits.set(s.street, []);
    visits.get(s.street).push(k + 1);
  });
  for (const [street, ks] of visits) if (ks.length > 1) {
    // only a real comeback: the visits are near each other, not two ends of a long street
    const visit = (k) => ks.filter((v) => v <= k + 1).length; // which visit stop k belongs to
    const pts = list.map((s, k) => ({ s, v: visit(k) })).filter((x) => x.s.street === street);
    const gap = Math.min(...pts.flatMap((a) => pts.filter((b) => b.v !== a.v).map((b) => apart(a.s, b.s))));
    if (gap < 150) found.push({ kind: 'street', text: `${street}: заезжает ${ks.length} раза (№${ks.join(', №')})`, at: ks });
  }
  // driving past a house delivered later, on the same street, within 20 m of the van's way
  legs.forEach((leg, k) => {
    if (!leg || leg.walk || leg.line.length < 2) return;
    const xy = leg.line.map(([la, lo]) => [(lo - roads.lo0) * KX, (la - roads.la0) * KY]);
    for (let j = k + 2; j < list.length; j++) {
      const s = list[j];
      if (s.street !== list[k].street && s.street !== (list[k - 1] || {}).street) continue;
      const [px, py] = [(s.lon - roads.lo0) * KX, (s.lat - roads.la0) * KY];
      let d = Infinity;
      for (let i = 1; i < xy.length; i++) {
        const [ax, ay] = xy[i - 1], [bx, by] = xy[i];
        const dx = bx - ax, dy = by - ay;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
        d = Math.min(d, Math.hypot(px - ax - t * dx, py - ay - t * dy));
      }
      if (d < 20 && j - k > 3) { found.push({ kind: 'past', text: `по пути к №${k + 1} едет мимо ${s.street} ${s.num} (будет №${j + 1})`, at: [k + 1, j + 1] }); break; }
    }
  });
  // a leg much longer by road than the houses are apart (from where the van stands: after a walk it stayed behind)
  let van = -1;
  legs.forEach((leg, k) => {
    if (leg && !leg.walk && k && van >= 0) {
      const d = apart(list[k - 1], list[k]), dv = apart(list[van], list[k]);
      if (leg.meters > 600 && leg.meters > 4 * d) found.push({ kind: 'detour', text: `№${k} → №${k + 1}: ${Math.round(leg.meters)} м по дороге, а дома в ${Math.round(d)} м друг от друга` + (van !== k - 1 ? ` (бус стоит у №${van + 1}, ${Math.round(dv)} м)` : '') + ` [${list[k - 1].street} ${list[k - 1].num} → ${list[k].street} ${list[k].num}, разворотов ${leg.uturns}]`, at: [k, k + 1] });
    }
    if (!leg || !leg.walk) van = k;
  });
  return found;
}

function mapHtml(zone, list, legs, flags, sum) {
  // everything drawn once in metres (svg units) and shown whole, then cut out round every place found
  const X = (lon) => (lon - roads.lo0) * KX, Y = (lat) => (lat - roads.la0) * KY;
  const xs = list.map((s) => X(s.lon)), ys = list.map((s) => Y(s.lat));
  const pad = 250;
  const x0 = Math.min(...xs) - pad, x1 = Math.max(...xs) + pad, y0 = Math.min(...ys) - pad, y1 = Math.max(...ys) + pad;
  const P = (x, y) => `${(x - x0).toFixed(1)},${(y1 - y).toFixed(1)}`;
  const streets = [];
  for (let e = 0; e < roads.E; e++) {
    const g = roads.geo[e];
    if (g.every((v, i) => (i % 2 ? v < y0 || v > y1 : v < x0 || v > x1))) continue;
    const pts = [];
    for (let i = 0; i < g.length; i += 2) pts.push(P(g[i], g[i + 1]));
    streets.push(`<polyline points="${pts.join(' ')}" class="r${Math.min(roads.cls[e], 4)}"/>`);
  }
  const lineOf = (leg) => leg.line.map(([la, lo]) => P(X(lo), Y(la))).join(' ');
  const run = legs.map((leg, k) => (leg ? `<polyline points="${lineOf(leg)}" class="${leg.walk ? 'walk' : 'drive'}"><title>к №${k + 1}</title></polyline>` : ''));
  const bad = new Set(flags.flatMap((f) => f.at));
  const dots = list.map((s, k) => {
    const [x, y] = P(X(s.lon), Y(s.lat)).split(',');
    return `<g class="stop${bad.has(k + 1) ? ' bad' : ''}" transform="translate(${x},${y})"><title>№${k + 1} ${s.street} ${s.num}</title><circle r="13"/><text dy="4.5">${k + 1}</text></g>`;
  });
  const [dx, dy] = P(X(start.depot[1]), Y(start.depot[0])).split(',');
  const W = x1 - x0, H = y1 - y0;
  // the leg a place is about, drawn red over the rest
  const legOf = (f) => (f.kind === 'detour' ? f.at[1] - 1 : f.kind === 'past' ? f.at[0] - 1 : -1);
  const crops = flags.map((f) => {
    const pts = f.at.map((n) => [X(list[n - 1].lon) - x0, y1 - Y(list[n - 1].lat)]);
    const leg = legs[legOf(f)];
    if (leg) for (const [la, lo] of leg.line) pts.push([X(lo) - x0, y1 - Y(la)]);
    let [a0, b0, a1, b1] = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
    const size = Math.max(a1 - a0, b1 - b0, 350) + 200;
    const cx = (a0 + a1) / 2, cy = (b0 + b1) / 2;
    const hl = leg ? `<polyline points="${lineOf(leg)}" class="hl"/>` : '';
    return `<figure><figcaption>${f.text}</figcaption><svg viewBox="${(cx - size / 2).toFixed(0)} ${(cy - size / 2).toFixed(0)} ${size.toFixed(0)} ${size.toFixed(0)}"><use href="#base"/>${hl}<use href="#dots"/></svg></figure>`;
  });
  return `<!DOCTYPE html><html lang="ru"><meta charset="utf-8"><title>Маршрут ${zone.mark} (${zone.id})</title>
<style>
body{margin:0;background:#15171a;color:#e8e6e1;font:15px/1.45 system-ui,sans-serif}
header{padding:14px 18px;max-width:900px}
h1{font-size:20px;margin:0 0 6px} h2{font-size:17px;margin:22px 18px 8px}
svg{display:block;background:#1d2024}
.whole{width:100%;height:auto;max-height:92vh}
.places{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px;padding:0 18px 30px}
figure{margin:0} figcaption{margin-bottom:6px;font-size:14px} figure svg{width:100%;height:auto;border-radius:8px}
polyline{fill:none;stroke-linejoin:round;stroke-linecap:round}
.r0,.r1{stroke:#5a5f66;stroke-width:9}.r2{stroke:#4a4f55;stroke-width:6}.r3,.r4{stroke:#3a3e44;stroke-width:4}
.drive{stroke:#f5c518;stroke-width:5;opacity:.8}.walk{stroke:#8fd3ff;stroke-width:3;stroke-dasharray:6 6}
.hl{stroke:#ff5449;stroke-width:7}
.stop circle{fill:#15171a;stroke:#f5c518;stroke-width:3}.stop text{fill:#fff;font:700 12px system-ui;text-anchor:middle}
.stop.bad circle{fill:#b3261e;stroke:#ffb4ab}
.depot{fill:#8fd3ff}
</style>
<header><h1>Район ${zone.mark} (${zone.id}): ${list.length} домов</h1>
<div>Приложение: <b>${(sum.app.meters / 1000).toFixed(1)} км</b>, ${Math.round(sum.app.seconds / 60)} мин. Улица за улицей вручную: ${(sum.hand.meters / 1000).toFixed(1)} км, ${Math.round(sum.hand.seconds / 60)} мин.</div>
<div>Жёлтое: едет бус. Голубой пунктир: идёт пешком, бус ждёт. Красный кружок: место из списка ниже. Синяя точка: склад.</div>
</header>
<svg class="whole" viewBox="0 0 ${W.toFixed(0)} ${H.toFixed(0)}">
<defs><g id="base">${streets.join('')}${run.join('')}<circle class="depot" cx="${dx}" cy="${dy}" r="14"/></g><g id="dots">${dots.join('')}</g></defs>
<use href="#base"/><use href="#dots"/>
</svg>
<h2>${flags.length ? 'Подозрительные места' : 'Подозрительных мест нет'}</h2>
<div class="places">${crops.join('\n')}</div>
</html>`;
}
await mkdir(path.join(root, 'design/routes'), { recursive: true });
const report = [];
for (const zone of db.zones) {
  const mark = db.zones.indexOf(zone) + 1;
  zone.mark = zone.mark || String(mark);
  const pool = houses.filter((h) => h.zone === zone.id);
  const pick = [];
  const taken = new Set();
  while (pick.length < Math.min(N, pool.length)) {
    const h = pool[Math.floor(rnd() * pool.length)];
    const key = h.street + '|' + h.num;
    if (taken.has(key)) continue;
    taken.add(key);
    pick.push(h);
  }
  const t0 = Date.now();
  const plan = await roads.plan(pick, start, {});
  const took = Date.now() - t0;
  const app = await cost(pick, plan.order);
  const hand = await cost(pick, byHand(pick));
  const flags = faults(app.list, app.legs);
  const handFlags = faults(hand.list, hand.legs);
  const sum = { app, hand };
  await writeFile(path.join(root, `design/routes/${zone.id}.html`), mapHtml(zone, app.list, app.legs, flags, sum));
  report.push({
    zone: zone.id, houses: pick.length, ms: took,
    appKm: +(app.meters / 1000).toFixed(2), appMin: Math.round(app.seconds / 60),
    handKm: +(hand.meters / 1000).toFixed(2), handMin: Math.round(hand.seconds / 60),
    comebacks: flags.filter((f) => f.kind === 'street').length, past: flags.filter((f) => f.kind === 'past').length,
    detours: flags.filter((f) => f.kind === 'detour').length, handFaults: handFlags.length,
    uturns: app.legs.reduce((s, l) => s + (l ? l.uturns : 0), 0),
  });
  console.log(`\n== ${zone.id} ==`);
  for (const f of flags) console.log('  ' + f.text);
}
console.table(report);
