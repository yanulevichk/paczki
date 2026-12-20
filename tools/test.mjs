// node --test tools/test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { AddressDb, parseHouse, editDistance } from '../js/addressdb.js';
import { readLabelText, decide, resolveFields, findParcelCode } from '../js/matcher.js';
import { parseAnyAddress, houseReadings, awayGuesses, ownRows, choosePlace, ownStreet, nextDoors, sameStreet, nearStreet, plainStreet, tidyPostcode } from '../js/away.js';
import { groupStops, stopKey, pickClusters, orderStops, optimizeOrder, optimizeAround, pathLength } from '../js/planner.js';
import { dist } from '../js/geo.js';
import { learn, habitOf, habitText, KEEP } from '../js/habit.js';
import { holdsFlat, doorFor, doorName } from '../js/doors.js';
import { flatId, normApt, recordOf, shareable, guessFloor, guessFromKnown, floorName, flatText, mergeBooks, sharedText, readShared } from '../js/flats.js';
import { Plan } from '../js/plan.js';
import { askClaude, parseAnswer, costOf, ReadError, askFirm } from '../js/ocr.js';
import { firmName, firmFromCode } from '../js/firms.js';
import { readDay, dayFile, meters } from '../js/track.js';
import { tidyLogin, loginFrom } from '../js/cloud.js';
import { parseAddressCode, parseRoutingCode, labelCodes, mergeCodes, resolveCodes, fingerprint } from '../js/codes.js';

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
  assert.equal(resolveFields({ found: true, street: 'Marszałkowska', building: '12' }, db).status, 'outside');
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

// ---------- parcels that are not of the district ----------

// what the state registry and OpenStreetMap really answered (December 2026), trimmed to the fields the app keeps
const row = (city, street, number, code, lat, lon) => ({ city, street, number, code, lat, lon });
const MARSZALKOWSKA_8 = [
  row('Warszawa', 'ulica Marszałkowska', '8', '00-590', 52.21499, 21.02107),
  row('Warszawa', 'ulica Markowska', '8', '03-742', 52.25393, 21.04693),
  row('Warszawa', 'ulica Mańkowska', '8', '03-289', 52.34722, 21.05046),
  row('Warszawa', 'ulica Bolkowska', '8', '01-466', 52.24107, 20.91388),
];
const JANA_PAWLA_20 = [row('Warszawa', 'ulica Jana Pawła II', '20', '05-077', 52.2184, 21.22225), row('Warszawa', 'Aleja Jana Pawła II', '20', '00-133', 52.23461, 20.99841)];
const OGRODOWA_5 = [
  row('Mysiadło', 'Ogrodowa', '5', '05-500', 52.0986, 21.0027),
  row('Józefosław', 'Ogrodowa', '5', '05-500', 52.1021, 21.0364),
  row('Piaseczno', 'Ogrodowa', '5', '05-500', 52.0525, 21.0067),
  row('Konstancin-Jeziorna', 'Ogrodowa', '5', '05-520', 52.095, 21.119),
];
const home = (t) => !!t && db.isHomeCity(t);
const find = (rows, want, postcode = want.postcode || '') => choosePlace(ownRows(rows, { home, ...want, postcode }), postcode);

test('a typed or printed address of any town is split into street, house, flat and town', () => {
  const p = (text) => parseAnyAddress(text);
  assert.deepEqual(p('ul. Puławska 100 m. 5'), { street: 'Puławska', houses: [{ num: '100', apt: '5' }], city: '', postcode: '', number: '100 m. 5' });
  assert.deepEqual(p('Puławska 5, Piaseczno'), { street: 'Puławska', houses: [{ num: '5', apt: '' }], city: 'Piaseczno', postcode: '', number: '5' });
  assert.equal(p('Puławska 5 Piaseczno').city, 'Piaseczno');
  assert.equal(p('Warszawska 10 m 3 Konstancin-Jeziorna').city, 'Konstancin-Jeziorna');
  assert.deepEqual(p('Jana Pawła II 20, 00-133 Warszawa'), { street: 'Jana Pawła II', houses: [{ num: '20', apt: '' }], city: 'Warszawa', postcode: '00-133', number: '20' });
  assert.equal(p('Puławska nr 100A').street, 'Puławska');
  assert.equal(p('Puławska nr 100A').houses[0].num, '100A');
  assert.equal(p('al. Niepodległości 162').street, 'al. Niepodległości');
  // a number may belong to the name
  assert.equal(p('3 Maja 12').street, '3 Maja');
  assert.equal(p('Aleja 3 Maja 12').street, 'Aleja 3 Maja');
  assert.equal(p('Aleja 3 Maja 12').houses[0].num, '12');
  assert.equal(p('11 Listopada 15/17 m 4').houses[0].num, '15/17');
  // what is not a street with a house
  for (const text of ['Jan Kowalski', 'Puławska', 'tel. 600 123 456', 'Kontakt: 22 1234', 'B 2 PL 5100', '1203 Zip code: Your GLS Track ID:', '00-738 Warszawa', '']) assert.equal(p(text), null, text);
});

test('a house number of an unknown street is read every way it can be meant', () => {
  assert.deepEqual(houseReadings('100'), [{ num: '100', apt: '' }]);
  assert.deepEqual(houseReadings('100a'), [{ num: '100A', apt: '' }]);
  assert.deepEqual(houseReadings('100 m 5'), [{ num: '100', apt: '5' }]);
  // a slash is a flat more often than a part of the building...
  assert.deepEqual(houseReadings('10/16'), [{ num: '10', apt: '16' }, { num: '10/16', apt: '' }]);
  // ...unless the flat is named outright
  assert.deepEqual(houseReadings('10/16 m. 5'), [{ num: '10/16', apt: '5' }, { num: '10', apt: '16' }]);
  assert.deepEqual(houseReadings('00-738 Warszawa'), []);
});

test('the same street under different spellings', () => {
  assert.equal(sameStreet('ulica Puławska', 'PULAWSKA'), 2);
  assert.equal(sameStreet('Aleja Niepodległości', 'al. Niepodleglosci'), 2);
  assert.equal(sameStreet('ulica gen. Władysława Andersa', 'Andersa'), 1);
  assert.equal(sameStreet('Księdza Jerzego Popiełuszki', 'ks. Popiełuszki'), 1);
  assert.equal(sameStreet('ulica Markowska', 'Marszałkowska'), 0);
  assert.equal(sameStreet('ulica 1 Maja', '3 Maja'), 0);
  assert.equal(sameStreet('ulica Polna', 'Wolna'), 0);
  assert.equal(sameStreet('Aleja Jana Pawła II', 'Władysława II'), 0, 'a numeral is not a name');
  assert.equal(nearStreet('PUtAWSKA', 'ulica Puławska'), true);
  assert.equal(nearStreet('Polna', 'Wolna'), true, 'one letter apart: only a postcode can tell');
  assert.equal(nearStreet('Markowska', 'Marszałkowska'), false);
  assert.equal(plainStreet('ulica Puławska'), 'Puławska');
  assert.equal(plainStreet('ul. Legnicka'), 'Legnicka');
  assert.equal(plainStreet('Aleja 3 Maja'), 'Aleja 3 Maja');
  assert.equal(plainStreet('Ulrychowska'), 'Ulrychowska');
  assert.equal(tidyPostcode('02 620'), '02-620');
  assert.equal(tidyPostcode(''), '');
});

test('a geocoder answers loosely: only the very address passes', () => {
  // names that merely resemble the street are dropped
  const one = find(MARSZALKOWSKA_8, { street: 'Marszalkowska', num: '8', city: 'Warszawa', postcode: '00-590' });
  assert.equal(one.place.street, 'ulica Marszałkowska');
  assert.equal(find(MARSZALKOWSKA_8, { street: 'Marszałkowska', num: '8', city: 'Warsaw' }).place.code, '00-590', 'the home town under another spelling');
  assert.equal(find(MARSZALKOWSKA_8, { street: 'Marszałkowska', num: '8A', city: 'Warszawa' }), null, 'another house');
  assert.equal(find(MARSZALKOWSKA_8, { street: 'Marszałkowska', num: '8', city: 'Kraków' }), null, 'another town');
  assert.equal(find(MARSZALKOWSKA_8, { street: 'Nowowiejska', num: '8', city: 'Warszawa' }), null);
  // a surname alone is the street
  const andersa = [row('Warszawa', 'ulica gen. Władysława Andersa', '10', '00-201', 52.2504, 20.9991)];
  assert.equal(find(andersa, { street: 'Andersa', num: '10', city: 'Warszawa', postcode: '00-201' }).place.lat, 52.2504);
  // a town printed without its Polish letters
  const zabki = [row('Ząbki', 'Powstańców', '2', '05-091', 52.2781, 21.118)];
  assert.equal(find(zabki, { street: 'Powstancow', num: '2', city: 'ZABKI' }).place.city, 'Ząbki');
});

test('streets of one name in one town are told apart by the postcode', () => {
  const want = { street: 'Jana Pawła II', num: '20', city: 'Warszawa' };
  assert.equal(find(JANA_PAWLA_20, want, '00-133').place.code, '00-133');
  assert.equal(find(JANA_PAWLA_20, want, '05-077').place.code, '05-077');
  assert.equal(find(JANA_PAWLA_20, want, '00-130').place.code, '00-133', 'not the same postcode, but the same part of the town');
  assert.equal(find(JANA_PAWLA_20, want, '30-001'), null, 'a postcode of another region fits neither');
  const open = find(JANA_PAWLA_20, want, '');
  assert.equal(open.place, undefined);
  assert.equal(open.places.length, 2, 'with no postcode the person has to choose');
  // several address points of one building are one place
  const twice = [...JANA_PAWLA_20, row('Warszawa', 'Aleja Jana Pawła II', '20', '00-133', 52.2347, 20.9985)];
  assert.ok(find(twice, want, '00-133').place);
});

