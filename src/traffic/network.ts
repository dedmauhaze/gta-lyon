import { ROAD_CLASS } from '../data/types.ts';

/** Données de circulation d'une tuile proche (voir BuiltTile.traffic). */
export interface TileTraffic {
  roads: { pts: Float32Array; ys: Float32Array; w: number; c: number; o: number; b: number }[];
  zebras: Float32Array;
}

/** Demi-arête orientée a → b du réseau. */
export interface Half {
  id: number;
  a: number;
  b: number;
  /** Demi-arête inverse (b → a). */
  twin: number;
  len: number;
  ux: number;
  uz: number;
  ya: number;
  yb: number;
  w: number;
  c: number;
  /** Circulation autorisée dans ce sens. */
  car: boolean;
  /**
   * Bande de roulement de ce sens, en décalage latéral le long de (−uz, ux), qui pointe vers la droite du
   * sens de marche dans le repère Three.js (x est, z sud) : on roule à droite.
   */
  bandLo: number;
  bandHi: number;
  /** Cheminement piéton le long de cette voie (trottoirs ou rue piétonne). */
  ped: boolean;
}

/** Passage piéton : centre, axe de la chaussée (u), demi-largeur ; état partagé piétons ↔ voitures. */
export interface Zebra {
  key: string;
  x: number;
  z: number;
  ux: number;
  uz: number;
  half: number;
  /** Piétons engagés sur la chaussée. */
  crossing: number;
  /** Piétons au bord du trottoir qui veulent traverser. */
  waiting: number;
}

/** Vitesse de référence par classe de voie (m/s) : 30 km/h en ville, 50 sur les grands axes. */
export const SPEED_LIMIT = [22, 19, 13.9, 13.9, 8.3, 8.3, 4.2, 0];
const CELL = 25;

/** Décalage latéral d'un piéton le long d'une voie (f ∈ [0, 1] propre à chaque piéton). */
export function walkOffset(h: Half, f: number): number {
  return h.c === ROAD_CLASS.pedestrian ? (h.w / 2) * (0.15 + 0.55 * f) : h.w / 2 + 0.95 + 1.0 * f;
}

const hasSidewalk = (c: number) => c >= ROAD_CLASS.primary && c <= ROAD_CLASS.residential;

/**
 * Graphe de circulation reconstruit à partir des tuiles proches : nœuds fusionnés aux raccords de tuiles,
 * demi-arêtes orientées (voies), secteurs angulaires autour de chaque nœud (coins de trottoir), passages piétons.
 */
export class TrafficNetwork {
  xs: number[] = [];
  zs: number[] = [];
  halves: Half[] = [];
  /** Demi-arêtes sortantes de chaque nœud, triées par angle croissant (atan2(uz, ux)). */
  out: number[][] = [];
  zebras: Zebra[] = [];
  /** Passage piéton à l'entrée de la voie (clé : id de la demi-arête sortante du carrefour). */
  zebraAt = new Map<number, Zebra>();
  private ids = new Map<string, number>();
  private grid = new Map<string, number[]>();
  private zgrid = new Map<string, Zebra[]>();

