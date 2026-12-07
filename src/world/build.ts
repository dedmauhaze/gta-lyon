import { ShapeUtils, Vector2 } from 'three';
import { signedArea } from '../data/clip.ts';
import { hash01 } from '../data/process.ts';
import { sampleHeight, type HeightGrid } from '../data/terrain.ts';
import { BARRIER, GREEN, isDrivable, ROAD_CLASS, type BarrierData, type BuildingData, type GreenArea, type RoadData, type TileData } from '../data/types.ts';
import type { GeomArrays } from './buildTypes.ts';
import { lonLatToLocal } from '../geo.ts';

/** Accumulateur de géométrie non indexée par faces (normales plates) ou indexée. */
class Geom {
  pos: number[] = [];
  nrm: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  info: number[] = [];
  idx: number[] = [];
  get count() { return this.pos.length / 3; }
  vert(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, c: number[], info: number[]) {
    this.pos.push(x, y, z);
    this.nrm.push(nx, ny, nz);
    this.uv.push(u, v);
    this.col.push(c[0], c[1], c[2]);
    this.info.push(info[0], info[1], info[2], info[3]);
    return this.count - 1;
  }
  tri(a: number, b: number, c: number) { this.idx.push(a, b, c); }
  quad(a: number, b: number, c: number, d: number) { this.idx.push(a, b, c, a, c, d); }
  toArrays(): GeomArrays | null {
    if (!this.idx.length) return null;
    return {
      position: new Float32Array(this.pos),
      normal: new Float32Array(this.nrm),
      uv: new Float32Array(this.uv),
      color: new Float32Array(this.col),
      info: new Float32Array(this.info),
      index: new Uint32Array(this.idx),
    };
  }
}

export function pointInPolygon(x: number, z: number, ring: number[]): boolean {
  let inside = false;
  const n = ring.length / 2;
  for (let a = 0, b = n - 1; a < n; b = a++) {
    const xa = ring[a * 2], za = ring[a * 2 + 1], xb = ring[b * 2], zb = ring[b * 2 + 1];
    if ((za > z) !== (zb > z) && x < ((xb - xa) * (z - za)) / (zb - za) + xa) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------------------
// Eau : niveau par polygone, puis abaissement du relief sous la surface.
// ---------------------------------------------------------------------------

export interface WaterBody { ring: number[]; level: number; holes: number[][] }

/** Point dans le plan d'eau, hors de ses îles. */
export function inBody(x: number, z: number, w: { ring: number[]; holes: number[][] }): boolean {
  return pointInPolygon(x, z, w.ring) && !w.holes.some((h) => pointInPolygon(x, z, h));
}

export function computeWater(data: TileData, g: HeightGrid): WaterBody[] {
  const isles = data.islands ?? [];
  return data.water.map((ring) => {
    const holes = isles.filter((h) => pointInPolygon(h[0], h[1], ring));
    const samples: number[] = [];
    for (let r = 0; r < g.n; r++) for (let c = 0; c < g.n; c++) {
      const x = g.minX + c * g.step, z = g.minZ + r * g.step;
      if (inBody(x, z, { ring, holes })) samples.push(g.h[r * g.n + c]);
    }
    if (!samples.length) for (let k = 0; k < ring.length; k += 2) samples.push(sampleHeight(g, ring[k], ring[k + 1]));
    samples.sort((a, b) => a - b);
    // Le MNT représente la surface de l'eau : on prend un bas quantile pour ignorer les berges.
    return { ring, holes, level: samples[Math.floor(samples.length * 0.1)] };
  });
}

export function carveWater(g: HeightGrid, water: WaterBody[]) {
  for (const w of water) {
    for (let r = 0; r < g.n; r++) for (let c = 0; c < g.n; c++) {
      const x = g.minX + c * g.step, z = g.minZ + r * g.step;
      if (inBody(x, z, w)) g.h[r * g.n + c] = Math.min(g.h[r * g.n + c], w.level - 2);
    }
  }
}

export function buildWater(water: WaterBody[]): GeomArrays | null {
  const geo = new Geom();
  for (const w of water) {
    const contour: Vector2[] = [];
    for (let k = 0; k < w.ring.length; k += 2) contour.push(new Vector2(w.ring[k], w.ring[k + 1]));
    const holes = w.holes.map((h) => { const v: Vector2[] = []; for (let k = 0; k < h.length; k += 2) v.push(new Vector2(h[k], h[k + 1])); return v; });
    const tris = ShapeUtils.triangulateShape(contour, holes);
    const base = geo.count;
    const y = w.level + 0.15;
    for (const p of [...contour, ...holes.flat()]) geo.vert(p.x, y, p.y, 0, 1, 0, p.x, p.y, [1, 1, 1], [0, 0, 0, 0]);
    for (const [a, b, c] of tris) upTri(geo, base + a, base + b, base + c);
  }
  return geo.toArrays();
}

/**
 * Relief d'affichage au bord de l'eau : les sommets dans le fleuve reprennent la hauteur de la berge voisine
 * (le sol reste plat jusqu'au quai, sans rampe étirée) ; le shader découpe ensuite le sol au contour exact
 * du fleuve grâce au masque (waterMask), et des murs de quai verticaux descendent jusqu'à l'eau.
 */
export function fillWet(g: HeightGrid, water: WaterBody[]): HeightGrid {
  const n = g.n, wet = new Uint8Array(n * n);
  for (const w of water) {
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      if (wet[r * n + c]) continue;
      if (inBody(g.minX + c * g.step, g.minZ + r * g.step, w)) wet[r * n + c] = 1;
    }
  }
  const h = g.h.slice();
  for (let pass = 0; pass < 4; pass++) {
    const next = wet.slice();
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const k = r * n + c;
      if (!wet[k]) continue;
      let best = -Infinity;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || rr >= n || cc < 0 || cc >= n || wet[rr * n + cc]) continue;
        best = Math.max(best, h[rr * n + cc]);
      }
      if (best > -Infinity) { h[k] = best; next[k] = 0; }
    }
    wet.set(next);
  }
  return { ...g, h };
}

/**
 * Berges en plateau : le MNT (une maille ≈ 8 m) fait descendre le sol en pente douce jusqu'à l'eau là où Lyon a des
 * quais maçonnés. Les sommets secs à moins de K mailles du fleuve sont relevés au niveau du sol situé juste derrière,
 * pour que le mur de quai tombe à la verticale. Une voie basse (bas-port, cale) garde son relief.
 */
export function raiseBanks(g: HeightGrid, water: WaterBody[], roads: RoadData[], K = 2): HeightGrid {
  const n = g.n, INF = 1e9, dist = new Int32Array(n * n).fill(INF);
  let front: number[] = [];
  for (const w of water) for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const k = r * n + c;
    if (dist[k] && inBody(g.minX + c * g.step, g.minZ + r * g.step, w)) { dist[k] = 0; front.push(k); }
  }
  if (!front.length) return g;
  for (let d = 1; d <= K + 2 && front.length; d++) {
    const next: number[] = [];
    for (const k of front) {
      const r = (k / n) | 0, c = k % n;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
        const q = rr * n + cc;
        if (dist[q] === INF) { dist[q] = d; next.push(q); }
      }
    }
    front = next;
  }
  const low = roads.filter((rd) => !rd.b);
  const h = g.h.slice();
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const k = r * n + c, d = dist[k];
    if (d < 1 || d > K) continue;
    let ref = -Infinity;
    for (let dr = -K - 1; dr <= K + 1; dr++) for (let dc = -K - 1; dc <= K + 1; dc++) {
      const rr = r + dr, cc = c + dc;
      if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
      const q = rr * n + cc;
      if (dist[q] > K && dist[q] <= K + 2) ref = Math.max(ref, g.h[q]);
    }
    if (ref <= h[k] || ref - h[k] > 9) continue;
    const x = g.minX + c * g.step, z = g.minZ + r * g.step;
    // Sous une voie et son trottoir, le sol reste au niveau creusé : relevé, il recouvrirait la chaussée
    // (quai pavé à la place de la route, voiture « sous le sol »).
    if (low.some((rd) => distToPolyline(x, z, rd.pts) < rd.w / 2 + (ref - h[k] > 1.5 ? 1.5 : 0) + SIDEWALK + 0.5)) continue;
    h[k] = ref;
  }
  return { ...g, h };
}

/** Masque du fleuve (M×M, 255 = eau) par balayage de lignes, aligné sur les UV du relief. */
export function waterMask(water: { ring: number[]; holes?: number[][] }[], minX: number, minZ: number, size: number, M: number,
  value = 255, out = new Uint8Array(M * M)): Uint8Array {
  const px = size / M;
  for (let row = 0; row < M; row++) {
    const z = minZ + (row + 0.5) * px;
    for (const w of water) {
      const xs: number[] = [];
      for (const r of [w.ring, ...(w.holes ?? [])]) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
        const zi = r[i + 1], zj = r[j + 1];
        if ((zi > z) !== (zj > z)) xs.push(r[i] + ((r[j] - r[i]) * (z - zi)) / (zj - zi));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil((xs[k] - minX) / px - 0.5)), c1 = Math.min(M - 1, Math.floor((xs[k + 1] - minX) / px - 0.5));
        for (let c = c0; c <= c1; c++) out[row * M + c] = Math.max(out[row * M + c], value);
      }
    }
  }
  return out;
}

/**
 * Masque des espaces verts OSM (M×M, aligné sur les UV du relief) : 255 pelouses, bois et fourrés (herbe forcée),
 * 150 parcs et jardins (herbe sauf allées claires, décidé par le shader d'après l'orthophoto).
 */
export function greenMask(green: GreenArea[], minX: number, minZ: number, size: number, M: number): Uint8Array | null {
  if (!green.length) return null;
  const out = new Uint8Array(M * M);
  waterMask(green.filter((a) => a.k === GREEN.park).map((a) => ({ ring: a.pts })), minX, minZ, size, M, 150, out);
  waterMask(green.filter((a) => a.k !== GREEN.park && a.k !== GREEN.plaza).map((a) => ({ ring: a.pts })), minX, minZ, size, M, 255, out);
  // Canal 2 : places piétonnes, sol minéral (255 dans un parc : sable stabilisé ; 128 en ville : dallage).
  const rg = new Uint8Array(M * M * 2);
  const plazas = green.filter((a) => a.k === GREEN.plaza);
  const pm = plazas.length ? waterMask(plazas.map((a) => ({ ring: a.pts })), minX, minZ, size, M, 1) : null;
  for (let k = 0; k < M * M; k++) {
    rg[k * 2] = out[k];
    if (pm?.[k] && out[k] < 255) rg[k * 2 + 1] = out[k] === 150 ? 255 : 128;
  }
  return rg;
}

/** Ajoute un triangle en garantissant une normale vers le haut. */
function upTri(geo: Geom, a: number, b: number, c: number, up = true) {
  const P = geo.pos;
  const ax = P[a * 3], az = P[a * 3 + 2];
  const cross = (P[b * 3] - ax) * (P[c * 3 + 2] - az) - (P[b * 3 + 2] - az) * (P[c * 3] - ax);
  // y = (b-a) × (c-a) composante y = dz_b·dx_c − dx_b·dz_c = −cross
  if ((-cross >= 0) === up) geo.tri(a, b, c); else geo.tri(a, c, b);
}

// ---------------------------------------------------------------------------
// Relief
// ---------------------------------------------------------------------------

export function buildTerrain(g: HeightGrid): GeomArrays {
  const n = g.n;
  const position = new Float32Array(n * n * 3);
  const normal = new Float32Array(n * n * 3);
  const uv = new Float32Array(n * n * 2);
  const H = (c: number, r: number) => g.h[Math.min(n - 1, Math.max(0, r)) * n + Math.min(n - 1, Math.max(0, c))];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const k = r * n + c;
    position[k * 3] = g.minX + c * g.step;
    position[k * 3 + 1] = g.h[k];
    position[k * 3 + 2] = g.minZ + r * g.step;
    const dx = (H(c + 1, r) - H(c - 1, r)) / (2 * g.step);
    const dz = (H(c, r + 1) - H(c, r - 1)) / (2 * g.step);
    const len = Math.hypot(dx, 1, dz);
    normal[k * 3] = -dx / len; normal[k * 3 + 1] = 1 / len; normal[k * 3 + 2] = -dz / len;
    uv[k * 2] = c / (n - 1);
    uv[k * 2 + 1] = r / (n - 1);
  }
  const index = new Uint32Array((n - 1) * (n - 1) * 6);
  let p = 0;
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
    const a = r * n + c, b = a + 1, d = a + n, e = d + 1;
    index[p++] = a; index[p++] = d; index[p++] = b;
    index[p++] = b; index[p++] = d; index[p++] = e;
  }
  return { position, normal, uv, index };
}

// ---------------------------------------------------------------------------
// Bâtiments
// ---------------------------------------------------------------------------

const WALL_PALETTE: Record<number, number[][]> = {
  // Immeubles : pierre claire, ocres et roses lyonnais.
  0: [[0.90, 0.83, 0.70], [0.90, 0.72, 0.48], [0.86, 0.58, 0.42], [0.93, 0.80, 0.62], [0.80, 0.62, 0.52], [0.92, 0.76, 0.50],
    [0.76, 0.50, 0.40], [0.90, 0.88, 0.82], [0.84, 0.70, 0.56], [0.88, 0.66, 0.54], [0.80, 0.76, 0.66]],
  1: [[0.92, 0.84, 0.68], [0.88, 0.68, 0.50], [0.95, 0.90, 0.82], [0.84, 0.62, 0.48], [0.90, 0.76, 0.54]],
  2: [[0.80, 0.76, 0.68], [0.74, 0.70, 0.64]],
  3: [[0.70, 0.72, 0.74], [0.82, 0.82, 0.80], [0.55, 0.58, 0.62], [0.90, 0.90, 0.88]],
  4: [[0.62, 0.60, 0.58], [0.70, 0.66, 0.60], [0.55, 0.56, 0.58]],
  // Serres : verre sur ossature métallique (le shader dessine les vitres).
  5: [[0.86, 0.9, 0.88]],
};
const ROOF_SLATE = [0.32, 0.34, 0.38];
const ROOF_TILE = [0.62, 0.32, 0.22];
const ROOF_FLAT = [0.42, 0.42, 0.42];

function insetRing(ring: number[], d: number): number[] | null {
  const n = ring.length / 2;
  const out: number[] = [];
  for (let k = 0; k < n; k++) {
    const p = (k - 1 + n) % n, q = (k + 1) % n;
    const x = ring[k * 2], z = ring[k * 2 + 1];
    let ax = x - ring[p * 2], az = z - ring[p * 2 + 1];
    let bx = ring[q * 2] - x, bz = ring[q * 2 + 1] - z;
    const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
    if (la < 1e-3 || lb < 1e-3) return null;
    ax /= la; az /= la; bx /= lb; bz /= lb;
    // normales intérieures (inverse de l'extérieure (-dz, dx))
    const n1x = az, n1z = -ax, n2x = bz, n2z = -bx;
    const dot = n1x * n2x + n1z * n2z;
    if (1 + dot < 0.35) return null;
    const s = d / (1 + dot);
    out.push(x + (n1x + n2x) * s, z + (n1z + n2z) * s);
  }
  // Validation : mêmes orientations d'arêtes et aire cohérente.
  for (let k = 0; k < n; k++) {
    const q = (k + 1) % n;
    const ox = ring[q * 2] - ring[k * 2], oz = ring[q * 2 + 1] - ring[k * 2 + 1];
    const ix = out[q * 2] - out[k * 2], iz = out[q * 2 + 1] - out[k * 2 + 1];
    if (ox * ix + oz * iz <= 0) return null;
  }
  const a0 = signedArea(ring), a1 = signedArea(out);
  if (a1 <= 0 || a1 < a0 * 0.15) return null;
  for (let k = 0; k < out.length; k += 2) if (!pointInPolygon(out[k], out[k + 1], ring)) return null;
  return out;
}

function triangulateRoof(geo: Geom, ring: number[], y: number, color: number[], info: number[]) {
  const contour: Vector2[] = [];
  for (let k = 0; k < ring.length; k += 2) contour.push(new Vector2(ring[k], ring[k + 1]));
  const tris = ShapeUtils.triangulateShape(contour, []);
  const base = geo.count;
  for (const p of contour) geo.vert(p.x, y, p.y, 0, 1, 0, p.x, p.y, color, info);
  for (const [a, b, c] of tris) upTri(geo, base + a, base + b, base + c);
}

