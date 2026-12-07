import { ORTHO_RES, TERRAIN_RES } from '../config.ts';
import { tileBounds, tileKey } from '../geo.ts';
import { loadTileData } from '../data/source.ts';
import { fetchHeights, fetchPointHeight, orthoUrl } from '../data/terrain.ts';
import { ROAD_CLASS } from '../data/types.ts';
import {
  buildBuildings, buildProps, openPassages, plantGreen, type CanopyFn, buildRails, carveRoads, buildRoads, buildTerrain, buildTrees, buildWater, carveWater, ColliderAcc, computeWater, waterTester, fillWet, raiseBanks, waterMask, greenMask, buildBarriers, plantShrubs, clearTrees,
  type BridgeEnds,
} from './build.ts';
import type { BuiltTile, GeomArrays } from './buildTypes.ts';

export type WorkerRequest = { type: 'build'; i: number; j: number; lod: 'near' | 'far' } | { type: 'cancel'; key: string };
export type WorkerResponse =
  | { type: 'built'; tile: BuiltTile }
  | { type: 'error'; key: string; lod: 'near' | 'far'; message: string };

const scope = self as unknown as {
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
};
const cancelled = new Set<string>();

async function loadOrtho(url: string): Promise<ImageBitmap | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`ortho HTTP ${res.status}`);
    const blob = await res.blob();
    return await createImageBitmap(blob, { imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  } catch (err) {
    console.warn('[ortho] indisponible', err);
    return null;
  }
}

/**
 * Lit le couvert arboré sur l'orthophoto (≈ 1 m/px) : houppiers = pixels verts et sombres.
 * Renvoie null si l'image est absente ou uniforme (orthophoto indisponible ou factice).
 */
function canopyFrom(ortho: ImageBitmap | null, minX: number, minZ: number, size: number): CanopyFn | null {
  if (!ortho || typeof OffscreenCanvas === 'undefined') return null;
  try {
    const S = 512;
    const ctx = new OffscreenCanvas(S, S).getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(ortho, 0, 0, S, S);
    const px = ctx.getImageData(0, 0, S, S).data;
    let m = 0, m2 = 0;
    for (let k = 0; k < px.length; k += 4 * 97) { const l = (px[k] * 0.3 + px[k + 1] * 0.59 + px[k + 2] * 0.11) / 255; m += l; m2 += l * l; }
    const cnt = Math.ceil(px.length / (4 * 97));
    m /= cnt;
    if (m2 / cnt - m * m < 0.0004) return null;
    return (x, z) => {
      const cx = Math.floor(((x - minX) / size) * S), cz = Math.floor(((z - minZ) / size) * S);
      let r = 0, g = 0, b = 0, n = 0;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const u = Math.min(S - 1, Math.max(0, cx + dx)), v = Math.min(S - 1, Math.max(0, cz + dz));
        const o = (v * S + u) * 4;
        r += px[o]; g += px[o + 1]; b += px[o + 2]; n++;
      }
      r /= n * 255; g /= n * 255; b /= n * 255;
      const lum = r * 0.3 + g * 0.59 + b * 0.11;
      const green = Math.min(1, Math.max(0, (g - Math.max(r, b) * 0.92) * 12));
      const dark = Math.min(1, Math.max(0, (0.4 - lum) / 0.14));
      return green * dark;
    };
  } catch {
    return null;
  }
}

/** Loin : un arbre de parc sur deux, un peu plus gros (même masse de feuillage, moitié moins de triangles). */
function thin(t: number[], near: boolean): number[] {
  if (near) return t;
  const out: number[] = [];
  for (let k = 0; k < t.length; k += 3) if ((k / 3) % 2 === 0) out.push(t[k], t[k + 1], t[k + 2] * 1.2);
  return out;
}

/** Abris voyageurs (Métropole de Lyon) : [x, z] × n en coordonnées locales, chargés une fois. */
let shelterList: Promise<number[]> | null = null;
function shelters(): Promise<number[]> {
  shelterList ??= fetch('/data/abris.json').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  return shelterList;
}
function sheltersIn(all: number[], b: { minX: number; maxX: number; minZ: number; maxZ: number }): number[] {
  const out: number[] = [];
  for (let k = 0; k < all.length; k += 2) if (all[k] >= b.minX && all[k] < b.maxX && all[k + 1] >= b.minZ && all[k + 1] < b.maxZ) out.push(all[k], all[k + 1]);
  return out;
}

