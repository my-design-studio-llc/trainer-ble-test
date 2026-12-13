import { buildRoute, distanceAtTime, reversePoints, sampleAt } from './geo.js';
import { parseTrackFile } from './parsers.js';
import { DEFAULT_RIDER, stepSpeed } from './physics.js';
import { ElevationProfile } from './profile.js';
import { Trainer, HeartRateMonitor, bluetoothAvailable } from './trainer.js';
import { exportRideFIT, exportRouteCSV, exportRouteJSON, rideFitFile } from './export.js';
import { Strava } from './strava.js';
import { HomeMap, drawMiniProfile } from './homemap.js';
import { Cooldown, checkpointCandidates, checkpoints, nextCheckpoint, reverseCheckpoints, routeEnds } from './segments.js';
import { CanvasMiniMap } from './minimap2d.js';
import { DEM_ATTRIBUTION, DemSampler, IMAGERY_PROVIDERS, createImagery } from './terrain/sources.js';
import { prepareRoute3D } from './terrain/route3d.js';
import { OSM_ATTRIBUTION, fetchOsmFeatures, placeCrossings } from './terrain/osm.js';
import { WEATHER_ATTRIBUTION } from './terrain/weather.js';

// Bump on every change so the page shows when it has updated.
const VERSION = '1.2.1';

// three.js is only downloaded when a ride starts.
const loadTerrainView = () => import('./terrain/view3d.js');

const $ = (id) => document.getElementById(id);

// ---------- settings (per-browser convenience only) ----------

const SETTINGS_KEY = 'ride-3d-settings';
const settings = {
  mass: DEFAULT_RIDER.mass,
  difficulty: 50,
  mode: 'power',
  imagery: 'esri',
  sky: 'live',
  fov: 70,
  ...readSettings(),
};

function readSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY)) ?? {};
  } catch {
    return {};
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
}

// ---------- state ----------

let route = null;
let routePoints = null; // raw track points of `route`, kept so the ride can be reversed
let routeFeatures = null; // bundled OSM buildings/landmarks file for a sample route
let ride = null;
// Where the rider looks relative to the road ahead; read by the 3D view every frame.
const look = { yaw: 0, pitch: 0, fov: settings.fov };
const sensors = { power: undefined, cadence: undefined, speed: undefined, hr: undefined, trainerAt: 0, hrAt: 0 };
const trainer = new Trainer();
const hrm = new HeartRateMonitor();
const strava = new Strava();

// ---------- home screen: route picker map ----------

// Bundled routes. ?sample=N picks the N-th (1-based), so new ones go at the end.
const ROUTES = [
  {
    id: 'eastrail',
    src: '../samples/eastrail-bellevue-redmond.gpx',
    features: '../samples/eastrail-bellevue-redmond.osm.json',
    title: 'Eastrail, CKC & Redmond',
    place: 'Mercer Slough → Redmond',
    terrain: 'Flat',
    about: 'From the I-90 Trail by Mercer Slough north on the 118th Ave SE bike lanes to Wilburton, over the NE 8th St bridge and north on Eastrail, then the Cross Kirkland Corridor past downtown Kirkland and under I-405 to Totem Lake. On along Eastrail, down the ramp to Willows Road and south on the Redmond Central Connector into downtown Redmond. Mostly flat former rail grades.',
  },
  {
    id: 'burke-gilman',
    src: '../samples/issaquah-chinatown-trails.gpx',
    features: '../samples/issaquah-chinatown-trails.osm.json',
    title: 'Burke-Gilman & Second Avenue',
    place: 'Issaquah → Chinatown',
    terrain: 'Mostly flat',
    about: 'From Issaquah up the East Lake Sammamish Trail, through downtown Redmond on the Redmond Central Connector, the Sammamish River Trail through Woodinville, then the Burke-Gilman Trail past Kenmore and UW, over the Fremont Bridge and along the Westlake bike lane to Lake Union Park, and down the 2nd Avenue protected bike lane past Pike Place and Pioneer Square to Hing Hay Park in Chinatown.',
  },
  {
    id: 'i90',
    src: '../samples/i90-seattle-issaquah.gpx',
    features: '../samples/i90-seattle-issaquah.osm.json',
    title: 'I-90 Trail',
    place: 'Chinatown → Issaquah',
    terrain: 'Rolling',
    about: 'From Hing Hay Park in Chinatown-International District out to 12th Ave S, through the Mount Baker Ridge bicycle tunnel, across Lake Washington on the I-90 floating bridge, over Mercer Island and the East Channel Bridge to Factoria and Eastgate, then by Lake Sammamish State Park into Issaquah.',
  },
  {
    id: 'sr520',
    src: '../samples/sr520-uw-redmond.gpx',
    features: '../samples/sr520-uw-redmond.osm.json',
    title: 'SR 520 Trail',
    place: 'UW → Redmond',
    terrain: 'Rolling',
    about: 'From the Burke-Gilman Trail at UW by the C10 parking lot, up Rainier Vista and over the Montlake Bridge, across Lake Washington beside the SR 520 floating bridge, through Medina and the Points to Bellevue, along Northup Way, then on the SR 520 Trail past Overlake and down into downtown Redmond.',
  },
];
const loaded = new Map(); // id -> { route, points, features, entry }
let homeMap = null;
let selectedId = null;

/** The part of the map hidden behind the route panel, so the route is framed in the rest. */
function mapCover() {
  const panel = $('home-panel').getBoundingClientRect();
  const top = $('home-top').getBoundingClientRect().bottom;
  const sideways = panel.width < window.innerWidth * 0.7;
  return sideways
    ? { top, right: 0, bottom: 0, left: panel.right }
    : { top, right: 0, bottom: window.innerHeight - panel.top, left: 0 };
}

function routeTile(entry) {
  const tile = document.createElement('button');
  tile.className = 'route-tile';
  tile.type = 'button';
  tile.setAttribute('role', 'option');
  tile.dataset.id = entry.id;
  tile.innerHTML = '<b></b><span class="place"></span><span class="stats">…</span>';
  tile.querySelector('b').textContent = entry.title;
  tile.querySelector('.place').textContent = entry.place;
  tile.addEventListener('click', () => selectRoute(entry.id));
  $('route-list').insertBefore(tile, $('route-list').querySelector('.add'));
  return tile;
}