function addFace(geo: Geom, pts: number[][], color: number[], info: number[], uvs?: number[][]) {
  // pts : 3 ou 4 sommets [x, y, z], ordre antihoraire vu de l'extérieur
  const [a, b, c] = pts;
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const l = Math.hypot(nx, ny, nz) || 1;
  nx /= l; ny /= l; nz /= l;
  const ids = pts.map((p, i) => geo.vert(p[0], p[1], p[2], nx, ny, nz, uvs ? uvs[i][0] : p[0] + p[2], uvs ? uvs[i][1] : p[1], color, info));
  if (ids.length === 4) geo.quad(ids[0], ids[1], ids[2], ids[3]); else geo.tri(ids[0], ids[1], ids[2]);
}

// ---------------------------------------------------------------------------
// Modénature des immeubles anciens (LOD proche) : corniche, bandeau, balcons filants en saillie.
// Les paramètres reprennent ceux du shader (createBuildingMaterial) pour rester alignés sur ses fenêtres.
// ---------------------------------------------------------------------------

const F_ORN = 3, F_RAIL = 4;
/** fract() en float32, comme sur le GPU (la graine passe par un attribut Float32). */
const fract32 = (r: number, k: number) => { const v = Math.fround(Math.fround(r) * Math.fround(k)); return v - Math.floor(v); };
/** Le balcon filant aux 2e et 5e étages : même condition que dans le shader. */
export function hasBalconies(seed: number, style: number) {
  return (style === 0 || style === 1) && fract32(seed, 3.3) >= 0.4 && fract32(seed, 13.7) >= 0.25;
}
const STYLE_FLOOR_H = [3.25, 2.9];

/** Anneau décalé vers l'extérieur de `d` mètres (sommets en onglet, longueur bornée). */
function offsetRing(ring: number[], d: number): number[] {
  const n = ring.length / 2, out: number[] = [];
  for (let k = 0; k < n; k++) {
    const p = (k + n - 1) % n, q = (k + 1) % n;
    let ax = ring[k * 2] - ring[p * 2], az = ring[k * 2 + 1] - ring[p * 2 + 1];
    let bx = ring[q * 2] - ring[k * 2], bz = ring[q * 2 + 1] - ring[k * 2 + 1];
    const la = Math.hypot(ax, az) || 1, lb = Math.hypot(bx, bz) || 1;
    ax /= la; az /= la; bx /= lb; bz /= lb;
    let mx = -az - bz, mz = ax + bx;
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-3) { mx = -bz; mz = bx; } else { mx /= ml; mz /= ml; }
    const s = d / Math.max(mx * -bz + mz * bx, 0.4);
    out.push(ring[k * 2] + mx * s, ring[k * 2 + 1] + mz * s);
  }
  return out;
}

/** Bande en saillie tout autour du bâtiment (corniche, bandeau) : faces avant, dessous et dessus. */
function addBand(geo: Geom, ring: number[], y0: number, y1: number, depth: number, color: number[], info: number[], withTop = true) {
  const out = offsetRing(ring, depth), n = ring.length / 2;
  let u = 0;
  for (let k = 0; k < n; k++) {
    const q = (k + 1) % n;
    const len = Math.hypot(ring[q * 2] - ring[k * 2], ring[q * 2 + 1] - ring[k * 2 + 1]);
    if (len < 0.01) continue;
    const ik = [ring[k * 2], 0, ring[k * 2 + 1]], iq = [ring[q * 2], 0, ring[q * 2 + 1]];
    const ok = [out[k * 2], 0, out[k * 2 + 1]], oq = [out[q * 2], 0, out[q * 2 + 1]];
    const at = (p: number[], y: number) => [p[0], y, p[2]];
    const h = y1 - y0;
    addFace(geo, [at(ok, y0), at(oq, y0), at(oq, y1), at(ok, y1)], color, info, [[u, 0], [u + len, 0], [u + len, h], [u, h]]);
    addFace(geo, [at(ik, y0), at(iq, y0), at(oq, y0), at(ok, y0)], color, info, [[u, 0], [u + len, 0], [u + len, depth], [u, depth]]);
    if (withTop) addFace(geo, [at(ik, y1), at(ok, y1), at(oq, y1), at(iq, y1)], color, info, [[u, 0], [u, depth], [u + len, depth], [u + len, 0]]);
    u += len;
  }
}

const BALC_DEPTH = 0.7, BALC_THICK = 0.16, RAIL_H = 1.0;

/** Balcon filant d'un pan de mur : dalle de pierre en saillie et garde-corps ajouré (double face). */
function addBalcony(geo: Geom, x0: number, z0: number, x1: number, z1: number, y: number, color: number[], info: number[], railInfo: number[]) {
  const dx = x1 - x0, dz = z1 - z0, len = Math.hypot(dx, dz);
  const tx = dx / len, tz = dz / len, nx = -tz, nz = tx;
  const m = 0.35; // retrait aux angles du bâtiment
  if (len < 2 * m + 2.5) return;
  const ax = x0 + tx * m, az = z0 + tz * m, bx = x1 - tx * m, bz = z1 - tz * m;
  const D = BALC_DEPTH, L = len - 2 * m;
  const P = (x: number, z: number, out: number, yy: number) => [x + nx * out, yy, z + nz * out];
  const yb = y - BALC_THICK;
  // dalle : avant, dessous, dessus, deux joues
  addFace(geo, [P(ax, az, D, yb), P(bx, bz, D, yb), P(bx, bz, D, y), P(ax, az, D, y)], color, info, [[0, 0], [L, 0], [L, BALC_THICK], [0, BALC_THICK]]);
  addFace(geo, [P(ax, az, 0, yb), P(bx, bz, 0, yb), P(bx, bz, D, yb), P(ax, az, D, yb)], color, info, [[0, 0], [L, 0], [L, D], [0, D]]);
  addFace(geo, [P(ax, az, 0, y), P(ax, az, D, y), P(bx, bz, D, y), P(bx, bz, 0, y)], color, info, [[0, 0], [0, D], [L, D], [L, 0]]);
  addFace(geo, [P(ax, az, 0, yb), P(ax, az, D, yb), P(ax, az, D, y), P(ax, az, 0, y)], color, info, [[0, 0], [D, 0], [D, BALC_THICK], [0, BALC_THICK]]);
  addFace(geo, [P(bx, bz, D, yb), P(bx, bz, 0, yb), P(bx, bz, 0, y), P(bx, bz, D, y)], color, info, [[0, 0], [D, 0], [D, BALC_THICK], [0, BALC_THICK]]);
  // garde-corps : façade + retours latéraux, chacun visible des deux côtés
  const r = D - 0.04, yt = y + RAIL_H, iron = [0.06, 0.06, 0.065];
  const rail = (p0: number[], p1: number[], w: number) => {
    const q0 = [p0[0], y, p0[2]], q1 = [p1[0], y, p1[2]], q2 = [p1[0], yt, p1[2]], q3 = [p0[0], yt, p0[2]];
    addFace(geo, [q0, q1, q2, q3], iron, railInfo, [[0, 0], [w, 0], [w, RAIL_H], [0, RAIL_H]]);
    addFace(geo, [q1, q0, q3, q2], iron, railInfo, [[w, 0], [0, 0], [0, RAIL_H], [w, RAIL_H]]);
  };
  rail(P(ax, az, r, y), P(bx, bz, r, y), L);
  rail(P(ax, az, 0, y), P(ax, az, r, y), r);
  rail(P(bx, bz, r, y), P(bx, bz, 0, y), r);
}

/** Coupe l'anneau par le demi-plan s·(n·(p − a)) ≥ d (Sutherland–Hodgman ; garde le sens de l'anneau). */
function clipHalfPlane(ring: number[], ax: number, az: number, nx: number, nz: number, d: number): number[] {
  const out: number[] = [], n = ring.length / 2;
  const f = (k: number) => (ring[k * 2] - ax) * nx + (ring[k * 2 + 1] - az) * nz - d;
  for (let k = 0; k < n; k++) {
    const q = (k + 1) % n, fa = f(k), fb = f(q);
    if (fa >= 0) out.push(ring[k * 2], ring[k * 2 + 1]);
    if ((fa >= 0) !== (fb >= 0)) {
      const t = fa / (fa - fb);
      out.push(ring[k * 2] + (ring[q * 2] - ring[k * 2]) * t, ring[k * 2 + 1] + (ring[q * 2 + 1] - ring[k * 2 + 1]) * t);
    }
  }
  return out;
}

/** Tronçon de voie (hors ponts) qui traverse le plus longuement l'emprise, ou null. */
function crossingRoad(ring: number[], roads: RoadData[]) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let k = 0; k < ring.length; k += 2) {
    minX = Math.min(minX, ring[k]); maxX = Math.max(maxX, ring[k]);
    minZ = Math.min(minZ, ring[k + 1]); maxZ = Math.max(maxZ, ring[k + 1]);
  }
  let best: { ax: number; az: number; tx: number; tz: number; hw: number } | null = null, bestIn = 0.4;
  for (const r of roads) {
    for (let k = 2; k < r.pts.length; k += 2) {
      const ax = r.pts[k - 2], az = r.pts[k - 1], bx = r.pts[k], bz = r.pts[k + 1];
      if (Math.max(ax, bx) < minX || Math.min(ax, bx) > maxX || Math.max(az, bz) < minZ || Math.min(az, bz) > maxZ) continue;
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.5) continue;
      let inside = 0;
      const steps = Math.ceil(len);
      for (let s = 0; s <= steps; s++) if (pointInPolygon(ax + (bx - ax) * s / steps, az + (bz - az) * s / steps, ring)) inside += len / steps;
      if (inside > bestIn) { bestIn = inside; best = { ax, az, tx: (bx - ax) / len, tz: (bz - az) / len, hw: r.w / 2 + 0.6 }; }
    }
  }
  return best;
}

/**
 * Passages sous immeuble (porches, passages couverts, entrées de parking) : une voie OSM qui traverse un bâtiment
 * posé au sol buterait contre un mur plein au milieu de la chaussée. On ouvre le rez-de-chaussée sur la largeur
 * de la voie (étages au-dessus d'un plafond à ~4,5 m) ; les petits volumes bas (auvents, kiosques) sont retirés.
 */
export function openPassages(list: BuildingData[], roads: RoadData[], g: HeightGrid): BuildingData[] {
  const ways = roads.filter((r) => !r.b && r.c <= ROAD_CLASS.pedestrian);
  if (!ways.length) return list;
  const out: BuildingData[] = [];
  for (const b of list) {
    if ((b.m ?? 0) > 3.5) { out.push(b); continue; }
    if (!crossingRoad(b.pts, ways)) { out.push(b); continue; }
    let gmin = Infinity, gmax = -Infinity, gsum = 0;
    const n = b.pts.length / 2;
    for (let k = 0; k < n; k++) {
      const h = sampleHeight(g, b.pts[k * 2], b.pts[k * 2 + 1]);
      gmin = Math.min(gmin, h); gmax = Math.max(gmax, h); gsum += h;
    }
    const slope = gmax - gsum / n;
    const clear = 4.5 + (Number.isFinite(slope) ? Math.max(0, slope) : 0);
    if (b.h < clear + 2.5) continue;
    out.push({ ...b, m: clear });
    // Rez-de-chaussée de part et d'autre du passage (une seconde voie peut encore le traverser).
    let pieces = [b.pts];
    for (let pass = 0; pass < 5; pass++) {
      let split = false;
      const next: number[][] = [];
      for (const ring of pieces) {
        const c = crossingRoad(ring, ways);
        if (!c) { next.push(ring); continue; }
        split = true;
        for (const s of [1, -1]) {
          const piece = clipHalfPlane(ring, c.ax, c.az, -c.tz * s, c.tx * s, c.hw);
          if (piece.length >= 6 && Math.abs(signedArea(piece)) > 3) next.push(piece);
        }
      }
      pieces = next;
      if (!split) break;
    }
    for (const pts of pieces) out.push({ pts, h: clear, s: b.s, r: b.r });
  }
  return out;
}

export function buildBuildings(list: BuildingData[], g: HeightGrid, collider: ColliderAcc | null): GeomArrays | null {
  const geo = new Geom();
  for (const b of list) {
    const ring = b.pts;
    const n = ring.length / 2;
    if (n < 3) continue;
    let gmin = Infinity, gsum = 0;
    for (let k = 0; k < n; k++) {
      const h = sampleHeight(g, ring[k * 2], ring[k * 2 + 1]);
      gmin = Math.min(gmin, h); gsum += h;
    }
    const gavg = gsum / n;
    const base = b.m ? gavg + b.m : gmin - 0.6;
    const top = gavg + b.h;
    if (top - base < 1) continue;
    const pal = WALL_PALETTE[b.s] ?? WALL_PALETTE[0];
    const wall = pal[Math.floor(b.r * pal.length) % pal.length];
    const jitter = 0.94 + hash01(Math.floor(b.r * 1e6)) * 0.08;
    const wallColor = wall.map((v) => v * jitter);
    // info : graine, type de face (0 mur, 1 toit plat, 2 pan de toit), style, niveau du sol
    const wallInfo = [b.r, 0, b.s, gavg];

    let u = 0;
    for (let k = 0; k < n; k++) {
      const q = (k + 1) % n;
      const x0 = ring[k * 2], z0 = ring[k * 2 + 1], x1 = ring[q * 2], z1 = ring[q * 2 + 1];
      const dx = x1 - x0, dz = z1 - z0;
      const len = Math.hypot(dx, dz);
      if (len < 0.01) continue;
      const nx = -dz / len, nz = dx / len;
      const a = geo.vert(x0, base, z0, nx, 0, nz, u, base - gavg, wallColor, wallInfo);
      const bb = geo.vert(x1, base, z1, nx, 0, nz, u + len, base - gavg, wallColor, wallInfo);
      const c = geo.vert(x1, top, z1, nx, 0, nz, u + len, top - gavg, wallColor, wallInfo);
      const d = geo.vert(x0, top, z0, nx, 0, nz, u, top - gavg, wallColor, wallInfo);
      geo.quad(a, bb, c, d);
      collider?.quad([x0, base, z0], [x1, base, z1], [x1, top, z1], [x0, top, z0]);
      u += len;
    }

    // Sous-face des volumes surélevés (passages, porches, encorbellements) : sinon on voit l'intérieur d'en dessous.
    if (b.m) {
      const contour: Vector2[] = [];
      for (let k = 0; k < n; k++) contour.push(new Vector2(ring[k * 2], ring[k * 2 + 1]));
      const v0 = geo.count, under = wallColor.map((v) => v * 0.55);
      for (const p of contour) geo.vert(p.x, base, p.y, 0, -1, 0, p.x, p.y, under, [b.r, F_ORN, b.s, gavg]);
      for (const [a, bb, c] of ShapeUtils.triangulateShape(contour, [])) upTri(geo, v0 + a, v0 + bb, v0 + c, false);
    }

    // Modénature en relief, uniquement de près (le LOD lointain garde le décor peint).
    if (collider && (b.s === 0 || b.s === 1) && b.h >= 6) {
      const fh = STYLE_FLOOR_H[b.s], H = top - gavg;
      const ornColor = wallColor.map((v) => Math.min(1, v * 1.07 + 0.04));
      const ornInfo = [b.r, F_ORN, b.s, gavg];
      const railInfo = [b.r, F_RAIL, b.s, gavg];
      if (b.s === 0) {
        addBand(geo, ring, top - 0.55, top, 0.42, ornColor, ornInfo); // corniche
        if (H > fh * 2) addBand(geo, ring, gavg + fh - 0.12, gavg + fh + 0.14, 0.14, ornColor, ornInfo, false); // bandeau sur le rez-de-chaussée
      } else {
        addBand(geo, ring, top - 0.22, top, 0.3, ornColor, ornInfo); // débord de toit
      }
      if (hasBalconies(b.r, b.s)) {
        for (const j of [2, 5]) {
          if ((j + 1) * fh > H - 0.3) continue;
          const y = gavg + j * fh + 0.02;
          for (let k = 0; k < n; k++) {
            const q = (k + 1) % n;
            addBalcony(geo, ring[k * 2], ring[k * 2 + 1], ring[q * 2], ring[q * 2 + 1], y, ornColor, ornInfo, railInfo);
          }
        }
      }
    }

    // Toiture : brisis « à la lyonnaise » (mansarde) ou croupe, sinon toit plat.
    const pitched = b.s === 1 || b.s === 5 || (b.s === 0 && b.h > 9);
    let inner: number[] | null = null;
    let rise = 0, insetD = 0;
    if (pitched) {
      for (const d of [2.6, 1.8, 1.2]) { inner = insetRing(ring, d); if (inner) { rise = b.s === 1 ? d * 0.9 : b.s === 5 ? d * 1.5 : d * 1.1; insetD = d; break; } }
    }
    const roofColor = b.s === 1 || (b.s === 0 && b.r > 0.55) ? ROOF_TILE : b.s === 0 ? ROOF_SLATE : ROOF_FLAT;
    const rc = roofColor.map((v) => v * (0.9 + b.r * 0.2));
    if (inner) {
      const slopeInfo = [b.r, 2, b.s, gavg];
      for (let k = 0; k < n; k++) {
        const q = (k + 1) % n;
        addFace(geo, [
          [ring[k * 2], top, ring[k * 2 + 1]],
          [ring[q * 2], top, ring[q * 2 + 1]],
          [inner[q * 2], top + rise, inner[q * 2 + 1]],
          [inner[k * 2], top + rise, inner[k * 2 + 1]],
        ], rc, slopeInfo);
      }
      triangulateRoof(geo, inner, top + rise, rc, [b.r, 1, b.s, gavg]);
      if (collider) addRoofDetails(geo, ring, inner, top, rise, insetD, b, wallColor, rc, gavg);
    } else {
      triangulateRoof(geo, ring, top, rc, [b.r, 1, b.s, gavg]);
      // Toit-terrasse (LOD proche) : souches de cheminée en rive, édicule technique (ascenseur, VMC) au centre.
      const ins = collider && b.h > 5 ? insetRing(ring, 1.2) : null;
      if (ins) {
        addRoofDetails(geo, ring, ins, top, 0, 1.2, b, wallColor, rc, gavg);
        let cx = 0, cz = 0;
        for (let k = 0; k < n; k++) { cx += ring[k * 2] / n; cz += ring[k * 2 + 1] / n; }
        if ((b.s === 2 || b.s === 3 || b.h > 20) && pointInPolygon(cx, cz, ins) && insetRing(ring, 4)) {
          const a0 = Math.atan2(ring[3] - ring[1], ring[2] - ring[0]);
          addStack(geo, cx, cz, a0, 1.3 + b.r, 1.0, top, top + 2.4, wallColor.map((v) => v * 0.95), [b.r, F_ORN, b.s, gavg]);
        }
      }
    }
  }
  return geo.toArrays();
}