async function build(i: number, j: number, lod: 'near' | 'far'): Promise<BuiltTile> {
  const key = tileKey(i, j);
  const b = tileBounds(i, j);
  const [grid, data, ortho] = await Promise.all([
    fetchHeights(b, TERRAIN_RES[lod]),
    loadTileData(i, j),
    loadOrtho(orthoUrl(b, ORTHO_RES[lod])),
  ]);

  const water = computeWater(data, grid);
  carveWater(grid, water);
  const near = lod === 'near';
  const carved = near ? carveRoads(grid, data.roads) : grid;
  const ground = near && water.length ? raiseBanks(carved, water, data.roads) : carved;
  // Proche : sol d'affichage plat jusqu'au quai (découpé par le masque du fleuve), collisions sur le relief creusé.
  const quayed = near && water.length > 0;
  const vis = quayed ? fillWet(ground, water) : ground;
  const terrain = buildTerrain(vis);
  const collider = near ? new ColliderAcc() : null;
  collider?.addGrid(quayed ? buildTerrain(ground) : terrain);
  const mask = quayed ? waterMask(water, b.minX, b.minZ, b.maxX - b.minX, 512) : null;
  const grass = near ? greenMask(data.green ?? [], b.minX, b.minZ, b.maxX - b.minX, 256) : null;

  // Passages sous immeuble : la voie traverse le rez-de-chaussée au lieu de buter contre un mur.
  const buildings = buildBuildings(openPassages(data.buildings, data.roads, grid), grid, collider);
  let roads: GeomArrays | null = null;
  let rails: GeomArrays | null = null;
  let spawns: number[] = [];
  let traffic: BuiltTile['traffic'] = null;
  if (near) {
    // Tabliers de ponts : altitude des extrémités de la voie complète.
    const bridgeEnds: BridgeEnds = {};
    await Promise.all(data.roads.map(async (r, idx) => {
      if (!r.b || !r.e) return;
      // Culées de l'ouvrage (à défaut, les deux extrémités de la voie : ancien format de tuile).
      const l = r.l ?? Math.hypot(r.e[2] - r.e[0], r.e[3] - r.e[1]);
      const a = r.a?.length ? r.a : [r.e[0], r.e[1], 0, l, r.e[2], r.e[3], l, 0];
      const h = await Promise.all(a.filter((_, k) => k % 4 === 0).map((x, q) => fetchPointHeight(x, a[q * 4 + 1])));
      bridgeEnds[idx] = { a, h, l };
    }));
    const built = buildRoads(data.roads, grid, bridgeEnds, collider, waterTester(water),
      quayed ? { water, vis, size: b.maxX - b.minX } : undefined);
    roads = built.geom;
    spawns = built.spawns;
    traffic = { roads: built.traffic, zebras: new Float32Array(built.zebras) };
    rails = buildRails(data.trams, grid);
  }

  const map = {
    roads: data.roads.filter((r) => r.c <= ROAD_CLASS.pedestrian).map((r) => ({ pts: new Float32Array(r.pts), w: r.w, c: r.c })),
    water: water.map((w) => new Float32Array(w.ring)),
    islands: (data.islands ?? []).map((r) => new Float32Array(r)),
    buildings: data.buildings.map((bd) => new Float32Array(bd.pts)),
  };

  const inWater = waterTester(water);
  const trees = clearTrees(buildTrees(data.trees, grid, thin(plantGreen(data.green ?? [], data.roads, data.buildings, data.trees,
    inWater, b.minX, b.minZ, b.maxX - b.minX, data.green?.length ? canopyFrom(ortho, b.minX, b.minZ, b.maxX - b.minX) : null), near), data.roads));
  const flowers: number[] = [], landmarks: number[] = [];
  const barriers = near ? buildBarriers(data.barriers ?? [], data.gates ?? [], data.roads, grid, collider,
    { minX: b.minX, minZ: b.minZ, size: b.maxX - b.minX, flowers, landmarks }) : null;
  const planted = near ? plantShrubs(data.green ?? [], data.roads, data.buildings, trees, inWater, grid, b.minX, b.minZ, b.maxX - b.minX) : new Float32Array(0);
  let shrubs = planted;
  if (flowers.length) { shrubs = new Float32Array(planted.length + flowers.length); shrubs.set(planted); shrubs.set(flowers, planted.length); }

  return {
    key, i, j, lod,
    terrain,
    buildings,
    roads,
    rails,
    water: buildWater(water),
    trees,
    shrubs,
    barriers,
    landmarks: new Float32Array(landmarks),
    props: near ? buildProps(data.roads, data.buildings, grid, collider, b, sheltersIn(await shelters(), b)) : new Float32Array(0),
    collider: collider ? collider.toArrays() : null,
    ortho,
    waterMask: mask,
    greenMask: grass,
    map,
    spawns: new Float32Array(spawns),
    traffic,
  };
}

function transferables(t: BuiltTile): Transferable[] {
  const out: Transferable[] = [];
  const geoms = [t.terrain, t.buildings, t.roads, t.water, t.rails];
  for (const g of geoms) {
    if (!g) continue;
    for (const v of Object.values(g)) if (v && (v as ArrayBufferView).buffer) out.push((v as ArrayBufferView).buffer as ArrayBuffer);
  }
  if (t.collider) out.push(t.collider.position.buffer, t.collider.index.buffer);
  if (t.ortho) out.push(t.ortho);
  if (t.waterMask) out.push(t.waterMask.buffer as ArrayBuffer);
  if (t.greenMask) out.push(t.greenMask.buffer as ArrayBuffer);
  for (const g of Object.values(t.barriers ?? {})) {
    if (g) for (const v of Object.values(g)) if (v && (v as ArrayBufferView).buffer) out.push((v as ArrayBufferView).buffer as ArrayBuffer);
  }
  out.push(t.trees.buffer, t.shrubs.buffer, t.landmarks.buffer, t.props.buffer, t.spawns.buffer);
  if (t.traffic) {
    out.push(t.traffic.zebras.buffer);
    for (const r of t.traffic.roads) out.push(r.pts.buffer, r.ys.buffer);
  }
  return out;
}

scope.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (msg.type === 'cancel') { cancelled.add(msg.key); return; }
  const key = tileKey(msg.i, msg.j);
  cancelled.delete(key);
  try {
    const tile = await build(msg.i, msg.j, msg.lod);
    if (cancelled.has(key)) { tile.ortho?.close(); return; }
    scope.postMessage({ type: 'built', tile } satisfies WorkerResponse, transferables(tile));
  } catch (err) {
    scope.postMessage({ type: 'error', key, lod: msg.lod, message: String(err) } satisfies WorkerResponse);
  }
};