async function loadRoute(entry) {
  const tile = document.querySelector(`.route-tile[data-id="${entry.id}"]`) ?? routeTile(entry);
  const res = await fetch(entry.src);
  if (!res.ok) throw new Error(`Could not load ${entry.title} (${res.status})`);
  const { name, points, surveyed, waypoints } = parseTrackFile(await res.text(), 'route.gpx');
  const r = buildRoute(points, { name, surveyed });
  const cps = routeCheckpoints(r, waypoints, entry);
  loaded.set(entry.id, { route: r, points, features: entry.features ?? null, entry, cps });
  tile.querySelector('.stats').textContent = `${(r.total / 1000).toFixed(1)} km · ↑${Math.round(r.climb)} m`;
  homeMap?.add(entry.id, r, cps);
}

function selectRoute(id) {
  const item = loaded.get(id);
  if (!item) return;
  selectedId = id;
  for (const t of document.querySelectorAll('.route-tile[data-id]')) {
    const on = t.dataset.id === id;
    t.classList.toggle('selected', on);
    t.setAttribute('aria-selected', on);
    if (on) t.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }
  setRoute(item.route, item.points, item.features, item.entry, item.cps);
  if (!item.entry.custom) {
    settings.route = id;
    saveSettings();
  }
  homeMap?.select(id, mapCover());
}

function initHome() {
  try {
    homeMap = new HomeMap($('home-map'), selectRoute, startAtCheckpoint);
  } catch (err) {
    console.warn('map unavailable', err); // the list still works without it
  }
  $('open-settings').addEventListener('click', () => ($('settings-panel').hidden = false));
  $('close-settings').addEventListener('click', () => ($('settings-panel').hidden = true));
  addEventListener('keydown', (e) => e.key === 'Escape' && ($('settings-panel').hidden = true));
  addEventListener('resize', () => {
    if (!$('setup').hidden && selectedId) homeMap?.frame(mapCover());
  });

  const sample = new URLSearchParams(location.search).get('sample'); // ?sample or ?sample=2 for the second one
  const wanted = sample !== null ? ROUTES[Math.max(0, Number(sample) - 1) || 0]?.id : settings.route;
  const first = ROUTES.find((r) => r.id === wanted) ?? ROUTES[0];
  for (const entry of ROUTES) routeTile(entry);
  for (const entry of ROUTES) {
    loadRoute(entry)
      .then(() => {
        if (entry === first || !selectedId) selectRoute(entry.id);
        else homeMap?.select(selectedId, mapCover()); // keep the chosen one on top
      })
      .catch((err) => showError(err.message));
  }
}

// ---------- setup ----------

function init() {
  $('ver').textContent = `v${VERSION}`;
  $('mass').value = settings.mass;
  $('difficulty').value = settings.difficulty;
  $('mode').value = settings.mode;
  for (const [id, p] of Object.entries(IMAGERY_PROVIDERS)) $('imagery').add(new Option(p.label, id));
  $('imagery').value = IMAGERY_PROVIDERS[settings.imagery] ? settings.imagery : 'esri';
  $('sky').value = settings.sky === 'fixed' ? 'fixed' : 'live';
  for (const id of ['mass', 'difficulty', 'imagery', 'sky']) $(id).addEventListener('change', readSettingsForm);

  $('file-input').addEventListener('change', onFile);
  initStrava();
  $('export-csv').addEventListener('click', () => route && exportRouteCSV(route));
  $('export-json').addEventListener('click', () => route && exportRouteJSON(route));
  $('start').addEventListener('click', startRide);

  setupRideControls();
  initSegmentControls();
  initHome();
}

function readSettingsForm() {
  settings.mass = Number($('mass').value) || DEFAULT_RIDER.mass;
  settings.difficulty = Math.min(100, Math.max(0, Number($('difficulty').value)));
  settings.imagery = $('imagery').value;
  settings.sky = $('sky').value;
  saveSettings();
}

function showError(msg) {
  $('setup-error').textContent = msg;
}

async function onFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const { name, points, surveyed, waypoints } = parseTrackFile(await file.text(), file.name);
    const r = buildRoute(points, { name, surveyed });
    const entry = { id: 'custom', title: name, place: 'Your route', terrain: 'Your file', about: file.name, custom: true };
    document.querySelector('.route-tile[data-id="custom"]')?.remove();
    const tile = routeTile(entry);
    tile.querySelector('.stats').textContent = `${(r.total / 1000).toFixed(1)} km · ↑${Math.round(r.climb)} m`;
    const cps = routeCheckpoints(r, waypoints, entry);
    loaded.set('custom', { route: r, points, features: null, entry, cps });
    homeMap?.add('custom', r, cps);
    selectRoute('custom');
  } catch (err) {
    showError(err.message);
  } finally {
    e.target.value = ''; // the same file can be picked again
  }
}

