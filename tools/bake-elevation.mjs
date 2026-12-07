#!/usr/bin/env node
// Replaces a sample GPX's elevations with USGS 3DEP lidar (1 m bare earth where available),
// and marks it so the app rides that profile instead of re-deriving one from the coarser
// web-map terrain tiles. US routes only.
//
//   node tools/bake-elevation.mjs samples/i90-seattle-issaquah.gpx [more.gpx ...]
//
// Each track point is sampled on the line and 2 m and 4 m to either side, and the median
// kept, so a track drawn slightly off the trail doesn't pick up the cut slope beside it.
// Bridges come out as dips (lidar bare earth has no decks) and the app levels them as usual.

import fs from 'node:fs';

const SERVICE = 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/getSamples';
const BATCH = 1000;
const OFFSETS = [-4, -2, 0, 2, 4]; // metres across the track
export const SURVEYED = 'surveyed-elevation';

async function samples(points) {
  const out = new Array(points.length);
  for (let s = 0; s < points.length; s += BATCH) {
    const chunk = points.slice(s, s + BATCH);
    const body = new URLSearchParams({
      geometry: JSON.stringify({ points: chunk.map((p) => [p.lng, p.lat]), spatialReference: { wkid: 4326 } }),
      geometryType: 'esriGeometryMultipoint',
      returnFirstValueOnly: 'true',
      interpolation: 'RSP_BilinearInterpolation',
      f: 'json',
    });
    let json;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(SERVICE, { method: 'POST', body, headers: { 'User-Agent': 'ride-bake' } });
        json = await res.json();
        if (!json.samples) throw new Error(JSON.stringify(json).slice(0, 200));
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        console.warn(`  retry ${attempt + 1}: ${err.message}`);
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
    for (const smp of json.samples) {
      const v = parseFloat(smp.value);
      out[s + smp.locationId] = Number.isFinite(v) && v > -100 ? v : NaN;
    }
    process.stdout.write(`\r  ${Math.min(points.length, s + BATCH)}/${points.length} samples`);
  }
  process.stdout.write('\n');
  return out;
}

const median = (v) => {
  const a = v.filter(Number.isFinite).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : NaN;
};

async function bake(file) {
  let gpx = fs.readFileSync(file, 'utf8');
  const re = /<trkpt lat="([-\d.]+)" lon="([-\d.]+)">\s*(?:<ele>[^<]*<\/ele>)?/g;
  const pts = [...gpx.matchAll(re)].map((m) => ({ lat: +m[1], lng: +m[2] }));
  console.log(`${file}: ${pts.length} points`);

  // Probe points across the track, perpendicular to the local direction.
  const probes = [];
  const kx = 111320 * Math.cos((pts[0].lat * Math.PI) / 180);
  const ky = 111320;
  pts.forEach((p, i) => {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const dx = (b.lng - a.lng) * kx;
    const dy = (b.lat - a.lat) * ky;
    const len = Math.hypot(dx, dy) || 1;
    const [nx, ny] = [-dy / len, dx / len];
    for (const o of OFFSETS) probes.push({ lat: p.lat + (ny * o) / ky, lng: p.lng + (nx * o) / kx });
  });
  const v = await samples(probes);
  const ele = pts.map((_, i) => median(v.slice(i * OFFSETS.length, (i + 1) * OFFSETS.length)));
  const missing = ele.filter((e) => !Number.isFinite(e)).length;
  if (missing) throw new Error(`${missing} points without elevation`);

  let k = 0;
  gpx = gpx.replace(re, (_, lat, lon) => `<trkpt lat="${lat}" lon="${lon}"><ele>${ele[k++].toFixed(1)}</ele>`);
  gpx = gpx.replace(/Elevation: [^<]*?(?=<\/desc>)/, 'Elevation: USGS 3DEP lidar (1 m bare earth), bridges and tunnels levelled in the app.');
  if (!gpx.includes(SURVEYED)) gpx = gpx.replace('</desc>', `</desc>\n    <keywords>${SURVEYED}</keywords>`);
  fs.writeFileSync(file, gpx);

  let gain = 0;
  for (let i = 1; i < ele.length; i++) gain += Math.max(0, ele[i] - ele[i - 1]);
  console.log(`  min ${Math.min(...ele).toFixed(1)} m, max ${Math.max(...ele).toFixed(1)} m, raw gain ${gain.toFixed(0)} m`);
}

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: node tools/bake-elevation.mjs <file.gpx> ...');
  process.exit(1);
}
for (const f of files) await bake(f);
