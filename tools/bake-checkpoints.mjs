#!/usr/bin/env node
// Picks the checkpoints of a sample route and writes them into the GPX as waypoints
// (<wpt><type>checkpoint</type>), which the app keeps as they are. Every hub in
// samples/hubs.json the route passes (where routes meet) is a checkpoint; between those,
// one more every ~12-15 km at the named place nearest the even split point, preferring the
// well-known ones in samples/checkpoint-names.json.
// Run tools/bake-osm.mjs <gpx> <osm.json> --places first, for parks and neighbourhood names.
//
//   node tools/bake-checkpoints.mjs samples/i90-seattle-issaquah.gpx samples/i90-seattle-issaquah.osm.json

import fs from 'node:fs';
import { buildRoute } from '../ride/js/geo.js';
import { placeCrossings } from '../ride/js/terrain/osm.js';
import { checkpointCandidates, checkpoints } from '../ride/js/segments.js';

const [gpxPath, osmPath] = process.argv.slice(2);
if (!osmPath) {
  console.error('usage: node tools/bake-checkpoints.mjs <route.gpx> <route.osm.json>');
  process.exit(1);
}
let gpx = fs.readFileSync(gpxPath, 'utf8');
const points = [...gpx.matchAll(/<trkpt lat="([\d.-]+)" lon="([\d.-]+)"/g)].map((m) => ({ lat: +m[1], lng: +m[2] }));
const route = buildRoute(points);
const osm = JSON.parse(fs.readFileSync(osmPath, 'utf8'));
const candidates = checkpointCandidates(route, osm, placeCrossings(route, osm.crossings ?? []));
// Hubs on the route (within 30 m), at their nearest point along it.
const hubs = JSON.parse(fs.readFileSync(new URL('../samples/hubs.json', import.meta.url), 'utf8'));
const fixed = checkpointCandidates(route, { waypoints: hubs.filter((h) => onRoute(h, 30)) });
// Better-known places (samples/checkpoint-names.json) win over others up to 2 km nearer the split point.
const named = JSON.parse(fs.readFileSync(new URL('../samples/checkpoint-names.json', import.meta.url), 'utf8'));
candidates.push(...checkpointCandidates(route, { waypoints: named }).map((c) => ({ ...c, rank: -2 })));
const cps = checkpoints(route.total, candidates, undefined, undefined, fixed).slice(1, -1);

function onRoute(h, reach) {
  const kx = 111320 * Math.cos((h.lat * Math.PI) / 180);
  for (let i = 0; i < route.n; i++) if (Math.hypot((route.lat[i] - h.lat) * 111320, (route.lng[i] - h.lng) * kx) <= reach) return true;
  return false;
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Hubs are written as type hub (the route's ends too, so the app can mark them), checkpoints as checkpoint.
const hubNames = new Set(fixed.map((h) => h.name));
const ends = fixed.filter((h) => !cps.some((cp) => cp.name === h.name));
const wpts = [...cps, ...ends].sort((a, b) => a.d - b.d).map(({ name, d }) => {
  const i = Math.min(route.n - 1, Math.round(d / route.step));
  const type = hubNames.has(name) ? 'hub' : 'checkpoint';
  return `  <wpt lat="${route.lat[i].toFixed(6)}" lon="${route.lng[i].toFixed(6)}"><name>${esc(name)}</name><type>${type}</type></wpt>\n`;
});
gpx = gpx.replace(/[ \t]*<wpt [^>]*>(?:(?!<\/wpt>)[\s\S])*<type>(?:checkpoint|hub)<\/type>(?:(?!<\/wpt>)[\s\S])*<\/wpt>\n?/g, '');
gpx = gpx.replace(/([ \t]*)<trk>/, (m) => wpts.join('') + m);
fs.writeFileSync(gpxPath, gpx);

let prev = 0;
for (const { name, d } of [...cps, { name: 'finish', d: route.total }]) {
  console.log(`${(d / 1000).toFixed(1).padStart(5)} km  ${name}  (segment ${((d - prev) / 1000).toFixed(1)} km)`);
  prev = d;
}