/** Face orientée vers le haut (normale y ≥ 0). */
function upFace(geo: Geom, pts: number[][], color: number[], info: number[]) {
  const [a, b, c] = pts;
  const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
  addFace(geo, ny >= 0 ? pts : [...pts].reverse(), color, info);
}

/** Pavé vertical (souche de cheminée) : 4 faces + dessus. */
function addStack(geo: Geom, x: number, z: number, ang: number, w: number, d: number, y0: number, y1: number, color: number[], info: number[]) {
  const c = Math.cos(ang), s = Math.sin(ang);
  const P = [[-w, -d], [w, -d], [w, d], [-w, d]].map(([u, v]) => [x + u * c - v * s, z + u * s + v * c]);
  for (let k = 0; k < 4; k++) {
    const p = P[k], q = P[(k + 1) % 4];
    const mx = (p[0] + q[0]) / 2 - x, mz = (p[1] + q[1]) / 2 - z;
    faceToward(geo, [[p[0], y0, p[1]], [q[0], y0, q[1]], [q[0], y1, q[1]], [p[0], y1, p[1]]], mx, mz, color, info);
  }
  upFace(geo, P.map((p) => [p[0], y1, p[1]]), color.map((v) => v * 0.55), info);
}

/**
 * Détails de toiture (LOD proche) : lucarnes sur les brisis des immeubles anciens (une par travée), souches de
 * cheminée en maçonnerie aux angles du terrasson. Purement décoratif (pas de collision).
 */
function addRoofDetails(geo: Geom, ring: number[], inner: number[], top: number, rise: number, d: number,
  b: BuildingData, wallColor: number[], roofColor: number[], gavg: number) {
  const n = ring.length / 2;
  const orn = [b.r, F_ORN, b.s, gavg];
  const frame = wallColor.map((v) => Math.min(1, v * 1.1 + 0.05));
  const glass = [0.07, 0.08, 0.09];
  const slope = rise / d;
  if (b.s === 0 && slope > 0.6) {
    for (let k = 0; k < n; k++) {
      const q = (k + 1) % n;
      const x0 = ring[k * 2], z0 = ring[k * 2 + 1], x1 = ring[q * 2], z1 = ring[q * 2 + 1];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 6) continue;
      const tx = (x1 - x0) / len, tz = (z1 - z0) / len;
      let nx = tz, nz = -tx; // vers l'intérieur
      if (!pointInPolygon((x0 + x1) / 2 + nx * 0.5, (z0 + z1) / 2 + nz * 0.5, ring)) { nx = -nx; nz = -nz; }
      const bay = 3.3, count = Math.floor((len - 2) / bay);
      const o0 = 0.55, h = 1.5, hw = 0.55;
      const y0 = top + o0 * slope, y1 = y0 + h;
      const o1 = Math.min(d - 0.2, (y1 - top) / slope);
      if (o1 <= o0 + 0.2) continue;
      for (let j = 0; j < count; j++) {
        if (fract32(b.r, 7.1 + j * 1.3 + k) < 0.12) continue; // quelques travées sans lucarne
        const t = (len - count * bay) / 2 + (j + 0.5) * bay;
        const cx = x0 + tx * t, cz = z0 + tz * t;
        const F = (u: number, o: number, y: number) => [cx + tx * u + nx * o, y, cz + tz * u + nz * o];
        // Façade de la lucarne, vitrage, joues, petit toit à deux pans.
        faceToward(geo, [F(-hw, o0, y0), F(hw, o0, y0), F(hw, o0, y1), F(-hw, o0, y1)], -nx, -nz, frame, orn);
        faceToward(geo, [F(-hw + 0.17, o0 - 0.02, y0 + 0.2), F(hw - 0.17, o0 - 0.02, y0 + 0.2), F(hw - 0.17, o0 - 0.02, y1 - 0.2), F(-hw + 0.17, o0 - 0.02, y1 - 0.2)], -nx, -nz, glass, orn);
        for (const sgn of [-1, 1]) {
          faceToward(geo, [F(sgn * hw, o0, y0), F(sgn * hw, o1, y1), F(sgn * hw, o0, y1)], sgn * tx, sgn * tz, frame, orn);
          upFace(geo, [F(0, o0 - 0.12, y1 + 0.42), F(0, o1, y1 + 0.42), F(sgn * (hw + 0.1), o1, y1 - 0.05), F(sgn * (hw + 0.1), o0 - 0.12, y1 - 0.05)], roofColor, [b.r, 2, b.s, gavg]);
        }
        faceToward(geo, [F(-hw - 0.1, o0 - 0.12, y1 - 0.05), F(hw + 0.1, o0 - 0.12, y1 - 0.05), F(0, o0 - 0.12, y1 + 0.42)], -nx, -nz, frame, orn);
      }
    }
  }
  // Souches de cheminée : aux sommets du terrasson (une sur deux), brique ou enduit.
  const m = inner.length / 2;
  const brick = [0.55, 0.32, 0.24].map((v) => v * (0.85 + b.r * 0.3));
  const stackCol = fract32(b.r, 3.7) < 0.5 ? brick : wallColor.map((v) => v * 0.92);
  let placed = 0;
  for (let k = 0; k < m && placed < 4; k++) {
    if (fract32(b.r, 11.3 + k * 2.1) < 0.45) continue;
    const ix = inner[k * 2], iz = inner[k * 2 + 1];
    const q = (k + 1) % m;
    const ang = Math.atan2(inner[q * 2 + 1] - iz, inner[q * 2] - ix);
    const yb = top + rise - 0.3, yt = top + rise + 1.1 + fract32(b.r, 5.3 + k) * 0.8;
    addStack(geo, ix + Math.cos(ang) * 0.7, iz + Math.sin(ang) * 0.7, ang, 0.55, 0.32, yb, yt, stackCol, orn);
    // Mitrons (conduits en terre cuite) sur la souche.
    for (const u of [-0.25, 0.25]) addStack(geo, ix + Math.cos(ang) * (0.7 + u), iz + Math.sin(ang) * (0.7 + u), ang, 0.09, 0.09, yt, yt + 0.3, [0.62, 0.36, 0.26], orn);
    placed++;
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Densifie une polyligne (segments ≤ maxLen). */
function densify(pts: number[], maxLen: number): number[] {
  const out = [pts[0], pts[1]];
  for (let k = 2; k < pts.length; k += 2) {
    const x0 = pts[k - 2], z0 = pts[k - 1], x1 = pts[k], z1 = pts[k + 1];
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / maxLen));
    for (let s = 1; s <= steps; s++) out.push(x0 + ((x1 - x0) * s) / steps, z0 + ((z1 - z0) * s) / steps);
  }
  return out;
}

/** Voie du réseau de circulation : axe densifié, altitude de chaussée par sommet. */
export interface TrafficRoad { pts: Float32Array; ys: Float32Array; w: number; c: number; o: number; b: number }

/** Tablier d'une voie de pont : culées [x, z, d début, d fin]…, leur altitude, longueur de la voie complète. */
export interface BridgeDeck { a: number[]; h: number[]; l: number }
export interface BridgeEnds { [roadIndex: number]: BridgeDeck }

/**
 * Altitude du tablier au paramètre t (0 → 1) de la voie : moyenne des culées pondérée par l'inverse de la
 * distance le long de l'ouvrage (interpolation linéaire entre deux culées), plus un léger bombé au milieu.
 */
export function deckHeight(dk: BridgeDeck, t: number): number {
  let sw = 0, sh = 0, d1 = Infinity, d2 = Infinity;
  for (let q = 0; q < dk.h.length; q++) {
    const d = Math.min(dk.a[q * 4 + 2] + t * dk.l, dk.a[q * 4 + 3] + (1 - t) * dk.l);
    if (d < 0.05) return dk.h[q];
    sw += 1 / d; sh += dk.h[q] / d;
    if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
  }
  let y = sh / sw;
  if (Number.isFinite(d2)) {
    const span = d1 + d2, f = d1 / span;
    y += Math.min(0.8, span / 120) * 4 * f * (1 - f);
  }
  return y;
}

const SIDEWALK = 2.4;
const ASPHALT_Y = 0.16;
const SIDEWALK_Y = 0.09;

/**
 * Abaisse le relief sous les chaussées et trottoirs (copie de la grille, réservée au maillage du sol) :
 * chaque sommet du couloir descend vers le minimum de son voisinage (16 cm au plus). Le relief interpolé reste
 * ainsi toujours sous le ruban de route, qui échantillonne la grille d'origine (plus de plaques de sol
 * qui percent la chaussée sur les talus et les quais).
 */
export function carveRoads(g: HeightGrid, roads: RoadData[]): HeightGrid {
  const n = g.n;
  const mask = new Uint8Array(n * n);
  for (const road of roads) {
    if (road.b) continue;
    const reach = road.w / 2 + SIDEWALK + g.step;
    const p = road.pts;
    for (let k = 2; k < p.length; k += 2) {
      const ax = p[k - 2], az = p[k - 1], bx = p[k], bz = p[k + 1];
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - g.minX) / g.step));
      const c1 = Math.min(n - 1, Math.ceil((Math.max(ax, bx) + reach - g.minX) / g.step));
      const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - g.minZ) / g.step));
      const r1 = Math.min(n - 1, Math.ceil((Math.max(az, bz) + reach - g.minZ) / g.step));
      const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1;
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        const x = g.minX + c * g.step, z = g.minZ + r * g.step;
        const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2));
        if (Math.hypot(x - ax - dx * t, z - az - dz * t) <= reach) mask[r * n + c] = 1;
      }
    }
  }
  const h = g.h.slice();
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!mask[r * n + c]) continue;
    let m = g.h[r * n + c];
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && rr < n && cc >= 0 && cc < n) m = Math.min(m, g.h[rr * n + cc]);
    }
    // Abaissement borné : au bord d'un quai, le voisin est le lit du fleuve (pas de fosse le long des berges).
    h[r * n + c] = Math.max(m, g.h[r * n + c] - 0.12) - 0.04;
  }
  return { ...g, h };
}

function distToPolyline(x: number, z: number, p: number[]): number {
  let best = Infinity;
  for (let k = 2; k < p.length; k += 2) {
    const ax = p[k - 2], az = p[k - 1], dx = p[k] - ax, dz = p[k + 1] - az;
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
    best = Math.min(best, Math.hypot(x - ax - dx * t, z - az - dz * t));
  }
  return best;
}

/** Test « point dans l'eau » avec boîtes englobantes (les voies ne passent jamais réellement sur l'eau hors ponts). */
export function waterTester(bodies: { ring: number[]; holes: number[][] }[]): (x: number, z: number) => boolean {
  const rings = bodies.map((w) => w.ring);
  const boxes = rings.map((r) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < r.length; k += 2) { x0 = Math.min(x0, r[k]); x1 = Math.max(x1, r[k]); z0 = Math.min(z0, r[k + 1]); z1 = Math.max(z1, r[k + 1]); }
    return [x0, z0, x1, z1];
  });
  return (x, z) => bodies.some((_, i) => {
    const b = boxes[i];
    return x >= b[0] && x <= b[2] && z >= b[1] && z <= b[3] && inBody(x, z, bodies[i]);
  });
}

