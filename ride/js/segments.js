// Splits a route into segments of about 12-15 km, each ending at the named place nearest
// the even split point, so a long route can be ridden a piece at a time, from any
// checkpoint, either way. Plain functions, no DOM (unit tested in Node).

export const SEGMENT_TARGET = 13500; // m
const MAX_SEGMENT = 16000; // m: a longer stretch is split, if its parts stay over MIN_SEGMENT
const MIN_SEGMENT = 10000; // m: no shorter segment, except between two fixed checkpoints (hubs)
const WINDOW = 3000; // how far a checkpoint may sit from the even split point, m
const RANK_COST = 1000; // m of distance from the split point a better kind of place is worth
const REACH = 80; // m from the route for a place to count as on it
const BIG_PARK = 5; // ha
const END_GAP = 1000; // m: no checkpoint this close to another fixed one or an end

/**
 * Places along the route that can name a checkpoint: the GPX's own waypoints, parks and
 * neighbourhoods first, then landmarks, then the roads the route passes under (from the
 * OpenStreetMap features file).
 * @returns {{ name, d, rank }[]} sorted by route distance d (m)
 */
export function checkpointCandidates(route, features, crossingsPlaced = null) {
  const out = [];
  const near = nearestOnRoute(route);
  const add = (name, lat, lng, rank, reach = REACH) => {
    const hit = near(lat, lng);
    if (name && hit.off <= reach) out.push({ name, d: hit.d, rank });
  };
  for (const w of features?.waypoints ?? []) add(w.name, w.lat, w.lng, 0, 200);
  for (const p of features?.places ?? []) {
    // Neighbourhoods, towns and big parks; a pocket park only if nothing better is near.
    if (p.kind === 'place') add(p.name, p.lat, p.lng, 0, 800);
    else add(p.name, p.lat, p.lng, (p.ha ?? 0) >= BIG_PARK ? 0 : 1);
  }
  for (const l of features?.landmarks ?? []) add(l.name.replace(/ \(former rail stop\)$/, ''), l.lat, l.lng, 1);
  for (const o of crossingsPlaced?.over ?? []) {
    if (o.crossing.name) out.push({ name: `${o.crossing.name} underpass`, d: (o.i + o.t) * route.step, rank: 2 });
  }
  for (const sp of crossingsPlaced?.spans ?? []) {
    if (sp.name && /bridge|trestle|tunnel|viaduct/i.test(sp.name)) out.push({ name: sp.name, d: sp.i0 * route.step, rank: 1 });
  }
  return out.sort((a, b) => a.d - b.d);
}

/**
 * Checkpoints from start to finish: the route's ends, any fixed checkpoints (where routes
 * meet, or checkpoints baked into the GPX), and between those, one more every ~12-15 km.
 * @param total route length, m
 * @param candidates from checkpointCandidates
 * @param ends [start name, finish name]
 * @param fixed {{ name, d }[]} checkpoints that are always kept
 * @returns {{ name, d }[]}
 */