function setRoute(r, points, features = null, entry = null, cps = null) {
  route = r;
  routePoints = points;
  routeFeatures = features;
  routeCps = cps ?? checkpoints(r.total, []);
  Object.assign(segment, { reversed: false, from: 0, to: Infinity }); // the whole route until a checkpoint is picked
  showError('');
  $('route-card').hidden = false;
  $('route-name').textContent = entry?.title ?? r.name;
  $('route-name').title = r.name;
  $('route-stats').textContent = [
    entry?.place,
    entry?.terrain,
    `${(r.total / 1000).toFixed(1)} km (${(r.total / 1609.344).toFixed(1)} mi)`,
    r.hasEle ? `↑${Math.round(r.climb)} m` : 'no elevation data',
    r.hasTime ? `recorded ${formatTime(r.time[r.n - 1])}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  $('route-desc').textContent = entry?.about ?? '';
  $('start').disabled = false;
  renderSegment();
}

// ---------- segments: ride from any checkpoint to any later one, either way ----------

let routeCps = []; // checkpoints of `route`, riding it forward
const segment = { reversed: false, from: 0, to: 1 }; // indices into the checkpoints, in riding order

function routeCheckpoints(r, waypoints, entry) {
  // Checkpoints and hubs (where routes meet) baked into the GPX are kept as they are; other
  // waypoints name the ones picked here.
  const baked = waypoints.filter((w) => w.type === 'checkpoint' || w.type === 'hub');
  const hubs = new Set(baked.filter((w) => w.type === 'hub').map((w) => w.name));
  const fixed = checkpointCandidates(r, { waypoints: baked });
  const others = checkpointCandidates(r, { waypoints: waypoints.filter((w) => !baked.includes(w)) });
  return checkpoints(r.total, others, routeEnds(entry?.place), undefined, fixed).map((cp) => ({ ...cp, hub: hubs.has(cp.name) }));
}

/** The checkpoints in riding order, with distances along the route as ridden. */
const ridingCps = () => (segment.reversed ? reverseCheckpoints(routeCps, route.total) : routeCps);

/** The chosen segment in forward route distances: { a, b } with a < b. */
function forwardSpan() {
  const cps = ridingCps();
  const [s, e] = [cps[segment.from].d, cps[segment.to].d];
  return segment.reversed ? { a: route.total - s, b: route.total - e } : { a: s, b: e };
}

function renderSegment() {
  const cps = ridingCps();
  const last = cps.length - 1;
  segment.from = Math.min(Math.max(0, segment.from), last - 1);
  segment.to = Math.min(Math.max(segment.from + 1, segment.to), last);
  const option = (cp, i) => new Option(cp.name, i);
  $('seg-from').replaceChildren(...cps.slice(0, -1).map(option));
  $('seg-to').replaceChildren(...cps.map(option).slice(segment.from + 1));
  $('seg-from').value = segment.from;
  $('seg-to').value = segment.to;

  const { a, b } = forwardSpan();
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  let up = 0;
  let down = 0;
  for (let i = Math.round(lo / route.step) + 1; i <= Math.min(route.n - 1, Math.round(hi / route.step)); i++) {
    const dz = route.ele[i] - route.ele[i - 1];
    if (dz > 0) up += dz;
    else down -= dz;
  }
  const climb = segment.reversed ? down : up;
  const whole = segment.from === 0 && segment.to === last;
  const segs = segment.to - segment.from;
  $('seg-info').textContent = [
    whole ? 'Whole route' : `${segs} segment${segs > 1 ? 's' : ''}`,
    `${((hi - lo) / 1000).toFixed(1)} km`,
    route.hasEle ? `↑${Math.round(climb)} m` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  $('seg-flip').title = segment.reversed ? 'Ride it forward' : 'Ride the other way';
  requestAnimationFrame(() => drawMiniProfile($('route-profile'), route, { from: lo, to: hi }));
  homeMap?.showSegment(selectedId, routeCps, lo, hi, segment.reversed);
}

function initSegmentControls() {
  $('seg-from').addEventListener('change', () => {
    segment.from = Number($('seg-from').value);
    if (segment.to <= segment.from) segment.to = Infinity; // on to the end
    renderSegment();
  });
  $('seg-to').addEventListener('change', () => {
    segment.to = Number($('seg-to').value);
    renderSegment();
  });
  $('seg-flip').addEventListener('click', () => {
    // The same stretch of road, ridden the other way.
    const last = routeCps.length - 1;
    Object.assign(segment, { reversed: !segment.reversed, from: last - segment.to, to: last - segment.from });
    renderSegment();
  });
}

/** Tapping a checkpoint on the map starts the ride there, in the direction chosen. */
function startAtCheckpoint(forwardIndex) {
  const last = routeCps.length - 1;
  segment.from = Math.min(segment.reversed ? last - forwardIndex : forwardIndex, last - 1);
  if (segment.to <= segment.from) segment.to = Infinity;
  renderSegment();
}

// ---------- ride ----------

async function startRide() {
  // Phones ride in landscape full screen. Requested before any await, while the tap still counts.
  const fullscreenTry = matchMedia('(pointer: coarse)').matches ? enterFullscreen() : null;
  readSettingsForm();
  showError('');
  const reversed = segment.reversed;
  const points = reversed ? reversePoints(routePoints) : routePoints;
  const base = reversed ? buildRoute(points, { name: `${route.name} (reverse)`, surveyed: route.surveyed }) : route;
  const cps = ridingCps();
  const startD = Math.min(Math.max(0, cps[segment.from].d), base.total - 1);
  const endD = segment.to >= cps.length - 1 ? base.total : Math.min(cps[segment.to].d, base.total);
  const finishName = cps[segment.to].name;

  $('start').disabled = true;
  let r = base;
  let view;
  let minimap;
  let attribution = '';
  const imagery = createImagery(settings.imagery);
  const dem = new DemSampler();
  const features = fetchOsmFeatures(base, routeFeatures); // buildings and landmarks fill in when they arrive
  try {
    const { Terrain3DView } = await loadTerrainView();
    r = await prepareRoute3D(base, dem, showError, await osmSpans(base, features, routeFeatures ? 5000 : 0));
    showError('');
    showRideScreen();
    look.yaw = look.pitch = 0;
    view = makeView(Terrain3DView, r, { dem, imagery, features });
    await view.start(startD);
    minimap = new CanvasMiniMap($('minimap'), r);
    const weather = settings.sky === 'fixed' ? '' : ` · ${WEATHER_ATTRIBUTION}`;
    attribution = `${imagery.attribution} · ${DEM_ATTRIBUTION} · ${OSM_ATTRIBUTION}${weather} · Road height, bridges and trees are inferred`;
  } catch (err) {
    view?.dispose?.();
    $('ride').hidden = true;
    $('setup').hidden = false;
    exitFullscreen();
    homeMap?.frame(mapCover());
    return showError(err.message);
  } finally {
    $('start').disabled = false;
  }

  $('attribution').textContent = attribution;
  fullscreenTry?.then((problem) => problem && flashBanner(problem));
  keepScreenOn();
  ride = {
    route: r,
    points,
    reversed,
    dem,
    imagery,
    features,
    lastLandmark: null, // id of the landmark announced most recently
    busy: false, // true while turning around
    odometer: 0, // distance actually ridden, for the recording (jumps on the profile don't count)
    d: startD,
    startD,
    endD, // the ride finishes here: the chosen checkpoint
    finishName,
    startName: cps[segment.from].name,
    cps, // checkpoints in riding order
    cooldown: null, // a Cooldown after finishing at a checkpoint with road still ahead
    v: 0,
    replayT: r.time[Math.floor(startD / r.step)],
    elapsed: 0,
    paused: false,
    finished: false,
    samples: [],
    nextSampleAt: 0,
    lastGradeSent: null,
    lastGradeAt: -Infinity,
    resistance: null, // fixed resistance % set from the bar; null follows the road grade
    lastFrame: performance.now(),
    raf: 0,
    view,
    minimap,
    profile: new ElevationProfile($('profile'), r),
  };
  $('hud-total').textContent = `/ ${((endD - startD) / 1000).toFixed(1)} km`;
  $('pause').textContent = 'Pause';
  updateModeControls();
  if (new URLSearchParams(location.search).has('debug')) window.__ride = ride;
  ride.raf = requestAnimationFrame(frame);
}

const WEATHER_PRESETS = {
  overcast: { cloud: 1, visibility: 15000, rain: 0, snow: 0, fog: false, windSpeed: 10, windDir: 200 },
  rain: { cloud: 1, visibility: 6000, rain: 0.7, snow: 0, fog: false, windSpeed: 18, windDir: 200 },
  snow: { cloud: 1, visibility: 2500, rain: 0, snow: 0.7, fog: false, windSpeed: 8, windDir: 340 },
  fog: { cloud: 0.9, visibility: 400, rain: 0, snow: 0, fog: true, windSpeed: 2, windDir: 0 },
};

/**
 * Bridges and tunnels the route runs along, from OpenStreetMap, if the features arrive within
 * `wait` ms (bundled files do; a live Overpass query usually doesn't, and isn't waited for).
 */
async function osmSpans(route, features, wait) {
  const f = await Promise.race([features, new Promise((r) => setTimeout(r, wait, null))]);
  return f?.crossings ? placeCrossings(route, f.crossings).spans : [];
}

function makeView(Terrain3DView, r, sources) {
  const view = new Terrain3DView($('pano'), r, { ...sources, look, sky: settings.sky, onStatus: showStatus });
  // ?time=2026-12-21T16:30 (local) shows the live sky at another moment; the clock keeps running from there.
  const at = Date.parse(new URLSearchParams(location.search).get('time') ?? '');
  if (Number.isFinite(at)) {
    const offset = at - Date.now();
    view.now = () => new Date(Date.now() + offset);
  }
  // ?weather=rain|snow|fog|overcast pins the weather instead of asking Open-Meteo.
  const pinned = WEATHER_PRESETS[new URLSearchParams(location.search).get('weather')];
  if (pinned && view.weather) Object.assign(view.weather, { current: pinned, at: Infinity });
  return view;
}

function showRideScreen() {
  $('pano').replaceChildren();
  $('settings-panel').hidden = true;
  $('setup').hidden = true;
  $('ride').hidden = false;
  $('banner').hidden = true;
}

function frame(now) {
  // rAF timestamps can trail performance.now() (the first frame, background tabs): never step backwards.
  const dt = Math.min(0.25, Math.max(0, (now - ride.lastFrame) / 1000));
  ride.lastFrame = now;
  if (ride.busy) {
    ride.raf = requestAnimationFrame(frame);
    return;
  }
  const before = ride.d;
  const { route } = ride;
  const here = sampleAt(route, ride.d);
  const rider = { ...DEFAULT_RIDER, mass: settings.mass };
  const trainerFresh = now - sensors.trainerAt < 3000;

  if (!ride.paused && !ride.finished) {
    switch (settings.mode) {
      case 'power':
        ride.v = stepSpeed(ride.v, trainerFresh ? sensors.power ?? 0 : 0, here.grade, dt, rider);
        ride.d += ride.v * dt;
        break;
      case 'trainer-speed':
        ride.v = trainerFresh ? sensors.speed ?? 0 : 0;
        ride.d += ride.v * dt;
        break;
      case 'replay': {
        ride.replayT += dt * (Number($('replay-speed').value) || 1);
        const next = distanceAtTime(route, ride.replayT);
        ride.v = dt > 0 ? (next - ride.d) / dt : 0;
        ride.d = next;
        break;
      }
      case 'manual': {
        const target = (Number($('manual-speed').value) || 0) / 3.6;
        ride.v += (target - ride.v) * (1 - Math.exp(-dt * 1.5));
        ride.d += ride.v * dt;
        break;
      }
    }
    ride.elapsed += dt;
    ride.odometer += Math.max(0, ride.d - before);

    // Finished on reaching the chosen checkpoint (riding up to it, not jumping past it) or the route's end.
    // At a checkpoint with road ahead the rider rolls on into a cooldown, recorded on its own.
    const atCheckpoint = !ride.cooldown && before < ride.endD && ride.d >= ride.endD && ride.endD < route.total;
    if (ride.d >= route.total) {
      ride.d = route.total;
      if (ride.cooldown) {
        const { finishName } = ride.cooldown;
        dropCooldown();
        finishRide(` at ${finishName}`);
      } else finishRide('');
    } else if (atCheckpoint) {
      startCooldown();
    } else if (ride.cooldown?.step(dt, ride.v)) {
      mergeCooldown();
    }
    if (ride.elapsed >= ride.nextSampleAt) {
      ride.nextSampleAt += 1;
      recordSample(here, now);
      sendGrade(here.grade, rider);
    }
  }

  ride.view.update(ride.d, dt);
  announceLandmark();
  ride.minimap.update(here.lat, here.lng);
  ride.profile.draw(ride.d, { dragging: ride.dragging, finish: ride.endD });
  renderHud(here, trainerFresh, now);
  ride.raf = requestAnimationFrame(frame);
}

/** Names the landmark coming up, once, as the rider gets within 60 m of it. */
function announceLandmark() {
  const lm = ride.view.landmarks?.find((l) => l.d > ride.d - 10 && l.d < ride.d + 60);
  if (!lm || lm.id === ride.lastLandmark) return;
  ride.lastLandmark = lm.id;
  flashBanner(`📍 ${lm.name}`, 5000);
}

function recordSample(here, now) {
  // Timestamps run on the ride clock, which stops while paused (and when the browser stalls
  // the tab), not the wall clock: otherwise a pause leaves a hole in the file that Strava
  // draws as a gap and counts as elapsed time.
  if (!ride.samples.length) ride.clockStart = Date.now() - ride.elapsed * 1000;
  (ride.cooldown?.samples ?? ride.samples).push({
    time: new Date(ride.clockStart + ride.elapsed * 1000),
    lat: here.lat,
    lng: here.lng,
    ele: here.ele,
    distance: ride.odometer,
    speed: ride.v,
    power: now - sensors.trainerAt < 3000 ? sensors.power : undefined,
    cadence: now - sensors.trainerAt < 3000 ? sensors.cadence : undefined,
    hr: now - sensors.hrAt < 5000 ? sensors.hr : undefined,
  });
}

/** Pushes the road grade to the trainer, scaled by the difficulty setting. */
function sendGrade(grade, rider) {
  if (settings.mode !== 'power' || !trainer.canSimulate || ride.resistance !== null) return;
  const g = Math.round(grade * (settings.difficulty / 100) * 1000) / 1000;
  if (g === ride.lastGradeSent && ride.elapsed - ride.lastGradeAt < 10) return;
  ride.lastGradeSent = g;
  ride.lastGradeAt = ride.elapsed;
  trainer.setSimulation({ grade: g, crr: rider.crr, cw: 0.5 * rider.rho * rider.cda });
}

function renderHud(here, trainerFresh, now) {
  $('hud-speed').textContent = (ride.v * 3.6).toFixed(1);
  $('hud-power').textContent = trainerFresh && sensors.power !== undefined ? Math.round(sensors.power) : '--';
  $('hud-cadence').textContent = trainerFresh && sensors.cadence !== undefined ? Math.round(sensors.cadence) : '--';
  const hrFresh = now - sensors.hrAt < 5000;
  $('hud-hr').textContent = hrFresh && sensors.hr ? Math.round(sensors.hr) : '--';
  $('hud-grade').textContent = (here.grade * 100).toFixed(1);
  // During a cooldown the HUD shows the finished ride; the overlay counts the cooldown.
  const c = ride.cooldown;
  $('hud-distance').textContent = ((c ?? ride).odometer / 1000).toFixed(2);
  $('hud-time').textContent = formatTime((c ?? ride).elapsed);
  $('hud-distance-cd').hidden = $('hud-time-cd').hidden = !c;
  if (c) {
    $('hud-distance-cd').textContent = `+${((ride.odometer - c.odometer) / 1000).toFixed(2)} km`;
    $('hud-time-cd').textContent = `+${formatTime(ride.elapsed - c.elapsed).replace(/^0:0?/, '')}`;
    $('cd-left').textContent = formatTime(c.remaining).slice(3);
  }
}

// ---------- finishing, and riding on ----------

function finishRide(where) {
  ride.finished = true;
  showBanner(`🏁 Finished${where}! ${(ride.odometer / 1000).toFixed(1)} km in ${formatTime(ride.elapsed)}`);
}

/** Reached the chosen checkpoint with more route ahead: keep rolling, recording on the side. */
function startCooldown() {
  if (!nextCheckpoint(ride.cps, ride.endD, ride.route.total)) return finishRide(` at ${ride.finishName}`);
  ride.cooldown = Object.assign(new Cooldown(ride), { finishName: ride.finishName });
  $('cd-finish-name').textContent = ride.finishName;
  $('cooldown').hidden = false;
  $('banner').hidden = true;
}

/** The cooldown joins the ride, which carries on to the next checkpoint. */
function mergeCooldown() {
  const c = ride.cooldown;
  if (!c) return;
  ride.samples.push(...c.samples);
  ride.cooldown = null;
  $('cooldown').hidden = true;
  const next = nextCheckpoint(ride.cps, ride.d, ride.route.total) ?? { name: ride.cps.at(-1).name, d: ride.route.total };
  ride.endD = next.d;
  ride.finishName = next.name;
  $('hud-total').textContent = `/ ${((ride.odometer + next.d - ride.d) / 1000).toFixed(1)} km`;
  flashBanner(`Riding on to ${next.name}`, 4000);
}

/** Drops the cooldown; the finished ride stays exactly as it was at the checkpoint. */
function dropCooldown() {
  const c = ride.cooldown;
  if (!c) return;
  Object.assign(ride, { elapsed: c.elapsed, odometer: c.odometer, nextSampleAt: c.nextSampleAt, cooldown: null });
  $('cooldown').hidden = true;
}

// ---------- offline and updates (sw.js) ----------

/**
 * Registers the service worker that saves the app for offline use. When it has saved a new
 * release, an Update button shows in the home header; tapping it switches to the new version
 * and reloads (never by itself, so a ride is not interrupted). Checks again when the app
 * comes back to the foreground, every 30 minutes, and from Settings.
 */
function setupUpdates() {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  let reg = null;
  let waiting = null;
  let switching = false;
  const status = (text) => ($('update-status').textContent = text);
  const offer = (w) => {
    if (!w || !sw.controller) return; // the first install needs no reload
    waiting = w;
    $('update').hidden = false;
    status('A new version is ready: tap Update.');
  };
  const watch = (r) => {
    offer(r.waiting);
    r.addEventListener('updatefound', () => {
      const w = r.installing;
      w?.addEventListener('statechange', () => w.state === 'installed' && offer(w));
    });
  };
  const check = () => reg?.update().catch(() => {});
  sw.register('../sw.js', { updateViaCache: 'none' })
    .then((r) => {
      reg = r;
      watch(r);
    })
    .catch(() => {});
  sw.addEventListener('controllerchange', () => {
    if (switching) location.reload();
  });
  $('update').addEventListener('click', () => {
    switching = true;
    waiting?.postMessage('update');
  });
  document.addEventListener('visibilitychange', () => !document.hidden && check());
  setInterval(check, 30 * 60 * 1000);
  $('check-update').addEventListener('click', async () => {
    if (!reg) return status('Offline saving is not available in this browser.');
    if (!navigator.onLine) return status(`v${VERSION}. Offline: can't check for updates now.`);
    status('Checking…');
    try {
      await reg.update();
    } catch {
      return status(`v${VERSION}. Couldn't reach the server.`);
    }
    if (reg.waiting) return offer(reg.waiting);
    if (reg.installing) return status('Downloading a new version…');
    status(`v${VERSION} is the latest version.`);
  });
}

