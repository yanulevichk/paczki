// node --test tools/test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { AddressDb, parseHouse, editDistance } from '../js/addressdb.js';
import { readLabelText, decide, resolveFields, findParcelCode } from '../js/matcher.js';
import { groupStops, stopKey, pickClusters, orderStops, optimizeOrder, pathLength } from '../js/planner.js';
import { dist } from '../js/geo.js';
import { holdsFlat, doorFor, doorName } from '../js/doors.js';
import { Plan } from '../js/plan.js';

const db = new AddressDb(JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8')));
const plan = new Plan(JSON.parse(await readFile(new URL('../data/map.json', import.meta.url), 'utf8')), { polygon: db.polygon });
const read = (text) => decide(readLabelText(text, db).candidates);
const addr = (r) => `${r.best.street.name} ${r.best.num}${r.best.apt ? ' m ' + r.best.apt : ''}`;

test('edit distance', () => {
  assert.equal(editDistance('SIELECKA', 'SIELECKA'), 0);
  assert.equal(editDistance('SIE1ECKA', 'SIELECKA'), 1);
  assert.equal(editDistance('SIELCEKA', 'SIELECKA'), 1); // transposition
  assert.equal(editDistance('ABC', 'XYZQQ', 1), 2); // gives up early
});

test('clean label with sender and recipient', () => {
  const r = read(`NADAWCA: Sklep XYZ Sp. z o.o.
ul. Polna 5, 05-500 Piaseczno
ODBIORCA:
Jan Kowalski
ul. Sielecka 10/25
00-738 Warszawa
tel. 600 123 456`);
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Sielecka 10 m 25');
});

test('street printed without first name and without ul.', () => {
  const r = read('MARIA NOWAK\nGAGARINA 15 M 4\n00-753 WARSZAWA');
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Jurija Gagarina 15 m 4');
});

test('diacritics lost and one misread character', () => {
  assert.equal(addr(read('Stepinska 6/8 m.12\n00-739 Warszawa')), 'Stępińska 6/8 m 12');
  assert.equal(addr(read('SIE1ECKA 26A')), 'Sielecka 26A');
  assert.equal(addr(read('ul.Podchorazych 75/77 lok. 3')), 'Podchorążych 75/77 m 3');
});

test('building numbers that contain a slash', () => {
  assert.equal(addr(read('Czerska 8/10')), 'Czerska 8/10');
  assert.equal(addr(read('Czerska 8/10/5')), 'Czerska 8/10 m 5');
  assert.equal(addr(read('Belwederska 20/22 m 15')), 'Belwederska 20/22 m 15');
  assert.equal(addr(read('Zakrzewska 14A/3')), 'Zakrzewska 14A m 3');
});

test('a surname that is also a street does not win', () => {
  const r = read('Anna Górska\nChełmska 20/7\n00-724 Warszawa');
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Chełmska 20 m 7');
});

test('sender street from another town loses to the recipient', () => {
  const r = read(`Nadawca: Parkowa 9
05-500 Piaseczno
Odbiorca: Zakrzewska 14A m 3
00-737 Warszawa`);
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Zakrzewska 14A m 3');
});

test('street without a number asks for the number', () => {
  assert.equal(read('ul. Iwicka\n00-735 Warszawa').status, 'number');
  assert.equal(read('Sielecka 00-738 Warszawa').status, 'number');
});

test('number that is not in the base asks to choose', () => {
  const r = read('Sielecka 12/3');
  assert.equal(r.status, 'choose');
  assert.equal(r.best.num, '12');
  assert.equal(r.best.apt, '3');
});

test('nothing from the district', () => {
  assert.equal(read('DHL EXPRESS 1234567890\nJOHN SMITH\nBERLIN').status, 'none');
  assert.equal(read('').status, 'none');
});

test('avenue with prefix', () => {
  assert.equal(addr(read('al. Polski Walczącej 2')), 'Aleja Polski Walczącej 2');
});

// What the on-device reader really returned for a GLS label, misreadings included; only the address differs.
const gls = (line1, line2, zip = '00-738') => `EL AE 5
Your OLS Tracka 10
ZFAGXU9Y
Sekcja
549038892861
PL5400 xx 11122026 | 0s«3 2.74 kg 1
AA   ${zip.replace('-', ' — ')}
ŁY RTG 11122024 | 2.243
DOMAR RIAA URITRU KRUK)    FF 8 |
Odblorca          Cust-Rel       33  ł
KINGA BAK — TADLA                                      BE     |
${line1}                                 PO
${line2}            8
Kontakt:                     E
Telefon:                     |!
Uwagi 376620011               4
Ret:  1483915237
Intormacje o ochronie danych osobowych w Gruple GLS znajduja sie na stronie 7
373152210060186454`;

test('GLS label: the form itself never passes for a street', () => {
  // "Track ID" read as "Tracka 10" used to match Turecka
  assert.equal(read(gls('Omulewska 26/79, Warsaw', 'PL 04-128 WARSZAWA', '04-128')).status, 'none');
  assert.equal(read('Your GLS Tracka 10').status, 'none');
  assert.equal(read('Telefon: 5\nKontakt 12\nUwagi 3\nSekcja 0').status, 'none');
});

test('GLS label with an address of the district', () => {
  let r = read(gls('Sielecka 10/25, Warszawa', 'PL 00-738 WARSZAWA'));
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Sielecka 10 m 25');
  r = read(gls('Ul.chelmska 20, Warszawa', 'PL 00-724 WARSZAWA', '00-724'));
  assert.equal(addr(r), 'Chełmska 20');
  r = read(gls('GAGARINA 15, Warsaw', 'PL 00-753 WARSZAWA', '00-753'));
  assert.equal(addr(r), 'Jurija Gagarina 15');
  // two misread letters are forgiven when the house and the postcode agree
  r = read(gls('Sie1ecxa 10, Warszawa', 'PL 00-738 WARSZAWA'));
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Sielecka 10');
});

test('a misread name alone is not enough', () => {
  assert.equal(read('Sie1ecxa 999').status, 'none'); // no such house, no postcode, no "ul."
  assert.equal(read('Sie1ecxa 999\n00-738 Warszawa').status, 'choose'); // the postcode vouches for the district
  assert.equal(read('ul. Sie1ecka 999').status, 'choose');
});

test('a street of the district with a postcode from elsewhere is never taken silently', () => {
  const r = read('Jan Nowak\nGórska 7\n05-500 Piaseczno');
  assert.notEqual(r.status, 'ok');
  assert.equal(r.best.pcBad, true);
  assert.equal(resolveFields({ found: true, street: 'Górska', building: '7', postcode: '05-500', city: 'Warszawa' }, db).status, 'choose');
  assert.equal(resolveFields({ found: true, street: 'Górska', building: '7', postcode: '05-500', city: 'Piaseczno' }, db).status, 'outside');
  assert.equal(resolveFields({ found: true, street: 'Górska', building: '7', postcode: '00-740', city: 'Warsaw' }, db).status, 'ok');
});

test('the sender block does not win over the recipient', () => {
  const r = read(`Nadawca
Sklep ABC
Sielecka 10
00-738 Warszawa
Odbiorca
Jan Nowak
Chełmska 20/7
00-724 Warszawa`);
  assert.equal(addr(r), 'Chełmska 20 m 7');
  // the sender lives in the district, the recipient does not: never added without asking
  const s = read(`Nadawca:
Sklep ABC
Sielecka 10
00-738 Warszawa
Odbiorca
Jan Nowak
Polanki 20`);
  assert.equal(s.status, 'choose');
  assert.equal(s.best.sender, true);
});

test('postcodes and towns', () => {
  assert.equal(db.knowsPostcode('00-738'), true);
  assert.equal(db.knowsPostcode('00-799'), true); // same part of the city as the district's own codes
  assert.equal(db.knowsPostcode('03-840'), false);
  assert.equal(db.knowsPostcode('96-315'), false);
  for (const town of ['Warszawa', 'WARSZAWA', 'Warsaw', 'W-wa', 'Warszawa Mokotów', '']) assert.equal(db.isHomeCity(town), true, town);
  for (const town of ['Piaseczno', 'Duchnów', 'Wiskitki', 'Kraków']) assert.equal(db.isHomeCity(town), false, town);
});

test('parcel number', () => {
  assert.equal(findParcelCode(gls('Sielecka 10', 'PL 00-738 WARSZAWA')), '549038892861');
  assert.equal(findParcelCode('373152210060186454\n376620011'), ''); // a barcode and a phone are not it
  assert.equal(findParcelCode('nr 549038892861.'), '549038892861');
});

test('parseHouse details', () => {
  const st = db.byName.get('Sielecka');
  assert.deepEqual(parseHouse(' 10 M 25', st).num, '10');
  assert.deepEqual(parseHouse(' 10 M 25', st).apt, '25');
  assert.deepEqual(parseHouse(' 10M25', st).apt, '25');
  assert.deepEqual(parseHouse(' 10 LOK. 7A', st).apt, '7A');
  assert.equal(parseHouse(' 26 A', st).num, '26A');
  assert.equal(parseHouse(' 10 WARSZAWA', st).num, '10');
  assert.equal(parseHouse(' WARSZAWA', st), null);
  assert.equal(parseHouse(' 00-738 WARSZAWA', st), null);
  assert.equal(parseHouse(' NR 48A', st).num, '48A');
});

test('structured fields (Claude)', () => {
  let r = resolveFields({ found: true, street: 'Gagarina', building: '15', apartment: '4' }, db);
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Jurija Gagarina 15 m 4');
  r = resolveFields({ found: true, street: 'ul. Sielecka', building: '10/25', apartment: '' }, db);
  assert.equal(addr(r), 'Sielecka 10 m 25');
  r = resolveFields({ found: true, street: 'Czerska', building: '8/10', apartment: '12' }, db);
  assert.equal(addr(r), 'Czerska 8/10 m 12');
  assert.equal(resolveFields({ found: true, street: 'Puławska', building: '12' }, db).status, 'outside');
  assert.equal(resolveFields({ found: false, street: '' }, db).status, 'none');
  assert.equal(resolveFields({ found: true, street: 'Iwicka', building: '' }, db).status, 'number');
  assert.equal(resolveFields({ found: true, street: 'Sielecka', building: '12' }, db).status, 'choose');
});

test('manual suggestions', () => {
  const s = db.suggest('siel 10');
  assert.equal(s[0].street.name, 'Sielecka');
  assert.equal(s[0].num, '10');
  assert.equal(db.suggest('gag')[0].street.name, 'Jurija Gagarina');
  assert.equal(db.suggest('czerska 8/10')[0].num, '8/10');
  const flat = db.suggest('sielecka 10/25')[0];
  assert.equal(flat.num, '10');
  assert.equal(flat.apt, '25');
  assert.equal(db.suggest('xyzq').length, 0);
});

test('every street is reachable by its own name', () => {
  for (const st of db.streets) assert.equal(db.findStreet(st.name)?.street, st, st.name);
});

// ---- planner ----
const mk = (id, lat, lon, count = 1) => ({ key: id, street: id, num: '', lat, lon, count, parcels: [] });

test('picks the dense group, not the scattered one', () => {
  const stops = [];
  for (let i = 0; i < 12; i++) stops.push(mk('dense' + i, 52.205 + (i % 4) * 0.0003, 21.04 + Math.floor(i / 4) * 0.0004));
  for (let i = 0; i < 12; i++) stops.push(mk('far' + i, 52.203 + i * 0.0009, 21.03 + (i % 3) * 0.006));
  const [best] = pickClusters(stops, 10);
  assert.equal(best.count, 10);
  assert.ok(best.stops.every((s) => s.key.startsWith('dense')));
});

test('counts parcels, not stops, and never exceeds the request', () => {
  const stops = [mk('a', 52.2050, 21.0400, 5), mk('b', 52.2051, 21.0401, 4), mk('c', 52.2052, 21.0402, 3), mk('d', 52.2090, 21.0500, 1)];
  const [best] = pickClusters(stops, 9);
  assert.equal(best.count, 9);
  assert.deepEqual(best.stops.map((s) => s.key).sort(), ['a', 'b']);
  assert.equal(pickClusters(stops, 100)[0].count, 13);
  assert.equal(pickClusters([], 10).length, 0);
});

test('anchored pick stays around the anchor', () => {
  const stops = [];
  for (let i = 0; i < 10; i++) stops.push(mk('w' + i, 52.205, 21.030 + i * 0.0002));
  for (let i = 0; i < 10; i++) stops.push(mk('e' + i, 52.205, 21.055 + i * 0.0002));
  const [c] = pickClusters(stops, 5, { anchor: [52.205, 21.056] });
  assert.ok(c.stops.every((s) => s.key.startsWith('e')));
});

test('route order: a line of stops is walked end to end', () => {
  const stops = [3, 0, 4, 1, 2].map((i) => mk('s' + i, 52.205, 21.04 + i * 0.001));
  const r = orderStops(stops);
  const seq = r.stops.map((s) => s.key).join(' ');
  assert.ok(seq === 's0 s1 s2 s3 s4' || seq === 's4 s3 s2 s1 s0', seq);
  const fromEast = orderStops(stops, [52.205, 21.0445]);
  assert.equal(fromEast.stops[0].key, 's4');
});

test('route order beats the scan order on random stops', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const stops = Array.from({ length: 30 }, (_, i) => mk('r' + i, 52.202 + rnd() * 0.01, 21.03 + rnd() * 0.025));
  const naive = pathLength(stops.map((s) => [s.lat, s.lon]));
  const r = orderStops(stops);
  assert.equal(r.stops.length, 30);
  assert.equal(new Set(r.stops.map((s) => s.key)).size, 30);
  assert.ok(r.length < naive * 0.5, `${r.length} vs ${naive}`);
});