export function buildRoads(
  roads: RoadData[], g: HeightGrid, bridgeEnds: BridgeEnds, collider: ColliderAcc | null,
  inWater: (x: number, z: number) => boolean = () => false,
  quays?: { water: WaterBody[]; vis: HeightGrid; size: number },
): { geom: GeomArrays | null; spawns: number[]; traffic: TrafficRoad[]; zebras: number[] } {
  const geo = new Geom();
  const spawns: number[] = [];
  const traffic: TrafficRoad[] = [];
  const zebraOut: number[] = [];
  const white = [1, 1, 1];

  // Extrémités de ponts : les rues qui s'y raccordent rejoignent progressivement la hauteur du tablier
  // (sinon marche ou trou entre le pont et le quai, le relief étant grossier au bord du fleuve).
  const anchors: number[] = [];
  roads.forEach((r, ri) => {
    const dk = bridgeEnds[ri];
    if (r.b && dk) for (let q = 0; q < dk.h.length; q++) anchors.push(dk.a[q * 4], dk.a[q * 4 + 1], dk.h[q]);
  });
  const BLEND = 18;
  const terrainAt = (x: number, z: number) => {
    const h = sampleHeight(g, x, z);
    let best = BLEND, ah = h;
    for (let a = 0; a < anchors.length; a += 3) {
      const d = Math.hypot(x - anchors[a], z - anchors[a + 1]);
      if (d < best) { best = d; ah = anchors[a + 2]; }
    }
    if (best >= BLEND) return h;
    const t = best / BLEND, w = 1 - t * t * (3 - 2 * t);
    return h + (ah - h) * w;
  };

  // Carrefours (voies carrossables) : passages piétons de part et d'autre.
  const junction = new Map<string, { roads: Set<number>; w: number }>();
  const jkey = (x: number, z: number) => Math.round(x * 2) + ',' + Math.round(z * 2);
  roads.forEach((r, ri) => {
    if (r.b || r.c > ROAD_CLASS.residential) return;
    for (let k = 0; k < r.pts.length; k += 2) {
      const key = jkey(r.pts[k], r.pts[k + 1]);
      const j = junction.get(key) ?? junction.set(key, { roads: new Set(), w: 0 }).get(key)!;
      j.roads.add(ri);
      j.w = Math.max(j.w, r.w);
    }
  });

  /** Altitude du tablier d'une voie de pont au droit de (x, z), ou null hors pont. */
  const deckAt = (ri: number, x: number, z: number) => {
    const r = roads[ri], dk = bridgeEnds[ri];
    if (!r.b || !r.e || !dk) return null;
    const [ex0, ez0, ex1, ez1] = r.e;
    const dx = ex1 - ex0, dz = ez1 - ez0;
    return deckHeight(dk, Math.min(1, Math.max(0, ((x - ex0) * dx + (z - ez0) * dz) / (dx * dx + dz * dz || 1))));
  };
  const walkOf = (r: RoadData) => (r.b && r.c >= ROAD_CLASS.primary && r.c <= ROAD_CLASS.residential ? SIDEWALK : 0);
  const bridgeIdx = roads.flatMap((r, i) => (r.b && bridgeEnds[i] ? [i] : []));
  /** Point (x, z, altitude y) sur le tablier d'une autre voie de pont du même niveau (raccord, échangeur). */
  const onOtherDeck = (ri: number, x: number, z: number, y: number) => bridgeIdx.some((oi) => {
    if (oi === ri) return false;
    const o = roads[oi];
    if (distToPolyline(x, z, o.pts) > o.w / 2 + walkOf(o) - 0.1) return false;
    const oy = deckAt(oi, x, z);
    return oy !== null && Math.abs(oy - y) < 1.5;
  });

  // Chaussées des autres voies (hors ponts, à une autre hauteur) : un trottoir ne doit pas déborder dessus.
  const otherCarriageway = carriagewayIndex(roads.map((r) => (r.b ? { ...r, c: 99 } : r)));

  roads.forEach((road, ri) => {
    const pts = densify(road.pts, 5);
    const n = pts.length / 2;
    if (n < 2) return;
    const ends = road.b && road.e ? bridgeEnds[ri] : undefined;
    const deckY = (x: number, z: number) => deckAt(ri, x, z);
    const ground = (x: number, z: number) => deckY(x, z) ?? terrainAt(x, z);
    const classLift = (8 - road.c) * 0.004;
    // Réseau de circulation (voitures et piétons) : axe tous les 10 m au plus, altitude de la chaussée.
    if (road.c <= ROAD_CLASS.pedestrian) {
      const tp = densify(road.pts, 10);
      const ys = new Float32Array(tp.length / 2);
      for (let k = 0; k < ys.length; k++) ys[k] = ground(tp[k * 2], tp[k * 2 + 1]) + ASPHALT_Y + classLift;
      traffic.push({ pts: new Float32Array(tp), ys, w: road.w, c: road.c, o: road.o ? 1 : 0, b: road.b ? 1 : 0 });
    }

    // Profil en long (hors ponts) : un sommet qui tombe dans le polygone du fleuve (bord de quai, culée)
    // reprend la hauteur interpolée entre ses voisins à sec — sinon la chaussée plonge sous l'eau et laisse
    // un « vide » entre la rue et le pont.
    const prof = new Float64Array(n), wet = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      const x = pts[k * 2], z = pts[k * 2 + 1];
      prof[k] = ground(x, z);
      wet[k] = !ends && inWater(x, z) ? 1 : 0;
    }
    if (!ends) {
      for (let k = 0; k < n;) {
        if (!wet[k]) { k++; continue; }
        let e = k;
        while (e < n && wet[e]) e++;
        const a = k > 0 ? prof[k - 1] : NaN, b = e < n ? prof[e] : NaN;
        for (let q = k; q < e; q++) {
          const t = (q - k + 1) / (e - k + 1);
          prof[q] = Number.isNaN(a) ? (Number.isNaN(b) ? prof[q] : b) : Number.isNaN(b) ? a : a + (b - a) * t;
        }
        k = e;
      }
    }
    /** Hauteur d'un bord de ruban : suit le dévers du relief, mais sans décrocher de l'axe (berges, talus). */
    const edgeY = (k: number, ex: number, ez: number) => {
      if (ends) return prof[k];
      if (inWater(ex, ez)) return prof[k];
      return Math.min(prof[k] + 0.3, Math.max(prof[k] - 0.3, terrainAt(ex, ez)));
    };

    // Ponts : voies parallèles d'un même ouvrage (deux sens séparés) → pas de parapet entre elles, on comble.
    const shared: Record<number, number> = {};
    if (ends) {
      const mid = Math.floor(n / 2);
      const mx = pts[mid * 2], mz = pts[mid * 2 + 1];
      for (const side of [1, -1]) {
        roads.forEach((o, oi) => {
          if (oi === ri || !o.b) return;
          const d = distToPolyline(mx, mz, o.pts);
          const gap = d - road.w / 2 - o.w / 2;
          if (gap > 14 || gap < -1) return;
          // côté : l'autre voie est-elle à gauche (+) ou à droite (−) ?
          const k = Math.min(n - 2, mid);
          const tx = pts[(k + 1) * 2] - pts[k * 2], tz = pts[(k + 1) * 2 + 1] - pts[k * 2 + 1];
          let best = Infinity, bx = 0, bz = 0;
          for (let q = 0; q < o.pts.length; q += 2) {
            const dd = Math.hypot(o.pts[q] - mx, o.pts[q + 1] - mz);
            if (dd < best) { best = dd; bx = o.pts[q]; bz = o.pts[q + 1]; }
          }
          const s = Math.sign(-tz * (bx - mx) + tx * (bz - mz)) || 1;
          if (s === side) shared[side] = Math.min(shared[side] ?? Infinity, Math.max(0, gap / 2));
        });
      }
    }
    const bridgeWalk = ends ? walkOf(road) : 0;

    const variants: { w: number; y: number; kind: number }[] = [];
    if (road.c === ROAD_CLASS.pedestrian) variants.push({ w: road.w, y: SIDEWALK_Y + 0.01, kind: 2 });
    else {
      if (road.c >= ROAD_CLASS.primary && road.c <= ROAD_CLASS.residential) variants.push({ w: road.w + SIDEWALK * 2, y: SIDEWALK_Y, kind: 1 });
      variants.push({ w: road.w, y: ASPHALT_Y + classLift, kind: 0 });
    }

    // Repère local de chaque sommet (tangente moyenne, onglet limité).
    const nrm: number[] = [];
    const dist: number[] = [0];
    for (let k = 0; k < n; k++) {
      const p = Math.max(0, k - 1), q = Math.min(n - 1, k + 1);
      let tx = pts[q * 2] - pts[p * 2], tz = pts[q * 2 + 1] - pts[p * 2 + 1];
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl; tz /= tl;
      let scale = 1;
      if (k > 0 && k < n - 1) {
        const ax = pts[k * 2] - pts[p * 2], az = pts[k * 2 + 1] - pts[p * 2 + 1];
        const al = Math.hypot(ax, az) || 1;
        const cos = (ax * tx + az * tz) / al;
        scale = Math.min(2, 1 / Math.max(cos, 0.5));
      }
      nrm.push(-tz * scale, tx * scale); // gauche
      if (k > 0) dist.push(dist[k - 1] + Math.hypot(pts[k * 2] - pts[k * 2 - 2], pts[k * 2 + 1] - pts[k * 2 - 1]));
    }

    const curbInfo = [road.c, road.w, road.o ? 1 : 0, 3];
    const granite = [0.56, 0.55, 0.53];
    variants.forEach((vr, vi) => {
      const half = vr.w / 2;
      const info = [road.c, road.w, road.o ? 1 : 0, vr.kind];
      // Bord extérieur du ruban le plus large : face de bordure en granit (pas de vide sous la route).
      const skirt = vi === 0 && !ends;
      // Ponts : le trottoir s'étend jusqu'à la voie jumelle (pas de vide ni de parapet au milieu de l'ouvrage).
      const extL = ends && vr.kind === 1 ? shared[1] ?? 0 : 0, extR = ends && vr.kind === 1 ? shared[-1] ?? 0 : 0;
      // Trottoir : rétréci là où il mordrait sur la chaussée d'une autre voie (carrefours, voies parallèles proches).
      const fit = (x: number, z: number, nx: number, nz: number, h: number) => {
        if (vr.kind !== 1 || ends) return h;
        let d = h;
        while (d > road.w / 2 && otherCarriageway(x + nx * d, z + nz * d, 0.05, ri)) d -= 0.3;
        return Math.max(road.w / 2, d);
      };
      let prevL = -1, prevR = -1, prevLb = -1, prevRb = -1;
      for (let k = 0; k < n; k++) {
        const x = pts[k * 2], z = pts[k * 2 + 1];
        const hL = fit(x, z, nrm[k * 2], nrm[k * 2 + 1], half + extL), hR = fit(x, z, -nrm[k * 2], -nrm[k * 2 + 1], half + extR);
        const lx = x + nrm[k * 2] * hL, lz = z + nrm[k * 2 + 1] * hL;
        const rx = x - nrm[k * 2] * hR, rz = z - nrm[k * 2 + 1] * hR;
        const ly = edgeY(k, lx, lz) + vr.y;
        const ry = edgeY(k, rx, rz) + vr.y;
        const L = geo.vert(lx, ly, lz, 0, 1, 0, 0, dist[k], white, info);
        const R = geo.vert(rx, ry, rz, 0, 1, 0, 1, dist[k], white, info);
        let Lt = -1, Lb = -1, Rt = -1, Rb = -1;
        if (skirt) {
          const nx = nrm[k * 2], nz = nrm[k * 2 + 1], nl = Math.hypot(nx, nz) || 1;
          Lt = geo.vert(lx, ly, lz, nx / nl, 0, nz / nl, 0, dist[k], granite, curbInfo);
          // Bordure descendue jusqu'au relief (au bord d'un quai : mur de pierre jusqu'au lit du fleuve).
          const drop = (y: number, ex: number, ez: number) => Math.min(y - 0.6, Math.max(y - 12, terrainAt(ex + nx * 0.8, ez + nz * 0.8) - 0.3));
          Lb = geo.vert(lx, drop(ly, lx, lz), lz, nx / nl, 0, nz / nl, 0, dist[k], granite, curbInfo);
          Rt = geo.vert(rx, ry, rz, -nx / nl, 0, -nz / nl, 1, dist[k], granite, curbInfo);
          Rb = geo.vert(rx, drop(ry, rx - nx * 1.6, rz - nz * 1.6), rz, -nx / nl, 0, -nz / nl, 1, dist[k], granite, curbInfo);
        }
        if (k > 0) {
          // (prevL, L, R, prevR) : normale vers le haut
          geo.quad(prevL, L, R, prevR);
          if (skirt) {
            geo.quad(prevLb - 1, prevLb, Lb, Lt); // gauche, vers l'extérieur
            geo.quad(prevRb - 1, Rt, Rb, prevRb); // droite, vers l'extérieur
          }
          if (collider) {
            const P = geo.pos;
            const v = (i: number) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]] as [number, number, number];
            collider.quad(v(prevR), v(R), v(L), v(prevL));
          }
        }
        prevL = L; prevR = R; prevLb = Lb; prevRb = Rb;
      }
    });

    // Tablier de pont : sous-face, flancs, parapets en pierre avec couvertine (côtés extérieurs seulement).
    if (ends) {
      const stone = [0.74, 0.70, 0.64];
      const sideInfo = [road.c, road.w, 0, 3];
      const DECK = 1.3, PH = 0.95, PW = 0.4;
      const yAt = (k: number) => prof[k] + ASPHALT_Y;
      const outOf = (side: number) => road.w / 2 + bridgeWalk + (shared[side] ?? 0);
      for (const side of [1, -1]) {
        const out = outOf(side);
        const P = (k: number, d: number) => [pts[k * 2] + nrm[k * 2] * d * side, pts[k * 2 + 1] + nrm[k * 2 + 1] * d * side];
        for (let k = 1; k < n; k++) {
          const ya = yAt(k - 1), yb = yAt(k);
          const face = (da: number, y0a: number, y0b: number, y1a: number, y1b: number, outward: boolean) => {
            const [ax, az] = P(k - 1, da), [bx, bz] = P(k, da);
            const f = (outward ? side > 0 : side < 0)
              ? [[ax, y0a, az], [bx, y0b, bz], [bx, y1b, bz], [ax, y1a, az]]
              : [[bx, y0b, bz], [ax, y0a, az], [ax, y1a, az], [bx, y1b, bz]];
            addFace(geo, f, stone, sideInfo);
            return f;
          };
          // Sous-face du tablier (visible depuis les quais et l'eau).
          if (side > 0) {
            const o2 = outOf(-1);
            const [ax, az] = P(k - 1, out), [bx, bz] = P(k, out), [cx, cz] = P(k, -o2), [dx, dz] = P(k - 1, -o2);
            addFace(geo, [[dx, ya - DECK, dz], [cx, yb - DECK, cz], [bx, yb - DECK, bz], [ax, ya - DECK, az]], stone, sideInfo);
          }
          if (shared[side] !== undefined) continue;
          // Pas de flanc ni de parapet là où le tablier touche le sol (rampes, abords) ni là où il se raccorde
          // au tablier d'une autre voie du même ouvrage (bifurcations d'échangeur) : sinon murets en travers.
          const [mx, mz] = P(k - 1, out + 0.6), [m2x, m2z] = P(k, out + 0.6);
          const ox = (mx + m2x) / 2, oz = (mz + m2z) / 2, cy = (ya + yb) / 2;
          const [ix, iz] = P(k - 1, out - PW / 2), [i2x, i2z] = P(k, out - PW / 2);
          if (onOtherDeck(ri, (ix + i2x) / 2, (iz + i2z) / 2, cy - ASPHALT_Y)) continue;
          // Fourche étroite entre deux voies du même ouvrage : ni parapet ni flanc (sinon double muret en pointe).
          const [fx, fz] = P(k - 1, out + 3), [f2x, f2z] = P(k, out + 3);
          if (onOtherDeck(ri, (fx + f2x) / 2, (fz + f2z) / 2, cy - ASPHALT_Y)) continue;
          // Carrefour en tête de pont : une rue au sol au même niveau traverse le bord du tablier.
          const onStreet = (x: number, z: number) => otherCarriageway(x, z, 0.3, ri) && Math.abs(terrainAt(x, z) - (cy - ASPHALT_Y)) < 1.2;
          if (onStreet((ix + i2x) / 2, (iz + i2z) / 2) || onStreet(ox, oz)) continue;
          const gy0 = sampleHeight(g, mx, mz), gy1 = sampleHeight(g, m2x, m2z);
          if (!inWater(ox, oz) && cy - ASPHALT_Y - (gy0 + gy1) / 2 < 2) {
            // Abords en remblai : bordure de pierre jusqu'au sol, sans parapet.
            const [ax, az] = P(k - 1, out), [bx, bz] = P(k, out);
            const f = [[ax, Math.min(ya - 0.3, gy0 - 0.3), az], [bx, Math.min(yb - 0.3, gy1 - 0.3), bz], [bx, yb, bz], [ax, ya, az]];
            addFace(geo, side > 0 ? f : [f[1], f[0], f[3], f[2]], stone, sideInfo);
            continue;
          }
          face(out, ya - DECK, yb - DECK, ya + PH, yb + PH, true); // flanc extérieur + parapet
          const inner = face(out - PW, ya, yb, ya + PH, yb + PH, false);
          collider?.quad(inner[0] as never, inner[1] as never, inner[2] as never, inner[3] as never);
          // couvertine
          const [ax, az] = P(k - 1, out), [bx, bz] = P(k, out), [cx, cz] = P(k, out - PW), [dx, dz] = P(k - 1, out - PW);
          const top = [[ax, ya + PH, az], [bx, yb + PH, bz], [cx, yb + PH, cz], [dx, ya + PH, dz]];
          addFace(geo, side > 0 ? top : [top[3], top[2], top[1], top[0]], stone, sideInfo);
        }
      }
      // Piliers sous les tabliers surélevés hors de l'eau (passages au-dessus des quais et des rues), jamais sur
      // une chaussée.
      {
        const PIL = 0.6;
        for (let k = 1; k < n - 1; k++) {
          if (Math.floor(dist[k] / 22) === Math.floor(dist[k - 1] / 22)) continue;
          const top = prof[k] + ASPHALT_Y - DECK;
          for (const off of [road.w / 2 - 1.2, -(road.w / 2 - 1.2)]) {
            const cx = pts[k * 2] + nrm[k * 2] * off, cz = pts[k * 2 + 1] + nrm[k * 2 + 1] * off;
            const gy = sampleHeight(g, cx, cz);
            if (inWater(cx, cz) || top - gy < 2.5 || otherCarriageway(cx, cz, 0.8, ri)) continue;
            const c4 = [[-PIL, -PIL], [PIL, -PIL], [PIL, PIL], [-PIL, PIL]];
            for (let e = 0; e < 4; e++) {
              const [ax, az] = c4[e], [bx, bz] = c4[(e + 1) % 4];
              const f = [[cx + ax, gy - 0.5, cz + az], [cx + bx, gy - 0.5, cz + bz], [cx + bx, top, cz + bz], [cx + ax, top, cz + az]];
              faceToward(geo, f, (ax + bx) / 2, (az + bz) / 2, stone, sideInfo);
              collider?.quad(f[0] as never, f[1] as never, f[2] as never, f[3] as never);
            }
          }
        }
      }
      // Piles en pierre avec avant-becs, à intervalles réguliers sur toute la longueur de l'ouvrage (calés sur
      // les extrémités complètes du pont : mêmes positions d'une tuile à l'autre), seulement dans l'eau.
      if (road.e) {
        const [ex0, ez0, ex1, ez1] = road.e;
        const L = Math.hypot(ex1 - ex0, ez1 - ez0);
        const spans = Math.max(1, Math.round(L / 42));
        const sp = L / spans;
        const along = (x: number, z: number) => ((x - ex0) * (ex1 - ex0) + (z - ez0) * (ez1 - ez0)) / (L || 1);
        const wl = outOf(1), wr = outOf(-1);
        for (let k = 1; k < n; k++) {
          const s0 = along(pts[(k - 1) * 2], pts[(k - 1) * 2 + 1]), s1 = along(pts[k * 2], pts[k * 2 + 1]);
          for (let q = 1; q < spans; q++) {
            const sq = q * sp;
            if ((sq - s0) * (sq - s1) > 0 || s0 === s1) continue;
            const f = (sq - s0) / (s1 - s0);
            const cx = pts[(k - 1) * 2] + (pts[k * 2] - pts[(k - 1) * 2]) * f, cz = pts[(k - 1) * 2 + 1] + (pts[k * 2 + 1] - pts[(k - 1) * 2 + 1]) * f;
            if (!inWater(cx, cz)) continue;
            const top = prof[k - 1] + (prof[k] - prof[k - 1]) * f + ASPHALT_Y - DECK;
            const bot = Math.min(top - 2, terrainAt(cx, cz) - 1);
            const tx = pts[k * 2] - pts[(k - 1) * 2], tz = pts[k * 2 + 1] - pts[(k - 1) * 2 + 1], tl = Math.hypot(tx, tz) || 1;
            const ux = tx / tl, uz = tz / tl, nx = -uz, nz = ux; // u : le long du pont, n : en travers (gauche)
            const T = 1.6, nose = 1.8;
            // Contour : rectangle en travers du tablier, prolongé par une pointe de chaque côté (avant-becs).
            const ring2: number[][] = [
              [wl + 0.8 + nose, 0], [wl + 0.8, T], [-(wr + 0.8), T], [-(wr + 0.8) - nose, 0], [-(wr + 0.8), -T], [wl + 0.8, -T],
            ];
            const pt = (a: number[]) => [cx + nx * a[0] + ux * a[1], cz + nz * a[0] + uz * a[1]];
            for (let e = 0; e < ring2.length; e++) {
              const [ax, az] = pt(ring2[e]), [bx, bz] = pt(ring2[(e + 1) % ring2.length]);
              const mx = (ax + bx) / 2 - cx, mz = (az + bz) / 2 - cz;
              faceToward(geo, [[ax, bot, az], [bx, bot, bz], [bx, top, bz], [ax, top, az]], mx, mz, stone, sideInfo);
            }
          }
        }
      }
    }

    // Passages piétons (bandes blanches parallèles à la chaussée) à l'entrée de chaque carrefour.
    if (!ends && road.c >= ROAD_CLASS.primary && road.c <= ROAD_CLASS.residential && road.w >= 5) {
      const total = dist[n - 1];
      const at = (sAlong: number) => {
        let k = 1;
        while (k < n - 1 && dist[k] < sAlong) k++;
        const f = Math.min(1, Math.max(0, (sAlong - dist[k - 1]) / ((dist[k] - dist[k - 1]) || 1)));
        const x = pts[(k - 1) * 2] + (pts[k * 2] - pts[(k - 1) * 2]) * f, z = pts[(k - 1) * 2 + 1] + (pts[k * 2 + 1] - pts[(k - 1) * 2 + 1]) * f;
        const kk = f < 0.5 ? k - 1 : k;
        return { x, z, k: kk, nx: nrm[kk * 2], nz: nrm[kk * 2 + 1] };
      };
      const zinfo = [road.c, road.w, 0, 4];
      const half = road.w / 2 - 0.2;
      const lift = ASPHALT_Y + classLift + 0.025;
      const zebras: number[] = [];
      for (let q = 0; q < road.pts.length; q += 2) {
        const j = junction.get(jkey(road.pts[q], road.pts[q + 1]));
        if (!j || j.roads.size < 2) continue;
        // Abscisse de ce nœud le long de la polyligne densifiée.
        let s0 = 0, best = Infinity;
        for (let k = 0; k < n; k++) {
          const d = Math.hypot(pts[k * 2] - road.pts[q], pts[k * 2 + 1] - road.pts[q + 1]);
          if (d < best) { best = d; s0 = dist[k]; }
        }
        const off = j.w / 2 + 2.6;
        for (const dir of [-1, 1]) {
          const sc = s0 + dir * off;
          if (sc - 1.5 < 0 || sc + 1.5 > total) continue;
          // Pas deux passages à moins de 25 m (places et carrefours rapprochés).
          if (zebras.some((z) => Math.abs(z - sc) < 25)) continue;
          zebras.push(sc);
          const A = at(sc - 1.5), B = at(sc + 1.5);
          const corner = (P: typeof A, side: number) => {
            const ex = P.x + P.nx * half * side, ez = P.z + P.nz * half * side;
            return [ex, edgeY(P.k, ex, ez) + lift, ez];
          };
          const aL = corner(A, 1), aR = corner(A, -1), bL = corner(B, 1), bR = corner(B, -1);
          const C = at(sc), tl = Math.hypot(C.nx, C.nz) || 1;
          zebraOut.push(C.x, C.z, C.nz / tl, -C.nx / tl, road.w / 2);
          const i0 = geo.vert(aL[0], aL[1], aL[2], 0, 1, 0, 0, 0, white, zinfo);
          const i1 = geo.vert(bL[0], bL[1], bL[2], 0, 1, 0, 0, 3, white, zinfo);
          const i2 = geo.vert(bR[0], bR[1], bR[2], 0, 1, 0, 1, 3, white, zinfo);
          const i3 = geo.vert(aR[0], aR[1], aR[2], 0, 1, 0, 1, 0, white, zinfo);
          geo.quad(i0, i1, i2, i3);
        }
      }
    }

    // Points d'apparition sur les voies carrossables (hors ponts).
    if (isDrivable(road.c) && !road.b && road.c !== ROAD_CLASS.service) {
      for (let k = 1; k < n - 1; k += 8) {
        const x = pts[k * 2], z = pts[k * 2 + 1];
        const heading = Math.atan2(pts[(k + 1) * 2] - pts[(k - 1) * 2], pts[(k + 1) * 2 + 1] - pts[(k - 1) * 2 + 1]);
        spawns.push(x, terrainAt(x, z) + ASPHALT_Y, z, heading);
      }
    }
  });
  if (quays) buildQuays(geo, roads, quays.water, quays.vis, quays.size, inWater, collider);
  return { geom: geo.toArrays(), spawns, traffic, zebras: zebraOut };
}