function setupCooldown() {
  $('cd-continue').addEventListener('click', mergeCooldown);
}

/** Loading progress; never covers a message that is showing (a landmark, an error). */
function showStatus(text) {
  const b = $('banner');
  if (text && (b.hidden || b.dataset.kind === 'status')) {
    showBanner(text);
    $('banner').dataset.kind = 'status';
  } else if (!text && b.dataset.kind === 'status') {
    b.hidden = true;
  }
}

function showBanner(text) {
  $('banner').textContent = text;
  $('banner').dataset.kind = '';
  $('banner').hidden = false;
}

/** A banner that clears itself after a while, unless something else replaced it. */
function flashBanner(text, ms = 8000) {
  showBanner(text);
  setTimeout(() => {
    if ($('banner').textContent === text) $('banner').hidden = true;
  }, ms);
}

function setupRideControls() {
  // The profile and minimap sit above the controls, which wrap onto more rows on narrow screens.
  // The resistance bar fits between the HUD and the minimap.
  const measure = () => {
    $('ride').style.setProperty('--controls-h', `${$('controls').offsetHeight}px`);
    $('ride').style.setProperty('--hud-h', `${$('hud').offsetHeight}px`);
    $('ride').style.setProperty('--minimap-h', `${$('minimap').offsetHeight}px`);
  };
  const ro = new ResizeObserver(measure);
  for (const id of ['controls', 'hud', 'minimap']) ro.observe($(id));
  $('mode').addEventListener('change', () => {
    settings.mode = $('mode').value;
    saveSettings();
    if (ride) ride.replayT = sampleAt(ride.route, ride.d).time;
    updateModeControls();
  });

  const onSensor = (e) => {
    Object.assign(sensors, e.detail);
    if (e.detail.hr !== undefined) sensors.hrAt = performance.now();
  };
  trainer.addEventListener('data', (e) => {
    onSensor(e);
    sensors.trainerAt = performance.now();
  });
  hrm.addEventListener('data', onSensor);
  trainer.addEventListener('disconnected', () => {
    markConnected('connect-trainer', false, 'Connect trainer');
    updateResistBar();
  });
  hrm.addEventListener('disconnected', () => markConnected('connect-hr', false, 'Connect heart rate'));

  if (!bluetoothAvailable()) {
    for (const id of ['connect-trainer', 'connect-hr']) {
      $(id).disabled = true;
      $(id).title = 'This browser does not support Web Bluetooth. Use Chrome on Android or desktop Chrome / Edge.';
    }
  }
  $('connect-trainer').addEventListener('click', () => connectDevice(trainer, 'connect-trainer'));
  $('connect-hr').addEventListener('click', () => connectDevice(hrm, 'connect-hr'));

  setupResistBar();
  setupCooldown();
  setupUpdates();
  setupProfileDrag();
  setupLook();
  $('turn').addEventListener('click', turnAround);
  $('fullscreen').addEventListener('click', async () => {
    if (fullscreenElement()) return exitFullscreen();
    const problem = await enterFullscreen();
    if (problem) flashBanner(problem);
  });
  $('pause').addEventListener('click', togglePause);
  document.addEventListener('keydown', (e) => {
    if (!ride || $('ride').hidden || e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePause();
    }
  });
  $('export-fit').addEventListener('click', () => {
    if (!ride) return;
    if (!ride.samples.length) return flashBanner('Nothing recorded yet', 3000);
    exportRideFIT(route.name, ride.samples);
  });
  $('strava-upload').addEventListener('click', uploadRide);
  $('record-here').addEventListener('click', recordFromHere);
  $('exit').addEventListener('click', () => {
    if (ride?.samples.length > 60 && !ride.uploaded && !confirm('Exit the ride? Anything not exported will be lost.')) return;
    cancelAnimationFrame(ride.raf);
    ride.view.dispose?.();
    ride = null;
    $('cooldown').hidden = true;
    updateResistBar();
    exitFullscreen();
    releaseScreen();
    $('ride').hidden = true;
    $('setup').hidden = false;
    homeMap?.frame(mapCover());
  });
}