test('asymmetric matrix with a fixed start', () => {
  const M = [
    [0, 1, 9, 9],
    [9, 0, 1, 9],
    [9, 9, 0, 1],
    [1, 9, 9, 0],
  ];
  assert.deepEqual(optimizeOrder(M, true), [0, 1, 2, 3]);
});

test('group parcels of one building into one stop', () => {
  const stops = groupStops([
    { s: 'Sielecka', n: '10', lat: 1, lon: 2, apt: '1' },
    { s: 'Sielecka', n: '10', lat: 1, lon: 2, apt: '7' },
    { s: 'Iwicka', n: '5', lat: 3, lon: 4 },
  ]);
  assert.equal(stops.length, 2);
  assert.equal(stops[0].count, 2);
  assert.ok(dist([52.2, 21.04], [52.2, 21.05]) > 600);
});

test('points put on the map by hand without a house number stay separate stops', () => {
  const byHand = [
    { s: 'Без адреса', n: '', lat: 52.2031, lon: 21.0401 },
    { s: 'Без адреса', n: '', lat: 52.2059, lon: 21.0467 },
    { s: 'Chełmska', n: '', lat: 52.2011, lon: 21.0412 },
    { s: 'Chełmska', n: '', lat: 52.2011, lon: 21.0412 },
  ];
  const stops = groupStops(byHand);
  assert.equal(stops.length, 3);
  assert.deepEqual(stops.map((s) => s.count), [1, 1, 2]);
  assert.equal(new Set(stops.map((s) => s.key)).size, 3);
  assert.equal(stops[2].key, stopKey(byHand[3]));
  assert.equal(stopKey({ s: 'Sielecka', n: '10', lat: 1, lon: 2 }), 'Sielecka|10');
});