test('with no town read, the postcode alone vouches for the place', () => {
  const want = { street: 'Ogrodowa', num: '5', city: '' };
  assert.equal(find(OGRODOWA_5, want, '05-520').place.city, 'Konstancin-Jeziorna');
  assert.equal(find(OGRODOWA_5, want, '05-500').places.length, 3, 'three villages share the postcode');
  assert.equal(find(OGRODOWA_5, { ...want, city: 'Józefosław' }, '05-500').place.city, 'Józefosław');
  assert.equal(find(OGRODOWA_5, { ...want, city: 'Jozefoslaw' }, '').place.city, 'Józefosław');
  assert.equal(find(OGRODOWA_5, want, ''), null, 'neither a town nor a postcode: nothing to go by');
});

test('a street misread by the phone is believed only with the postcode of the label', () => {
  const rows = [row('Warszawa', 'ulica Puławska', '100', '02-620', 52.19616, 21.02382)];
  const want = { street: 'PUtAWSKA', num: '100', city: 'WARSZAWA', loose: true };
  assert.equal(find(rows, want, '02-620').place.code, '02-620');
  assert.equal(find(rows, want, '02-621'), null);
  assert.equal(find(rows, { ...want, loose: false }, '02-620'), null, 'what Claude read is not bent to fit');
  // "Polna" and "Wolna" are one letter apart: the exact name wins over the near one
  const both = [row('Warszawa', 'ulica Wolna', '5', '04-908', 52.1662, 21.2162), row('Warszawa', 'ulica Polna', '5', '04-908', 52.2152, 21.0187)];
  assert.equal(find(both, { street: 'Polna', num: '5', city: 'Warszawa', loose: true }, '04-908').place.street, 'ulica Polna');
});

test('a label of another district: the street is the line at its postcode, never the sender', () => {
  const guesses = awayGuesses(`B 2 PL 5100
1203 Zip code: Your GLS Track ID:
02 - 620 ZFA6XU9Y F
Sekcja
504711223344
Odbiorca Cust-Ref:
Jan Kowalski
ul. Puławska 100 m. 5
02-620 Warszawa
Kontakt:
Telefon: 600 123 456
Nadawca:
CENTRUM DYSTRYBUCJI PACZEK
Francuska 1, Cygarka
PL 96-315 WISKITKI`);
  assert.deepEqual(guesses, [{ postcode: '02-620', street: 'Puławska', houses: [{ num: '100', apt: '5' }], city: 'Warszawa', zone: 1 }]);

  // street and postcode on one line; a name with a number in it is not a street
  assert.deepEqual(awayGuesses('Odbiorca\nAnna Nowak\nPolna 5/12, 05-500 Piaseczno tel. 600100200')[0], { postcode: '05-500', street: 'Polna', houses: [{ num: '5', apt: '12' }, { num: '5/12', apt: '' }], city: 'Piaseczno', zone: 1 });
  assert.deepEqual(awayGuesses('Odbiorca\nJan Kowalski\n05-500 Piaseczno'), []);
  assert.deepEqual(awayGuesses('Nadawca\nSklep ABC\nPolna 5\n05-500 Piaseczno'), [], 'the sender is nobody to deliver to');
});

test('a parcel for another town is a stop of its own, and a stranger stays marked', () => {
  const here = { s: 'Puławska', n: '5', pc: '02-508', lat: 52.19, lon: 21.02, far: true };
  const there = { s: 'Puławska', n: '5', c: 'Piaseczno', pc: '05-500', lat: 52.07, lon: 21.02, far: true };
  assert.equal(stopKey(here), 'Puławska|5|02-508');
  assert.equal(stopKey(there), 'Puławska|5|Piaseczno|05-500');
  const stops = groupStops([here, there, { ...here, apt: '7' }, { s: 'Sielecka', n: '10', lat: 52.2, lon: 21.04 }]);
  assert.deepEqual(stops.map((s) => [s.street, s.city, s.pc, s.far, s.count]), [['Puławska', '', '02-508', true, 2], ['Puławska', 'Piaseczno', '05-500', true, 1], ['Sielecka', '', '', false, 1]]);

  // a namesake of a house of the district, in another part of the town, never shares its stop, its note or its entrances
  const ours = { s: 'Dolna', n: '5', lat: 52.2, lon: 21.03 };
  const twin = { s: 'Dolna', n: '5', pc: '05-075', lat: 52.25, lon: 21.22, far: true };
  const twinByHand = { s: 'Dolna', n: '5', lat: 52.25, lon: 21.22, far: true, approx: true };
  assert.equal(stopKey(ours), 'Dolna|5');
  assert.equal(stopKey(twin), 'Dolna|5|05-075');
  assert.equal(stopKey(twinByHand), 'Dolna|5|52.25000,21.22000', 'no postcode: the spot itself');
  assert.equal(groupStops([ours, twin, twinByHand]).length, 3);
});

test('a house nobody finds: the houses next door, and the street itself', () => {
  assert.deepEqual(nextDoors('300'), ['298', '302', '299', '301']);
  assert.deepEqual(nextDoors('12A'), ['12', '10', '14', '11']);
  assert.deepEqual(nextDoors('12/14'), ['12', '10', '14', '11']);
  assert.deepEqual(nextDoors('1'), ['3', '2'], 'there is no house 0 or -1');
  assert.deepEqual(nextDoors(''), []);

  // rows of a street without a house number, as OpenStreetMap's search gives them
  const road = (street, code, lat, lon) => ({ street, number: '', code, city: 'Warszawa', lat, lon });
  const rows = [road('Fajansowa', '02-217', 52.1952, 20.953), road('Grochowska', '04-185', 52.2404, 21.1113), road('Grochowska', '03-840', 52.2464, 21.064)];
  assert.equal(ownStreet(rows, { street: 'Grochowska', postcode: '03-840' }).code, '03-840', 'the stretch under the postcode of the label');
  assert.equal(ownStreet(rows, { street: 'Grochowska', city: 'Warszawa' }).code, '04-185', 'no postcode: the first stretch in the town');
  assert.equal(ownStreet(rows, { street: 'Grochowska', city: 'Warszawa', postcode: '03-999' }).code, '03-840', 'the town and the postal region of the label');
  assert.equal(ownStreet(rows, { street: 'Grochowska', city: 'Warszawa', postcode: '51-200' }), null, 'another postal region is another street of that name');
  assert.equal(ownStreet(rows, { street: 'Grochowska' }), null, 'neither a town nor a postcode: nothing tells the namesakes apart');
  assert.equal(ownStreet(rows, { street: 'Marszałkowska', postcode: '03-840' }), null);
  // a village and the town next to it both have a "Polanki": the label's own place decides
  const two = [{ street: 'Polanki', number: '', code: '05-075', city: 'Warszawa', lat: 52.2295, lon: 21.2462 }, { street: 'Polanki', number: '', code: '05-462', city: 'Duchnów', lat: 52.1945, lon: 21.3467 }];
  assert.equal(ownStreet(two, { street: 'Polanki', city: 'Duchnów', postcode: '05-462' }).city, 'Duchnów');
  assert.equal(ownStreet(two.slice(0, 1), { street: 'Polanki', city: 'Duchnów', postcode: '05-462' }), null);
  assert.equal(ownStreet(two.slice(0, 1), { street: 'Polanki', city: 'WARSZAWA', home: (t) => /^warszawa$/i.test(t) }).city, 'Warszawa');
  // a letter off, as the phone reads: only under the very postcode of the label
  assert.equal(ownStreet(rows, { street: 'Grochowsha', postcode: '03-840', loose: true }).code, '03-840');
  assert.equal(ownStreet(rows, { street: 'Grochowsha', postcode: '03-841', loose: true }), null);
  assert.equal(ownStreet(rows, { street: 'Grochowsha', postcode: '03-840' }), null, 'what Claude read is not bent to fit');
});

test('"ul." glued to the street by the reader comes off, a street that begins with it stays whole', () => {
  assert.equal(plainStreet('ULfajansowa'), 'fajansowa');
  assert.equal(plainStreet('ul.Fajansowa'), 'Fajansowa');
  assert.equal(plainStreet('ulica Fajansowa'), 'Fajansowa');
  assert.equal(plainStreet('Ulrychowska'), 'Ulrychowska');
  assert.equal(plainStreet('ULRYCHOWSKA'), 'ULRYCHOWSKA');
  assert.equal(parseAnyAddress('ULfajansowa 1').street, 'fajansowa');
  assert.equal(parseAnyAddress('ul.Fajansowa 1, 02-217').street, 'Fajansowa');
  assert.equal(parseAnyAddress('Ulrychowska 12').street, 'Ulrychowska');
});

test('a parcel that stands only about where its house is: one stop per address, marked as rough', () => {
  const byCode = { s: 'Индекс 03-821', n: '', pc: '03-821', lat: 52.2522, lon: 21.0659, far: true, approx: true, rough: 'pc' };
  const onStreet = { s: 'Grochowska', n: '300', pc: '03-821', lat: 52.2467, lon: 21.0641, far: true, approx: true, rough: 'near' };
  const exact = { s: 'Grochowska', n: '302', pc: '03-840', lat: 52.2467, lon: 21.0641, far: true };
  const stops = groupStops([byCode, { ...byCode }, onStreet, exact]);
  assert.deepEqual(stops.map((s) => [s.street, s.num, s.count, s.rough]), [['Индекс 03-821', '', 2, 'pc'], ['Grochowska', '300', 1, 'near'], ['Grochowska', '302', 1, '']]);
  assert.equal(stopKey(byCode), 'Индекс 03-821|@52.25220,21.06590');
});

// ---------- two districts ----------