/**
 * Starts the recording over at the current spot, so a jump along the profile (or warming up
 * elsewhere) doesn't leave a straight GPS line across the map in the exported file.
 */
function recordFromHere() {
  if (!ride) return;
  const km = (ride.odometer / 1000).toFixed(2);
  if (ride.samples.length && !confirm(`Start a new recording from here? The ${km} km and ${formatTime(ride.elapsed)} recorded so far will be discarded.`)) return;
  dropCooldown();
  Object.assign(ride, { samples: [], odometer: 0, elapsed: 0, nextSampleAt: 0, uploaded: false });
  flashBanner('Recording from here', 3000);
}

// ---------- Strava ----------

function initStrava() {
  $('strava-domain').textContent = location.hostname;
  $('strava-id').value = strava.clientId;
  $('strava-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const id = $('strava-id').value;
    const secret = $('strava-secret').value || (id.trim() === strava.clientId && strava.configured ? null : '');
    if (secret === '' || !id.trim()) return stravaStatus('Enter the Client ID and Client Secret of your Strava API app.');
    if (secret !== null) strava.setCredentials(id, secret);
    strava.authorize();
  });
  $('strava-disconnect').addEventListener('click', async () => {
    await strava.disconnect();
    stravaStatus('Disconnected.');
  });
  stravaStatus();
  strava
    .handleRedirect()
    .then(async (r) => {
      if (!r) return;
      stravaStatus();
      if (r.pending) await uploadPending(r.pending);
    })
    .catch((err) => stravaStatus(err.message));
}

