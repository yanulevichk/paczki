// Two optional online helpers. The app works without them and quietly falls back.
//   registryFind - the Polish state address registry (GUGiK) locates a building the district base does not have
//   roadMatrix / roadLegs - a public routing server (OSRM) measures real driving between stops
// Only a street with a house number, or bare coordinates, are sent: never names or flat numbers.

async function getJson(url, timeout) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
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
