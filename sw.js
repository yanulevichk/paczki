// Offline support.
//   the app itself - fresh from the network when there is signal, from the cache when there is none
//   libraries      - cached on first use (their URLs carry a version, so they never change)
//   map tiles      - cached as they are looked at, so the district stays visible without signal
// Requests to Claude, the address registry and the routing server are never touched.
const APP = 'paczki-app-v1';
const LIBS = 'paczki-libs-v1';
const TILES = 'paczki-tiles-v1';

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/ui.js',
  './js/addressdb.js',
  './js/matcher.js',
  './js/planner.js',
  './js/geo.js',
  './js/store.js',
  './js/ocr.js',
  './js/prep.js',
  './js/reader.js',
  './js/services.js',
  './data/district.json',
  './fonts/sofia-sans-condensed-cyrillic.woff2',
  './fonts/sofia-sans-condensed-latin.woff2',
  './fonts/sofia-sans-condensed-latin-ext.woff2',
  './icons/icon-192.png',
  './icons/icon-512.png',
];
const MAP_LIB = ['https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css', 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js'];
const LIB_HOSTS = new Set(['cdn.jsdelivr.net', 'tessdata.projectnaptha.com']);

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

async function fresh(request) {
  const cache = await caches.open(APP);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4000);
  try {
    const res = await fetch(request, { signal: ctl.signal });
    if (res.ok && !new URL(request.url).search) cache.put(request, res.clone());
    return res;
  } catch {
    const hit = (await cache.match(request, { ignoreSearch: true })) || (request.mode === 'navigate' ? await cache.match('./index.html') : null);
    return hit || Response.error();
  } finally {
    clearTimeout(timer);
  }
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
  if (url.origin === self.location.origin) event.respondWith(fresh(request));
  else if (LIB_HOSTS.has(url.hostname)) event.respondWith(kept(request, LIBS, 0));
  else if (url.hostname === 'tile.openstreetmap.org') event.respondWith(kept(request, TILES, 1200));
});