test('two districts: a house knows its district, and whose it is follows the choice of one\'s own', async () => {
  const raw = JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8'));
  assert.deepEqual(db.zones.map((z) => [z.id, z.route]), [['1240', '1001'], ['1250', '1002'], ['3', ''], ['4', '']]);
  // what the one who sorts the heap writes on a parcel of each district
  assert.deepEqual(db.zones.map((z) => [db.markOf(z.id), db.nameOf(z.id)]), [['2', 'Женя'], ['1', 'Иван'], ['3', 'район 3'], ['4', 'район 4']]);
  assert.equal(db.sorting, false);
  assert.equal(new AddressDb(raw, ['1240', '1250', '3', '4']).sorting, true);
  assert.ok(db.depot && Math.abs(db.depot.lat - 52.1953) < 0.001 && Math.abs(db.depot.lon - 20.952) < 0.001, 'the depot: Fajansowa 1');
  // with nothing chosen the first district is the courier's
  assert.deepEqual(db.home, ['1240']);
  assert.equal(db.rings.length, 1);
  assert.equal(db.polygon, db.rings[0]);
  const north = db.byName.get('Sielecka').nums.get('10');
  const south = db.byName.get('Aleksandra Gierymskiego').nums.get('23');
  assert.deepEqual([north.zone, north.inside], ['1240', true]);
  assert.deepEqual([south.zone, south.inside], ['1250', false]);
  assert.equal(db.zoneAt(north.lat, north.lon), '1240');
  assert.equal(db.zoneAt(south.lat, south.lon), '1250');
  assert.equal(db.zoneAt(52.2464, 21.064), '', 'the other bank of the river is of neither');
  assert.equal(db.isInside(north.lat, north.lon), true);
  assert.equal(db.isInside(south.lat, south.lon), false);
  assert.ok(db.distToHome(52.2464, 21.064) > 3000);
  assert.ok(db.distToZones(52.2464, 21.064) > 1000, 'district 3 reaches up the river, but not across it');
  assert.ok(db.distToZones(south.lat, south.lon) < db.distToHome(south.lat, south.lon) + 1);
  assert.equal(db.routeOf('1250'), '1002');
  assert.equal(db.routeOf('9999'), '');
  assert.equal(db.isHome('1240'), true);
  assert.equal(db.isHome('1250'), false);
  assert.equal(db.isHome(''), false);

  // the border street: its north side is of 1240, its south side of 1250
  const chelmska = db.byName.get('Chełmska').nums;
  assert.equal(chelmska.get('10').zone, '1240');
  assert.equal(chelmska.get('9').zone, '1250');

  const mate = new AddressDb(raw, ['1250']);
  assert.deepEqual(mate.home, ['1250']);
  assert.equal(mate.byName.get('Sielecka').nums.get('10').inside, false);
  assert.equal(mate.byName.get('Aleksandra Gierymskiego').nums.get('23').inside, true);
  assert.equal(mate.isInside(north.lat, north.lon), false);
  assert.equal(mate.zoneAt(north.lat, north.lon), '1240', 'the other district stays known');

  const both = new AddressDb(raw, ['1250', '1240']);
  assert.deepEqual(both.home, ['1240', '1250'], 'in the order of the base');
  assert.equal(both.rings.length, 2);
  assert.equal(both.byName.get('Sielecka').nums.get('10').inside, true);
  assert.equal(both.byName.get('Aleksandra Gierymskiego').nums.get('23').inside, true);

  // a choice kept from another base names no district of this one: back to the first
  assert.deepEqual(new AddressDb(raw, ['7777']).home, ['1240']);
  assert.deepEqual(new AddressDb(raw, []).home, ['1240']);

  // the choice can be changed on the spot
  const one = new AddressDb(raw);
  one.setHome(['1250']);
  assert.equal(one.byName.get('Sielecka').nums.get('10').inside, false);
  assert.equal(one.rings.length, 1);
  assert.equal(one.isInside(south.lat, south.lon), true);
});

test('two districts: the district written with a house is the one its point lies in, and the outlines do not overlap', () => {
  const count = { 1240: 0, 1250: 0, 3: 0, 4: 0, '': 0 };
  for (const st of db.streets) {
    for (const a of st.nums.values()) {
      // or it goes with the other houses of its number standing next to it (28C with 28, 28A and 28B)
      const fellows = [...st.nums.values()].filter((b) => b !== a && parseInt(b.num, 10) === parseInt(a.num, 10) && b.zone === a.zone && dist([a.lat, a.lon], [b.lat, b.lon]) < 80);
      if (a.zone !== db.zoneAt(a.lat, a.lon)) assert.ok(fellows.length >= 2 && db.distToZones(a.lat, a.lon) < 40, `${st.name} ${a.num}`);
      count[a.zone]++;
    }
  }
  assert.ok(count[1240] > 300 && count[1250] > 400 && count[3] > 300 && count[4] > 600, JSON.stringify(count));
  // a house of no district is from the strip along the outlines the base was gathered for
  // (its point is written on the building, and a large building reaches further than its address point)
  for (const st of db.streets) for (const a of st.nums.values()) if (!a.zone) assert.ok(db.distToZones(a.lat, a.lon) < 300, `${st.name} ${a.num}`);
  // no corner of one outline lies inside the other (the shared border counts as inside neither or either)
  const deep = (pt, zone) => new AddressDb({ name: '', city: '', zones: [zone], streets: [] }).zoneAt(pt[0], pt[1]) && new AddressDb({ name: '', city: '', zones: [zone], streets: [] }).distToZones(pt[0], pt[1]) > 5;
  for (const a of db.zones) for (const b of db.zones) if (a !== b) assert.equal(a.polygon.filter((pt) => deep(pt, b)).length, 0, `${a.id} in ${b.id}`);
});

test('a base made before there were two districts still opens: one district, 1240', () => {
  const old = new AddressDb({
    name: 'Sielce',
    city: 'Warszawa',
    polygon: [[52.2, 21.03], [52.2, 21.05], [52.21, 21.05], [52.21, 21.03]],
    streets: [{ n: 'Sielecka', p: ['00-738'], a: [['10', 52.205, 21.04, 1], ['99', 52.199, 21.04, 0]] }],
  });
  assert.deepEqual(old.zones.map((z) => [z.id, z.route]), [['1240', '1001']]);
  assert.deepEqual(old.home, ['1240']);
  const nums = old.byName.get('Sielecka').nums;
  assert.deepEqual([nums.get('10').zone, nums.get('10').inside], ['1240', true]);
  assert.deepEqual([nums.get('99').zone, nums.get('99').inside], ['', false]);
  assert.equal(old.zoneAt(52.205, 21.04), '1240');
  assert.equal(old.isInside(52.199, 21.04), false);
});

test('a house of a district the app knows is one stop under street and number, whoever\'s district it is', () => {
  const mine = { s: 'Dolna', n: '5', lat: 52.2, lon: 21.03, zone: '1250' };
  const mates = { ...mine, out: true, far: true };
  assert.equal(stopKey(mine), 'Dolna|5');
  assert.equal(stopKey(mates), 'Dolna|5', 'the choice of "my district" does not move the notes of a house');
  const stops = groupStops([mates, { ...mates, apt: '3' }]);
  assert.deepEqual(stops.map((s) => [s.key, s.zone, s.far, s.count]), [['Dolna|5', '1250', true, 2]]);
  // a namesake from across the town lies in no district: it keeps its own stop
  assert.equal(stopKey({ s: 'Dolna', n: '5', pc: '05-075', lat: 52.25, lon: 21.22, far: true, zone: '' }), 'Dolna|5|05-075');
});

test('the drawing puts the numbers of the courier\'s own houses first, for one district or for both', async () => {
  const data = JSON.parse(await readFile(new URL('../data/map.json', import.meta.url), 'utf8'));
  const homes = (p) => p.nums.filter((n) => n.home).length;
  const one = homes(plan);
  const other = homes(new Plan(data, { rings: [db.zones[1].polygon] }));
  const both = homes(new Plan(data, { rings: db.zones.slice(0, 2).map((z) => z.polygon) }));
  assert.ok(one > 300 && other > 400, `${one}, ${other}`);
  assert.equal(both, one + other);
  assert.equal(homes(new Plan(data)), plan.nums.length, 'no outline given: every house is at home');
});

test('the build number is the same wherever it is written', async () => {
  const read = (name) => readFile(new URL('../' + name, import.meta.url), 'utf8');
  const app = Number((await read('js/app.js')).match(/^const VERSION = (\d+);$/m)[1]);
  const worker = Number((await read('sw.js')).match(/^const APP = 'paczki-app-v(\d+)';$/m)[1]);
  const site = JSON.parse(await read('version.json')).v;
  assert.ok(app > 0);
  assert.equal(worker, app, 'sw.js');
  assert.equal(site, app, 'version.json');
});

test('the addresses and the drawing are of the revision of the outlines the app was made for', async () => {
  const read = (name) => readFile(new URL('../' + name, import.meta.url), 'utf8');
  const want = Number((await read('js/app.js')).match(/^const DATA = (\d+);$/m)[1]);
  assert.ok(want > 0);
  assert.equal(JSON.parse(await read('tools/district.json')).rev, want, 'tools/district.json');
  assert.equal(JSON.parse(await read('data/district.json')).rev, want, 'data/district.json');
  assert.equal(JSON.parse(await read('data/map.json')).rev, want, 'data/map.json');
  // the outlines the base carries are the ones the builders were given
  assert.deepEqual(JSON.parse(await read('data/district.json')).zones, JSON.parse(await read('tools/district.json')).zones.map(({ id, route, mark, name, polygon }) => ({ id, route, mark, name, polygon })));
  assert.deepEqual(JSON.parse(await read('data/district.json')).depot, JSON.parse(await read('tools/district.json')).depot);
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
      // an address that several far-apart buildings carry is written on each: the base holds one of them
      const spot = plan.spotOf(st.name, a.num, [a.lat, a.lon]);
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

// ---------- reading with Claude: what is sent and what is made of the answers ----------

// the phone's storage, where the request shape that worked is remembered
const shelf = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k) => (shelf.has(k) ? shelf.get(k) : null), setItem: (k, v) => shelf.set(k, String(v)), removeItem: (k) => shelf.delete(k) },
});