  constructor(tiles: TileTraffic[], previous?: TrafficNetwork) {
    const seen = new Set<string>();
    for (const t of tiles) {
      for (const r of t.roads) {
        let prev = -1, prevY = 0;
        for (let k = 0; k < r.pts.length / 2; k++) {
          const id = this.node(r.pts[k * 2], r.pts[k * 2 + 1]);
          const y = r.ys[k];
          if (prev >= 0 && prev !== id) {
            const key = prev < id ? `${prev}:${id}` : `${id}:${prev}`;
            if (!seen.has(key)) { seen.add(key); this.edge(prev, id, prevY, y, r); }
          }
          prev = id; prevY = y;
        }
      }
    }
    for (const o of this.out) o.sort((p, q) => Math.atan2(this.halves[p].uz, this.halves[p].ux) - Math.atan2(this.halves[q].uz, this.halves[q].ux));
    for (const h of this.halves) {
      const cx = Math.floor((this.xs[h.a] + this.xs[h.b]) / 2 / CELL), cz = Math.floor((this.zs[h.a] + this.zs[h.b]) / 2 / CELL);
      const k = `${cx},${cz}`;
      (this.grid.get(k) ?? this.grid.set(k, []).get(k)!).push(h.id);
    }
    // Passages piétons (dédoublonnés entre tuiles ; l'état est conservé d'un graphe à l'autre).
    const old = new Map(previous?.zebras.map((z) => [z.key, z]) ?? []);
    const zk = new Set<string>();
    for (const t of tiles) {
      for (let k = 0; k < t.zebras.length; k += 5) {
        const key = `${Math.round(t.zebras[k])},${Math.round(t.zebras[k + 1])}`;
        if (zk.has(key)) continue;
        zk.add(key);
        const z: Zebra = old.get(key) ?? { key, x: t.zebras[k], z: t.zebras[k + 1], ux: t.zebras[k + 2], uz: t.zebras[k + 3], half: t.zebras[k + 4], crossing: 0, waiting: 0 };
        this.zebras.push(z);
        const gk = `${Math.floor(z.x / CELL)},${Math.floor(z.z / CELL)}`;
        (this.zgrid.get(gk) ?? this.zgrid.set(gk, []).get(gk)!).push(z);
        this.attachZebra(z);
      }
    }
  }

