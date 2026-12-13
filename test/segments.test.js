import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoute } from '../ride/js/geo.js';
import { Cooldown, checkpointCandidates, checkpoints, nextCheckpoint, reverseCheckpoints, routeEnds } from '../ride/js/segments.js';

// A straight 40 km route heading east.
const LAT = 47.6;
const kx = 111320 * Math.cos((LAT * Math.PI) / 180);
const points = Array.from({ length: 401 }, (_, i) => ({ lat: LAT, lng: -122.4 + (i * 100) / kx }));
const route = buildRoute(points);
const at = (m, off = 0) => ({ lat: LAT + off / 111320, lng: -122.4 + m / kx });

test('checkpoints split a route into ~13.5 km segments at the nearest named place', () => {
  const candidates = [
    { name: 'Far park', d: 9000, rank: 0 },
    { name: 'Near park', d: 14000, rank: 0 },
    { name: 'Underpass', d: 13400, rank: 2 }, // closer, but a park is worth more
    { name: 'Town', d: 26000, rank: 0 },
  ];
  const cps = checkpoints(route.total, candidates, ['West', 'East']);
  assert.deepEqual(cps.map((c) => c.name), ['West', 'Near park', 'Town', 'East']);
  assert.equal(cps.at(-1).d, route.total);
});

test('a split point with nothing named near it gets a km marker; a short route is one segment', () => {
  const cps = checkpoints(route.total, []);
  assert.equal(cps.length, 4);
  assert.match(cps[1].name, /^km 13\.3$/);
  assert.equal(checkpoints(12000, []).length, 2);
  assert.equal(checkpoints(20100, []).length, 3, 'two segments of 10 km beat one of 20');
  assert.equal(checkpoints(61500, []).length, 6, 'five of 12.3 km beat four of 15.4');
  assert.equal(checkpoints(17900, []).length, 2, 'not split into two under 10 km');
  assert.equal(checkpoints(21000, [], undefined, 25000).length, 3, 'over 16 km is split when the parts stay over 10 km');
});

test('reversed checkpoints run the other way with mirrored distances', () => {
  const cps = [{ name: 'A', d: 0 }, { name: 'B', d: 15000 }, { name: 'C', d: 40000 }];
  assert.deepEqual(reverseCheckpoints(cps, 40000), [{ name: 'C', d: 0 }, { name: 'B', d: 25000 }, { name: 'A', d: 40000 }]);
});

test('candidates: waypoints, big parks before pocket parks, nothing far off the route', () => {
  const c = checkpointCandidates(route, {
    waypoints: [{ name: 'Waypoint', ...at(5000, 150) }],
    places: [
      { name: 'Big park', kind: 'park', ha: 40, ...at(10000, 30) },
      { name: 'Pocket park', kind: 'park', ha: 0.5, ...at(11000, 30) },
      { name: 'Across the lake', kind: 'park', ha: 40, ...at(12000, 500) },
      { name: 'Neighbourhood', kind: 'place', ...at(20000, 600) },
    ],
  });
  const by = Object.fromEntries(c.map((x) => [x.name, x]));
  assert.equal(by['Across the lake'], undefined);
  assert.equal(by['Big park'].rank, 0);
  assert.equal(by['Pocket park'].rank, 1);
  // Within 0.2 %: the route measures great-circle distance, the test lays points out flat.
  assert.ok(Math.abs(by.Waypoint.d - 5000) < 20);
  assert.ok(Math.abs(by.Neighbourhood.d - 20000) < 40);
});

test('route ends come from the "From → To" line', () => {
  assert.deepEqual(routeEnds('Fremont → Issaquah'), ['Fremont', 'Issaquah']);
  assert.deepEqual(routeEnds('Your route'), ['Start', 'Finish']);
});

test('the next checkpoint ahead; the route end is the last; none past the end', () => {
  const cps = [{ name: 'A', d: 0 }, { name: 'B', d: 15000 }, { name: 'C', d: 39000 }];
  assert.equal(nextCheckpoint(cps, 0, 40000).name, 'B');
  assert.equal(nextCheckpoint(cps, 14950, 40000).name, 'C', 'just reached B: the next one');
  assert.deepEqual(nextCheckpoint(cps, 15000, 40000), { name: 'C', d: 40000 });
  assert.equal(nextCheckpoint(cps, 39950, 40000), null);
});

test('a cooldown merges after 3 minutes of riding, not of standing still', () => {
  const c = new Cooldown({ elapsed: 600, odometer: 13000, nextSampleAt: 601 });
  for (let t = 0; t < 600; t++) assert.equal(c.step(1, 0), false); // stopped for 10 minutes
  for (let t = 0; t < 179; t++) assert.equal(c.step(1, 5), false);
  assert.equal(c.remaining, 1);
  assert.equal(c.step(1, 5), true);
  assert.deepEqual([c.elapsed, c.odometer, c.samples.length], [600, 13000, 0]);
});

test('fixed checkpoints (where routes meet) are kept, and the gaps between them filled', () => {
  const candidates = [{ name: 'Park', d: 29500, rank: 0 }, { name: 'Close to hub', d: 7300, rank: 0 }];
  const cps = checkpoints(40000, candidates, ['A', 'B'], undefined, [{ name: 'Hub', d: 7000 }]);
  // 7 km to the hub, then 33 km split in three (~11 km each): the park, and a km marker.
  assert.deepEqual(cps.map((c) => c.name), ['A', 'Hub', 'km 18.0', 'Park', 'B']);
  assert.equal(cps[1].d, 7000);
});

test('no segment under 10 km, except between two hubs', () => {
  // 7 km between hubs is fine; a park 8 km before the finish is not.
  const cps = checkpoints(40000, [{ name: 'Late park', d: 32500, rank: 0 }], ['A', 'B'], 15000, [{ name: 'Hub', d: 7000 }, { name: 'Hub 2', d: 14000 }]);
  assert.deepEqual(cps.map((c) => c.name), ['A', 'Hub', 'Hub 2', 'km 27.0', 'B']);
});
