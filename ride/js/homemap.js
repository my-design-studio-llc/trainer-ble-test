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
   */
  constructor(el, onPick) {
    const L = window.L;
    this.L = L;
    this.onPick = onPick;
    this.routes = new Map(); // id -> { glow, line, hit, bounds, ends }
    this.selected = null;
    this.map = L.map(el, { zoomControl: false, attributionControl: false, zoomSnap: 0.25 }).setView([47.6, -122.2], 10);
    L.control.attribution({ position: 'topright', prefix: false }).addTo(this.map);
    const attribution = 'Basemap © Esri, HERE, Garmin, © OpenStreetMap contributors';
    L.tileLayer(BASE, { maxZoom: 16, attribution }).addTo(this.map);
    L.tileLayer(LABELS, { maxZoom: 16, pane: 'shadowPane' }).addTo(this.map);
  }

  /** Draws a route (from buildRoute); every route stays on the map, dimmed until selected. */
  add(id, route) {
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
    this.routes.set(id, { glow, line, hit, ends, bounds: line.getBounds() });
  }

  remove(id) {
    const r = this.routes.get(id);
    if (!r) return;
    for (const layer of [r.glow, r.line, r.hit, ...r.ends]) layer.remove();
    this.routes.delete(id);
  }

  /** Highlights a route and frames it in the part of the map not covered by `cover` (px). */
  select(id, cover = { top: 0, right: 0, bottom: 0, left: 0 }) {
    for (const [rid, r] of this.routes) {
      const on = rid === id;
      r.glow.setStyle({ opacity: on ? 0.28 : 0 });
      r.line.setStyle(on ? { color: ACCENT, weight: 5, opacity: 1 } : IDLE);
      for (const m of r.ends) (on ? m.addTo(this.map) : m.remove());
      if (on) {
        r.glow.bringToFront();
        r.line.bringToFront();
      }
      r.hit.bringToFront();
    }
    this.selected = id;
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

/** A small filled elevation profile of a route. */
export function drawMiniProfile(canvas, route) {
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
  g.beginPath();
  g.moveTo(0, h);
  for (let i = 0; i < route.n; i += Math.max(1, Math.floor(route.n / w))) g.lineTo(x(i), y(route.ele[i]));
  g.lineTo(w, y(route.ele[route.n - 1]));
  g.lineTo(w, h);
  g.closePath();
  const fill = g.createLinearGradient(0, 0, 0, h);
  fill.addColorStop(0, 'rgba(252, 82, 0, 0.55)');
  fill.addColorStop(1, 'rgba(252, 82, 0, 0.05)');
  g.fillStyle = fill;
  g.fill();
  g.strokeStyle = ACCENT;
  g.lineWidth = 1.5;
  g.stroke();
  g.fillStyle = 'rgba(242, 242, 242, 0.7)';
  g.font = '11px system-ui, sans-serif';
  g.fillText(`${Math.round(hi)} m`, 4, 12);
}
