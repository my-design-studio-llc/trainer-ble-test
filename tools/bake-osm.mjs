// Bakes the OpenStreetMap buildings, landmarks, bridges and tunnels along a GPX route into a compact JSON file,
// so the bundled sample routes don't depend on the (slow, often busy) public Overpass API.
//
//   node tools/bake-osm.mjs samples/eastrail-bellevue-redmond.gpx samples/eastrail-bellevue-redmond.osm.json
//   node tools/bake-osm.mjs <gpx> <out.json> --crossings   (only refresh bridges / tunnels in an existing file)
//   node tools/bake-osm.mjs <gpx> <out.json> --places      (only refresh the parks and places naming checkpoints)

import fs from 'node:fs';
import { buildRoute, haversine } from '../ride/js/geo.js';
import { BUILDING_REACH, LANDMARK_REACH, crossingsQuery, overpassQuery, parseOsm } from '../ride/js/terrain/osm.js';

const OVERPASS = process.env.OVERPASS ?? 'https://overpass-api.de/api/interpreter';
const CHUNK_KM = 8;
const CROSSING_REACH = 60; // a bridge point this close: on the route or over it
const [gpxPath, outPath, mode] = process.argv.slice(2);
const onlyCrossings = mode === '--crossings';

const points = [...fs.readFileSync(gpxPath, 'utf8').matchAll(/<trkpt lat="([\d.-]+)" lon="([\d.-]+)"/g)].map((m) => ({ lat: +m[1], lng: +m[2] }));
const route = buildRoute(points);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (mode === '--places') {
  await bakePlaces();
  process.exit(0);
}

/**
 * Parks the route touches and neighbourhoods / towns it passes, to name the checkpoints
 * between segments (ride/js/segments.js). A park is placed at its edge nearest the route.
 */
async function bakePlaces() {
  const pad = 0.01;
  const bbox = [Math.min(...route.lat) - pad, Math.min(...route.lng) - pad, Math.max(...route.lat) + pad, Math.max(...route.lng) + pad].map((v) => v.toFixed(4)).join(',');
  const json = await overpass(`[out:json][timeout:180][bbox:${bbox}];
wr["leisure"~"^(park|nature_reserve)$"]["name"]["access"!~"^(private|no)$"];
out geom qt;
node["place"~"^(city|town|village|suburb|neighbourhood|quarter)$"]["name"];
out qt;`);
  const dist = (lat, lng) => {
    let best = Infinity;
    for (let i = 0; i < route.n; i += 2) best = Math.min(best, haversine({ lat, lng }, { lat: route.lat[i], lng: route.lng[i] }));
    return best;
  };
  const places = [];
  for (const e of json.elements ?? []) {
    if (e.type === 'node') {
      if (dist(e.lat, e.lon) <= 800) places.push({ name: e.tags.name, kind: 'place', lat: e.lat, lng: e.lon });
      continue;
    }
    if (/\b(club|tract)\b/i.test(e.tags.name)) continue; // private, whatever the tags say
    let best = { off: Infinity };
    const geom = e.geometry ?? e.members?.flatMap((m) => m.geometry ?? []) ?? [];
    for (const p of geom) {
      const off = dist(p.lat, p.lon);
      if (off < best.off) best = { off, lat: p.lat, lng: p.lon };
    }
    // Rough size (half the bounding box), so a big park known to everyone wins over a pocket park.
    const b = e.bounds;
    const sw = b && { lat: b.minlat, lng: b.minlon };
    const ha = b ? (0.5 * haversine(sw, { lat: b.minlat, lng: b.maxlon }) * haversine(sw, { lat: b.maxlat, lng: b.minlon })) / 1e4 : 0;
    if (best.off <= 60) places.push({ name: e.tags.name, kind: 'park', ha: Math.round(ha * 10) / 10, lat: best.lat, lng: best.lng });
  }
  const out = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  out.places = places.map((p) => ({ ...p, lat: Math.round(p.lat * 1e6) / 1e6, lng: Math.round(p.lng * 1e6) / 1e6 }));
  fs.writeFileSync(outPath, JSON.stringify(out));
  console.log(`${places.length} places: ${places.map((p) => p.name).join(', ')}`);
}