/** A stand-in for the Claude library: its error classes, and a client that plays back prepared answers. */
function fakeClaude(script) {
  class APIError extends Error {
    constructor(status, message = 'x', more = {}) {
      super(status ? `${status} ${message} (request_id: req_x, path: /v1/messages, type: test)` : message);
      Object.assign(this, { status }, more);
    }
  }
  const Anthropic = { APIError };
  for (const name of ['BadRequestError', 'AuthenticationError', 'PermissionDeniedError', 'NotFoundError', 'RateLimitError', 'InternalServerError', 'APIConnectionError']) {
    Anthropic[name] = class extends APIError {};
  }
  const sent = [];
  const play = (beta) => async (params) => {
    sent.push({ beta, params });
    const next = script.shift();
    const made = typeof next === 'function' ? next(Anthropic) : next;
    if (made instanceof Error) throw made;
    return made;
  };
  return { Anthropic, client: { messages: { create: play(false) }, beta: { messages: { create: play(true) } } }, sent };
}
const photo = { toDataURL: () => 'data:image/jpeg;base64,QUJD' };
const onLabel = { found: true, street: 'Nowosielecka', building: '14', apartment: '3', postcode: '00-466', city: 'Warszawa', parcel: '123456789012' };
const says = (text, more = {}) => ({ content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text) }], stop_reason: 'end_turn', ...more });
const askWith = (script, model = 'claude-opus-5-5') => {
  const lib = fakeClaude(script);
  return { ...lib, answer: askClaude(lib.Anthropic, lib.client, photo, { model, streets: db.streets.map((s) => s.name), city: db.city }) };
};

test('Claude: the request carries the photo, the streets and the form of the answer', async () => {
  shelf.clear();
  const { sent, answer } = askWith([says(onLabel)]);
  const fields = await answer;
  assert.deepEqual(fields, onLabel);
  const r = resolveFields(fields, db);
  assert.equal(r.status, 'ok');
  assert.equal(addr(r), 'Nowosielecka 14 m 3');

  assert.equal(sent.length, 1);
  const { beta, params } = sent[0];
  assert.equal(beta, true);
  assert.equal(params.model, 'claude-opus-5-5');
  assert.deepEqual(params.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(params.fallbacks, 'default');
  assert.equal(params.output_config.effort, 'low');
  assert.equal(params.output_config.format.type, 'json_schema');
  assert.deepEqual(params.output_config.format.schema.required, ['found', 'street', 'building', 'apartment', 'postcode', 'city', 'parcel', 'company']);
  // the API version the library speaks turns down a request that sets any of these, on every model
  for (const gone of ['temperature', 'top_p', 'top_k', 'thinking']) assert.ok(!(gone in params), gone);
  const [image, words] = params.messages[0].content;
  assert.deepEqual(image, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } });
  assert.equal(words.type, 'text');
  assert.ok(params.system.includes('Nowosielecka') && params.system.includes(db.city));
  assert.equal(params.messages.length, 1);
  assert.equal(shelf.size, 0, 'the first shape needs no remembering');
});

test('Claude: a request the API does not take is sent again in a plainer shape', async () => {
  shelf.clear();
  const no = (text) => (A) => new A.BadRequestError(400, text);
  const first = askWith([no('fallbacks: Extra inputs are not permitted'), no('output_config.format: Extra inputs are not permitted'), says('Here it is: ' + JSON.stringify(onLabel) + ' Done.')]);
  assert.deepEqual(await first.answer, onLabel);
  assert.deepEqual(first.sent.map((s) => [s.beta, 'fallbacks' in s.params, 'output_config' in s.params]), [[true, true, true], [false, false, true], [false, false, false]]);
  assert.match(first.sent[2].params.messages[0].content[1].text, /JSON object/);

  // the shape that worked is where the next label starts
  const second = askWith([says(onLabel)]);
  await second.answer;
  assert.equal(second.sent.length, 1);
  assert.ok(!('output_config' in second.sent[0].params));

  // a week later the full request gets another try
  shelf.set('paczki.aishape.claude-opus-5-5', '2:' + (Date.now() - 8 * 86400000));
  const later = askWith([says(onLabel)]);
  await later.answer;
  assert.equal(later.sent[0].beta, true);

  // Haiku has no server-side fallback: its request never asks for one
  const haiku = askWith([says(onLabel)], 'claude-haiku-5-5');
  await haiku.answer;
  assert.equal(haiku.sent[0].beta, false);
  assert.ok(!('fallbacks' in haiku.sent[0].params) && 'output_config' in haiku.sent[0].params);
});

test('Claude: every kind of failure is told apart', async () => {
  const cases = [
    ['auth', (A) => new A.AuthenticationError(401, 'invalid x-api-key')],
    ['denied', (A) => new A.PermissionDeniedError(403, 'Request not allowed')],
    ['model', (A) => new A.NotFoundError(404, 'model: claude-opus-5-5')],
    ['billing', (A) => new A.APIError(402, 'payment', { type: 'billing_error' })],
    ['billing', (A) => new A.BadRequestError(400, 'Your credit balance is too low to access the Anthropic API.')],
    ['billing', (A) => new A.RateLimitError(429, 'spend limit', { errorCode: 'enforced_spend_limit_reached' })],
    ['rate', (A) => new A.RateLimitError(429, 'slow down')],
    ['server', (A) => new A.InternalServerError(529, 'Overloaded')],
    ['network', (A) => new A.APIConnectionError(undefined, 'Connection error.')],
    ['other', () => new TypeError('boom')],
  ];
  for (const [kind, make] of cases) {
    shelf.clear();
    const { sent, answer } = askWith([make]);
    await assert.rejects(answer, (e) => e instanceof ReadError && e.kind === kind && e.message.length > 10, kind);
    assert.equal(sent.length, 1, `${kind}: asked once`);
  }
  // three refusals in a row: the reason comes out without the library's request details
  shelf.clear();
  const no = (A) => new A.BadRequestError(400, 'messages.0.content.0.image: bad picture');
  const { sent, answer } = askWith([no, no, no]);
  await assert.rejects(answer, (e) => e.kind === 'request' && e.message.endsWith('messages.0.content.0.image: bad picture'));
  assert.equal(sent.length, 3);
  assert.equal(shelf.size, 0, 'nothing worked, so nothing is remembered');
});