test('which entrance leads to a flat', () => {
  assert.equal(holdsFlat('1-8', '5'), true);
  assert.equal(holdsFlat('1-8', '9'), false);
  assert.equal(holdsFlat('1-8;10;12A-14', '10'), true);
  assert.equal(holdsFlat('1-8;10;12A-14', '11'), false);
  assert.equal(holdsFlat('1-8;10;12A-14', '12a'), true);
  assert.equal(holdsFlat('1-8;10;12A-14', '12'), false); // 12 comes before 12A
  assert.equal(holdsFlat('109A-120', '109'), false);
  assert.equal(holdsFlat('109A–120', '115'), true); // a long dash, as people type it
  assert.equal(holdsFlat('1-8', ''), false);
  assert.equal(holdsFlat('1-8', 'lok. 3'), false);
  assert.equal(holdsFlat(undefined, '3'), false);

  const house = [['1', '1-8', 52.2061, 21.0534], ['', '9-16', 52.2062, 21.0537]];
  assert.deepEqual(doorFor(house, '4'), { ref: '1', range: '1-8', lat: 52.2061, lon: 21.0534 });
  assert.equal(doorName(doorFor(house, '4')), 'подъезд 1');
  assert.equal(doorName(doorFor(house, '12')), 'подъезд с кв. 9-16');
  assert.equal(doorFor(house, '40'), null);
  assert.equal(doorFor(house, ''), null);
  assert.equal(doorFor(undefined, '4'), null);
});

