import { TILE_SIZE } from '../config.ts';
import type { TileData } from '../data/types.ts';
import { Router } from './router.ts';
import type { MapMarker } from '../missions/missions.ts';

/** Échelle des images pré-rendues (px par mètre) ; au-delà de DETAIL_ZOOM on redessine en vectoriel. */
const BASE_PX_PER_M = 0.35;
const DETAIL_ZOOM = 0.9;
const MIN_ZOOM = 0.08, MAX_ZOOM = 4;

/** Quartiers (coordonnées locales en mètres). */
const LABELS: [string, number, number][] = [
  ['Presqu’île', 120, -300], ['Bellecour', 60, 40], ['Terreaux', 140, -930], ['Vieux Lyon', -330, -350],
  ['Fourvière', -730, -500], ['Croix-Rousse', 0, -1860], ['Part-Dieu', 1910, -300], ['Brotteaux', 1240, -1130],
  ['Parc de la Tête d’Or', 1630, -2020], ['Guillotière', 855, 480], ['Perrache', -440, 980], ['Confluence', -1280, 1920],
  ['Gerland', 900, 2600], ['Villeurbanne', 3400, -900], ['Vaise', -1500, -2600], ['Monplaisir', 2900, 1200],
];

type Tile = { i: number; j: number; data: TileData; img: HTMLCanvasElement };

/**
 * Grande carte plein écran (touche Tab ou clic sur la minicarte) : nord en haut, déplacement à la souris ou au doigt,
 * zoom à la molette, au pincement ou aux boutons. La position et le cap du joueur sont affichés.
 */
export class BigMap {
  open = false;
  private root: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private tiles: Tile[] = [];
  private loading: Promise<void> | null = null;
  private cx = 0; private cz = 0; private zoom = 0.45; // px écran par mètre
  private player = { x: 0, z: 0, heading: 0 };
  private dirty = true;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinch = 0;
  private downAt: { x: number; y: number } | null = null;
  readonly router = new Router();
  /** Repère placé par le joueur et itinéraire calculé jusqu'à lui. */
  waypoint: { x: number; z: number } | null = null;
  route: number[] | null = null;
  /** Repères de missions (départs de chapitres, lieux secrets découverts). */
  markers: MapMarker[] = [];
  private routeAge = 0;
  private clearBtn!: HTMLElement;
  /** Appelé par le bouton « Se téléporter » (même effet que la touche F). */
  onTeleport: (() => void) | null = null;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.id = 'bigmap';
    this.root.hidden = true;
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-label', 'Carte de Lyon');
    this.root.innerHTML = `
      <canvas></canvas>
      <div class="bm-top"><b>LYON</b><span>Cliquer pour placer un repère · <kbd>F</kbd> pour s’y téléporter · glisser pour déplacer · molette pour zoomer · <kbd>Tab</kbd> ou <kbd>Échap</kbd> pour fermer</span></div>
      <div class="bm-zoom">
        <button type="button" data-z="1.5" aria-label="Zoomer">+</button>
        <button type="button" data-z="0.667" aria-label="Dézoomer">−</button>
        <button type="button" data-c aria-label="Recentrer sur le véhicule">◎</button>
      </div>
      <div class="bm-legend"><i style="background:#f2d27a"></i>Grands axes <i style="background:#d8dbde"></i>Rues
        <i style="background:#2f6a8f"></i>Fleuves <i style="background:#5f6872"></i>Bâtiments</div>
      <button type="button" class="bm-close" aria-label="Fermer la carte">✕</button>
      <div class="bm-actions" hidden>
        <button type="button" class="bm-tp">Se téléporter <kbd>F</kbd></button>
        <button type="button" class="bm-clear">Retirer le repère</button>
      </div>
      <p class="bm-status" hidden>Chargement de la carte…</p>`;
    parent.appendChild(this.root);
    this.canvas = this.root.querySelector('canvas')!;
    this.ctx = this.canvas.getContext('2d')!;

