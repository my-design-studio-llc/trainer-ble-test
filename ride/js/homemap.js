// The home screen: a full-screen map of the routes to pick from, like a track select. Uses
// Leaflet (window.L, loaded as a classic script) on Esri's dark grey basemap.

const ACCENT = '#fc5200';
const IDLE = { color: '#7fb2ff', weight: 3, opacity: 0.75 }; // other routes: clearly not a road
const BASE = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';
const LABELS = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}';

export class HomeMap {
  /**
   * @param el map container
   * @param onPick (id) => void, when a route line is tapped
   * @param onCheckpoint (index) => void, when a checkpoint of the selected route is tapped
   */
  constructor(el, onPick, onCheckpoint = () => {}) {
    const L = window.L;
    this.L = L;
    this.onPick = onPick;
    this.onCheckpoint = onCheckpoint;
    this.segLayers = []; // the chosen segment and the selected route's checkpoints
    this.otherLayers = []; // the other routes' hubs and checkpoints, dimmer
    this.routes = new Map(); // id -> { glow, line, hit, bounds, ends }
    this.selected = null;
    this.map = L.map(el, { zoomControl: false, attributionControl: false, zoomSnap: 0.25 }).setView([47.6, -122.2], 10);
    L.control.attribution({ position: 'topright', prefix: false }).addTo(this.map);
    const attribution = 'Basemap © Esri, HERE, Garmin, © OpenStreetMap contributors';
    L.tileLayer(BASE, { maxZoom: 16, attribution }).addTo(this.map);
    L.tileLayer(LABELS, { maxZoom: 16, pane: 'shadowPane' }).addTo(this.map);
  }

  /**
   * Draws a route (from buildRoute) and its checkpoints ({ name, d, hub }, start to finish);
   * every route stays on the map, dimmed until selected.
   */
  add(id, route, cps = []) {
    const { L } = this;
    this.remove(id);
    const every = Math.max(1, Math.floor(route.n / 1500));
    const latlngs = [];
    for (let i = 0; i < route.n; i += every) latlngs.push([route.lat[i], route.lng[i]]);
    latlngs.push([route.lat[route.n - 1], route.lng[route.n - 1]]);
    const glow = L.polyline(latlngs, { color: ACCENT, weight: 14, opacity: 0, interactive: false, lineCap: 'round' });
    const line = L.polyline(latlngs, { ...IDLE, interactive: false, lineCap: 'round' });
    const hit = L.polyline(latlngs, { weight: 26, opacity: 0, color: '#000' }); // a fat, invisible tap target
    hit.on('click', () => this.onPick(id));
    const ends = [
      L.circleMarker(latlngs[0], { radius: 7, color: '#fff', weight: 2, fillColor: '#2ecc71', fillOpacity: 1, interactive: false }),
      L.circleMarker(latlngs[latlngs.length - 1], { radius: 7, color: '#fff', weight: 2, fillColor: ACCENT, fillOpacity: 1, interactive: false }),
    ];
    for (const layer of [glow, line, hit]) layer.addTo(this.map);
    this.routes.set(id, { glow, line, hit, ends, route, cps, bounds: line.getBounds() });
    this.drawOthers();
  }

  /**
   * The hubs and checkpoints of every route but the selected one, smaller and dimmer; a hub
   * shared by several routes is drawn once. Tapping one selects its route.
   */
  drawOthers() {
    const { L } = this;
    for (const layer of this.otherLayers) layer.remove();
    this.otherLayers = [];
    const done = new Set(this.routes.get(this.selected)?.cps.filter((cp) => cp.hub).map((cp) => cp.name));
    for (const [id, { route, cps }] of this.routes) {
      if (id === this.selected) continue;
      cps.forEach((cp, i) => {
        const end = i === 0 || i === cps.length - 1;
        if ((end && !cp.hub) || (cp.hub && done.has(cp.name))) return;
        if (cp.hub) done.add(cp.name);
        const k = Math.min(route.n - 1, Math.round(cp.d / route.step));
        const at = [route.lat[k], route.lng[k]];
        const ring = cp.hub && L.circleMarker(at, { radius: 9, color: '#c8c8c8', weight: 2, fillColor: '#111', fillOpacity: 0.8, bubblingMouseEvents: false });
        const dot = L.circleMarker(at, { radius: 4, color: '#111', weight: 1.5, fillColor: '#c8c8c8', fillOpacity: 1, bubblingMouseEvents: false });
        (ring || dot).bindTooltip(cp.name, { permanent: true, direction: 'auto', offset: [cp.hub ? 10 : 5, 0], className: 'cp-label cp-other' });
        for (const layer of ring ? [ring, dot] : [dot]) {
          layer.on('click', () => this.onPick(id));
          layer.addTo(this.map);
          this.otherLayers.push(layer);
        }
      });
    }
    for (const layer of this.segLayers) layer.bringToFront();
  }

