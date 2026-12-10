// Optional online helpers. The app works without them and quietly falls back.
//   registryFind - the Polish state address registry (GUGiK) locates a building the district base does not have
//   osmFind - OpenStreetMap's search (Nominatim) locates a building of another district that the registry does not find
//   osmAbout - the same search tells where about such an address is when the building is not found
//   photonFind - a second, more forgiving search over OpenStreetMap (Photon) for a building the two above miss
//   roadMatrix / roadLegs - a public routing server (OSRM) measures real driving between stops
// Only a town, a street with or without a house number, a postcode, or bare coordinates are sent: never names or flat numbers.

async function getJson(url, timeout, referrerPolicy = 'no-referrer') {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal, credentials: 'omit', referrerPolicy });
    if (!r.ok) throw new Error('http ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

const REGISTRY = 'https://services.gugik.gov.pl/uug/';

/** Address points the registry returns for "city, street number". It answers loosely, so the caller must check them. */
export async function registryFind(city, street, num, timeout = 7000) {
  const address = `${city}, ${street} ${num}`;
  const json = await getJson(`${REGISTRY}?request=GetAddress&srid=4326&address=${encodeURIComponent(address)}`, timeout);
  const rows = json && json.results && typeof json.results === 'object' ? Object.values(json.results) : [];
  return rows
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      street: String(r.street || ''),
      number: String(r.number || ''),
      code: String(r.code || ''),
      city: String(r.city || ''),
      lat: parseFloat(r.y),
      lon: parseFloat(r.x),
    }))
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
}

const OSM_SEARCH = 'https://nominatim.openstreetmap.org/search';
const osmSeen = new Map();
let osmTurn = Promise.resolve();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * One question to OpenStreetMap's search. The public server asks for one request a second at most and for
 * the app to name itself, so the calls wait for each other, an answer is asked for only once, and the
 * address of this site goes along.
 */
function osmAsk(params, timeout) {
  const url = OSM_SEARCH + '?' + new URLSearchParams({ ...params, countrycodes: 'pl', format: 'jsonv2', addressdetails: '1', limit: '10', 'accept-language': 'pl' });
  const ask = async () => {
    if (osmSeen.has(url)) return osmSeen.get(url);
    const json = await getJson(url, timeout, 'strict-origin-when-cross-origin');
    const rows = (Array.isArray(json) ? json : []).filter((x) => x && x.address && Number.isFinite(parseFloat(x.lat)) && Number.isFinite(parseFloat(x.lon)));
    osmSeen.set(url, rows);
    return rows;
  };
  if (osmSeen.has(url)) return Promise.resolve(osmSeen.get(url));
  const run = osmTurn.then(ask);
  osmTurn = run.then(() => pause(1100), () => pause(1100));
  return run;
}

/** An answer of the search in the registry's shape. */
const osmRow = (x) => ({
  street: String(x.address.road || x.address.pedestrian || x.address.square || x.address.place || ''),
  number: String(x.address.house_number || ''),
  code: String(x.address.postcode || ''),
  city: String(x.address.city || x.address.town || x.address.village || x.address.hamlet || ''),
  lat: parseFloat(x.lat),
  lon: parseFloat(x.lon),
});

/**
 * The registry's question to OpenStreetMap's search. It knows what the registry does not: a street by its
 * last word alone ("Andersa") and a town written without Polish letters ("Zabki"). With no town given,
 * the postcode narrows the search. Rows come back in the registry's shape; only buildings are kept.
 */
export async function osmFind(city, street, num, postcode = '', timeout = 8000) {
  if (!city && !postcode) return [];
  const rows = await osmAsk({ street: `${num} ${street}`, ...(city ? { city } : { postalcode: postcode }) }, timeout);
  return rows.filter((x) => x.address.house_number).map(osmRow);
}

const TOWN_KINDS = new Set(['city', 'town', 'village', 'hamlet', 'municipality', 'suburb', 'administrative']);