  private node(x: number, z: number): number {
    const kx = Math.round(x), kz = Math.round(z);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const id = this.ids.get(`${kx + dx},${kz + dz}`);
      if (id !== undefined && Math.hypot(this.xs[id] - x, this.zs[id] - z) < 1.2) return id;
    }
    const id = this.xs.length;
    this.xs.push(x); this.zs.push(z); this.out.push([]);
    this.ids.set(`${kx},${kz}`, id);
    return id;
  }

  /** Nœud existant à moins de 1,2 m, ou -1. */
  findNode(x: number, z: number): number {
    const kx = Math.round(x), kz = Math.round(z);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const id = this.ids.get(`${kx + dx},${kz + dz}`);
      if (id !== undefined && Math.hypot(this.xs[id] - x, this.zs[id] - z) < 1.2) return id;
    }
    return -1;
  }

  private edge(a: number, b: number, ya: number, yb: number, r: TileTraffic['roads'][number]) {
    const dx = this.xs[b] - this.xs[a], dz = this.zs[b] - this.zs[a];
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    const ux = dx / len, uz = dz / len;
    // Bandes de roulement : stationnement côté −(−uz, ux) de la polyligne, et des deux côtés si la rue est large
    // (mêmes règles que les voitures garées de buildProps).
    const park = r.c >= ROAD_CLASS.secondary && r.c <= ROAD_CLASS.service && (r.w >= 5.5 || !!r.o);
    const lo = -r.w / 2 + (park ? 2.0 : 0), hi = r.w / 2 - (park && r.w >= 8 ? 2.0 : 0);
    const drivable = r.c <= ROAD_CLASS.service;
    const ped = hasSidewalk(r.c) || r.c === ROAD_CLASS.pedestrian;
    const id = this.halves.length;
    const fwd: Half = {
      id, a, b, twin: id + 1, len, ux, uz, ya, yb, w: r.w, c: r.c, car: drivable, ped,
      bandLo: r.o ? lo : Math.max(0, lo), bandHi: hi,
    };
    const back: Half = {
      id: id + 1, a: b, b: a, twin: id, len, ux: -ux, uz: -uz, ya: yb, yb: ya, w: r.w, c: r.c, car: drivable && !r.o, ped,
      bandLo: r.o ? -hi : Math.max(0, -hi), bandHi: -lo,
    };
    if (fwd.bandLo >= fwd.bandHi) fwd.bandLo = fwd.bandHi - 1;
    this.halves.push(fwd, back);
    this.out[a].push(fwd.id);
    this.out[b].push(back.id);
  }

  /** Passage piéton → demi-arête sortante du carrefour voisin dont il barre l'entrée. */
  private attachZebra(z: Zebra) {
    let best = -1, bd = Infinity;
    const cx = Math.floor(z.x / CELL), cz = Math.floor(z.z / CELL);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      for (const hid of this.grid.get(`${cx + dx},${cz + dz}`) ?? []) {
        const h = this.halves[hid];
        if (this.out[h.a].length < 3) continue;
        const vx = z.x - this.xs[h.a], vz = z.z - this.zs[h.a];
        const d = Math.hypot(vx, vz);
        if (d < 1.5 || d > 16) continue;
        if ((vx * h.ux + vz * h.uz) / d < 0.9) continue;
        if (Math.abs(z.ux * h.ux + z.uz * h.uz) < 0.8) continue;
        if (d < bd) { bd = d; best = hid; }
      }
    }
    if (best >= 0) this.zebraAt.set(best, z);
  }

  /** Demi-arêtes dont le milieu est dans un rayon (approximatif, par cellules). */
  near(x: number, z: number, r: number, fn: (h: Half) => void) {
    const c0x = Math.floor((x - r) / CELL), c1x = Math.floor((x + r) / CELL);
    const c0z = Math.floor((z - r) / CELL), c1z = Math.floor((z + r) / CELL);
    for (let cx = c0x; cx <= c1x; cx++) for (let cz = c0z; cz <= c1z; cz++) {
      for (const id of this.grid.get(`${cx},${cz}`) ?? []) fn(this.halves[id]);
    }
  }

  nearZebras(x: number, z: number, r: number, fn: (z: Zebra) => void) {
    const c0x = Math.floor((x - r) / CELL), c1x = Math.floor((x + r) / CELL);
    const c0z = Math.floor((z - r) / CELL), c1z = Math.floor((z + r) / CELL);
    for (let cx = c0x; cx <= c1x; cx++) for (let cz = c0z; cz <= c1z; cz++) {
      for (const zb of this.zgrid.get(`${cx},${cz}`) ?? []) fn(zb);
    }
  }

  /** Projection d'un point sur l'axe d'une demi-arête : abscisse (bornée) et décalage latéral le long de (−uz, ux). */
  project(h: Half, x: number, z: number): { t: number; lat: number } {
    const vx = x - this.xs[h.a], vz = z - this.zs[h.a];
    return { t: Math.max(0, Math.min(h.len, vx * h.ux + vz * h.uz)), lat: -vx * h.uz + vz * h.ux };
  }

  // ---------------------------------------------------------------------------------------------------------
  // Trottoirs : secteurs angulaires autour d'un nœud (entre deux voies consécutives) et leurs coins.

  /** Secteur occupé au nœud h.b par un piéton qui arrive par h, côté s (+1 : le long de (−uz, ux)). */
  sectorIn(h: Half, s: number): number {
    const o = this.out[h.b], i = o.indexOf(h.twin);
    return s > 0 ? (i - 1 + o.length) % o.length : i;
  }

  /** Secteur au nœud h.a d'un piéton qui part par h, côté s. */
  sectorOut(h: Half, s: number): number {
    const o = this.out[h.a], i = o.indexOf(h.id);
    return s > 0 ? i : (i - 1 + o.length) % o.length;
  }

  /** Coin de trottoir du secteur k du nœud n (piéton de paramètre f). */
  corner(n: number, k: number, f: number): [number, number] {
    const o = this.out[n];
    const bx = this.xs[n], bz = this.zs[n];
    const hi = this.halves[o[k]], hj = this.halves[o[(k + 1) % o.length]];
    const oi = walkOffset(hi, f), oj = walkOffset(hj, f);
    // Normales vers l'intérieur du secteur : +90° pour la voie de départ, −90° pour la suivante.
    const nix = -hi.uz, niz = hi.ux, njx = hj.uz, njz = -hj.ux;
    if (o.length === 1) return [bx + nix * oi, bz + niz * oi];
    const rx = njx * oj - nix * oi, rz = njz * oj - niz * oi;
    const det = -hi.ux * hj.uz + hj.ux * hi.uz;
    if (Math.abs(det) < 0.26) return [bx + (nix * oi + njx * oj) / 2, bz + (niz * oi + njz * oj) / 2];
    const t = Math.min(14, Math.max(0, (-rx * hj.uz + hj.ux * rz) / det));
    return [bx + nix * oi + hi.ux * t, bz + niz * oi + hi.uz * t];
  }
}