/** Face plane orientée vers `dir` (x, z). */
function faceToward(geo: Geom, f: number[][], dx: number, dz: number, color: number[], info: number[]) {
  const [a, b, c] = f;
  const nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
  const nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  addFace(geo, nx * dx + nz * dz >= 0 ? f : [...f].reverse(), color, info);
}

/**
 * Murs de quai en pierre de taille le long du fleuve (du niveau de la berge jusque sous l'eau), avec parapet
 * sur les quais hauts — sauf aux têtes de pont et aux rampes, où une voie descend vers l'eau.
 */
function buildQuays(geo: Geom, roads: RoadData[], water: WaterBody[], vis: HeightGrid, size: number,
  inWater: (x: number, z: number) => boolean, collider: ColliderAcc | null) {
  const stone = [0.80, 0.76, 0.68];
  const info = [ROAD_CLASS.residential, 6, 0, 3];
  const x0 = vis.minX, z0 = vis.minZ, x1 = x0 + size, z1 = z0 + size;
  const onBorder = (x: number, z: number) => Math.min(Math.abs(x - x0), Math.abs(x - x1), Math.abs(z - z0), Math.abs(z - z1)) < 0.05;
  // Voies qui franchissent la berge : ponts, et voies dont un point tombe dans l'eau (cales, rampes).
  const crossing = roads.filter((r) => r.b || (() => { for (let k = 0; k < r.pts.length; k += 2) if (inWater(r.pts[k], r.pts[k + 1])) return true; return false; })());
  const PH = 1.0, PW = 0.45;
  for (const w of water) {
    const r = w.ring, m = r.length / 2;
    const bottom = w.level - 1.5;
    for (let e = 0; e < m; e++) {
      const ax = r[e * 2], az = r[e * 2 + 1], bx = r[((e + 1) % m) * 2], bz = r[((e + 1) % m) * 2 + 1];
      if (onBorder(ax, az) && onBorder(bx, bz) && (Math.abs(ax - bx) < 0.05 || Math.abs(az - bz) < 0.05)) continue;
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      let nx = -(bz - az) / len, nz = (bx - ax) / len; // normale sortante (vers la terre)
      const mx = (ax + bx) / 2, mz = (az + bz) / 2;
      if (pointInPolygon(mx + nx * 0.3, mz + nz * 0.3, r)) { nx = -nx; nz = -nz; }
      const steps = Math.max(1, Math.ceil(len / 4));
      for (let s = 0; s < steps; s++) {
        const t0 = s / steps, t1 = (s + 1) / steps;
        const px = ax + (bx - ax) * t0, pz = az + (bz - az) * t0, qx = ax + (bx - ax) * t1, qz = az + (bz - az) * t1;
        const ty = Math.max(w.level + 0.4, sampleHeight(vis, px + nx * 1.2, pz + nz * 1.2));
        const uy = Math.max(w.level + 0.4, sampleHeight(vis, qx + nx * 1.2, qz + nz * 1.2));
        const cx = (px + qx) / 2, cz = (pz + qz) / 2;
        const open = Math.min(ty, uy) - w.level < 2.2 || crossing.some((rd) => distToPolyline(cx, cz, rd.pts) < rd.w / 2 + (rd.b ? 4 : 2.5));
        const hp = open ? 0 : PH;
        // Parement côté fleuve.
        faceToward(geo, [[px, bottom, pz], [qx, bottom, qz], [qx, uy + hp, qz], [px, ty + hp, pz]], -nx, -nz, stone, info);
        if (!hp) continue;
        // Parapet : face côté quai, couvertine.
        const ix = nx * PW, iz = nz * PW;
        const inner = [[px + ix, ty, pz + iz], [qx + ix, uy, qz + iz], [qx + ix, uy + hp, qz + iz], [px + ix, ty + hp, pz + iz]];
        faceToward(geo, inner, nx, nz, stone, info);
        const top = [[px, ty + hp, pz], [qx, uy + hp, qz], [qx + ix, uy + hp, qz + iz], [px + ix, ty + hp, pz + iz]];
        const [a, b, c] = top;
        const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
        addFace(geo, ny >= 0 ? top : [...top].reverse(), stone, info);
        collider?.quad(inner[0], inner[1], inner[2], inner[3]);
      }
    }
  }
}

/** Rails de tramway : deux files de rails par voie. */
export function buildRails(trams: number[][], g: HeightGrid): GeomArrays | null {
  const geo = new Geom();
  const metal = [0.55, 0.55, 0.58];
  for (const line of trams) {
    const pts = densify(line, 4);
    const n = pts.length / 2;
    if (n < 2) continue;
    for (const off of [-0.72, 0.72]) {
      let pl = -1, pr = -1;
      for (let k = 0; k < n; k++) {
        const p = Math.max(0, k - 1), q = Math.min(n - 1, k + 1);
        let tx = pts[q * 2] - pts[p * 2], tz = pts[q * 2 + 1] - pts[p * 2 + 1];
        const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
        const cx = pts[k * 2] - tz * off, cz = pts[k * 2 + 1] + tx * off;
        const y = sampleHeight(g, cx, cz) + ASPHALT_Y + 0.05;
        const L = geo.vert(cx - tz * 0.05, y, cz + tx * 0.05, 0, 1, 0, 0, 0, metal, [0, 0, 0, 0]);
        const R = geo.vert(cx + tz * 0.05, y, cz - tx * 0.05, 0, 1, 0, 1, 0, metal, [0, 0, 0, 0]);
        if (k > 0) geo.quad(pl, L, R, pr);
        pl = L; pr = R;
      }
    }
  }
  return geo.toArrays();
}

/** Arbres : position au sol + échelle. */
export function buildTrees(trees: number[], g: HeightGrid, extra: number[] = [], roads: RoadData[] = []): Float32Array {
  const out = new Float32Array((trees.length / 2 + extra.length / 3) * 4);
  // Arbres OSM mal placés (terre-plein mal cartographié, voie élargie) : jamais sur la chaussée.
  const onRoad = carriagewayIndex(roads);
  let o = 0;
  for (let k = 0; k < trees.length; k += 2) {
    const x = trees[k], z = trees[k + 1];
    if (onRoad(x, z, 0.4)) continue;
    out[o] = x; out[o + 1] = sampleHeight(g, x, z); out[o + 2] = z;
    out[o + 3] = 0.75 + hash01(Math.round(x * 7919 + z * 104729)) * 0.6;
    o += 4;
  }
  for (let k = 0; k < extra.length; k += 3, o += 4) {
    out[o] = extra[k]; out[o + 1] = sampleHeight(g, extra[k], extra[k + 1]); out[o + 2] = extra[k + 1];
    out[o + 3] = extra[k + 2];
  }
  return out.slice(0, o);
}

/** Couvert arboré lu sur l'orthophoto : (x, z) → [0, 1] (1 = houppier sombre et vert). */
export type CanopyFn = (x: number, z: number) => number;

/**
 * Peuple les espaces verts OSM (parcs, bois, fourrés) d'arbres : [x, z, échelle] × n.
 * Avec l'orthophoto, les arbres suivent le couvert réel (houppiers sombres) ; sans elle, densité par type.
 * Routes, bâtiments, eau et arbres déjà cartographiés sont évités.
 */
export function plantGreen(
  green: GreenArea[], roads: RoadData[], buildings: BuildingData[], mapped: number[],
  inWater: (x: number, z: number) => boolean, minX: number, minZ: number, size: number, canopy: CanopyFn | null,
): number[] {
  const out: number[] = [];
  if (!green.length) return out;
  const C = 2, N = Math.ceil(size / C);
  const blocked = new Uint8Array(N * N);
  const cell = (x: number, z: number) => {
    const cx = Math.floor((x - minX) / C), cz = Math.floor((z - minZ) / C);
    return cx < 0 || cz < 0 || cx >= N || cz >= N ? -1 : cz * N + cx;
  };
  const mark = (x: number, z: number, r: number) => {
    const c0x = Math.floor((x - r - minX) / C), c1x = Math.floor((x + r - minX) / C);
    const c0z = Math.floor((z - r - minZ) / C), c1z = Math.floor((z + r - minZ) / C);
    for (let cz = Math.max(0, c0z); cz <= Math.min(N - 1, c1z); cz++)
      for (let cx = Math.max(0, c0x); cx <= Math.min(N - 1, c1x); cx++) {
        const dx = minX + (cx + 0.5) * C - x, dz = minZ + (cz + 0.5) * C - z;
        if (dx * dx + dz * dz <= r * r) blocked[cz * N + cx] = 1;
      }
  };
  // Chaussées et chemins (marge pour les houppiers), bâtiments, arbres déjà présents.
  for (const r of roads) {
    const rad = r.w / 2 + (r.c >= ROAD_CLASS.pedestrian ? 1 : 2.5);
    for (let k = 0; k + 3 < r.pts.length; k += 2) {
      const ax = r.pts[k], az = r.pts[k + 1], dx = r.pts[k + 2] - ax, dz = r.pts[k + 3] - az;
      const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / C));
      for (let s = 0; s <= steps; s++) mark(ax + (dx * s) / steps, az + (dz * s) / steps, rad);
    }
  }
  for (const bd of buildings) {
    const p = bd.pts;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < p.length; k += 2) { x0 = Math.min(x0, p[k]); x1 = Math.max(x1, p[k]); z0 = Math.min(z0, p[k + 1]); z1 = Math.max(z1, p[k + 1]); }
    for (let z = z0 - 2; z <= z1 + 2; z += C) for (let x = x0 - 2; x <= x1 + 2; x += C) {
      const c = cell(x, z);
      if (c >= 0 && !blocked[c] && (pointInPolygon(x, z, p) || pointInPolygon(x + 2, z, p) || pointInPolygon(x - 2, z, p) || pointInPolygon(x, z + 2, p) || pointInPolygon(x, z - 2, p))) blocked[c] = 1;
    }
  }
  for (let k = 0; k < mapped.length; k += 2) mark(mapped[k], mapped[k + 1], 3.5);

  // Bois d'abord (plus denses), puis parcs, fourrés et pelouses.
  const order = [GREEN.wood, GREEN.park, GREEN.scrub, GREEN.grass];
  const SPACING = [8, 6.5, 4.5, 8];
  const MAX = 2500;
  for (const kind of order) {
    for (const a of green) {
      if (a.k !== kind) continue;
      const p = a.pts, sp = SPACING[kind];
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (let k = 0; k < p.length; k += 2) { x0 = Math.min(x0, p[k]); x1 = Math.max(x1, p[k]); z0 = Math.min(z0, p[k + 1]); z1 = Math.max(z1, p[k + 1]); }
      // Grille alignée sur le monde : continuité d'une tuile à l'autre.
      for (let gz = Math.floor(z0 / sp); gz * sp <= z1; gz++) for (let gx = Math.floor(x0 / sp); gx * sp <= x1; gx++) {
        if (out.length >= MAX * 3) return out;
        const h = gx * 73856093 ^ gz * 19349663;
        const x = (gx + 0.15 + hash01(h) * 0.7) * sp, z = (gz + 0.15 + hash01(h + 1) * 0.7) * sp;
        const c = cell(x, z);
        if (c < 0 || blocked[c] || !pointInPolygon(x, z, p) || inWater(x, z)) continue;
        const r = hash01(h + 2);
        let keep: boolean;
        if (canopy) {
          const v = canopy(x, z);
          keep = v > (kind === GREEN.wood ? 0.2 : 0.3) && r < 0.6 + v * 0.5;
        } else {
          keep = r < [0.35, 0.85, 0.7, 0][kind];
        }
        if (!keep) continue;
        const scale = kind === GREEN.scrub ? 0.45 + hash01(h + 3) * 0.3 : 0.9 + hash01(h + 3) * 0.6;
        out.push(Math.round(x * 10) / 10, Math.round(z * 10) / 10, Math.round(scale * 100) / 100);
        mark(x, z, kind === GREEN.scrub ? 2 : 3.5);
      }
    }
  }
  return out;
}