function stravaStatus(message) {
  $('strava-disconnect').hidden = !strava.connected;
  $('strava-connect').textContent = strava.connected ? 'Reconnect' : 'Connect Strava';
  const state = strava.connected ? `Connected${strava.athlete ? ` as ${strava.athlete}` : ''}.` : strava.configured ? 'Not connected.' : '';
  $('strava-status').textContent = [message, message ? '' : state].filter(Boolean).join(' ');
}

/** A ride saved before the sign-in redirect: uploaded once Strava sends the rider back. */
async function uploadPending(file) {
  try {
    const url = await strava.upload(file, (s) => stravaStatus(`${file.name}: ${s}`));
    $('strava-status').innerHTML = '';
    $('strava-status').append(`Uploaded ${file.name}: `, Object.assign(document.createElement('a'), { href: url, target: '_blank', rel: 'noopener', textContent: 'open on Strava' }));
  } catch (err) {
    stravaStatus(`${err.message}. Start a ride and use Export FIT next time, or try again.`);
  }
}

async function uploadRide() {
  if (!ride) return;
  if (!ride.samples.length) return flashBanner('Nothing recorded yet', 3000);
  const file = { ...rideFitFile(route.name, ride.samples), name: `Virtual ride: ${route.name}` };
  if (!strava.configured) return flashBanner('Set up Strava on the start screen first. Use Export FIT to keep this ride.', 6000);
  if (!strava.connected) {
    if (!confirm('Sign in to Strava? This ends the ride; it uploads when Strava sends you back.')) return;
    if (!strava.authorize(file)) alert('This ride is too big to keep across the sign-in. Use Export FIT instead.');
    return;
  }
  const button = $('strava-upload');
  button.disabled = true;
  try {
    const url = await strava.upload(file, (s) => flashBanner(`Strava: ${s}`, 4000));
    ride.uploaded = true;
    flashBanner('Uploaded to Strava ✓', 5000);
    if (confirm('Uploaded to Strava. Open the activity?')) window.open(url, '_blank');
  } catch (err) {
    alert(`${err.message}\nUse Export FIT to keep this ride.`);
  } finally {
    button.disabled = false;
  }
}

