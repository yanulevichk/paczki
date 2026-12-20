// Offline support.
//   the app itself  - fresh from the network when there is signal, from the cache when there is none
//   map, addresses,
//   fonts, icons    - from the cache at once and refreshed behind the scenes (they are big and change rarely)
//   libraries       - cached on first use (their URLs carry a version, so they never change)
//   map tiles       - cached as they are looked at, so the streets around the district stay visible without signal
// Requests to Claude, the address registry and the address search are never touched. There is no routing server:
// The number is the build's: the same as VERSION in js/app.js and as version.json. Raise all three with every release.
const APP = 'paczki-app-v34';
const LIBS = 'paczki-libs-v1';
const TILES = 'paczki-tiles-v1';

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/ui.js',
  './js/access.js',
  './js/addressdb.js',
  './js/matcher.js',
  './js/away.js',
  './js/planner.js',
  './js/roads.js',
  './js/geo.js',
  './js/store.js',
  './js/ocr.js',
  './js/codes.js',
  './js/prep.js',
  './js/reader.js',
  './js/services.js',
  './js/plan.js',
  './js/doors.js',
  './js/sound.js',
  './js/habit.js',
  './js/flats.js',
  './js/photos.js',
  './js/firms.js',
  './js/track.js',
  './js/cloud.js',
  './data/district.json',
  './data/map.json',
  './data/roads.json',
  './fonts/onest-cyrillic.woff2',
  './fonts/onest-latin.woff2',
  './fonts/onest-latin-ext.woff2',
  './fonts/oswald-cyrillic.woff2',
  './fonts/oswald-latin.woff2',
  './fonts/oswald-latin-ext.woff2',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];
const MAP_LIB = ['https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css', 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js'];
const LIB_HOSTS = new Set(['cdn.jsdelivr.net', 'tessdata.projectnaptha.com']);
const SLOW = /\/(data|fonts|icons)\//;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const app = await caches.open(APP);
      await app.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
      const libs = await caches.open(LIBS);
      await Promise.all(MAP_LIB.map((u) => libs.add(new Request(u, { mode: 'cors' })).catch(() => {})));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (![APP, LIBS, TILES].includes(name)) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

// When the network has just failed to answer, the cache answers at once for a while:
// in a stairwell with one bar of signal the app must not wait out a timeout for every file in turn.
let quietUntil = 0;

async function fresh(request) {
  const cache = await caches.open(APP);
  const stored = async () => (await cache.match(request, { ignoreSearch: true })) || (request.mode === 'navigate' ? await cache.match('./index.html') : undefined);
  if (Date.now() < quietUntil) {
    const hit = await stored();
    if (hit) return hit;
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 3500);
  try {
    const res = await fetch(request, { signal: ctl.signal });
    if (res.ok && !new URL(request.url).search) cache.put(request, res.clone()).catch(() => {});
    return res;
  } catch {
    quietUntil = Date.now() + 20000;
    return (await stored()) || Response.error();
  } finally {
    clearTimeout(timer);
  }
}

/** The stored copy at once; the network copy replaces it for the next time. */
async function swift(event) {
  const request = event.request;
  const cache = await caches.open(APP);
  const hit = await cache.match(request, { ignoreSearch: true });
  const renew = fetch(request)
    .then(async (res) => {
      if (res.ok && !new URL(request.url).search) await cache.put(request, res.clone());
      return res;
    })
    .catch(() => null);
  if (!hit) return (await renew) || Response.error();
  event.waitUntil(renew);
  return hit;
}

async function kept(request, name, cap) {
  const cache = await caches.open(name);
  const hit = await cache.match(request.url, { ignoreVary: true });
  if (hit) return hit;
  // Scripts that a worker pulls in (the label reader does) arrive as no-cors requests, and such an answer
  // is sealed: it cannot be checked or kept. These hosts serve any origin, so the file is asked for openly.
  const res = await fetch(request.mode === 'no-cors' ? new Request(request.url, { mode: 'cors', credentials: 'omit' }) : request);
  if (res.ok) {
    await cache.put(request.url, res.clone());
    if (cap) {
      const keys = await cache.keys();
      for (let i = 0; i < keys.length - cap; i++) await cache.delete(keys[i]);
    }
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin === self.location.origin) event.respondWith(SLOW.test(url.pathname) ? swift(event) : fresh(request));
  else if (LIB_HOSTS.has(url.hostname)) event.respondWith(kept(request, LIBS, 0));
  else if (url.hostname === 'tile.openstreetmap.org') event.respondWith(kept(request, TILES, 1200));
});