/** Accumulateur de triangles de collision. */
export class ColliderAcc {
  pos: number[] = [];
  idx: number[] = [];
  addGrid(t: GeomArrays) {
    const base = this.pos.length / 3;
    for (const v of t.position) this.pos.push(v);
    for (const i of t.index) this.idx.push(base + i);
  }
  quad(a: number[], b: number[], c: number[], d: number[]) {
    const base = this.pos.length / 3;
    this.pos.push(...a, ...b, ...c, ...d);
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  toArrays() {
    return { position: new Float32Array(this.pos), index: new Uint32Array(this.idx) };
  }
}

// ---------------------------------------------------------------------------
// Mobilier urbain (LOD proche) : lampadaires, potelets, feux tricolores, bancs.
// ---------------------------------------------------------------------------

export const PROP = { lamp: 0, bollard: 1, signal: 2, bench: 3, car: 4, bin: 5, rack: 6, hydrant: 7, shelter: 8 } as const;

/** Boîte de collision orientée (yaw autour de Y), de h0 à h1 au-dessus de y. */
function colliderBox(c: ColliderAcc, x: number, y: number, z: number, yaw: number, hx: number, hz: number, h0: number, h1: number) {
  const co = Math.cos(yaw), sn = Math.sin(yaw);
  const corner = (u: number, v: number, h: number) => [x + co * u + sn * v, y + h, z - sn * u + co * v];
  const pts4 = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]];
  for (let e = 0; e < 4; e++) {
    const [u0, v0] = pts4[e], [u1, v1] = pts4[(e + 1) % 4];
    c.quad(corner(u0, v0, h0), corner(u1, v1, h0), corner(u1, v1, h1), corner(u0, v0, h1));
  }
  c.quad(corner(-hx, -hz, h1), corner(hx, -hz, h1), corner(hx, hz, h1), corner(-hx, hz, h1));
}

/** Grille grossière des emprises de bâtiments, pour ne rien poser dans un immeuble. */
function buildingIndex(list: BuildingData[], cell = 16) {
  const map = new Map<string, number[]>();
  list.forEach((b, i) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < b.pts.length; k += 2) { x0 = Math.min(x0, b.pts[k]); x1 = Math.max(x1, b.pts[k]); z0 = Math.min(z0, b.pts[k + 1]); z1 = Math.max(z1, b.pts[k + 1]); }
    for (let cx = Math.floor(x0 / cell); cx <= Math.floor(x1 / cell); cx++) for (let cz = Math.floor(z0 / cell); cz <= Math.floor(z1 / cell); cz++) {
      const key = cx + ',' + cz;
      (map.get(key) ?? map.set(key, []).get(key)!).push(i);
    }
  });
  return (x: number, z: number, margin = 0.6) => {
    const ids = map.get(Math.floor(x / cell) + ',' + Math.floor(z / cell));
    if (!ids) return false;
    for (const i of ids) {
      const r = list[i].pts;
      if (pointInPolygon(x, z, r) || pointInPolygon(x + margin, z, r) || pointInPolygon(x - margin, z, r)
        || pointInPolygon(x, z + margin, r) || pointInPolygon(x, z - margin, r)) return true;
    }
    return false;
  };
}

/** Test « point sur une chaussée carrossable » (axe à moins de demi-largeur + marge), grille de 10 m. */
function carriagewayIndex(roads: RoadData[], cell = 10) {
  const segs: number[] = [];
  const map = new Map<string, number[]>();
  roads.forEach((r, ri) => {
    if (r.c > ROAD_CLASS.service) return;
    for (let k = 2; k < r.pts.length; k += 2) {
      const ax = r.pts[k - 2], az = r.pts[k - 1], bx = r.pts[k], bz = r.pts[k + 1], hw = r.w / 2;
      const id = segs.length;
      segs.push(ax, az, bx, bz, hw, ri);
      for (let cx = Math.floor((Math.min(ax, bx) - hw) / cell); cx <= Math.floor((Math.max(ax, bx) + hw) / cell); cx++)
        for (let cz = Math.floor((Math.min(az, bz) - hw) / cell); cz <= Math.floor((Math.max(az, bz) + hw) / cell); cz++) {
          const key = cx + ',' + cz;
          (map.get(key) ?? map.set(key, []).get(key)!).push(id);
        }
    }
  });
  /** Sur une chaussée (hors voie `skip`, pour les voitures garées le long de leur propre rue) ? */
  return (x: number, z: number, margin: number, skip = -1) => {
    for (const id of map.get(Math.floor(x / cell) + ',' + Math.floor(z / cell)) ?? []) {
      if (segs[id + 5] === skip) continue;
      const ax = segs[id], az = segs[id + 1], dx = segs[id + 2] - ax, dz = segs[id + 3] - az;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
      if (Math.hypot(ax + dx * t - x, az + dz * t - z) < segs[id + 4] + margin) return true;
    }
    return false;
  };
}

/** Instances [x, y, z, cap, type] × n. */
export function buildProps(roads: RoadData[], buildings: BuildingData[], g: HeightGrid, collider: ColliderAcc | null = null,
  bounds?: { minX: number; maxX: number; minZ: number; maxZ: number }, shelters: number[] = []): Float32Array {
  const out: number[] = [];
  const inBuilding = buildingIndex(buildings);
  const onRoad = carriagewayIndex(roads);
  let own = -1; // voie en cours (voitures garées : seule chaussée autorisée)
  const put = (x: number, z: number, yaw: number, type: number) => {
    if (inBuilding(x, z)) return;
    // Près du bord de la tuile : les voies voisines (découpées dans l'autre tuile) sont inconnues ici.
    const E = 4;
    if (bounds && (x < bounds.minX + E || x >= bounds.maxX - E || z < bounds.minZ + E || z >= bounds.maxZ - E)) return;
    // Mobilier : jamais sur une chaussée (carrefours, voie voisine qui croise le trottoir…) ;
    // voitures garées : jamais sur une autre voie que la leur.
    if (type === PROP.car ? onRoad(x, z, 1.0, own) : onRoad(x, z, 0.1)) return;
    out.push(x, sampleHeight(g, x, z), z, yaw, type);
  };
  // Carrefours : sommets partagés par au moins deux voies principales (jusqu'aux rues tertiaires).
  const nodes = new Map<string, Set<number>>();
  const ekey = (x: number, z: number) => Math.round(x * 2) + ',' + Math.round(z * 2);
  roads.forEach((r, ri) => {
    if (r.b || r.c < ROAD_CLASS.primary || r.c > ROAD_CLASS.tertiary) return;
    for (let k = 0; k < r.pts.length; k += 2) { const key = ekey(r.pts[k], r.pts[k + 1]); (nodes.get(key) ?? nodes.set(key, new Set()).get(key)!).add(ri); }
  });
  // Tous les carrefours (jusqu'aux rues résidentielles) : aucune voiture garée à moins de 13 m.
  const allNodes = new Map<string, number>();
  const jcell = new Map<string, number[]>();
  roads.forEach((r) => {
    if (r.b || r.c > ROAD_CLASS.service) return;
    for (let k = 0; k < r.pts.length; k += 2) { const key = ekey(r.pts[k], r.pts[k + 1]); allNodes.set(key, (allNodes.get(key) ?? 0) + 1); }
  });
  roads.forEach((r) => {
    if (r.b || r.c > ROAD_CLASS.service) return;
    for (let k = 0; k < r.pts.length; k += 2) {
      if ((allNodes.get(ekey(r.pts[k], r.pts[k + 1])) ?? 0) < 2) continue;
      const ck = Math.floor(r.pts[k] / 20) + ',' + Math.floor(r.pts[k + 1] / 20);
      (jcell.get(ck) ?? jcell.set(ck, []).get(ck)!).push(r.pts[k], r.pts[k + 1]);
    }
  });
  const junctionNear = (x: number, z: number) => {
    const cx = Math.floor(x / 20), cz = Math.floor(z / 20);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const l = jcell.get(cx + dx + ',' + (cz + dz));
      if (l) for (let k = 0; k < l.length; k += 2) if (Math.hypot(l[k] - x, l[k + 1] - z) < 13) return true;
    }
    return false;
  };
  roads.forEach((r, ri) => {
    if (r.b || r.c < ROAD_CLASS.primary || r.c > ROAD_CLASS.residential) return;
    own = ri;
    const p = r.pts;
    const off = r.w / 2 + 0.55; // en bord de trottoir, côté chaussée
    const lampStep = r.c <= ROAD_CLASS.secondary ? 24 : 30;
    const rnd = (k: number) => hash01(ri * 7919 + k * 104729);
    const bollards = r.c >= ROAD_CLASS.tertiary && rnd(1) < 0.45;
    let dist = rnd(2) * lampStep, next = dist, nextBench = 18 + rnd(3) * 30, nextBol = 3, nextKit = 10 + rnd(4) * 30;
    for (let k = 2; k < p.length; k += 2) {
      const ax = p[k - 2], az = p[k - 1], bx = p[k], bz = p[k + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const tx = (bx - ax) / len, tz = (bz - az) / len, nx = -tz, nz = tx;
      const yaw = Math.atan2(tx, tz);
      while (next <= dist + len) {
        const t = next - dist, x = ax + tx * t, z = az + tz * t;
        const side = Math.floor(next / lampStep) % 2 ? 1 : -1;
        put(x + nx * off * side, z + nz * off * side, yaw + (side > 0 ? Math.PI / 2 : -Math.PI / 2), PROP.lamp);
        next += lampStep;
      }
      while (nextBench <= dist + len) {
        const t = nextBench - dist, x = ax + tx * t, z = az + tz * t, o = r.w / 2 + SIDEWALK - 0.6;
        const side = rnd(nextBench) < 0.5 ? 1 : -1;
        if (r.c <= ROAD_CLASS.tertiary) put(x + nx * o * side, z + nz * o * side, yaw + (side > 0 ? Math.PI / 2 : -Math.PI / 2), PROP.bench);
        nextBench += 45 + rnd(nextBench + 1) * 40;
      }
      // Corbeilles, arceaux vélo et bornes incendie (kit CC0), en bord de trottoir.
      while (nextKit <= dist + len) {
        const t = nextKit - dist, x = ax + tx * t, z = az + tz * t;
        const side = rnd(nextKit + 5) < 0.5 ? 1 : -1, face = yaw + (side > 0 ? Math.PI / 2 : -Math.PI / 2);
        const pick = rnd(nextKit + 9);
        if (pick < 0.5) put(x + nx * (r.w / 2 + 0.7) * side, z + nz * (r.w / 2 + 0.7) * side, face, PROP.bin);
        else if (pick < 0.72) put(x + nx * (r.w / 2 + 0.8) * side, z + nz * (r.w / 2 + 0.8) * side, face, PROP.hydrant);
        else if (r.c >= ROAD_CLASS.secondary) put(x + nx * (r.w / 2 + 1.1) * side, z + nz * (r.w / 2 + 1.1) * side, face + Math.PI / 2, PROP.rack);
        nextKit += 35 + rnd(nextKit + 3) * 45;
      }
      if (bollards) {
        while (nextBol <= dist + len) {
          const t = nextBol - dist, x = ax + tx * t, z = az + tz * t, o = r.w / 2 + 0.3;
          put(x + nx * o, z + nz * o, yaw, PROP.bollard);
          put(x - nx * o, z - nz * o, yaw, PROP.bollard);
          // Rangées de potelets (≈ 12 m) séparées par des trouées (entrées d'immeubles, passages).
          nextBol += Math.floor(nextBol / 12) % 3 === 2 ? 24 : 1.7;
        }
      } else nextBol = dist + len;
      dist += len;
    }
    // Voitures garées le long du trottoir (rues secondaires à résidentielles), loin des carrefours.
    // Rue trop étroite (largeur OSM estimée) : une voiture garée y bloquerait la moitié de la chaussée.
    if (r.c >= ROAD_CLASS.secondary && r.w >= 6) {
      const both = r.w >= 9;
      const off2 = r.w / 2 - 0.95;
      let d0 = 0;
      for (let k = 2; k < p.length; k += 2) {
        const ax = p[k - 2], az = p[k - 1], bx = p[k], bz = p[k + 1];
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 14) { d0 += len; continue; }
        const tx = (bx - ax) / len, tz = (bz - az) / len, nx = -tz, nz = tx;
        const yaw = Math.atan2(tx, tz);
        for (let t = 9; t < len - 9; t += 5.6) {
          for (const side of both ? [1, -1] : [-1]) {
            if (rnd(Math.floor((d0 + t) * 3) + side * 7) < 0.32) continue;
            const x = ax + tx * t + nx * off2 * side, z = az + tz * t + nz * off2 * side;
            if (junctionNear(x, z)) continue;
            const before = out.length;
            put(x, z, yaw + (side > 0 ? Math.PI : 0) + (rnd(k + t) - 0.5) * 0.05, PROP.car);
            if (collider && out.length > before) {
              const y = out[out.length - 4];
              const c = Math.cos(yaw), sn = Math.sin(yaw);
              const corner = (u: number, v: number, h: number) => [x + c * u + sn * v, y + h, z - sn * u + c * v];
              const hx = 0.86, hz = 2.1, h0 = 0.25, h1 = 1.35;
              const pts4 = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]];
              for (let e = 0; e < 4; e++) {
                const [u0, v0] = pts4[e], [u1, v1] = pts4[(e + 1) % 4];
                collider.quad(corner(u0, v0, h0), corner(u1, v1, h0), corner(u1, v1, h1), corner(u0, v0, h1));
              }
              collider.quad(corner(-hx, -hz, h1), corner(hx, -hz, h1), corner(hx, hz, h1), corner(-hx, hz, h1));
            }
          }
        }
        d0 += len;
      }
    }

    // Feux tricolores aux carrefours des grands axes, à droite avant la ligne d'arrêt (chaque approche).
    if (r.c <= ROAD_CLASS.secondary) {
      const n = p.length / 2;
      for (let k = 0; k < n; k++) {
        if ((nodes.get(ekey(p[k * 2], p[k * 2 + 1]))?.size ?? 0) < 2) continue;
        for (const kk of [k - 1, k + 1]) {
          if (kk < 0 || kk >= n || (r.o && kk > k)) continue;
          const ex = p[k * 2], ez = p[k * 2 + 1];
          let dx = ex - p[kk * 2], dz = ez - p[kk * 2 + 1];
          const l = Math.hypot(dx, dz);
          if (l < 10) continue;
          dx /= l; dz /= l;
          const a = 9, b = r.w / 2 + 0.6;
          put(ex - dx * a - dz * b, ez - dz * a + dx * b, Math.atan2(-dx, -dz), PROP.signal);
        }
      }
    }
  });
  // Abris voyageurs aux positions réelles (Métropole de Lyon) : parallèles à la voie la plus proche, ouverts vers elle.
  for (let k = 0; k < shelters.length; k += 2) {
    const sx = shelters[k], sz = shelters[k + 1];
    let best = 20, bx = 0, bz = 0, btx = 0, btz = 0, bw = 0;
    for (const r of roads) {
      if (r.b || r.c > ROAD_CLASS.service) continue;
      for (let m = 2; m < r.pts.length; m += 2) {
        const ax = r.pts[m - 2], az = r.pts[m - 1], dx = r.pts[m] - ax, dz = r.pts[m + 1] - az, l2 = dx * dx + dz * dz || 1;
        const t = Math.min(1, Math.max(0, ((sx - ax) * dx + (sz - az) * dz) / l2));
        const d = Math.hypot(sx - ax - dx * t, sz - az - dz * t);
        if (d < best) { const l = Math.sqrt(l2); best = d; bx = ax + dx * t; bz = az + dz * t; btx = dx / l; btz = dz / l; bw = r.w; }
      }
    }
    if (best >= 20) continue;
    let nx = -btz, nz = btx;
    if ((sx - bx) * nx + (sz - bz) * nz < 0) { nx = -nx; nz = -nz; }
    const off = bw / 2 + 1.6;
    const x = bx + nx * off, z = bz + nz * off, yaw = Math.atan2(-nx, -nz);
    const before = out.length;
    put(x, z, yaw, PROP.shelter);
    if (collider && out.length > before) colliderBox(collider, x, out[out.length - 4], z, yaw, 2.3, 0.7, 0, 2.6);
  }
  return new Float32Array(out);
}