test('the drawing carries the number of every house of the address base', () => {
  let all = 0;
  const missing = [];
  for (const st of db.streets) {
    for (const a of st.nums.values()) {
      all++;
      const spot = plan.spotOf(st.name, a.num);
      if (!spot) missing.push(`${st.name} ${a.num}`);
      // the number is written on the house itself, not across the district
      else assert.ok(dist(spot, [a.lat, a.lon]) < 150, `${st.name} ${a.num} is drawn ${Math.round(dist(spot, [a.lat, a.lon]))} m away`);
    }
  }
  assert.ok(all > 500, `only ${all} addresses`);
  assert.deepEqual(missing, []);
});

test('a touch on a house answers with that house, a touch on a lawn with nothing', () => {
  for (const st of db.streets) {
    for (const a of st.nums.values()) {
      const spot = plan.spotOf(st.name, a.num);
      const hit = plan.houseAt(spot[0], spot[1]);
      assert.ok(hit && hit.street === st.name && hit.text.split(',').includes(a.num), `${st.name} ${a.num} -> ${hit ? hit.street + ' ' + hit.text : 'nothing'}`);
    }
  }
  // a lawn in the middle of the park, hundreds of metres from any house
  assert.equal(plan.houseAt(52.2118, 21.03444), null);
  // far outside the drawing
  assert.equal(plan.houseAt(52.3, 21.2), null);
  assert.equal(plan.spotOf('Sielecka', '99999'), null);
});

test('entrances with flat numbers lie inside the drawing', () => {
  const [[lat0, lon0], [lat1, lon1]] = plan.bounds;
  const houses = Object.entries(plan.flats);
  assert.ok(houses.length > 10, `only ${houses.length} houses with known entrances`);
  for (const [key, list] of houses) {
    assert.match(key, /^.+\|.+$/);
    for (const [ref, range, lat, lon] of list) {
      assert.equal(typeof ref, 'string');
      assert.ok(range, `${key}: an entrance without flats`);
      assert.ok(lat > lat0 && lat < lat1 && lon > lon0 && lon < lon1, `${key}: entrance at ${lat}, ${lon}`);
    }
  }
  const door = doorFor(plan.flats['Melomanów|6'], '18');
  assert.equal(door.ref, '3');
  assert.ok(dist([door.lat, door.lon], plan.spotOf('Melomanów', '6')) < 120);
});