export function checkpoints(total, candidates, ends = ['Start', 'Finish'], target = SEGMENT_TARGET, fixed = []) {
  const stops = [{ name: ends[0], d: 0 }];
  for (const f of [...fixed].sort((a, b) => a.d - b.d)) {
    if (f.d > stops.at(-1).d + END_GAP && f.d < total - END_GAP) stops.push({ name: f.name, d: f.d });
  }
  stops.push({ name: ends[1], d: total });
  const used = new Set(stops.map((c) => c.name));
  const out = [stops[0]];
  for (let s = 1; s < stops.length; s++) {
    const a = stops[s - 1].d;
    const len = stops[s].d - a;
    // The number of segments whose length comes closest to the target (20 km: two of 10, not one of 20).
    let k = 1;
    while (Math.abs(len / (k + 1) - target) < Math.abs(len / k - target)) k++;
    while (len / k > MAX_SEGMENT && len / (k + 1) >= MIN_SEGMENT) k++;
    while (k > 1 && len / k < MIN_SEGMENT) k--;
    for (let j = 1; j < k; j++) {
      const ideal = a + (len * j) / k;
      let best = null;
      let bestCost = Infinity;
      for (const c of candidates) {
        const off = Math.abs(c.d - ideal);
        if (off > WINDOW || used.has(c.name) || c.d < a + END_GAP || c.d > stops[s].d - END_GAP) continue;
        const cost = off + c.rank * RANK_COST;
        if (cost < bestCost) [best, bestCost] = [c, cost];
      }
      const cp = best ? { name: best.name, d: best.d } : { name: `km ${(ideal / 1000).toFixed(1)}`, d: ideal };
      used.add(cp.name);
      out.push(cp);
    }
    out.push(stops[s]);
  }
  // A picked checkpoint may sit up to WINDOW off its split point: drop any that leaves a
  // segment under MIN_SEGMENT (fixed ones stay).
  const isFixed = new Set(stops);
  for (let i = 1; i < out.length - 1; ) {
    if (!isFixed.has(out[i]) && (out[i].d - out[i - 1].d < MIN_SEGMENT || out[i + 1].d - out[i].d < MIN_SEGMENT)) out.splice(i, 1);
    else i++;
  }
  return out;
}

/** The same checkpoints seen riding the route the other way. */
export function reverseCheckpoints(cps, total) {
  return cps.map((cp) => ({ ...cp, d: total - cp.d })).reverse();
}

/** Start and finish names from a "From → To" place line. */
export function routeEnds(place) {
  const parts = (place ?? '').split('→').map((s) => s.trim());
  return parts.length === 2 && parts[0] && parts[1] ? parts : ['Start', 'Finish'];
}

/** (lat, lng) => { d, off }: the nearest route distance and how far off the route, m. */
function nearestOnRoute(route) {
  const kx = 111320 * Math.cos((route.lat[0] * Math.PI) / 180);
  const ky = 111320;
  const cell = 500;
  const grid = new Map();
  for (let i = 0; i < route.n; i++) {
    const key = `${Math.floor((route.lng[i] * kx) / cell)},${Math.floor((route.lat[i] * ky) / cell)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(i);
  }
  return (lat, lng) => {
    const x = lng * kx;
    const y = lat * ky;
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    let best = { d: 0, off: Infinity };
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (const i of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
          const off = Math.hypot(route.lng[i] * kx - x, route.lat[i] * ky - y);
          if (off < best.off) best = { d: i * route.step, off };
        }
      }
    }
    return best;
  };
}

/**
 * The checkpoint the rider reaches next, riding on from `d` (riding-order checkpoints). The
 * route's last point is its own checkpoint. Null when there is no road left ahead.
 */
export function nextCheckpoint(cps, d, total, margin = 100) {
  if (d >= total - margin) return null;
  const i = cps.findIndex((cp) => cp.d > d + margin);
  return i < 0 || i === cps.length - 1 ? { name: cps.at(-1).name, d: total } : cps[i];
}

/** Riding on for this long (moving, not paused) after finishing a segment carries the ride on. */
export const COOLDOWN_MERGE_S = 180;
const MOVING = 0.5; // m/s: slower than this is standing still, not cooling down

/**
 * After a segment finishes, what is ridden past the checkpoint is recorded on its own. It joins
 * the ride after COOLDOWN_MERGE_S of riding (or when asked); otherwise it is dropped and the
 * finished ride stays as it was.
 */
export class Cooldown {
  constructor({ elapsed, odometer, nextSampleAt }) {
    Object.assign(this, { elapsed, odometer, nextSampleAt }); // the finished ride, to go back to
    this.samples = [];
    this.moving = 0; // s ridden since the finish
  }

  /** Advances the cooldown; true once it has been ridden long enough to merge. */
  step(dt, v) {
    if (v > MOVING) this.moving += dt;
    return this.moving >= COOLDOWN_MERGE_S;
  }

  get remaining() {
    return Math.max(0, COOLDOWN_MERGE_S - this.moving);
  }
}