test('Claude: answers that are not an address', async () => {
  shelf.clear();
  await assert.rejects(askWith([says('', { content: [], stop_reason: 'refusal' })]).answer, (e) => e.kind === 'refused');
  await assert.rejects(askWith([says('I cannot see a label here.')]).answer, (e) => e.kind === 'format');
  await assert.rejects(askWith([{ content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' }]).answer, (e) => e.kind === 'format' && /не успел/.test(e.message));
  // another model stepped in on the server: its note comes before the text and is skipped
  const stepped = askWith([{ content: [{ type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } }, { type: 'text', text: JSON.stringify(onLabel) }], stop_reason: 'end_turn' }]);
  assert.deepEqual(await stepped.answer, onLabel);

  assert.deepEqual(parseAnswer('{"found":"true","street":" Sielecka ","building":12,"apartment":null,"postcode":"00-738","city":"Warszawa"}'), { found: true, street: 'Sielecka', building: '12', apartment: '', postcode: '00-738', city: 'Warszawa', parcel: '' });
  assert.equal(parseAnswer('{"found":false}').found, false);
  assert.throws(() => parseAnswer('no braces here'));
  assert.throws(() => parseAnswer('[1, 2]'));
});

// ---------- the square codes of a label ----------

const addrCode = (line, town = 'Warszawa') => `A|Jan Testowy|${line}|${town}||REF1||`.padEnd(113);
const routeCode = (track, pc, route = '1203') => `APL5400PL51006160110995616aaabbZe${track}AAe         2B  ${route}${pc} 0027400100154004994`;
const onLabelCodes = (line, town, pc = '', track = 'ZFA6XU9Y') => labelCodes([{ text: addrCode(line, town), x: 0, y: 0, size: 0 }, ...(pc ? [{ text: routeCode(track, pc), x: 0, y: 0, size: 0 }] : [])]);

test('codes: the address code gives the street line and the town, never the name', () => {
  assert.deepEqual(parseAddressCode(addrCode('Zupnicza 26/79')), { street: 'Zupnicza', number: '26/79', city: 'Warszawa' });
  assert.deepEqual(parseAddressCode(addrCode('POLANKI 20', 'Duchnow')), { street: 'POLANKI', number: '20', city: 'Duchnow' });
  assert.equal(parseAddressCode('B|x|Sielecka 10|Warszawa'), null);
  assert.equal(parseAddressCode(addrCode('Paczkomat')), null);
});

test('codes: a line that fills its 20 characters is believed only up to its last gap', () => {
  // the town began in the same field and was cut: the number before the comma is whole
  assert.deepEqual(parseAddressCode(addrCode('Omulewska 26/79, War', 'WARSZAWA')), { street: 'Omulewska', number: '26/79', city: 'WARSZAWA' });
  assert.equal(parseAddressCode(addrCode('ul.Fajansowa 1, GLS ', 'GLS WARSZAWA II')).number, '1');
  // the number runs to the end of the field: "100" may have been "100A", so the code settles nothing
  assert.equal(parseAddressCode(addrCode('Jana Sobieskiego 100')), null);
  // the street name itself was cut
  assert.equal(parseAddressCode(addrCode('Aleja Niepodleglosci')), null);
});

test('codes: the routing code gives the track ID and the postcode by their columns', () => {
  assert.deepEqual(parseRoutingCode('APL5400PL51006160110995616aaabbZeZFA6XU9YAAe         2B  120304-128 0027400100154004994'), { track: 'ZFA6XU9Y', postcode: '04-128' });
  assert.deepEqual(parseRoutingCode('APL6200PL51006163015297616aaaaalqZITKYDF0BBDe        9R85999951-999 0001000100162002552'), { track: 'ZITKYDF0', postcode: '51-999' });
  assert.deepEqual(parseRoutingCode('APL8400PL51006160112175616aaaa0MjZSYNQRJ2BBD         1A  518005-462 00162015003084000057'), { track: 'ZSYNQRJ2', postcode: '05-462' });
  assert.equal(parseRoutingCode(addrCode('Sielecka 10')), null);
  assert.equal(parseRoutingCode('APL5400PL5100'), null);
});

test('codes: of several labels in one picture the one in the middle counts, with the routing code beside it', () => {
  const found = [
    { text: addrCode('Sielecka 10'), x: 500, y: 500, size: 100 },
    { text: routeCode('AAAAAAA1', '00-738'), x: 850, y: 500, size: 100 },
    { text: addrCode('Chelmska 21'), x: 500, y: 1900, size: 100 },
    { text: routeCode('BBBBBBB2', '00-724'), x: 850, y: 1900, size: 100 },
  ];
  const top = labelCodes(found, { x: 600, y: 600 });
  assert.equal(top.address.street, 'Sielecka');
  assert.equal(top.track, 'AAAAAAA1');
  const low = labelCodes(found, { x: 600, y: 1800 });
  assert.equal(low.address.street, 'Chelmska');
  assert.equal(low.track, 'BBBBBBB2');
  // a routing code far from the address code is another label's
  const lone = labelCodes([found[0], found[3]], { x: 600, y: 600 });
  assert.equal(lone.track, '');
  assert.equal(lone.routed, false);
  assert.equal(labelCodes([{ text: 'https://example.com', x: 0, y: 0, size: 10 }]), null);
});

test('codes: two looks at one label add up, a look at another label does not', () => {
  const a = labelCodes([{ text: addrCode('Sielecka 10'), x: 0, y: 0, size: 0 }]);
  const b = onLabelCodes('Sielecka 10', 'Warszawa', '00-738');
  assert.equal(mergeCodes(a, b).track, 'ZFA6XU9Y');
  assert.equal(mergeCodes(a, null), a);
  const other = onLabelCodes('Chelmska 21', 'Warszawa', '00-724', 'BBBBBBB2');
  assert.equal(mergeCodes(a, other), a);
});

test('codes: the fingerprint tells labels apart and says nothing of what was written', () => {
  const one = fingerprint(addrCode('Sielecka 10').trimEnd());
  assert.equal(one, fingerprint(addrCode('Sielecka 10').trimEnd()));
  assert.notEqual(one, fingerprint(addrCode('Sielecka 11').trimEnd()));
  assert.match(one, /^#[0-9a-z]{8,14}$/);
  assert.equal(labelCodes([{ text: addrCode('Sielecka 10'), x: 0, y: 0, size: 0 }]).sig, one);
});

test('codes: a house of the district is settled by the code alone', () => {
  const res = resolveCodes(onLabelCodes('Sielecka 10/5', 'Warszawa', '00-738'), db);
  assert.equal(res.status, 'ok');
  assert.equal(addr(res), 'Sielecka 10 m 5');
  assert.equal(res.read.parcel, 'ZFA6XU9Y');
  assert.equal('name' in res.read, false);
  // the code is written without Polish letters
  assert.equal(resolveCodes(onLabelCodes('Chelmska 21', 'Warszawa'), db).best.street.name, 'Chełmska');
});

test('codes: an address of another place is known as a stranger at once', () => {
  const res = resolveCodes(onLabelCodes('Zupnicza 26/79', 'Warszawa', '04-128'), db);
  assert.equal(res.status, 'outside');
  assert.equal(res.read.street, 'Zupnicza');
  assert.equal(res.read.building, '26/79');
  assert.equal(res.read.postcode, '04-128');
  assert.equal(resolveCodes(onLabelCodes('POLANKI 20', 'Duchnow'), db).status, 'outside');
});

test('codes: what the code does not settle is left to the reading of the photo', () => {
  // a street one letter away from a street of the district is rather another street...
  assert.equal(resolveCodes(onLabelCodes('Sielecja 10', 'Warszawa'), db), null);
  // ...unless the postcode of the label is that street's
  assert.equal(resolveCodes(onLabelCodes('Sielecja 10', 'Warszawa', '00-738'), db).status, 'ok');
  assert.equal(resolveCodes(onLabelCodes('Jana Sobieskiego 100', 'Warszawa'), db), null);
  assert.equal(resolveCodes(labelCodes([{ text: routeCode('ZFA6XU9Y', '00-738'), x: 0, y: 0, size: 0 }]), db), null);
  assert.equal(resolveCodes(null, db), null);
});

test('Claude: what an answer cost is counted from the tokens it took', async () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(costOf({ model: 'claude-opus-5-5', input: 4000, output: 400 }), 0.024);
  near(costOf({ model: 'claude-sonnet-5-5', input: 4000, output: 400 }), 0.012);
  near(costOf({ model: 'claude-haiku-5-5', input: 4000, output: 400 }), 0.0006);
  // a model the list does not know is priced as the one that was asked
  near(costOf({ model: 'claude-next-9', asked: 'claude-sonnet-5-5', input: 1e6, output: 0 }), 2);
});

test('the second search: only houses in Poland come back, in the registry\'s shape', async () => {
  const { photonRows } = await import('../js/services.js');
  const f = (props, at = [21.04, 52.2]) => ({ properties: props, geometry: { coordinates: at } });
  const rows = photonRows({ features: [
    f({ street: 'Sielecka', housenumber: '10', postcode: '00-738', city: 'Warszawa', countrycode: 'PL' }, [21.03988, 52.20424]),
    f({ street: 'Jurija Gagarina', postcode: '00-748', city: 'Warszawa', countrycode: 'PL' }), // a street, not a house
    f({ street: 'Sielecka', housenumber: '10', city: 'Praha', countrycode: 'CZ' }),
    { properties: { housenumber: '1' } },
  ] });
  assert.deepEqual(rows, [{ street: 'Sielecka', number: '10', code: '00-738', city: 'Warszawa', lat: 52.20424, lon: 21.03988 }]);
  assert.deepEqual(photonRows(null), []);
  assert.deepEqual(ownRows(rows, { street: 'Sielecka', num: '10', city: 'Warszawa', home }).length, 1);
});

// ---------- sorting the heap into the districts' piles ----------

test('a pile from the depot: the order is as short as the best of all orders, or nearly', async () => {
  const { matrixOf } = await import('../js/planner.js');
  const data = JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8'));
  const depot = [data.depot.lat, data.depot.lon];
  // every order of a few stops, the start pinned
  const best = (M) => {
    const n = M.length;
    let win = Infinity;
    const rest = [...Array(n).keys()].slice(1);
    const walk = (last, left, sum) => {
      if (sum >= win) return;
      if (!left.length) { win = sum; return; }
      for (let i = 0; i < left.length; i++) walk(left[i], left.slice(0, i).concat(left.slice(i + 1)), sum + M[last][left[i]]);
    };
    walk(0, rest, 0);
    return win;
  };
  const cost = (M, o) => o.slice(1).reduce((s, x, i) => s + M[o[i]][x], 0);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  data.zones.forEach((z, zi) => {
    const houses = data.streets.flatMap((s) => s.a.filter((a) => (a[4] || a[3]) === zi + 1).map((a) => [a[1], a[2]]));
    assert.ok(houses.length > 100, z.id);
    for (let round = 0; round < 12; round++) {
      const pts = Array.from({ length: 8 }, () => houses[Math.floor(rnd() * houses.length)]);
      const M = matrixOf([depot, ...pts]);
      const o = optimizeOrder(M, true);
      assert.equal(o[0], 0, 'the depot stays first');
      assert.deepEqual([...o].sort((a, b) => a - b), [...Array(9).keys()], 'every stop once');
      const got = cost(M, o), opt = best(M);
      assert.ok(got <= opt * 1.03 + 1, `${z.id}: ${Math.round(got)} m against the best ${Math.round(opt)} m`);
    }
  });
});

test('a pile: parcels to one house are one stop, and a pile of one district holds none of another', () => {
  const p = (no, s, n, zone, lat, lon) => ({ no, s, n, zone, lat, lon, st: 'pool' });
  const stops = groupStops([p(1, 'Bukowa', '10', '1250', 52.19, 21.06), p(2, 'Bukowa', '10', '1250', 52.19, 21.06), p(3, 'Bukowa', '12', '1250', 52.1902, 21.0602)]);
  assert.deepEqual(stops.map((s) => [s.num, s.count]), [['10', 2], ['12', 1]]);
});

test('the one who sorts types a district by its mark as well as by its number', () => {
  const all = new AddressDb({ ...JSON.parse(JSON.stringify({ name: '', city: '' })), zones: db.zones, streets: [] }, ['1240', '1250', '3', '4']);
  assert.equal(all.sorting, true);
  assert.deepEqual(all.home, ['1240', '1250', '3', '4']);
  const two = new AddressDb({ name: '', city: '', zones: db.zones, streets: [] }, ['1240', '1250']);
  assert.equal(two.sorting, false, 'a courier of two districts is not the one who sorts');
});
test('a big pile is ordered quickly and well: never worse than going always to the nearest', async () => {
  const { matrixOf } = await import('../js/planner.js');
  const data = JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8'));
  const depot = [data.depot.lat, data.depot.lon];
  const houses = data.streets.flatMap((s) => s.a.filter((a) => (a[4] || a[3]) === 4).map((a) => [a[1], a[2]]));
  const cost = (M, o) => o.slice(1).reduce((s, x, i) => s + M[o[i]][x], 0);
  const greedy = (M) => {
    const o = [0], used = new Set([0]);
    while (o.length < M.length) {
      let b = -1;
      for (let j = 0; j < M.length; j++) if (!used.has(j) && (b < 0 || M[o.at(-1)][j] < M[o.at(-1)][b])) b = j;
      o.push(b); used.add(b);
    }
    return o;
  };
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (const size of [2, 3, 12, 13, 14, 30, 100]) {
    const pts = Array.from({ length: size }, () => houses[Math.floor(rnd() * houses.length)]);
    const M = matrixOf([depot, ...pts]);
    const t0 = performance.now();
    const o = optimizeOrder(M, true);
    const ms = performance.now() - t0;
    assert.deepEqual([...o].sort((a, b) => a - b), [...Array(size + 1).keys()], `${size}: every stop once`);
    assert.equal(o[0], 0);
    assert.ok(cost(M, o) <= cost(M, greedy(M)) + 1e-6, `${size}: ${Math.round(cost(M, o))} against ${Math.round(cost(M, greedy(M)))}`);
    assert.ok(ms < 4000, `${size} stops took ${Math.round(ms)} ms`);
  }
});
test('a house between two outlines goes to the nearer district, a house outside them to none', async () => {
  const { polygonOf } = await import('../js/geo.js');
  // two squares 30 m apart (a border street drawn twice, a little off), a third far away
  const m = 1 / 111000, k = 1 / (111000 * Math.cos(52.2 * Math.PI / 180));
  const sq = (x0, y0, w, h) => [[52.2 + y0 * m, 21 + x0 * k], [52.2 + y0 * m, 21 + (x0 + w) * k], [52.2 + (y0 + h) * m, 21 + (x0 + w) * k], [52.2 + (y0 + h) * m, 21 + x0 * k]];
  const west = sq(0, 0, 200, 200), east = sq(230, 0, 200, 200);
  const at = (x, y) => [52.2 + y * m, 21 + x * k];
  assert.equal(polygonOf(at(100, 100), [west, east]), 0, 'inside');
  assert.equal(polygonOf(at(210, 100), [west, east]), 0, 'in the gap, nearer the west one');
  assert.equal(polygonOf(at(222, 100), [west, east]), 1, 'in the gap, nearer the east one');
  assert.equal(polygonOf(at(215, 215), [west, east]), -1, 'beyond the corner of both, not between them');
  assert.equal(polygonOf(at(-10, 100), [west, east]), -1, 'outside the outer border');
  assert.equal(polygonOf(at(-10, 100), [west]), -1, 'a single outline has no gaps');
  // the real base: no house is left between two districts
  const db = new AddressDb(JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8')));
  const one = (z) => new AddressDb({ name: '', city: '', zones: [z], streets: [] });
  for (const st of db.streets) for (const a of st.nums.values()) {
    if (a.zone) continue;
    const near = db.zones.map((z) => one(z).distToZones(a.lat, a.lon)).sort((x, y) => x - y);
    assert.ok(!(near[0] < 10 && near[1] < 25), `${st.name} ${a.num} lies between two districts and has none`);
  }
  // the houses of one number stand together on one side of the street: one district for all of them
  for (const n of ['28', '28A', '28B', '28C']) assert.equal(db.byName.get('Czerniakowska').nums.get(n).zone, '1240', `Czerniakowska ${n}`);
  for (const [s, n, z] of [['Czerniakowska', '151', '3'], ['Bartycka', '179', '4'], ['Czerniakowska', '26C', '1250'], ['Zwierzyniecka', '24', '1240']]) assert.equal(db.byName.get(s).nums.get(n).zone, z, `${s} ${n}`);
});
test('roads: a one-way street is driven round, never against its way', async () => {
  const { Roads } = await import('../js/roads.js');
  // a square of streets; the south one is one-way from west to east
  const S = 6000; // about 800 m a side: too far to walk round
  const data = { o: [52.2, 21.0], q: 2e-6, names: ['Południowa', 'Wschodnia', 'Północna', 'Zachodnia'], nodes: [0, 0, S, 0, 0, S, -S, 0], gates: [], turns: [],
    edges: [[0, 1, 3, 1, 0, []], [1, 2, 1, 0, 1, []], [2, 3, 1, 0, 2, []], [3, 0, 1, 0, 3, []]] };
  const roads = new Roads(data);
  assert.equal(roads.ok[1], 0, 'east to west on the one-way street is not allowed');
  const [, , x1, y1] = [0, 0, roads.x[1], roads.y[1]];
  const at = (x, y) => roads.latlon(x, y);
  // the van stands on the east street just north of the south-east corner; the house is on the one-way street
  const here = at(x1 + 3, 30), house = at(x1 * 0.5, -8);
  const from = roads.snap(here[0], here[1]), to = roads.snap(house[0], house[1], 'Południowa');
  assert.equal(to.e, 0, 'the house is on the one-way street');
  roads.search(roads.arcsOf(from).map((arc) => ({ arc, at: roads.along(from, arc) })), new Set([0]));
  const seconds = roads.reach(to, 0);
  // straight back along the one-way street would be some 400 m; round the other three streets it is over 3 km
  assert.ok(seconds * 8 > 2.5 * x1, `driven round the block: ${Math.round(seconds)} s`);
  assert.equal(roads.arcsOf(to).length, 1, 'only one way of coming to a house on a one-way street');
});

test('roads: a house is on the right or on the left of the van', async () => {
  const { Roads, FAR_SIDE } = await import('../js/roads.js');
  const data = { o: [52.2, 21.0], q: 2e-6, names: ['Główna'], nodes: [0, 0, 2000, 0], gates: [], turns: [], edges: [[0, 1, 1, 0, 0, []]] };
  const roads = new Roads(data);
  const north = roads.latlon(roads.x[1] / 2, 25), south = roads.latlon(roads.x[1] / 2, -25);
  const n = roads.snap(north[0], north[1]), s = roads.snap(south[0], south[1]);
  assert.equal(n.left, true, 'north of a road running east is its left');
  assert.equal(roads.farSide(n, 0), FAR_SIDE[1], 'driving east, the house to the north is across the street');
  assert.equal(roads.farSide(n, 1), 0, 'driving west it is on the right');
  assert.equal(roads.farSide(s, 0), 0);
  assert.ok(roads.farSide(s, 1) > 0);
});

test('roads: the exact order is the best of every order and every direction', async () => {
  const { exact, search, bestStates } = await import('../js/roads.js');
  let seed = 5;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
  for (let round = 0; round < 15; round++) {
    const n = 6;
    const stateOf = [];
    let S = 0;
    for (let i = 0; i < n; i++) { const k = rnd() < 0.3 ? 1 : 2; stateOf.push([...Array(k).keys()].map((j) => S + j)); S += k; }
    const pos = [...Array(n)].map(() => [rnd() * 1000, rnd() * 1000]);
    const owner = stateOf.flatMap((l, i) => l.map(() => i));
    const C = [...Array(S)].map((_, a) => Float64Array.from({ length: S }, (_, b) => Math.hypot(pos[owner[a]][0] - pos[owner[b]][0], pos[owner[a]][1] - pos[owner[b]][1]) + rnd() * 300));
    const C0 = Float64Array.from({ length: S }, () => rnd() * 500);
    let brute = Infinity;
    for (const p of perms([...Array(n).keys()])) brute = Math.min(brute, bestStates(p, stateOf, C0, C).cost);
    const o = exact(n, stateOf, C0, C);
    assert.deepEqual([...o].sort(), [...Array(n).keys()]);
    assert.ok(Math.abs(bestStates(o, stateOf, C0, C).cost - brute) < 1e-6, `round ${round}`);
    const q = search(n + 0, stateOf, C0, C);
    assert.ok(bestStates(q, stateOf, C0, C).cost <= brute * 1.05 + 1e-6, 'the quick search stays close');
  }
});

test('roads: a stop nailed by hand keeps its place and the rest is ordered around it', async () => {
  const { solveAround, search, bestStates } = await import('../js/roads.js');
  let seed = 9;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
  for (let round = 0; round < 6; round++) {
    const n = 7;
    const stateOf = [];
    let S = 0;
    for (let i = 0; i < n; i++) { const k = rnd() < 0.3 ? 1 : 2; stateOf.push([...Array(k).keys()].map((j) => S + j)); S += k; }
    const pos = [...Array(n)].map(() => [rnd() * 1000, rnd() * 1000]);
    const owner = stateOf.flatMap((l, i) => l.map(() => i));
    const C = [...Array(S)].map((_, a) => Float64Array.from({ length: S }, (_, b) => Math.hypot(pos[owner[a]][0] - pos[owner[b]][0], pos[owner[a]][1] - pos[owner[b]][1]) + rnd() * 300));
    const C0 = Float64Array.from({ length: S }, () => rnd() * 500);
    const nailed = round % n, place = 2;
    let brute = Infinity;
    for (const p of perms([...Array(n).keys()].filter((x) => x !== nailed))) brute = Math.min(brute, bestStates([...p.slice(0, place), nailed, ...p.slice(place)], stateOf, C0, C).cost);
    const o = solveAround(n, stateOf, C0, C, new Map([[place, nailed]]), [search(n, stateOf, C0, C)]);
    assert.deepEqual([...o].sort(), [...Array(n).keys()], 'every stop once');
    assert.equal(o[place], nailed, 'the nailed stop stays on its place');
    assert.ok(bestStates(o, stateOf, C0, C).cost <= brute * 1.05 + 1e-6, `round ${round}: close to the best with the nail`);
  }
});

test('roads: real stops of every district are put in order on the phone, along the roads', async () => {
  const { Roads } = await import('../js/roads.js');
  const roads = new Roads(JSON.parse(await readFile(new URL('../data/roads.json', import.meta.url), 'utf8')));
  const db = new AddressDb(JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8')));
  for (const z of db.zones) {
    const pool = [];
    for (const s of db.streets) for (const a of s.nums.values()) if (a.zone === z.id) pool.push({ lat: a.lat, lon: a.lon, street: s.name });
    const stops = pool.filter((_, i) => i % Math.floor(pool.length / 18) === 0).slice(0, 18);
    const t = Date.now();
    const p = await roads.plan(stops, { depot: [db.depot.lat, db.depot.lon] });
    assert.ok(Date.now() - t < 5000, 'in a few seconds');
    assert.deepEqual([...p.order].sort((a, b) => a - b), [...Array(stops.length).keys()]);
    assert.ok(Number.isFinite(p.seconds) && p.seconds > 0);
    const legs = roads.legs(p, stops, { depot: [db.depot.lat, db.depot.lon] });
    assert.equal(legs.length, stops.length);
    for (const l of legs) assert.ok(l && l.line.length >= 2 && l.line.every(([la, lo]) => Math.abs(la - 52.2) < 0.2 && Math.abs(lo - 21) < 0.2));
    // the courier walks only to a door close by: along the street, or round the corner, never across the yards
    for (const l of legs) if (l.walk) assert.ok(l.meters / 1.4 <= 120.5, `walked ${Math.round(l.meters / 1.4)} m`);
    // the order along the roads is no worse than the order along straight lines, judged by the roads
    const { optimizeOrder, matrixOf } = await import('../js/planner.js');
    const straight = optimizeOrder(matrixOf([[db.depot.lat, db.depot.lon], ...stops.map((s) => [s.lat, s.lon])]), true).slice(1).map((i) => i - 1);
    const judged = await roads.plan(straight.map((i) => stops[i]), { depot: [db.depot.lat, db.depot.lon] }, { keep: true });
    assert.ok(p.seconds <= judged.seconds + 1, `${z.id}: ${Math.round(p.seconds)} s vs ${Math.round(judged.seconds)} s`);
  }
});
test('roads: no walking across the yards from one street to another (Pod Skocznia 15 to Leszczyny 3, 153 m apart)', async () => {
  const { readFile } = await import('node:fs/promises');
  const { AddressDb } = await import('../js/addressdb.js');
  const { Roads } = await import('../js/roads.js');
  const base = new AddressDb(JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8')), ['1250']);
  const graph = new Roads(JSON.parse(await readFile(new URL('../data/roads.json', import.meta.url), 'utf8')));
  const get = (s, n) => { const e = base.byName.get(s).nums.get(n); return { lat: e.lat, lon: e.lon, street: s }; };
  const stops = [get('Pod Skocznią', '15'), get('Leszczyny', '3'), get('Czerniakowska', '28'), get('Czerniakowska', '28C')];
  const p = await graph.plan(stops, null, { keep: true });
  const legs = graph.legs(p, stops, null);
  assert.equal(legs[1].walk, false, 'Leszczyny 3 is driven to');
  assert.equal(legs[3].walk, true, '28C is next door to 28: walked');
});
test('leading: the way to a stop ends at it, says its turns with street names, and minds the way the van faces', async () => {
  const { readFile } = await import('node:fs/promises');
  const { AddressDb } = await import('../js/addressdb.js');
  const { Roads } = await import('../js/roads.js');
  const base = new AddressDb(JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8')), ['1250']);
  const graph = new Roads(JSON.parse(await readFile(new URL('../data/roads.json', import.meta.url), 'utf8')));
  const get = (s, n) => { const e = base.byName.get(s).nums.get(n); return { lat: e.lat, lon: e.lon, street: s }; };
  const L = get('Leszczyny', '3'), P = get('Pod Skocznią', '15');
  const r = graph.drive([L.lat, L.lon], null, P);
  assert.ok(r && r.line.length > 2 && r.meters > 150 && r.meters < 2000, JSON.stringify(r && r.meters));
  const last = r.steps[r.steps.length - 1];
  assert.equal(last.kind, 'arrive');
  assert.ok(Math.abs(last.m - r.meters) < 1);
  for (let i = 1; i < r.steps.length; i++) assert.ok(r.steps[i].m >= r.steps[i - 1].m, 'steps go forward');
  assert.ok(r.steps.some((s) => s.kind !== 'arrive' && s.name), 'turns name their streets');
  // facing away from the way: the van has to turn back first, so it never costs less
  const e = graph.snap(L.lat, L.lon, 'Leszczyny');
  const g = graph.geo[e.e];
  const along = (Math.atan2(g[2] - g[0], g[3] - g[1]) * 180) / Math.PI;
  const a = graph.drive([L.lat, L.lon], along, P), b = graph.drive([L.lat, L.lon], along + 180, P);
  assert.ok(a && b && Math.min(a.seconds, b.seconds) >= r.seconds - 1, 'knowing the heading never makes the way cheaper than not knowing it');
  // random rides across the four districts: nearly always a way, quickly
  const all = [];
  for (const s of base.streets) for (const x of s.nums.values()) if (x.zone) all.push({ lat: x.lat, lon: x.lon, street: s.name });
  let seed = 11, miss = 0;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const t0 = performance.now();
  for (let i = 0; i < 120; i++) {
    const p = all[Math.floor(rnd() * all.length)], q = all[Math.floor(rnd() * all.length)];
    const w = graph.drive([p.lat, p.lon], rnd() * 360, q);
    if (!w) miss++;
    else assert.equal(w.steps[w.steps.length - 1].kind, 'arrive');
  }
  assert.ok(miss <= 3, `no way found ${miss} times`);
  assert.ok((performance.now() - t0) / 120 < 60, 'a way takes well under a tenth of a second');
});
test('pins: every district opens with 1111 at first, a changed pin locks the old one out, the sorter has his own', async () => {
  const { readFile } = await import('node:fs/promises');
  const A = await import('../js/access.js');
  const file = JSON.parse(await readFile(new URL('../access.json', import.meta.url), 'utf8'));
  for (const k of ['1240', '1250', '3', '4', 'all']) assert.ok(file.pins[k], 'the file has a pin for ' + k);
  assert.ok(await A.pinOpens(file, ['1250'], '1111'));
  assert.ok(await A.pinOpens(file, ['1250', '1240'], '1111'), 'two districts with one pin');
  assert.ok(await A.pinOpens(file, [A.ALL], '1111'));
  assert.ok(!(await A.pinOpens(file, ['1250'], '1112')));
  assert.ok(!(await A.pinOpens(file, ['1250'], '111')), 'too short');
  assert.ok(!(await A.pinOpens(file, ['1250'], 'abcd')));
  assert.ok(!(await A.pinOpens(file, [], '1111')));
  // the same pin gives another fingerprint in another district: one hash does not open them all
  assert.notEqual(file.pins['1250'], file.pins['1240']);
  const held = await A.entered(file, ['1250']);
  assert.ok(!A.pinChanged(file, held));
  const next = await A.withPins(file, ['1240', '1250', '3', '4', 'all'], { 1250: '4321' });
  assert.ok(A.pinChanged(next, held), 'the phone that entered with 1111 is let out');
  assert.ok(!A.pinChanged(next, await A.entered(file, ['1240'])), 'the other districts stay in');
  assert.ok(await A.pinOpens(next, ['1250'], '4321'));
  assert.ok(!(await A.pinOpens(next, ['1250'], '1111')));
  assert.ok(!(await A.pinOpens(next, ['1250', '1240'], '4321')), 'both districts need their pins to match');
  assert.equal(next.pins['1240'], file.pins['1240'], 'pins not named keep their fingerprints');
  const again = JSON.parse(A.fileText(next));
  assert.deepEqual(again, next, 'the text saved on GitHub reads back the same');
  // a district the file does not know yet opens with the first pin
  assert.ok(await A.pinOpens({ v: 1, pins: {} }, ['5'], A.FIRST_PIN));
  assert.ok(!A.pinChanged(null, held), 'no file (no signal): nobody is let out');
});

test('a district can go by a new number on the phone, while the parcels and the pin hold on to its id', async () => {
  const { readFile } = await import('node:fs/promises');
  const { AddressDb } = await import('../js/addressdb.js');
  const base = new AddressDb(JSON.parse(await readFile(new URL('../data/district.json', import.meta.url), 'utf8')), ['1250']);
  assert.equal(base.numOf('1250'), '1250');
  base.labels = { 1250: '3400' };
  assert.equal(base.numOf('1250'), '3400');
  assert.equal(base.numOf('1240'), '1240');
  assert.equal(base.idOfNum('3400'), '1250');
  assert.equal(base.idOfNum('1250'), '1250');
  assert.equal(base.nameOf('1250'), 'Иван');
  base.labels = { 3: '3500' };
  assert.equal(base.nameOf('3'), 'район 3', 'the pile mark stays what is written on the parcels');
  assert.ok(base.isHome('1250'));
});
test('where an address usually falls in a run', () => {
  const run = (...keys) => keys.map((k) => ({ key: k, street: k.split(' ')[0] }));
  let book = null;
  // Kabaty 7 last in 8 runs of 10, in the middle in 2
  for (let i = 0; i < 10; i++) book = learn(book, i < 8 ? run('A 1', 'B 2', 'C 3', 'Kabaty 7') : run('A 1', 'Kabaty 7', 'B 2', 'C 3', 'D 4'));
  const h = habitOf(book, 'Kabaty 7', 'Kabaty');
  assert.deepEqual(h, { part: 2, times: 8, of: 10, street: false });
  assert.match(habitText(h), /в конце рейса \(8 из 10\).*задней двери/);
  assert.equal(habitOf(book, 'A 1', 'A').part, 0);
  // too few runs, or no clear part: nothing is said
  assert.equal(habitOf(learn(null, run('A 1', 'B 2', 'C 3')), 'A 1', 'A'), null);
  assert.equal(learn(null, run('A 1', 'B 2')), null);
  let mixed = null;
  for (let i = 0; i < 6; i++) mixed = learn(mixed, i % 2 ? run('X 1', 'B 2', 'C 3') : run('B 2', 'C 3', 'X 1'));
  assert.equal(habitOf(mixed, 'X 1', 'X'), null);
  // a new house of a known street is told by its street
  assert.equal(habitOf(book, 'Kabaty 99', 'Kabaty').street, true);
  // only the last runs are kept
  assert.equal(book.houses['Kabaty 7'].length, KEEP);
});
test('entrance, floor and the shared book of flats', () => {
  assert.equal(flatId('Sielecka|10', ' 12 a'), 'Sielecka|10#12A');
  assert.equal(normApt('m. 5'), '5');
  // 40 flats in the entrance, 10 storeys: 4 a floor, from the parter up
  assert.equal(guessFloor('1-40', 10, '1'), 0);
  assert.equal(guessFloor('1-40', 10, '4'), 0);
  assert.equal(guessFloor('1-40', 10, '5'), 1);
  assert.equal(guessFloor('1-40', 10, '40'), 9);
  assert.equal(guessFloor('41-80', 10, '57'), 4);
  assert.equal(guessFloor('1-8;10-20', 5, '15'), 2);
  assert.equal(guessFloor('1-40', 0, '5'), null, 'no storeys known');
  assert.equal(guessFloor('1-3', 10, '2'), null, 'fewer flats than floors');
  assert.equal(guessFloor('1-40', 10, '99'), null);
  // two flats written down on different floors tell the rest
  assert.equal(guessFromKnown([['3', 0], ['13', 2]], '27', 11), 5);
  assert.equal(guessFromKnown([['3', 0], ['13', 2]], '1', 11), 0);
  assert.equal(guessFromKnown([['3', 0]], '27', 11), null);
  assert.equal(guessFromKnown([['3', 2], ['4', 2]], '27', 11), null);
  assert.equal(floorName(0), 'партер');
  assert.equal(floorName(3), '3 этаж');
  assert.equal(flatText({ door: '2', floor: 3, code: '12#34' }), 'подъезд 2, 3 этаж, код 12#34');
  assert.equal(flatText({ door: '2' }, 4), 'подъезд 2, примерно 4 этаж');
  assert.equal(flatText(null), '');
  // the courier's own record goes over the shared one, field by field
  const own = { 'S|1#5': { floor: 2, code: '99', t: 5 } };
  const shared = { 'S|1#5': { door: '1', floor: 1, lat: 52.1, lon: 21.1, t: 1 } };
  assert.deepEqual(recordOf(own, shared, 'S|1', '5'), { door: '1', floor: 2, lat: 52.1, lon: 21.1, code: '99', t: 5 });
  assert.equal(recordOf(own, shared, 'S|1', '6'), null);
  // door codes never reach the shared file
  assert.deepEqual(shareable({ door: '1', code: '99', asked: 3, t: 4 }), { door: '1', t: 4 });
  assert.equal(shareable({ code: '99', asked: 3 }), null);
  const merged = mergeBooks({ 'S|1#5': { door: '1', t: 1 } }, { 'S|1#5': { door: '2', code: 'x', t: 2 }, 'S|1#6': { asked: 1 }, bad: { door: '1', t: 1 } });
  assert.deepEqual(merged, { 'S|1#5': { door: '2', t: 2 } });
  assert.deepEqual(mergeBooks({ 'S|1#5': { door: '1', t: 9 } }, { 'S|1#5': { door: '2', t: 2 } }), { 'S|1#5': { door: '1', t: 9 } }, 'the newer record wins');
  const text = sharedText(merged);
  assert.deepEqual(readShared(text), merged);
  assert.equal(readShared('hello'), null);
  assert.deepEqual(readShared('{"v":1,"flats":{}}'), {});
});

test('the shared file of the site reads', async () => {
  const file = await readFile(new URL('../doors.json', import.meta.url), 'utf8');
  assert.ok(readShared(file));
});
// ---------- firms ----------

test('firms: a business name is taken from a code, a person never is', () => {
  assert.equal(firmFromCode('A|ABC Sp. z o.o.|Sielecka 10|Warszawa||x||'), 'ABC Sp. z o.o.');
  assert.equal(firmFromCode('A|Apteka Ziko|Sielecka 10|Warszawa||x||'), 'Apteka Ziko');
  assert.equal(firmFromCode('A|Jan Kowalski|Sielecka 10|Warszawa||x||'), '');
  assert.equal(firmFromCode('A|Anna Nowak-Salonen|Sielecka 10|Warszawa||x||'), '');
  assert.equal(firmName('Kancelaria Adwokacka'), 'Kancelaria Adwokacka');
  assert.equal(firmName(''), '');
  const read = onLabelCodesFirm();
  assert.equal(read.firm, 'XYZ S.A.');
  assert.equal(labelCodes([{ text: 'A|Jan Kowalski|Sielecka 10|Warszawa||x||', x: 0, y: 0, size: 0 }]).firm, undefined);
});
function onLabelCodesFirm() {
  return labelCodes([{ text: 'A|XYZ S.A.|Sielecka 10|Warszawa||x||', x: 0, y: 0, size: 0 }]);
}

test('firms: the web lookup sends the firm and the house only, and the searches are paid for', async () => {
  const answer = { found: true, name: 'Apteka Ziko', entrance: 'с улицы', floor: 'партер', hours: 'пн–пт 8–20', how: '', phone: '', sure: 'yes' };
  const lib = fakeClaude([
    { content: [{ type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://ziko.pl/apteka', title: 'Ziko' }] }], stop_reason: 'pause_turn', usage: { input_tokens: 1000, output_tokens: 10, server_tool_use: { web_search_requests: 1 } } },
    { content: [{ type: 'text', text: JSON.stringify(answer) }], stop_reason: 'end_turn', usage: { input_tokens: 2000, output_tokens: 100, server_tool_use: { web_search_requests: 1 } } },
  ]);
  let paid = null;
  const got = await askFirm(lib.Anthropic, lib.client, { model: 'claude-opus-5-5', firm: 'Apteka Ziko', address: 'Sielecka 10, 00-738 Warszawa', onUsage: (u) => (paid = u) });
  assert.equal(got.entrance, 'с улицы');
  assert.deepEqual(got.sources, [{ url: 'https://ziko.pl/apteka', title: 'Ziko' }]);
  assert.equal(lib.sent.length, 2);
  const { params } = lib.sent[0];
  assert.equal(params.tools[0].type, 'web_search_20260318');
  assert.equal(params.tools[0].max_uses, 3);
  assert.match(params.messages[0].content, /Apteka Ziko[\s\S]*Sielecka 10/);
  // the paused turn goes back as it stood
  assert.equal(lib.sent[1].params.messages[1].role, 'assistant');
  assert.equal(paid.searches, 2);
  assert.equal(paid.input, 3000);
  assert.ok(Math.abs(costOf(paid) - (3000 * 4 + 110 * 20) / 1e6 - 0.02) < 1e-9);
});
test('the day track: drives, parkings with the walk to the doors, long stands', () => {
  // a made-up day: 2 km by van, parked 6 minutes with 150 m to a door and back, 1 km more, then 4 minutes standing
  const M = 1 / 111195; // degrees of latitude per metre
  const pts = [];
  let t = 1_800_000_000, lat = 52.2, lon = 21.03;
  const at = (dLat = 0, dLon = 0, spd = null) => pts.push([t, +(lat + dLat).toFixed(6), +(lon + dLon).toFixed(6), 6, spd]);
  for (let i = 0; i < 200; i++, t += 1) { if (i % 3 === 0) at(0, 0, 10); lat += 10 * M; } // 2 km north at 10 m/s
  const park = [lat, lon];
  for (let s = 0; s <= 360; s += 15, t += 15) {
    const k = s <= 180 ? s / 180 : (360 - s) / 180; // to the door and back at walking pace
    at(0, (150 * k * M) / Math.cos((lat * Math.PI) / 180), 1.2);
  }
  for (let i = 0; i < 100; i++, t += 1) { if (i % 3 === 0) at(0, 0, 10); lat += 10 * M; } // 1 km more
  for (let s = 0; s <= 240; s += 20, t += 20) at(0, 0, 0); // standing 4 minutes
  const ev = [[pts[80][0], 'go', 'рейс'], [park ? pts.find((p) => p[0] > 1_800_000_000 + 380)[0] : 0, 'done', 'Sielecka 10, 1 пачка']];
  const day = readDay({ day: '2027-01-01', pts, ev });
  assert.ok(Math.abs(day.driveM - 3000) < 250, `driven ${day.driveM}`);
  assert.ok(day.walkM > 220 && day.walkM < 400, `walked ${day.walkM}`);
  assert.ok(day.parks.length >= 1);
  const first = day.parks[0];
  assert.ok(meters([first.lat, first.lon], park) < 40, 'parked where the drive ended');
  assert.ok(first.t1 - first.t0 >= 340 && first.t1 - first.t0 <= 400, `parked ${first.t1 - first.t0} s`);
  assert.ok(first.awayM > 120 && first.awayM < 170, `went ${first.awayM} m from the van`);
  assert.deepEqual(first.done, ['Sielecka 10, 1 пачка']);
  assert.ok(day.stays.some((s) => s.t1 - s.t0 >= 200), 'the four minutes standing are a long stand');
  assert.equal(day.gaps.length, 0);
  // the file: a summary on top, the points as they were
  const file = dayFile({ day: '2027-01-01', pts, ev }, { app: 31 });
  assert.equal(file.points.length, pts.length);
  assert.equal(file.parks[0].done[0], 'Sielecka 10, 1 пачка');
  assert.ok(file.km.drive > 2.7 && file.km.drive < 3.3);
  // a gap: the app was closed for ten minutes
  const gap = pts.slice(0, 50).concat(pts.slice(50).map((p) => [p[0] + 600, ...p.slice(1)]));
  assert.equal(readDay({ pts: gap, ev: [] }).gaps.length, 1);
  assert.equal(readDay({ pts: [], ev: [] }).parks.length, 0);
});
test('a login is latin letters and digits, 3 to 24, in lower case', () => {
  assert.equal(tidyLogin(' Ivan.K '), 'ivan.k');
  assert.equal(tidyLogin('zhenya_1240'), 'zhenya_1240');
  assert.equal(tidyLogin('Иван'), '');
  assert.equal(tidyLogin('ab'), '');
  assert.equal(tidyLogin('a b c'), '');
});

test('a worker’s login is made of his name', () => {
  assert.equal(loginFrom('Женя'), 'zhenya');
  assert.equal(loginFrom('Иван Петров'), 'ivan.petrov');
  assert.equal(loginFrom('Łukasz'), 'lukasz');
  assert.equal(loginFrom('Ян'), 'yan');
  assert.equal(loginFrom('Ли'), 'li1');
  assert.equal(loginFrom('!!!'), '');
});

test('a stop nailed by hand keeps its place, the rest is ordered around it', () => {
  // 40 points along one street, shuffled; the courier wants the 31st of them third
  const line = [...Array(40).keys()].map((i) => [52.2 + i * 0.001, 21.0]);
  const pts = line.map((p, i) => line[(i * 17) % 40]);
  const M = pts.map((a) => pts.map((b) => dist(a, b)));
  const big = pts.indexOf(line[30]);
  const len = (ord) => ord.slice(1).reduce((s, x, i) => s + M[ord[i]][x], 0);
  const o = optimizeAround(M, new Map([[2, big]]));
  assert.equal(o.length, 40);
  assert.equal(new Set(o).size, 40);
  assert.equal(o[2], big);
  // no worse than the best free order with the nailed stop simply put third
  const free = optimizeOrder(M).filter((x) => x !== big);
  free.splice(2, 0, big);
  assert.ok(len(o) <= len(free) + 1e-6);
  // from a start: the start stays first, the nailed stop where it was put
  const o2 = optimizeAround(M, new Map([[5, big]]), true);
  assert.equal(o2[0], 0);
  assert.equal(o2[5], big);
  // nothing nailed: the same as the free order
  assert.deepEqual(optimizeAround(M, new Map()), optimizeOrder(M));
});