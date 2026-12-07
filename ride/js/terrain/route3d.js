import { withElevationProfile } from '../geo.js';
import { dilate, erode, inferTrailProfile } from './profile.js';

/**
 * Replaces a route's elevation with one inferred from the DEM (or, for a surveyed route,
 * its own lidar profile), so the rider, the trainer's grade and the rendered terrain all
 * agree. Adds per-sample `ground`
 * (DEM height), `bridge`, `underpass` and `tunnel` flags. `spans` are bridges and tunnels
 * the route runs along according to OpenStreetMap ({ kind, i0, i1 }); they override the
 * guesses from the elevation profile.
 */
export async function prepareRoute3D(route, dem, onProgress = () => {}, spans = []) {
  const points = [];
  for (let i = 0; i < route.n; i++) points.push({ lat: route.lat[i], lng: route.lng[i] });
  await dem.loadForPoints(points, (done, total) => onProgress(`Downloading terrain ${done}/${total}`));

  const ground = new Float64Array(route.n);
  for (let i = 0; i < route.n; i++) ground[i] = dem.heightAt(points[i].lng, points[i].lat);
  fillGaps(ground);

  // A surveyed (lidar) profile is ridden as is, except that bridges, missing from bare-earth
  // lidar, still get levelled. Otherwise the profile comes from the coarser DEM, and a recorded
  // (barometric/GPS) one only helps tell real dips from deleted bridges.
  const { ele, bridge, underpass } = route.surveyed
    ? inferTrailProfile(route.ele, route.step)
    : inferTrailProfile(ground, route.step, { source: route.hasEle ? route.ele : undefined });
  const tunnel = new Uint8Array(route.n);
  for (const { kind, i0, i1 } of spans) {
    // A straight deck (or tunnel floor) between the ground just outside each end.
    const a = Math.max(0, i0 - 2);
    const b = Math.min(route.n - 1, i1 + 2);
    for (let i = a + 1; i < b; i++) ele[i] = ele[a] + ((ele[b] - ele[a]) * (i - a)) / (b - a);
    if (kind === 'bridge') floatOnWater(ele, ground, a, b, route.step);
    for (let i = i0; i <= i1; i++) (kind === 'tunnel' ? tunnel : bridge)[i] = 1;
  }
  return withElevationProfile(route, ele, { ground, bridge, underpass, tunnel });
}

const FLOAT_MIN_WATER = 800; // m of open water under a bridge before it counts as floating
const FLOAT_DECK = 4; // deck height above the water, m
const FLOAT_RAMP = 0.05; // steepest approach ramp

/**
 * A bridge with a long stretch of open water under it (Lake Washington's floating bridges)
 * sits just above the water, with ramps down from the shores, instead of a straight line
 * between abutments high on the banks. Water is where the DEM is dead flat. High bridges
 * over narrow water keep their straight deck.
 */
function floatOnWater(ele, ground, a, b, step) {
  let best = null;
  for (let i = a; i <= b; ) {
    let j = i;
    while (j + 1 <= b && ground[j + 1] < 60 && Math.abs(ground[j + 1] - ground[i]) < 0.1) j++;
    if (!best || j - i > best.j - best.i) best = { i, j };
    i = j + 1;
  }
  if (!best || (best.j - best.i) * step < FLOAT_MIN_WATER) return;
  // Just above the water, but over anything the DEM shows above that (approach spans and
  // the high-rise over the shipping channel), joined by ramps no steeper than FLOAT_RAMP.
  const water = ground[best.i] + FLOAT_DECK;
  const env = new Float64Array(b - a + 1);
  for (let i = a; i <= b; i++) env[i - a] = i === a || i === b ? ele[i] : Math.max(water, ground[i] + 0.5);
  const drop = FLOAT_RAMP * step;
  for (let k = 1; k < env.length; k++) env[k] = Math.max(env[k], env[k - 1] - drop);
  for (let k = env.length - 2; k >= 0; k--) env[k] = Math.max(env[k], env[k + 1] - drop);
  // Piers and gaps in the DEM leave short dips; a deck doesn't sag between them.
  const w = Math.round(150 / step);
  const deck = erode(dilate(env, w), w);
  for (let i = a + 1; i < b; i++) ele[i] = deck[i - a];
}

/** Replaces NaNs (missing tiles) by interpolating neighbours. */
function fillGaps(a) {
  const valid = [];
  a.forEach((v, i) => Number.isFinite(v) && valid.push(i));
  if (!valid.length) throw new Error('Could not load terrain data for this route');
  for (let i = 0; i < a.length; i++) {
    if (Number.isFinite(a[i])) continue;
    const next = valid.find((k) => k > i);
    const prev = valid.findLast((k) => k < i);
    if (prev === undefined) a[i] = a[next];
    else if (next === undefined) a[i] = a[prev];
    else a[i] = a[prev] + ((a[next] - a[prev]) * (i - prev)) / (next - prev);
  }
}