async function overpass(query) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(OVERPASS, { method: 'POST', headers: { 'User-Agent': 'trainer-ble-test bake-osm' }, body: new URLSearchParams({ data: query }) }).catch((err) => ({ ok: false, status: err.message }));
    // A busy server can answer 200 with an XML error page (rate limit, timeout) instead of JSON.
    const text = res.ok ? await res.text() : '';
    if (res.ok && text.trimStart().startsWith('{')) return JSON.parse(text);
    const why = res.ok ? text.match(/<p>(?:<strong[^>]*>)?([^<]*)/)?.[1]?.trim() || 'not JSON' : res.status;
    if (attempt === 6) throw new Error(`Overpass ${why}`);
    console.log(`  Overpass ${why}, retrying`);
    await sleep(attempt * 10000);
  }
}

// Distance from a point to a piece of the route, checked against samples every 5 m (good to ~2.5 m).
const near = (piece, lat, lng, reach) => {
  for (let i = 0; i < piece.n; i++) if (haversine({ lat, lng }, { lat: piece.lat[i], lng: piece.lng[i] }) <= reach + 2.5) return true;
  return false;
};

const per = Math.round((CHUNK_KM * 1000) / route.step);
const buildings = new Map();
const landmarks = new Map();
const crossings = new Map();
for (let i = 0; i < route.n - 1; i += per) {
  const end = Math.min(route.n, i + per + 1);
  const piece = { ...route, n: end - i, lat: route.lat.slice(i, end), lng: route.lng.slice(i, end) };
  console.log(`km ${((i * route.step) / 1000).toFixed(0)}-${(((end - 1) * route.step) / 1000).toFixed(0)}`);
  const f = parseOsm(await overpass(onlyCrossings ? crossingsQuery(piece) : overpassQuery(piece)));
  for (const l of f.landmarks) if (near(piece, l.lat, l.lng, LANDMARK_REACH + (l.ring ? 20 : 0))) landmarks.set(l.id, l);
  for (const b of f.buildings) if (!buildings.has(b.id) && b.ring.some(([la, lo]) => near(piece, la, lo, BUILDING_REACH))) buildings.set(b.id, b);
  for (const c of f.crossings) if (!crossings.has(c.id) && c.line.some(([la, lo]) => near(piece, la, lo, CROSSING_REACH))) crossings.set(c.id, c);
  await sleep(2000);
}

const r6 = (v) => Math.round(v * 1e6) / 1e6;
const ring = (pts) => pts?.map(([la, lo]) => [r6(la), r6(lo)]) ?? null;
const out = onlyCrossings ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : {
  source: 'OpenStreetMap contributors (ODbL), via Overpass API',
  buildings: [...buildings.values()].map((b) => ({ ring: ring(b.ring), height: b.height })),
  landmarks: [...landmarks.values()].map((l) => ({ ...l, lat: r6(l.lat), lng: r6(l.lng), ring: ring(l.ring) })),
};
out.crossings = [...crossings.values()].map(({ id, ...c }) => ({ ...c, line: ring(c.line) }));
fs.writeFileSync(outPath, JSON.stringify(out));
console.log(`${out.buildings.length} buildings, ${out.landmarks.length} landmarks: ${out.landmarks.map((l) => l.name).join(', ')}`);
console.log(`${out.crossings.length} bridges / tunnels: ${out.crossings.map((c) => `${c.kind} ${c.name ?? c.way}`).join(', ')}`);
console.log(`wrote ${outPath} (${(fs.statSync(outPath).size / 1024).toFixed(0)} KB)`);