// ---------------------------------------------------------------------------
// Clôtures OSM (grilles, murs, haies) et végétation basse des parcs.
// ---------------------------------------------------------------------------

// Parc de la Tête d'Or : porte des Enfants du Rhône (OSM way 444795114, segment principal de la grille)
// et groupe « Centauresse et Faune » (A. Courtet, 1849) juste derrière, sur son massif de fleurs ovale.
const GATE_A = lonLatToLocal(4.8451414, 45.7773245), GATE_B = lonLatToLocal(4.84527, 45.7771652);
const STATUE = lonLatToLocal(4.845693, 45.7774577); // OSM node 1688857918, au centre du massif (way 906810867)
export const PARK_GATE = {
  x: (GATE_A[0] + GATE_B[0]) / 2, z: (GATE_A[1] + GATE_B[1]) / 2,
  /** Axe de la grille (unitaire), de A vers B. */
  ux: (GATE_B[0] - GATE_A[0]) / Math.hypot(GATE_B[0] - GATE_A[0], GATE_B[1] - GATE_A[1]),
  uz: (GATE_B[1] - GATE_A[1]) / Math.hypot(GATE_B[0] - GATE_A[0], GATE_B[1] - GATE_A[1]),
};
export const PARK_STATUE = { x: STATUE[0], z: STATUE[1], yaw: Math.atan2(PARK_GATE.x - STATUE[0], PARK_GATE.z - STATUE[1]) };
/** Lieux traités à part (modèle dédié) : pas de clôture générique dans ce rayon. */
export const LANDMARK_CLEAR: [number, number, number][] = [[PARK_GATE.x, PARK_GATE.z, 10.6]];
/** Pas d'arbre sur le massif de la statue ni dans la porte. */
const PAIX_JUSTICE = lonLatToLocal(4.8475047, 45.7794036);
export const TREE_CLEAR: [number, number, number][] = [[PARK_STATUE.x, PARK_STATUE.z, 12], [PARK_GATE.x, PARK_GATE.z, 11], [PAIX_JUSTICE[0], PAIX_JUSTICE[1], 7]];
export function clearTrees(trees: Float32Array): Float32Array {
  const keep: number[] = [];
  for (let k = 0; k < trees.length; k += 4) {
    if (TREE_CLEAR.some(([x, z, r]) => Math.hypot(trees[k] - x, trees[k + 2] - z) < r)) continue;
    for (let i = 0; i < 4; i++) keep.push(trees[k + i]);
  }
  return keep.length === trees.length ? trees : new Float32Array(keep);
}

export interface BarrierGeoms {
  iron: GeomArrays | null; wall: GeomArrays | null; hedge: GeomArrays | null;
  /** Ornements dorés et verre des lanternes (portes monumentales). */
  gold: GeomArrays | null; glass: GeomArrays | null;
}
/** Monuments posés côté rendu (modèle glTF) : [id, x, y, z, cap] × n. id 0 = Centauresse et Faune. */
export const LANDMARK_ID = { centauresse: 0, depart: 1, guerre: 2, paixJustice: 3 } as const;

const inTile = (x: number, z: number, minX: number, minZ: number, size: number) => x >= minX && x < minX + size && z >= minZ && z < minZ + size;

/** Pavé orienté sur l'axe (ux, uz) : t le long de l'axe, n vers l'intérieur. */
function box(geo: Geom, cx: number, cz: number, ux: number, uz: number, t: number, n: number, hw: number, hd: number,
  y0: number, y1: number, color: number[], info: number[]) {
  addStack(geo, cx + ux * t - uz * n, cz + uz * t + ux * n, Math.atan2(uz, ux), hw, hd, y0, y1, color, info);
}

/** Panneau de ferronnerie dans le plan de l'axe, entre t0 et t1, de y0 jusqu'au profil top(t) (hauteur dans color.r). */
function ironPanel(geo: Geom, cx: number, cz: number, ux: number, uz: number, n: number, t0: number, t1: number, y0: number,
  top: (t: number) => number, info: number[]) {
  const N = Math.max(1, Math.ceil((t1 - t0) / 0.25));
  let prev = -1, prevTop = -1;
  for (let k = 0; k <= N; k++) {
    const t = t0 + ((t1 - t0) * k) / N, h = top(t);
    const x = cx + ux * t - uz * n, z = cz + uz * t + ux * n;
    const c = [h, 0, 0];
    const lo = geo.vert(x, y0 - 0.3, z, -uz, 0, ux, t, -0.3, c, info);
    const hi = geo.vert(x, y0 + h, z, -uz, 0, ux, t, h, c, info);
    if (k) geo.quad(prev, lo, hi, prevTop);
    prev = lo; prevTop = hi;
  }
}

/**
 * Porte des Enfants du Rhône (1901) : trois baies de ferronnerie vert sombre (grande porte centrale sous un arc
 * couronné d'un médaillon doré, deux portillons), piliers de pierre à corniche surmontés de lanternes.
 */
function buildParkGate(out: { iron: Geom; wall: Geom; gold: Geom; glass: Geom }, g: HeightGrid, collider: ColliderAcc | null) {
  const { x: cx, z: cz, ux, uz } = PARK_GATE;
  const y = sampleHeight(g, cx, cz);
  const info = [0, 0, 0, 0];
  const stone = [0.84, 0.8, 0.72], gilt = [1, 0.78, 0.34];
  const yaw = Math.atan2(uz, ux);
  // Piliers : centraux (larges, hauts) et extérieurs.
  for (const [t, hw, h] of [[-4.4, 0.62, 4.3], [4.4, 0.62, 4.3], [-9.7, 0.5, 3.7], [9.7, 0.5, 3.7]]) {
    box(out.wall, cx, cz, ux, uz, t, 0, hw + 0.08, hw + 0.08, y - 0.3, y + 0.45, stone, info); // socle
    box(out.wall, cx, cz, ux, uz, t, 0, hw, hw, y + 0.45, y + h - 0.35, stone, info);
    box(out.wall, cx, cz, ux, uz, t, 0, hw + 0.12, hw + 0.12, y + h - 0.35, y + h - 0.15, stone, info); // corniche
    box(out.wall, cx, cz, ux, uz, t, 0, hw - 0.1, hw - 0.1, y + h - 0.15, y + h + 0.05, stone, info);
    // Lanterne : fût de fonte, cage vitrée, chapeau et pointe dorée.
    const top = y + h + 0.05, lh = hw > 0.55 ? 1 : 0.85;
    box(out.iron, cx, cz, ux, uz, t, 0, 0.16, 0.16, top, top + 0.25, [0, 0, 0], info);
    box(out.iron, cx, cz, ux, uz, t, 0, 0.06, 0.06, top + 0.25, top + 1.1 * lh, [0, 0, 0], info);
    box(out.glass, cx, cz, ux, uz, t, 0, 0.22, 0.22, top + 1.1 * lh, top + 1.75 * lh, [1, 0.8, 0.5], info);
    box(out.iron, cx, cz, ux, uz, t, 0, 0.27, 0.27, top + 1.75 * lh, top + 1.85 * lh, [0, 0, 0], info);
    box(out.gold, cx, cz, ux, uz, t, 0, 0.09, 0.09, top + 1.85 * lh, top + 2.1 * lh, gilt, info);
    box(out.gold, cx, cz, ux, uz, t, 0, 0.26, 0.26, top + 1.06 * lh, top + 1.1 * lh, gilt, info);
    collider && colliderBox(collider, cx + ux * t, y, cz + uz * t, Math.atan2(ux, uz), hw + 0.12, hw + 0.12, -0.3, h);
  }
  // Grande porte : vantaux de 3,6 m, couronnement en arc jusqu'à 7 m (avec doublure de la lisse en or).
  const crown = (t: number) => 3.6 + 3.4 * Math.cos((Math.PI / 2) * Math.min(1, Math.abs(t) / 3.8)) ** 0.8;
  ironPanel(out.iron, cx, cz, ux, uz, 0, -3.8, 3.8, y, crown, info);
  ironPanel(out.iron, cx, cz, ux, uz, 0, 4.98, 9.12, y, (t) => 2.9 + 0.45 * Math.sin(Math.PI * (t - 4.98) / 4.14), info);
  ironPanel(out.iron, cx, cz, ux, uz, 0, -9.12, -4.98, y, (t) => 2.9 + 0.45 * Math.sin(Math.PI * (t + 9.12) / 4.14), info);
  // Frise dorée sur la traverse des vantaux, montant central, médaillon aux armes de la ville.
  box(out.gold, cx, cz, ux, uz, 0, 0, 3.8, 0.05, y + 3.5, y + 3.66, gilt, info);
  box(out.gold, cx, cz, ux, uz, 0, 0, 0.05, 0.05, y, y + 3.6, gilt, info);
  for (let k = 0; k < 24; k++) {
    // Médaillon : disque de 1,3 m (facettes) dans le plan de la grille, à 5,2 m.
    const a0 = (k / 24) * Math.PI * 2, a1 = ((k + 1) / 24) * Math.PI * 2, R = 0.65, my = y + 5.15;
    for (const n of [0.06, -0.06]) {
      const P = (a: number, r: number) => [cx + ux * Math.cos(a) * r - uz * n, my + Math.sin(a) * r, cz + uz * Math.cos(a) * r + ux * n];
      const c0 = out.gold.vert(cx - uz * n, my, cz + ux * n, -uz * Math.sign(n), 0, ux * Math.sign(n), 0, 0, gilt, info);
      const p0 = P(a0, R), p1 = P(a1, R);
      const v0 = out.gold.vert(p0[0], p0[1], p0[2], -uz * Math.sign(n), 0, ux * Math.sign(n), 0, 0, gilt, info);
      const v1 = out.gold.vert(p1[0], p1[1], p1[2], -uz * Math.sign(n), 0, ux * Math.sign(n), 0, 0, gilt, info);
      if (n > 0) out.gold.tri(c0, v1, v0); else out.gold.tri(c0, v0, v1);
    }
  }
  // Rosaces dorées sur les vantaux et les portillons.
  for (const t of [-2.85, -0.95, 0.95, 2.85, -7.05, 7.05]) box(out.gold, cx, cz, ux, uz, t, 0, 0.16, 0.04, y + 1.6, y + 1.92, gilt, info);
  collider?.quad([cx - ux * 9.7, y - 0.3, cz - uz * 9.7], [cx + ux * 9.7, y - 0.3, cz + uz * 9.7], [cx + ux * 9.7, y + 3, cz + uz * 9.7], [cx - ux * 9.7, y + 3, cz - uz * 9.7]);
  void yaw;
}

/** Socle du groupe sculpté et massif de fleurs ovale ; renvoie la position du modèle et les fleurs. */
function buildStatueBase(wall: Geom, g: HeightGrid, collider: ColliderAcc | null, flowers: number[]): number[] {
  const { x, z, yaw } = PARK_STATUE;
  const y = sampleHeight(g, x, z), info = [0, 0, 0, 0];
  const stone = [0.8, 0.77, 0.7];
  const ux = Math.cos(-yaw), uz = Math.sin(-yaw);
  // Soubassement de pierre ; le scan comporte lui-même la partie haute du piédestal.
  box(wall, x, z, ux, uz, 0, 0, 1.3, 1.0, y - 0.3, y + 0.25, stone, info);
  box(wall, x, z, ux, uz, 0, 0, 1.12, 0.84, y + 0.25, y + 0.85, stone, info);
  box(wall, x, z, ux, uz, 0, 0, 1.2, 0.92, y + 0.85, y + 0.95, stone, info);
  collider && colliderBox(collider, x, y, z, Math.atan2(ux, uz), 1.2, 0.95, -0.3, 2.4);
  // Le massif de fleurs vient d'OSM (landuse=flowerbed) : planté par plantShrubs.
  void flowers;
  return [LANDMARK_ID.centauresse, x, y + 0.95, z, yaw];
}

// Île du Souvenir (T. Garnier, 1924-1930), relevé OSM : esplanade NO → SE bordée de murs, quatre bas-reliefs
// dans les murs (nœuds OSM 11594802627-30), cénotaphe (J.-B. et A. Larrivé) sur sa plateforme au bout de l'axe.
const ISLE_O = [1488.6, -2485.5], ISLE_U = [0.7095, -0.7047], ISLE_N = [0.7047, 0.7095];
const isle = (along: number, perp: number): [number, number] =>
  [ISLE_O[0] + ISLE_U[0] * along + ISLE_N[0] * perp, ISLE_O[1] + ISLE_U[1] * along + ISLE_N[1] * perp];
/** Ensemble pour la Paix et la Justice (X. de la Fraissinette, 1996), OSM node 1688883901. */

/** Prisme (polygone horizontal extrudé) : murs latéraux, dessus. */
function prism(geo: Geom, ring: number[][], y0: number, y1: number, color: number[], info: number[]) {
  let cx = 0, cz = 0;
  for (const [x, z] of ring) { cx += x / ring.length; cz += z / ring.length; }
  for (let k = 0; k < ring.length; k++) {
    const p = ring[k], q = ring[(k + 1) % ring.length];
    faceToward(geo, [[p[0], y0, p[1]], [q[0], y0, q[1]], [q[0], y1, q[1]], [p[0], y1, p[1]]], (p[0] + q[0]) / 2 - cx, (p[1] + q[1]) / 2 - cz, color, info);
  }
  upFace(geo, ring.map(([x, z]) => [x, y1, z]), color, info);
}