async function connectDevice(device, buttonId) {
  try {
    const name = await device.connect();
    const detail = device === trainer ? ` · ${trainer.protocol}${trainer.canSimulate ? '' : ' (power only, no grade)'}` : '';
    markConnected(buttonId, true, name + detail);
    updateResistBar();
  } catch (err) {
    if (err.name !== 'NotFoundError') alert(`Connection failed: ${err.message}`);
  }
}

function markConnected(id, on, label) {
  $(id).classList.toggle('connected', on);
  $(id).textContent = label;
}

// ---------- moving along the route ----------

/** Puts the rider at distance `d` (metres), snapping the camera there. */
function jumpTo(d) {
  ride.d = Math.min(Math.max(0, d), ride.route.total - 1);
  ride.v = Math.min(ride.v, 3); // don't carry full speed into a new spot
  ride.replayT = sampleAt(ride.route, ride.d).time;
  ride.lastGradeSent = null;
  if (ride.finished) {
    ride.finished = false;
    $('banner').hidden = true;
  }
  ride.view.update(ride.d, 0);
}

// Drag (or tap) the elevation profile to move along the route.
function setupProfileDrag() {
  const canvas = $('profile');
  const at = (e) => {
    const r = canvas.getBoundingClientRect();
    return (Math.min(Math.max(0, e.clientX - r.left), r.width) / r.width) * ride.route.total;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!ride || ride.busy) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    ride.dragging = true;
    jumpTo(at(e));
  });
  canvas.addEventListener('pointermove', (e) => {
    if (ride?.dragging && !ride.busy) jumpTo(at(e));
  });
  const end = () => ride && (ride.dragging = false);
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('lostpointercapture', end);
}

/** U-turn: rebuild the route the other way and carry on from the same spot. */
async function turnAround() {
  if (!ride || ride.busy) return;
  ride.busy = true;
  $('turn').disabled = true;
  showBanner('Turning around…');
  const old = ride;
  try {
    const points = reversePoints(old.points);
    const name = old.reversed ? route.name : `${route.name} (reverse)`;
    const back = buildRoute(points, { name, surveyed: old.route.surveyed });
    const r = await prepareRoute3D(back, old.dem, showStatus, await osmSpans(back, old.features, 0)); // terrain tiles are cached
    const d = Math.min(Math.max(0, r.total * (1 - old.d / old.route.total)), r.total - 1);
    const { Terrain3DView } = await loadTerrainView();
    old.view.dispose();
    const view = makeView(Terrain3DView, r, { dem: old.dem, imagery: old.imagery, features: old.features });
    await view.start(d);
    if (ride !== old) return view.dispose(); // exited meanwhile
    Object.assign(ride, {
      route: r,
      points,
      reversed: !old.reversed,
      view,
      d,
      // Back towards where the ride started; the checkpoint ahead becomes the one behind.
      startD: Math.max(0, r.total - old.endD),
      endD: r.total - old.startD,
      finishName: old.startName,
      startName: old.finishName,
      cps: reverseCheckpoints(old.cps, r.total),
      v: Math.min(old.v, 3),
      replayT: sampleAt(r, d).time,
      finished: false,
      lastGradeSent: null,
      minimap: new CanvasMiniMap($('minimap'), r),
      profile: new ElevationProfile($('profile'), r),
    });
    flashBanner(ride.reversed ? 'Riding the route in reverse' : 'Riding the route forward', 3000);
  } catch (err) {
    flashBanner(`Could not turn around: ${err.message}`);
  } finally {
    if (ride === old) ride.busy = false;
    $('turn').disabled = false;
  }
}

// ---------- looking around ----------
// One finger (or mouse) drags the view left/right and up/down, two fingers pinch the field of view,
// the mouse wheel zooms, and a double tap looks straight ahead again.

const FOV_MIN = 30;
const FOV_MAX = 100;
const PITCH_MAX = Math.PI / 3;