  /**
   * Shows the chosen part of the selected route (forward distances a < b, m) brighter than the
   * rest, with start and finish markers, and every checkpoint as a tappable, labelled dot.
   */
  showSegment(id, cps, a, b, reversed) {
    const { L } = this;
    const r = this.routes.get(id);
    for (const layer of this.segLayers) layer.remove();
    this.segLayers = [];
    if (!r) return;
    const { route } = r;
    const at = (d) => {
      const i = Math.min(route.n - 1, Math.max(0, Math.round(d / route.step)));
      return [route.lat[i], route.lng[i]];
    };
    const whole = a <= 1 && b >= route.total - 1;
    r.partial = !whole;
    if (this.selected === id) {
      r.line.setStyle({ opacity: whole ? 1 : 0.3 });
      r.glow.setStyle({ opacity: whole ? 0.28 : 0 });
    }
    const every = Math.max(1, Math.floor((b - a) / route.step / 1500));
    const part = [];
    for (let i = Math.round(a / route.step); i < Math.round(b / route.step); i += every) part.push([route.lat[i], route.lng[i]]);
    part.push(at(b));
    if (!whole) {
      this.segLayers.push(L.polyline(part, { color: ACCENT, weight: 14, opacity: 0.28, interactive: false, lineCap: 'round' }));
      this.segLayers.push(L.polyline(part, { color: ACCENT, weight: 6, opacity: 1, interactive: false, lineCap: 'round' }));
    }
    // Start and finish of the ride, as ridden.
    const [s, e] = reversed ? [b, a] : [a, b];
    r.ends[0].setLatLng(at(s));
    r.ends[1].setLatLng(at(e));
    // A checkpoint is a dot; a hub (where routes meet) a dot inside a ring.
    cps.forEach((cp, i) => {
      const dot = { radius: 5, color: '#111', weight: 2, fillColor: '#fff', fillOpacity: 1, bubblingMouseEvents: false };
      const ring = cp.hub && L.circleMarker(at(cp.d), { radius: 11, color: '#fff', weight: 2.5, fillColor: '#111', fillOpacity: 0.85, bubblingMouseEvents: false });
      const m = L.circleMarker(at(cp.d), dot);
      (ring || m).bindTooltip(cp.name, { permanent: true, direction: 'auto', offset: [cp.hub ? 12 : 6, 0], className: 'cp-label' });
      for (const layer of ring ? [ring, m] : [m]) {
        layer.on('click', () => this.onCheckpoint(i));
        this.segLayers.push(layer);
      }
    });
    for (const layer of this.segLayers) layer.addTo(this.map);
    for (const m of r.ends) m.bringToFront();
  }

  remove(id) {
    const r = this.routes.get(id);
    if (!r) return;
    for (const layer of [r.glow, r.line, r.hit, ...r.ends]) layer.remove();
    this.routes.delete(id);
    this.drawOthers();
  }

  /** Highlights a route and frames it in the part of the map not covered by `cover` (px). */
  select(id, cover = { top: 0, right: 0, bottom: 0, left: 0 }) {
    for (const [rid, r] of this.routes) {
      const on = rid === id;
      r.glow.setStyle({ opacity: on && !r.partial ? 0.28 : 0 });
      r.line.setStyle(on ? { color: ACCENT, weight: 5, opacity: r.partial ? 0.3 : 1 } : IDLE);
      for (const m of r.ends) (on ? m.addTo(this.map) : m.remove());
      if (on) {
        r.glow.bringToFront();
        r.line.bringToFront();
      }
      r.hit.bringToFront();
    }
    this.selected = id;
    // Checkpoints stay tappable above the routes' fat tap lines, the selected route's on top.
    this.drawOthers();
    for (const m of this.routes.get(id)?.ends ?? []) m.bringToFront();
    this.frame(cover);
  }

  frame(cover) {
    const r = this.routes.get(this.selected);
    if (!r) return;
    this.map.invalidateSize();
    this.map.flyToBounds(r.bounds, {
      paddingTopLeft: [cover.left + 32, cover.top + 32],
      paddingBottomRight: [cover.right + 32, cover.bottom + 32],
      duration: 0.8,
      maxZoom: 15,
    });
  }
}

/** A small filled elevation profile of a route, the part from..to (m) highlighted. */
export function drawMiniProfile(canvas, route, { from = 0, to = route.total } = {}) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  let lo = Infinity;
  let hi = -Infinity;
  for (const e of route.ele) {
    lo = Math.min(lo, e);
    hi = Math.max(hi, e);
  }
  const span = Math.max(hi - lo, 40); // keep flat routes looking flat
  const pad = 4;
  const x = (i) => (i / (route.n - 1)) * w;
  const y = (e) => h - pad - ((e - lo) / span) * (h - 2 * pad);
  const path = new Path2D();
  path.moveTo(0, h);
  for (let i = 0; i < route.n; i += Math.max(1, Math.floor(route.n / w))) path.lineTo(x(i), y(route.ele[i]));
  path.lineTo(w, y(route.ele[route.n - 1]));
  path.lineTo(w, h);
  path.closePath();
  const fill = g.createLinearGradient(0, 0, 0, h);
  fill.addColorStop(0, 'rgba(252, 82, 0, 0.55)');
  fill.addColorStop(1, 'rgba(252, 82, 0, 0.05)');
  const whole = from <= 1 && to >= route.total - 1;
  if (!whole) {
    // The rest of the route faint, the chosen part as usual.
    g.fillStyle = 'rgba(255, 255, 255, 0.1)';
    g.fill(path);
    g.save();
    g.beginPath();
    g.rect((from / route.total) * w, 0, ((to - from) / route.total) * w, h);
    g.clip();
  }
  g.fillStyle = fill;
  g.fill(path);
  g.strokeStyle = ACCENT;
  g.lineWidth = 1.5;
  g.stroke(path);
  if (!whole) g.restore();
  g.fillStyle = 'rgba(242, 242, 242, 0.7)';
  g.font = '11px system-ui, sans-serif';
  g.fillText(`${Math.round(hi)} m`, 4, 12);
}