    this.root.querySelector('.bm-close')!.addEventListener('click', () => this.toggle(false));
    this.clearBtn = this.root.querySelector('.bm-actions')!;
    this.root.querySelector('.bm-clear')!.addEventListener('click', () => this.setWaypoint(null));
    this.root.querySelector('.bm-tp')!.addEventListener('click', () => this.onTeleport?.());
    this.root.querySelectorAll<HTMLButtonElement>('.bm-zoom button').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.c !== undefined) { this.cx = this.player.x; this.cz = this.player.z; this.dirty = true; }
      else this.zoomAt(Number(b.dataset.z), this.canvas.clientWidth / 2, this.canvas.clientHeight / 2);
    }));
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoomAt(Math.exp(-e.deltaY * 0.0015), e.offsetX, e.offsetY);
    }, { passive: false });
    this.canvas.addEventListener('pointerdown', (e) => {
      this.canvas.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      this.pinch = 0;
      this.downAt = this.pointers.size === 1 ? { x: e.offsetX, y: e.offsetY } : null;
    });
    this.canvas.addEventListener('pointermove', (e) => {
      const prev = this.pointers.get(e.pointerId);
      if (!prev) return;
      if (this.pointers.size === 1) {
        this.cx -= (e.offsetX - prev.x) / this.zoom;
        this.cz -= (e.offsetY - prev.y) / this.zoom;
        this.dirty = true;
      }
      this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (this.pinch) this.zoomAt(d / this.pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
        this.pinch = d;
      }
    });
    const up = (e: PointerEvent) => { this.pointers.delete(e.pointerId); this.pinch = 0; };
    this.canvas.addEventListener('pointerup', (e) => {
      // Clic sans glisser : place le repère (ou le retire si on clique dessus).
      if (this.downAt && this.pointers.size === 1 && Math.hypot(e.offsetX - this.downAt.x, e.offsetY - this.downAt.y) < 6) {
        const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
        const x = this.cx + (e.offsetX - w / 2) / this.zoom, z = this.cz + (e.offsetY - h / 2) / this.zoom;
        const wp = this.waypoint;
        if (wp && Math.hypot((wp.x - x) * this.zoom, (wp.z - z) * this.zoom) < 16) this.setWaypoint(null);
        else this.setWaypoint({ x, z });
      }
      this.downAt = null;
      up(e);
    });
    this.canvas.addEventListener('pointercancel', up);
    addEventListener('resize', () => { this.dirty = true; });
  }

  toggle(open = !this.open) {
    this.open = open;
    this.root.hidden = !open;
    if (open) {
      this.cx = this.player.x; this.cz = this.player.z;
      this.dirty = true;
      void this.load();
    }
  }

  setWaypoint(wp: { x: number; z: number } | null) {
    this.waypoint = wp;
    this.route = null;
    this.routeAge = Infinity;
    this.clearBtn.hidden = !wp;
    this.dirty = true;
    if (wp) {
      this.updateRoute(0);
      if (this.router.ready && !this.route) {
        // Point hors du réseau connu (zone non encore précalculée, fleuve…) : on le signale et on le retire.
        this.waypoint = null;
        this.clearBtn.hidden = true;
        const st = this.root.querySelector<HTMLElement>('.bm-status')!;
        st.textContent = 'Aucune route connue près de ce point';
        st.hidden = false;
        setTimeout(() => { if (st.textContent === 'Aucune route connue près de ce point') st.hidden = true; }, 2500);
      }
    }
  }

  /**
   * Recalcule l'itinéraire si besoin (au plus toutes les 1,5 s, ou dès qu'on s'en écarte).
   * Renvoie true quand la destination est atteinte.
   */
  updateRoute(dt: number): boolean {
    const wp = this.waypoint;
    if (!wp) return false;
    const { x, z } = this.player;
    if (Math.hypot(wp.x - x, wp.z - z) < 20) { this.setWaypoint(null); return true; }
    this.routeAge += dt;
    if (!this.router.ready) return false;
    // Écart au tracé (hors premier segment, qui part toujours de la voiture).
    const off = this.route && this.route.length >= 6 ? distToPolyline(this.route.slice(2), x, z) : Infinity;
    if (off > 25 || (this.routeAge > 1.5 && off > 6)) {
      this.routeAge = 0;
      const r = this.router.route(x, z, wp.x, wp.z);
      this.route = r ? [x, z, ...r, wp.x, wp.z] : null;
      this.dirty = true;
    } else if (this.route) {
      // On rogne le début du tracé au fil de l'avancée : les points dépassés disparaissent.
      const r = this.route;
      while (r.length >= 6) {
        const ax = r[2], az = r[3], dx = r[4] - ax, dz = r[5] - az, l2 = dx * dx + dz * dz || 1;
        const t = ((x - ax) * dx + (z - az) * dz) / l2;
        if (t <= 0 || Math.hypot(x - ax - dx * Math.min(t, 1), z - az - dz * Math.min(t, 1)) > 15) break;
        r.splice(2, 2);
      }
      r[0] = x; r[1] = z;
    }
    return false;
  }

  setPlayer(x: number, z: number, heading: number) {
    this.player = { x, z, heading };
    if (this.open) this.dirty = true;
  }

  private zoomAt(f: number, sx: number, sy: number) {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * f));
    // Le point sous le curseur reste fixe.
    const mx = this.cx + (sx - w / 2) / this.zoom, mz = this.cz + (sy - h / 2) / this.zoom;
    this.zoom = z;
    this.cx = mx - (sx - w / 2) / z;
    this.cz = mz - (sy - h / 2) / z;
    this.dirty = true;
  }

  /** Charge une fois toutes les tuiles précalculées (index.json) ; aussi appelé pour préparer le GPS. */
  load(): Promise<void> {
    if (this.loading) return this.loading;
    const status = this.root.querySelector<HTMLElement>('.bm-status')!;
    status.hidden = !this.open;
    this.loading = (async () => {
      try {
        const names: string[] = await (await fetch('/tiles/osm/index.json')).json();
        let done = 0;
        await Promise.all(names.map(async (n) => {
          try {
            const data: TileData = await (await fetch(`/tiles/osm/${n}.json`)).json();
            this.router.addTile(data);
            this.tiles.push({ i: data.i, j: data.j, data, img: this.renderTile(data) });
            this.dirty = true;
          } catch { /* tuile illisible : ignorée */ }
          status.textContent = `Chargement de la carte… ${Math.round((++done / names.length) * 100)} %`;
        }));
        status.hidden = true;
      } catch {
        status.textContent = 'Carte indisponible';
      }
    })();
    return this.loading;
  }

  private drawTile(g: CanvasRenderingContext2D, t: TileData, ox: number, oz: number, s: number, detail: boolean) {
    const path = (pts: number[], close: boolean) => {
      g.beginPath();
      for (let k = 0; k < pts.length; k += 2) (k ? g.lineTo : g.moveTo).call(g, (pts[k] - ox) * s, (pts[k + 1] - oz) * s);
      if (close) g.closePath();
    };
    g.fillStyle = '#2f6a8f';
    for (const w of t.water) { path(w, true); g.fill(); }
    g.fillStyle = '#2a3036';
    for (const w of t.islands ?? []) { path(w, true); g.fill(); }
    g.fillStyle = '#4a525b';
    for (const b of t.buildings) { path(b.pts, true); g.fill(); }
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const roads = [...t.roads].sort((a, b) => b.c - a.c);
    for (const r of roads) {
      if (!detail && r.c >= 6) continue;
      g.strokeStyle = r.c <= 2 ? '#f2d27a' : r.c === 7 ? '#8f877b' : '#c9cdd1';
      g.lineWidth = Math.max(r.c <= 2 ? 2 : 1, r.w * s);
      path(r.pts, false);
      g.stroke();
    }
  }

  private renderTile(t: TileData): HTMLCanvasElement {
    const px = Math.ceil(TILE_SIZE * BASE_PX_PER_M);
    const c = document.createElement('canvas');
    c.width = c.height = px;
    const g = c.getContext('2d')!;
    g.fillStyle = '#2a3036';
    g.fillRect(0, 0, px, px);
    this.drawTile(g, t, t.i * TILE_SIZE, t.j * TILE_SIZE, BASE_PX_PER_M, false);
    return c;
  }

  /** À appeler à chaque image : ne redessine que si la vue a changé. */
  draw() {
    if (!this.open || !this.dirty) return;
    this.dirty = false;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    const g = this.ctx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = this.zoom >= DETAIL_ZOOM ? '#2a3036' : '#1b1f24';
    g.fillRect(0, 0, w, h);
    const z = this.zoom;
    const sx = (x: number) => (x - this.cx) * z + w / 2, sy = (v: number) => (v - this.cz) * z + h / 2;
    const detail = z >= DETAIL_ZOOM;
    g.imageSmoothingEnabled = true;
    for (const t of this.tiles) {
      const x0 = sx(t.i * TILE_SIZE), y0 = sy(t.j * TILE_SIZE), size = TILE_SIZE * z;
      if (x0 > w || y0 > h || x0 + size < 0 || y0 + size < 0) continue;
      if (detail) {
        // Pas de découpe par tuile : les voies qui débordent se raccordent sans couture.
        g.save();
        g.translate(x0, y0);
        this.drawTile(g, t.data, t.i * TILE_SIZE, t.j * TILE_SIZE, z, true);
        g.restore();
      } else {
        g.drawImage(t.img, x0, y0, size + 0.5, size + 0.5);
      }
    }
    // Noms de quartiers.
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `600 ${z > 0.6 ? 15 : 12}px system-ui, sans-serif`;
    g.lineWidth = 3;
    g.strokeStyle = 'rgba(0,0,0,0.75)';
    g.fillStyle = '#f4f1ea';
    if (z > 0.12) for (const [name, x, v] of LABELS) {
      const px = sx(x), py = sy(v);
      if (px < -100 || py < -20 || px > w + 100 || py > h + 20) continue;
      g.strokeText(name.toUpperCase(), px, py);
      g.fillText(name.toUpperCase(), px, py);
    }
    // Itinéraire et repère (violet, comme les GPS de jeux en monde ouvert).
    if (this.route) {
      g.lineCap = 'round'; g.lineJoin = 'round';
      g.strokeStyle = 'rgba(0,0,0,0.5)'; g.lineWidth = 8;
      g.beginPath();
      for (let k = 0; k < this.route.length; k += 2) (k ? g.lineTo : g.moveTo).call(g, sx(this.route[k]), sy(this.route[k + 1]));
      g.stroke();
      g.strokeStyle = '#c45cff'; g.lineWidth = 5;
      g.stroke();
    }
    for (const m of this.markers) if (m.kind !== 'hint') drawMarker(g, m, sx(m.x), sy(m.z), 11);
    if (this.waypoint) drawPin(g, sx(this.waypoint.x), sy(this.waypoint.z));
    // Joueur : flèche orientée selon le cap (nord en haut, +z vers le bas de l'écran).
    const px = sx(this.player.x), py = sy(this.player.z);
    g.save();
    g.translate(px, py);
    g.fillStyle = 'rgba(255, 210, 90, 0.25)';
    g.beginPath(); g.arc(0, 0, 18, 0, Math.PI * 2); g.fill();
    g.rotate(Math.PI - this.player.heading);
    g.fillStyle = '#ffd25a';
    g.strokeStyle = '#000';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(0, -12); g.lineTo(9, 10); g.lineTo(0, 5); g.lineTo(-9, 10); g.closePath();
    g.stroke(); g.fill();
    g.restore();
    // Échelle.
    const meters = [50, 100, 250, 500, 1000, 2000, 5000].find((m) => m * z > 80) ?? 5000;
    const len = meters * z;
    g.fillStyle = 'rgba(0,0,0,0.55)';
    g.fillRect(16, h - 44, len + 16, 28);
    g.fillStyle = '#fff';
    g.fillRect(24, h - 24, len, 3);
    g.font = '12px system-ui, sans-serif';
    g.textAlign = 'left';
    g.fillText(meters >= 1000 ? `${meters / 1000} km` : `${meters} m`, 24, h - 34);
  }
}