/**
 * Where about an address is, for a house that nobody finds. One of three questions, by what is given:
 *   street with a postcode or a town - the street itself (rows without a house number)
 *   postcode alone                   - the middle of the area that postcode serves
 *   town alone                       - the middle of the town
 * Rows come back in the registry's shape.
 */
export async function osmAbout({ street = '', city = '', postcode = '' }, timeout = 8000) {
  if (street) {
    if (!city && !postcode) return [];
    const rows = await osmAsk({ street, ...(postcode ? { postalcode: postcode } : { city }) }, timeout);
    return rows.filter((x) => !x.address.house_number).map(osmRow).filter((r) => r.street);
  }
  if (postcode) {
    const rows = await osmAsk({ postalcode: postcode }, timeout);
    return rows.filter((x) => x.type === 'postcode' || x.addresstype === 'postcode').map(osmRow).filter((r) => r.code === postcode);
  }
  if (!city) return [];
  const rows = await osmAsk({ city }, timeout);
  return rows.filter((x) => TOWN_KINDS.has(x.addresstype) || TOWN_KINDS.has(x.type)).map(osmRow);
}

const PHOTON = 'https://photon.komoot.io/api/';

/** The houses of Photon's answer in the registry's shape. */
export function photonRows(json) {
  const list = json && Array.isArray(json.features) ? json.features : [];
  return list
    .filter((f) => f && f.properties && f.geometry && Array.isArray(f.geometry.coordinates))
    .filter((f) => f.properties.housenumber && String(f.properties.countrycode || '').toUpperCase() === 'PL')
    .map((f) => ({
      street: String(f.properties.street || f.properties.name || ''),
      number: String(f.properties.housenumber),
      code: String(f.properties.postcode || ''),
      city: String(f.properties.city || f.properties.town || f.properties.village || ''),
      lat: Number(f.geometry.coordinates[1]),
      lon: Number(f.geometry.coordinates[0]),
    }))
    .filter((r) => r.street && Number.isFinite(r.lat) && Number.isFinite(r.lon));
}

/**
 * A second search over OpenStreetMap (Photon, run by Komoot). It matches a whole line the way a person types
 * it and forgives what the other two do not: a street without its first name, a letter off, no Polish letters.
 * It is asked last, when the registry and Nominatim have not found the house. Rows come in the registry's shape.
 */
export async function photonFind(city, street, num, timeout = 7000) {
  if (!city) return [];
  const json = await getJson(PHOTON + '?' + new URLSearchParams({ q: `${street} ${num}, ${city}`, layer: 'house', limit: '10' }), timeout);
  return photonRows(json);
}

const ROUTER = 'https://router.project-osrm.org';
const path = (points) => points.map((p) => p[1].toFixed(6) + ',' + p[0].toFixed(6)).join(';');

/** Driving seconds between every pair of points ([lat, lon]). Unreachable pairs come back as null. */
export async function roadMatrix(points, timeout = 8000) {
  const json = await getJson(`${ROUTER}/table/v1/driving/${path(points)}?annotations=duration`, timeout);
  if (json.code !== 'Ok' || !Array.isArray(json.durations)) throw new Error('router: ' + json.code);
  return json.durations;
}

/**
 * The drive through the points in the given order, leg by leg (a leg goes from one point to the next):
 * [{ line: [[lat, lon], ...], meters, seconds }, ...]
 */
export async function roadLegs(points, timeout = 10000) {
  const json = await getJson(`${ROUTER}/route/v1/driving/${path(points)}?overview=false&steps=true&geometries=geojson&continue_straight=false`, timeout);
  const route = json.code === 'Ok' && json.routes && json.routes[0];
  if (!route || !Array.isArray(route.legs) || route.legs.length !== points.length - 1) throw new Error('router: ' + json.code);
  return route.legs.map((leg) => ({
    line: (leg.steps || []).flatMap((step) => (step.geometry && step.geometry.coordinates ? step.geometry.coordinates.map(([lon, lat]) => [lat, lon]) : [])),
    meters: leg.distance,
    seconds: leg.duration,
  }));
}
