import { TILE_SIZE } from '../config.ts';
import type { BuiltTile } from '../world/buildTypes.ts';
import { drawMarker, drawPin } from './bigmap.ts';
import type { MapMarker } from '../missions/missions.ts';

const PX_PER_M = 0.6;

/** Minicarte circulaire orientée selon le cap : une image pré-rendue par tuile. */
export class Minimap {
  private ctx: CanvasRenderingContext2D;
  private tiles = new Map<string, { i: number; j: number; img: HTMLCanvasElement }>();
  private size: number;
  /** Itinéraire GPS [x0, z0, ...] et destination, en coordonnées monde. */
  route: number[] | null = null;
  waypoint: { x: number; z: number } | null = null;
  markers: MapMarker[] = [];

  constructor(canvas: HTMLCanvasElement, private viewRadius = 260) {
    this.ctx = canvas.getContext('2d')!;
    this.size = canvas.width;
  }

  sync(tiles: Iterable<{ key: string; data: BuiltTile }>) {
    const alive = new Set<string>();
    for (const { key, data } of tiles) {
      alive.add(key);
      if (!this.tiles.has(key)) this.tiles.set(key, { i: data.i, j: data.j, img: this.renderTile(data) });
    }
    for (const k of this.tiles.keys()) if (!alive.has(k)) this.tiles.delete(k);
  }

  private renderTile(t: BuiltTile): HTMLCanvasElement {
    const px = Math.ceil(TILE_SIZE * PX_PER_M);
    const c = document.createElement('canvas');
    c.width = c.height = px;
    const g = c.getContext('2d')!;
    const ox = t.i * TILE_SIZE, oz = t.j * TILE_SIZE;
    const tx = (x: number) => (x - ox) * PX_PER_M, tz = (z: number) => (z - oz) * PX_PER_M;
    const poly = (pts: Float32Array) => {
      g.beginPath();
      for (let k = 0; k < pts.length; k += 2) (k ? g.lineTo : g.moveTo).call(g, tx(pts[k]), tz(pts[k + 1]));
      g.closePath();
    };
    g.fillStyle = '#2a3036';
    g.fillRect(0, 0, px, px);
    g.fillStyle = '#2f6a8f';
    for (const w of t.map.water) { poly(w); g.fill(); }
    g.fillStyle = '#2a3036';
    for (const w of t.map.islands) { poly(w); g.fill(); }
    g.fillStyle = '#454c54';
    for (const b of t.map.buildings) { poly(b); g.fill(); }
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const byClass = [...t.map.roads].sort((a, b) => b.c - a.c);
    for (const r of byClass) {
      g.strokeStyle = r.c <= 2 ? '#f2d27a' : r.c === 7 ? '#a59a8a' : '#d8dbde';
      g.lineWidth = Math.max(1.2, r.w * PX_PER_M);
      g.beginPath();
      for (let k = 0; k < r.pts.length; k += 2) (k ? g.lineTo : g.moveTo).call(g, tx(r.pts[k]), tz(r.pts[k + 1]));
      g.stroke();
    }
    return c;
  }

  draw(x: number, z: number, heading: number) {
    const g = this.ctx, s = this.size, half = s / 2;
    const scale = half / this.viewRadius / PX_PER_M; // px écran par px tuile
    g.save();
    g.clearRect(0, 0, s, s);
    g.beginPath();
    g.arc(half, half, half - 2, 0, Math.PI * 2);
    g.clip();
    g.fillStyle = '#1d2126';
    g.fillRect(0, 0, s, s);
    g.translate(half, half);
    // Le haut de la carte suit le cap du véhicule.
    g.rotate(Math.PI + heading);
    g.scale(scale, scale);
    for (const t of this.tiles.values()) {
      const dx = (t.i * TILE_SIZE - x) * PX_PER_M, dz = (t.j * TILE_SIZE - z) * PX_PER_M;
      g.drawImage(t.img, dx, dz);
    }
    if (this.route) {
      g.lineCap = 'round'; g.lineJoin = 'round';
      g.strokeStyle = '#c45cff';
      g.lineWidth = 7 / scale;
      g.beginPath();
      for (let k = 0; k < this.route.length; k += 2) {
        const rx = (this.route[k] - x) * PX_PER_M, rz = (this.route[k + 1] - z) * PX_PER_M;
        (k ? g.lineTo : g.moveTo).call(g, rx, rz);
      }
      g.stroke();
    }
    g.restore();
    // Repères de missions visibles dans le cercle.
    const rot = Math.PI + heading, k = PX_PER_M * scale;
    for (const m of this.markers) {
      const dx = (m.x - x) * k, dz = (m.z - z) * k;
      const px = dx * Math.cos(rot) - dz * Math.sin(rot), py = dx * Math.sin(rot) + dz * Math.cos(rot);
      const d = Math.hypot(px, py), lim = half - 14;
      if (d > lim) continue;
      drawMarker(g, m, half + px, half + py, m.kind === 'secret' ? 6 : 7);
    }
    // Destination : sur la minicarte, ou épinglée au bord si elle est hors champ.
    if (this.waypoint) {
      const ang = Math.PI + heading;
      const dx = (this.waypoint.x - x) * PX_PER_M * scale, dz = (this.waypoint.z - z) * PX_PER_M * scale;
      let px = dx * Math.cos(ang) - dz * Math.sin(ang), py = dx * Math.sin(ang) + dz * Math.cos(ang);
      const d = Math.hypot(px, py), lim = half - 16;
      if (d > lim) { px *= lim / d; py *= lim / d; }
      drawPin(g, half + px, half + py, 7);
    }
    // Repère du joueur.
    g.save();
    g.translate(half, half);
    g.fillStyle = '#ffffff';
    g.strokeStyle = '#000000';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(0, -9); g.lineTo(6.5, 7); g.lineTo(0, 3.5); g.lineTo(-6.5, 7); g.closePath();
    g.stroke(); g.fill();
    g.restore();
    // Nord.
    const ang = Math.PI + heading; // rotation appliquée à la carte
    const nxp = half + Math.sin(ang) * (half - 12);
    const nyp = half - Math.cos(ang) * (half - 12);
    g.fillStyle = 'rgba(0,0,0,0.6)';
    g.beginPath(); g.arc(nxp, nyp, 9, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#fff';
    g.font = 'bold 11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('N', nxp, nyp + 0.5);
  }
}