/** Distance d'un point à une polyligne [x0, z0, x1, z1, ...] (premiers 40 segments). */
function distToPolyline(p: number[], x: number, z: number): number {
  let best = Infinity;
  for (let k = 2; k < Math.min(p.length, 82); k += 2) {
    const ax = p[k - 2], az = p[k - 1], dx = p[k] - ax, dz = p[k + 1] - az;
    const l2 = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2));
    best = Math.min(best, Math.hypot(x - ax - dx * t, z - az - dz * t));
  }
  return best;
}

/** Repère de mission : cercle jaune numéroté (chapitre), étoile (secret découvert), « ? » (secret proche). */
export function drawMarker(g: CanvasRenderingContext2D, m: MapMarker, x: number, y: number, r: number) {
  g.save();
  g.translate(x, y);
  g.lineWidth = 2;
  g.strokeStyle = 'rgba(0,0,0,0.8)';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  if (m.kind === 'secret') {
    g.fillStyle = '#7fd8ff';
    g.beginPath();
    for (let k = 0; k < 10; k++) {
      const a = (k * Math.PI) / 5 - Math.PI / 2, rr = k % 2 ? r * 0.45 : r;
      (k ? g.lineTo : g.moveTo).call(g, Math.cos(a) * rr, Math.sin(a) * rr);
    }
    g.closePath(); g.stroke(); g.fill();
  } else {
    g.fillStyle = m.kind === 'story' ? '#ffc94a' : 'rgba(127, 216, 255, 0.9)';
    g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.stroke(); g.fill();
    g.fillStyle = '#1a1408';
    g.font = `800 ${Math.round(r * (m.kind === 'hint' ? 1.3 : 0.95))}px system-ui, sans-serif`;
    g.fillText(m.kind === 'hint' ? '?' : (m.label ?? ''), 0, 0.5);
  }
  g.restore();
}

/** Épingle de destination. */
export function drawPin(g: CanvasRenderingContext2D, x: number, y: number, r = 9) {
  g.save();
  g.translate(x, y);
  g.fillStyle = '#c45cff';
  g.strokeStyle = '#fff';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(0, 0);
  g.bezierCurveTo(-r * 0.2, -r * 0.8, -r, -r * 1.2, -r, -r * 1.9);
  g.arc(0, -r * 1.9, r, Math.PI, 0);
  g.bezierCurveTo(r, -r * 1.2, r * 0.2, -r * 0.8, 0, 0);
  g.fill(); g.stroke();
  g.fillStyle = '#fff';
  g.beginPath(); g.arc(0, -r * 1.9, r * 0.38, 0, Math.PI * 2); g.fill();
  g.restore();
}