function buildMemorial(geo: Geom, g: HeightGrid, collider: ColliderAcc | null, minX: number, minZ: number, size: number): number[] {
  const out: number[] = [], info = [0, 0, 0, 0];
  const stone = [0.86, 0.83, 0.76];
  const yaw = Math.atan2(ISLE_U[0], ISLE_U[1]);
  // Murs des noms : de part et d'autre de l'esplanade, en tronçons de 4 m (chacun dans sa tuile).
  for (const side of [1, -1]) for (let a = 6; a < 76; a += 4) {
    const [x, z] = isle(a + 2, side * 11.9);
    if (!inTile(x, z, minX, minZ, size)) continue;
    const y = sampleHeight(g, x, z);
    box(geo, x, z, ISLE_U[0], ISLE_U[1], 0, 0, 2.02, 0.35, y - 0.4, y + 2.2, stone, info);
    box(geo, x, z, ISLE_U[0], ISLE_U[1], 0, 0, 2.02, 0.45, y + 2.2, y + 2.4, stone.map((v) => v * 1.04), info);
    collider && colliderBox(collider, x, y, z, Math.atan2(-ISLE_U[1], ISLE_U[0]), 2.0, 0.35, -0.4, 2.4);
  }
  // Bas-reliefs (scans pour Le Départ et La Guerre ; La Paix et La Victoire : panneaux en attente d'un modèle libre).
  const reliefs: [number, number, number][] = [[21, 1, LANDMARK_ID.depart], [59.2, 1, LANDMARK_ID.guerre], [20.9, -1, -1], [59.1, -1, -1]];
  for (const [a, side, id] of reliefs) {
    const [x, z] = isle(a, side * 11.35);
    if (!inTile(x, z, minX, minZ, size)) continue;
    const y = sampleHeight(g, x, z);
    const face = Math.atan2(-ISLE_N[0] * side, -ISLE_N[1] * side);
    box(geo, x, z, ISLE_U[0], ISLE_U[1], 0, -side * 0.05, 3.1, 0.25, y - 0.3, y + 0.45, stone, info); // socle
    // Mur d'adossement plus haut que les murs des noms, avec corniche.
    const [wx, wz] = isle(a, side * 11.95);
    box(geo, wx, wz, ISLE_U[0], ISLE_U[1], 0, 0, 3.3, 0.4, y - 0.3, y + 4.4, stone, info);
    box(geo, wx, wz, ISLE_U[0], ISLE_U[1], 0, 0, 3.45, 0.5, y + 4.4, y + 4.65, stone, info);
    if (id >= 0) out.push(id, x, y + 0.45, z, face);
    else box(geo, x, z, ISLE_U[0], ISLE_U[1], 0, 0, 2.8, 0.2, y + 0.45, y + 3.2, stone.map((v) => v * 0.97), info);
  }
  // Cénotaphe : tambour circulaire gravé, puis la dalle drapée portée par six figures (volume sculpté simplifié).
  const [cx, cz] = isle(87.6, 0);
  if (inTile(cx, cz, minX, minZ, size)) {
    const y = sampleHeight(g, cx, cz);
    const ring = (r: number) => Array.from({ length: 32 }, (_, k) => [cx + Math.cos((k / 32) * Math.PI * 2) * r, cz + Math.sin((k / 32) * Math.PI * 2) * r]);
    prism(geo, ring(7.5), y - 0.5, y + 0.25, stone.map((v) => v * 0.95), info); // plateforme
    prism(geo, ring(3.9), y + 0.25, y + 0.55, stone, info);
    prism(geo, ring(3.6), y + 0.55, y + 2.1, stone, info);
    prism(geo, ring(3.75), y + 2.1, y + 2.3, stone, info);
    // Groupe des porteurs : masse drapée qui s'évase vers la dalle, trois figures en relief sur chaque face.
    const ux = Math.cos(-yaw), uz = Math.sin(-yaw), white = [0.92, 0.9, 0.86];
    for (let k = 0; k < 4; k++) {
      const f = k / 3;
      box(geo, cx, cz, ux, uz, 0, 0, 1.7 + f * 0.6, 1.1 + f * 0.3, y + 2.3 + k * 0.92, y + 3.22 + k * 0.92, white, info);
    }
    for (const n of [1, -1]) for (const t of [-1.25, 0, 1.25]) {
      box(geo, cx, cz, ux, uz, t, n * (1.2 + Math.abs(t) * 0.05), 0.3, 0.2, y + 2.3, y + 5.0, white.map((v) => v * 0.97), info);
      box(geo, cx, cz, ux, uz, t, n * (1.25 + Math.abs(t) * 0.05), 0.17, 0.17, y + 5.0, y + 5.4, white.map((v) => v * 0.97), info); // têtes
    }
    box(geo, cx, cz, ux, uz, 0, 0, 2.45, 1.5, y + 5.95, y + 6.25, white, info); // dalle
    box(geo, cx, cz, ux, uz, 0, 0.12, 2.35, 1.38, y + 6.25, y + 6.55, white.map((v) => v * 1.02), info); // linceul bombé
    for (const t of [2.38, -2.38]) box(geo, cx, cz, ux, uz, t, 0, 0.12, 1.45, y + 3.6, y + 6.2, white, info); // pans du linceul
    collider && colliderBox(collider, cx, y, cz, 0, 3.6, 3.6, -0.5, 6.3);
  }
  if (inTile(PAIX_JUSTICE[0], PAIX_JUSTICE[1], minX, minZ, size)) {
    out.push(LANDMARK_ID.paixJustice, PAIX_JUSTICE[0], sampleHeight(g, PAIX_JUSTICE[0], PAIX_JUSTICE[1]), PAIX_JUSTICE[1], 0);
  }
  void yaw;
  return out;
}

/** Monuments du parc présents dans la tuile : géométrie (ajoutée aux clôtures), fleurs, et modèles à poser. */
export function buildLandmarks(geoms: { iron: Geom; wall: Geom; gold: Geom; glass: Geom }, g: HeightGrid, collider: ColliderAcc | null,
  minX: number, minZ: number, size: number, flowers: number[]): number[] {
  const out: number[] = [];
  if (inTile(PARK_GATE.x, PARK_GATE.z, minX, minZ, size)) buildParkGate(geoms, g, collider);
  if (inTile(PARK_STATUE.x, PARK_STATUE.z, minX, minZ, size)) out.push(...buildStatueBase(geoms.wall, g, collider, flowers));
  out.push(...buildMemorial(geoms.wall, g, collider, minX, minZ, size));
  return out;
}

/**
 * Grilles (plan vertical à barreaux découpés par le shader ; hauteur dans color.r), murs et haies (volumes).
 * Ouvertes au passage des chaussées et autour des portails ; collisions sur l'axe.
 */
export function buildBarriers(bars: BarrierData[], gates: number[], roads: RoadData[], g: HeightGrid,
  collider: ColliderAcc | null, tile: { minX: number; minZ: number; size: number; flowers: number[]; landmarks: number[] },
  clear: [number, number, number][] = LANDMARK_CLEAR): BarrierGeoms {
  const iron = new Geom(), wall = new Geom(), hedge = new Geom(), gold = new Geom(), glass = new Geom();
  tile.landmarks.push(...buildLandmarks({ iron, wall, gold, glass }, g, collider, tile.minX, tile.minZ, tile.size, tile.flowers));
  const onRoad = carriagewayIndex(roads);
  const blocked = (x: number, z: number) => {
    if (onRoad(x, z, 0.4)) return true;
    for (let k = 0; k < gates.length; k += 2) if (Math.hypot(gates[k] - x, gates[k + 1] - z) < 2.2) return true;
    for (const [cx, cz, r] of clear) if (Math.hypot(cx - x, cz - z) < r) return true;
    return false;
  };
  const info = [0, 0, 0, 0];
  for (const b of bars) {
    const H = b.h ?? [1.9, 2.0, 1.4][b.k];
    const T = [0, 0.4, 0.9][b.k];
    const geo = [iron, wall, hedge][b.k];
    const p = densify(b.pts, 1);
    let u = 0;
    for (let k = 2; k < p.length; k += 2) {
      const ax = p[k - 2], az = p[k - 1], bx = p[k], bz = p[k + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.05) continue;
      const u0 = u;
      u += len;
      if (blocked(ax, az) || blocked(bx, bz) || blocked((ax + bx) / 2, (az + bz) / 2)) continue;
      const ya = sampleHeight(g, ax, az), yb = sampleHeight(g, bx, bz);
      const nx = -(bz - az) / len, nz = (bx - ax) / len;
      if (b.k === BARRIER.railings) {
        const c = [H, 0, 0];
        const v0 = geo.vert(ax, ya - 0.3, az, nx, 0, nz, u0, -0.3, c, info);
        const v1 = geo.vert(bx, yb - 0.3, bz, nx, 0, nz, u, -0.3, c, info);
        const v2 = geo.vert(bx, yb + H, bz, nx, 0, nz, u, H, c, info);
        const v3 = geo.vert(ax, ya + H, az, nx, 0, nz, u0, H, c, info);
        geo.quad(v0, v1, v2, v3);
      } else {
        // Volume : deux faces, dessus ; haie légèrement bombée (dessus arrondi par deux pans).
        const h = T / 2, c = b.k === BARRIER.hedge ? [0.16, 0.26, 0.1] : [0.62, 0.58, 0.52];
        const side = (s: number) => {
          const ox = nx * h * s, oz = nz * h * s;
          const a0 = geo.vert(ax + ox, ya - 0.3, az + oz, nx * s, 0, nz * s, u0, -0.3, c, info);
          const b0 = geo.vert(bx + ox, yb - 0.3, bz + oz, nx * s, 0, nz * s, u, -0.3, c, info);
          const b1 = geo.vert(bx + ox, yb + H, bz + oz, nx * s, 0, nz * s, u, H, c, info);
          const a1 = geo.vert(ax + ox, ya + H, az + oz, nx * s, 0, nz * s, u0, H, c, info);
          if (s > 0) geo.quad(b0, a0, a1, b1); else geo.quad(a0, b0, b1, a1);
        };
        side(1); side(-1);
        const top = b.k === BARRIER.hedge ? 0.25 : 0;
        const ta = geo.vert(ax + nx * h, ya + H, az + nz * h, nx * 0.5, 0.86, nz * 0.5, u0, H, c, info);
        const tb = geo.vert(bx + nx * h, yb + H, bz + nz * h, nx * 0.5, 0.86, nz * 0.5, u, H, c, info);
        const ma = geo.vert(ax, ya + H + top, az, 0, 1, 0, u0, H + h, c, info);
        const mb = geo.vert(bx, yb + H + top, bz, 0, 1, 0, u, H + h, c, info);
        const sa = geo.vert(ax - nx * h, ya + H, az - nz * h, -nx * 0.5, 0.86, -nz * 0.5, u0, H, c, info);
        const sb = geo.vert(bx - nx * h, yb + H, bz - nz * h, -nx * 0.5, 0.86, -nz * 0.5, u, H, c, info);
        geo.quad(ta, ma, mb, tb);
        geo.quad(ma, sa, sb, mb);
      }
      collider?.quad([ax, ya - 0.3, az], [bx, yb - 0.3, bz], [bx, yb + Math.min(H, 2.5), bz], [ax, ya + Math.min(H, 2.5), az]);
    }
  }
  // Piliers de pierre de part et d'autre des portails situés sur un mur ou une grille.
  for (let k = 0; k < gates.length; k += 2) {
    const gx = gates[k], gz = gates[k + 1];
    let best = 4, tx = 1, tz = 0;
    for (const b of bars) for (let m = 2; m < b.pts.length; m += 2) {
      const ax = b.pts[m - 2], az = b.pts[m - 1], dx = b.pts[m] - ax, dz = b.pts[m + 1] - az, l2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((gx - ax) * dx + (gz - az) * dz) / l2));
      const d = Math.hypot(ax + dx * t - gx, az + dz * t - gz);
      if (d < best && b.k !== BARRIER.hedge) { best = d; const l = Math.sqrt(l2); tx = dx / l; tz = dz / l; }
    }
    if (best >= 4 || clear.some(([cx, cz, r]) => Math.hypot(cx - gx, cz - gz) < r)) continue;
    for (const s of [1, -1]) {
      const px = gx + tx * 2.4 * s, pz = gz + tz * 2.4 * s, y = sampleHeight(g, px, pz);
      addStack(wall, px, pz, Math.atan2(tz, tx), 0.55, 0.55, y - 0.3, y + 2.5, [0.66, 0.62, 0.55], info);
      collider && colliderBox(collider, px, y, pz, Math.atan2(tx, tz), 0.3, 0.3, -0.3, 2.5);
    }
  }
  return { iron: iron.toArrays(), wall: wall.toArrays(), hedge: hedge.toArrays(), gold: gold.toArrays(), glass: glass.toArrays() };
}

/** Plantes basses : [x, y, z, cap, échelle, modèle] × n. Modèles : voir SHRUB_MODELS (render/vegetation.ts). */
export const SHRUB = { shrubBig: 0, shrubSmall: 1, shrubLow: 2, fern: 3, sorrel: 4, weed: 5, rose: 6, flower: 7 } as const;

/**
 * Végétation basse des espaces verts OSM : arbustes au pied des arbres et en lisière, fougères sous bois,
 * rosiers en rangs serrés dans les roseraies, massifs de fleurs. Chaussées, bâtiments et eau évités.
 */
export function plantShrubs(green: GreenArea[], roads: RoadData[], buildings: BuildingData[], trees: Float32Array,
  inWater: (x: number, z: number) => boolean, g: HeightGrid, minX: number, minZ: number, size: number): Float32Array {
  const out: number[] = [];
  if (!green.length) return new Float32Array(0);
  const onRoad = carriagewayIndex(roads);
  const inBuilding = buildingIndex(buildings);
  // Arbres de la tuile sur une grille de 8 m (bosquets au pied des arbres).
  const tc = new Map<string, number>();
  for (let k = 0; k < trees.length; k += 4) {
    const key = Math.floor(trees[k] / 8) + ',' + Math.floor(trees[k + 2] / 8);
    tc.set(key, (tc.get(key) ?? 0) + 1);
  }
  const nearTree = (x: number, z: number) => {
    let n = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) n += tc.get((Math.floor(x / 8) + dx) + ',' + (Math.floor(z / 8) + dz)) ?? 0;
    return n;
  };
  const MAX = 9000;
  // Espacement (m) et choix des modèles par type d'espace vert.
  const spec: Record<number, { sp: number; keep: (x: number, z: number, r: number) => boolean; pick: (r: number) => number; s: [number, number] }> = {
    [GREEN.park]: { sp: 2.6, keep: (x, z, r) => r < (nearTree(x, z) ? 0.22 : 0.025), pick: (r) => (r < 0.35 ? SHRUB.shrubBig : r < 0.6 ? SHRUB.shrubSmall : r < 0.8 ? SHRUB.shrubLow : SHRUB.sorrel), s: [0.8, 1.3] },
    [GREEN.wood]: { sp: 2.2, keep: (_x, _z, r) => r < 0.4, pick: (r) => (r < 0.35 ? SHRUB.fern : r < 0.55 ? SHRUB.weed : r < 0.8 ? SHRUB.shrubBig : SHRUB.shrubSmall), s: [0.8, 1.4] },
    [GREEN.scrub]: { sp: 1.8, keep: (_x, _z, r) => r < 0.7, pick: (r) => (r < 0.5 ? SHRUB.shrubBig : r < 0.8 ? SHRUB.shrubSmall : SHRUB.weed), s: [0.8, 1.3] },
    [GREEN.grass]: { sp: 3, keep: (x, z, r) => r < (nearTree(x, z) ? 0.1 : 0.01), pick: (r) => (r < 0.5 ? SHRUB.shrubLow : SHRUB.sorrel), s: [0.8, 1.2] },
    [GREEN.rose]: { sp: 1.1, keep: (_x, _z, r) => r < 0.8, pick: () => SHRUB.rose, s: [0.85, 1.2] },
    [GREEN.flowers]: { sp: 0.55, keep: (_x, _z, r) => r < 0.95, pick: () => SHRUB.flower, s: [0.8, 1.2] },
  };
  const plazas = green.filter((a) => a.k === GREEN.plaza).map((a) => a.pts);
  const onPlaza = (x: number, z: number) => plazas.some((p) => pointInPolygon(x, z, p));
  // Socles des monuments : rien dessous.
  const onBase = (x: number, z: number) => Math.hypot(x - PARK_STATUE.x, z - PARK_STATUE.z) < 1.6;
  for (const a of green) {
    const sp = spec[a.k];
    if (!sp) continue;
    const p = a.pts;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < p.length; k += 2) { x0 = Math.min(x0, p[k]); x1 = Math.max(x1, p[k]); z0 = Math.min(z0, p[k + 1]); z1 = Math.max(z1, p[k + 1]); }
    x0 = Math.max(x0, minX); z0 = Math.max(z0, minZ); x1 = Math.min(x1, minX + size); z1 = Math.min(z1, minZ + size);
    const d = sp.sp;
    for (let gz = Math.floor(z0 / d); gz * d <= z1; gz++) for (let gx = Math.floor(x0 / d); gx * d <= x1; gx++) {
      if (out.length >= MAX * 6) return new Float32Array(out);
      const h = (gx * 83492791) ^ (gz * 2654435761) ^ (a.k * 97);
      const x = (gx + 0.1 + hash01(h) * 0.8) * d, z = (gz + 0.1 + hash01(h + 1) * 0.8) * d;
      if (!sp.keep(x, z, hash01(h + 2)) || !pointInPolygon(x, z, p) || inWater(x, z) || onRoad(x, z, 0.8) || inBuilding(x, z) || onBase(x, z)
        || (a.k !== GREEN.flowers && a.k !== GREEN.rose && onPlaza(x, z))) continue;
      const s = sp.s[0] + hash01(h + 3) * (sp.s[1] - sp.s[0]);
      out.push(x, sampleHeight(g, x, z), z, hash01(h + 4) * Math.PI * 2, s, sp.pick(hash01(h + 5)));
    }
  }
  return new Float32Array(out);
}
