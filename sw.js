// Offline support and updates.
//
// - The app (every file in PRECACHE) is saved when this worker installs and served from that
//   saved copy, so Ride 3D opens and runs without a network. VERSION must change with every
//   release (test/sw.test.js keeps it equal to the app's VERSION): the browser then sees a new
//   sw.js, saves the new files beside the old ones, and the page offers "Update" (ride/js/app.js).
//   Nothing changes under a running ride; the new version takes over when the rider taps Update.
// - Map, imagery and elevation tiles are saved as they load (TILES, oldest dropped past
//   MAX_TILES), so a route seen once online can be ridden again offline.
// - Other files of this site (land cover demo, textures) are served from a saved copy and
//   refreshed in the background.

const VERSION = '1.2.1';
const APP = `ride-app-${VERSION}`;
const FILES = 'ride-files';
const TILES = 'ride-tiles';
const MAX_TILES = 20000;
const TILE_HOSTS = new Set(['server.arcgisonline.com', 's3.amazonaws.com', 'tiles.maps.eox.at']);

const PRECACHE = [
  './',
  'index.html',
  'ride/',
  'ride/index.html',
  'ride/icon-192.png',
  'ride/icon-512.png',
  'ride/manifest.webmanifest',
  'ride/style.css',
  'ride/js/app.js',
  'ride/js/ble-protocol.js',
  'ride/js/export.js',
  'ride/js/fit.js',
  'ride/js/geo.js',
  'ride/js/homemap.js',
  'ride/js/minimap2d.js',
  'ride/js/parsers.js',
  'ride/js/physics.js',
  'ride/js/profile.js',
  'ride/js/segments.js',
  'ride/js/strava.js',
  'ride/js/trainer.js',
  'ride/js/terrain/far.js',
  'ride/js/terrain/osm.js',
  'ride/js/terrain/profile.js',
  'ride/js/terrain/route3d.js',
  'ride/js/terrain/sky.js',
  'ride/js/terrain/sources.js',
  'ride/js/terrain/sun.js',
  'ride/js/terrain/tiles.js',
  'ride/js/terrain/vegetation.js',
  'ride/js/terrain/view3d.js',
  'ride/js/terrain/weather.js',
  'ride/vendor/leaflet/leaflet.css',
  'ride/vendor/leaflet/leaflet.js',
  'ride/vendor/three/three.core.min.js',
  'ride/vendor/three/three.module.min.js',
  'samples/eastrail-bellevue-redmond.gpx',
  'samples/eastrail-bellevue-redmond.osm.json',
  'samples/issaquah-chinatown-trails.gpx',
  'samples/issaquah-chinatown-trails.osm.json',
  'samples/i90-seattle-issaquah.gpx',
  'samples/i90-seattle-issaquah.osm.json',
  'samples/sr520-uw-redmond.gpx',
  'samples/sr520-uw-redmond.osm.json',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      // The first release saved here (or one replacing the old no-cache worker, whose pages
      // have no Update button) takes over at once; later ones wait for the rider's Update.
      const first = !(await caches.keys()).some((k) => k.startsWith('ride-app-'));
      // Fresh copies, past GitHub Pages' 10-minute HTTP cache, so a release is never saved half old.
      const cache = await caches.open(APP);
      await cache.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' })));
      if (first) await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('ride-app-') && k !== APP).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (e) => {
  if (e.data === 'update') self.skipWaiting();
  if (e.data === 'version') e.source?.postMessage({ version: VERSION });
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) e.respondWith(own(req, url));
  else if (TILE_HOSTS.has(url.hostname)) e.respondWith(tile(req));
});

/** This site's files: the saved release first (pages whatever their ?query), else saved and refreshed. */
async function own(req, url) {
  const app = await caches.open(APP);
  const hit = await app.match(req, { ignoreSearch: req.mode === 'navigate' || url.pathname.endsWith('/') });
  if (hit) return hit;
  const files = await caches.open(FILES);
  const saved = await files.match(req);
  const fresh = fetch(req).then((res) => {
    if (res.ok) files.put(req, res.clone());
    return res;
  });
  if (!saved) return fresh;
  fresh.catch(() => {});
  return saved;
}

let added = 0;

/** Map and terrain tiles: saved copy first; new ones saved, the oldest dropped past MAX_TILES. */
async function tile(req) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    if (++added % 500 === 0) trim(cache);
  }
  return res;
}

async function trim(cache) {
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TILES))) await cache.delete(k);
}