function setupLook() {
  const pano = $('pano');
  const pointers = new Map();
  let start = null;
  let lastTap = 0;
  const setFov = (f) => {
    look.fov = Math.min(Math.max(f, FOV_MIN), FOV_MAX);
    settings.fov = Math.round(look.fov);
  };
  const begin = () => {
    const [a, b] = [...pointers.values()];
    start = { yaw: look.yaw, pitch: look.pitch, fov: look.fov, x: a.x, y: a.y, dist: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0 };
  };
  pano.addEventListener('pointerdown', (e) => {
    if (!ride) return;
    e.preventDefault();
    pano.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      if (e.timeStamp - lastTap < 300) {
        look.yaw = look.pitch = 0;
        flashBanner('Looking ahead', 1200);
      }
      lastTap = e.timeStamp;
    }
    begin();
  });
  pano.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const [a, b] = [...pointers.values()];
    if (b) {
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (start.dist > 0) setFov(start.fov * (start.dist / dist));
      return;
    }
    // Scenery follows the finger: a full screen width turns the view by about the horizontal field of view.
    const perPx = ((look.fov * Math.PI) / 180) / pano.clientHeight;
    look.yaw = start.yaw + (a.x - start.x) * perPx;
    look.pitch = Math.min(Math.max(start.pitch + (a.y - start.y) * perPx, -PITCH_MAX), PITCH_MAX);
  });
  const end = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    if (pointers.size) begin();
    else saveSettings();
  };
  pano.addEventListener('pointerup', end);
  pano.addEventListener('pointercancel', end);
  pano.addEventListener('lostpointercapture', end);
  pano.addEventListener('wheel', (e) => {
    if (!ride) return;
    e.preventDefault();
    setFov(look.fov * Math.exp(e.deltaY * 0.001));
    saveSettings();
  }, { passive: false });
}

// ---------- resistance bar ----------
// Dragging the bar puts the trainer on a fixed resistance; Auto goes back to the road grade.
// Speed is still worked out from power and the road grade either way.

let resTimer = 0;

function setupResistBar() {
  const set = (pct) => {
    $('res').value = Math.max(0, Math.min(100, pct));
    applyResistance();
  };
  $('res').addEventListener('input', () => applyResistance());
  $('res-up').addEventListener('click', () => set(Number($('res').value) + 1));
  $('res-down').addEventListener('click', () => set(Number($('res').value) - 1));
  $('res-auto').addEventListener('click', () => {
    if (!ride) return;
    ride.resistance = null;
    ride.lastGradeSent = null; // the next sample re-sends the grade, which leaves fixed resistance
    updateResistBar();
  });
  updateResistBar();
}

function applyResistance() {
  if (!ride) return;
  ride.resistance = Number($('res').value);
  updateResistBar();
  // Send the latest value once dragging pauses, so writes don't pile up.
  clearTimeout(resTimer);
  resTimer = setTimeout(() => ride?.resistance != null && trainer.setResistance(ride.resistance), 150);
}

function updateResistBar() {
  const manual = ride?.resistance != null;
  const enabled = trainer.canResist;
  for (const id of ['res', 'res-up', 'res-down', 'res-auto']) $(id).disabled = !enabled;
  $('resist').title = enabled ? 'Trainer resistance. Auto follows the road grade.' : 'Connect a trainer that supports resistance control';
  $('res-val').textContent = manual ? `${ride.resistance}%` : 'Auto';
  $('res-auto').classList.toggle('on', !manual);
}

// ---------- screen wake lock ----------
// Keeps the phone from dimming and locking mid-ride. The browser drops the lock whenever
// the page is hidden, so it is taken again when the page comes back.

let wakeLock = null;

async function keepScreenOn() {
  if (!('wakeLock' in navigator)) return flashBanner('This browser cannot keep the screen on; raise the screen timeout in system settings.');
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => (wakeLock = null));
  } catch (err) {
    flashBanner(`Could not keep the screen on (${err.name}).`);
  }
}

function releaseScreen() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && ride && !wakeLock) keepScreenOn();
});

// ---------- full screen ----------

const FS_ENTER = 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5';
const FS_EXIT = 'M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5';

const HOME_SCREEN_HINT = 'Or add Ride 3D to the home screen (Chrome menu, Add to Home screen) and open it from there.';

const fullscreenElement = () => document.fullscreenElement ?? document.webkitFullscreenElement ?? null;

/**
 * Full screen, then landscape where the browser allows the lock (Android Chrome does).
 * Resolves to a message describing what didn't work, or '' when all is well.
 */
async function enterFullscreen() {
  const el = document.documentElement;
  const request = el.requestFullscreen ?? el.webkitRequestFullscreen;
  if (!request || document.fullscreenEnabled === false) {
    return `This browser view does not allow full screen. Open the page in Chrome. ${HOME_SCREEN_HINT}`;
  }
  try {
    if (!fullscreenElement()) await request.call(el, { navigationUI: 'hide' });
  } catch (err) {
    return `Full screen was refused (${err.name}: ${err.message}). ${HOME_SCREEN_HINT}`;
  } finally {
    updateFsButton();
  }
  try {
    await screen.orientation?.lock?.('landscape');
  } catch (err) {
    return `Full screen is on, but the browser would not lock landscape (${err.name}). Turn the phone sideways.`;
  }
  return '';
}

function exitFullscreen() {
  screen.orientation?.unlock?.();
  const exit = document.exitFullscreen ?? document.webkitExitFullscreen;
  if (fullscreenElement() && exit) Promise.resolve(exit.call(document)).then(updateFsButton, () => {});
}

document.addEventListener('fullscreenchange', updateFsButton);
document.addEventListener('webkitfullscreenchange', updateFsButton);

function updateFsButton() {
  const on = Boolean(fullscreenElement());
  $('fs-icon').setAttribute('d', on ? FS_EXIT : FS_ENTER);
  $('fullscreen').setAttribute('aria-label', on ? 'Exit full screen' : 'Full screen');
  $('fullscreen').title = on ? 'Exit full screen' : 'Full screen, landscape';
}

function togglePause() {
  if (!ride || ride.finished) return;
  ride.paused = !ride.paused;
  $('pause').textContent = ride.paused ? 'Resume' : 'Pause';
  if (ride.paused) showBanner('Paused (space to resume)');
  else $('banner').hidden = true;
}

function updateModeControls() {
  $('replay-speed-wrap').hidden = settings.mode !== 'replay';
  $('manual-speed-wrap').hidden = settings.mode !== 'manual';
}

function formatTime(sec) {
  const s = Math.floor(sec);
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

init();
