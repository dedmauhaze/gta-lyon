import { ORTHO_RES, TERRAIN_RES } from '../config.ts';
import { tileBounds, tileKey } from '../geo.ts';
import { loadTileData } from '../data/source.ts';
import { fetchHeights, fetchPointHeight, orthoUrl } from '../data/terrain.ts';
import { ROAD_CLASS } from '../data/types.ts';
import {
  buildBuildings, buildProps, buildRails, carveRoads, buildRoads, buildTerrain, buildTrees, buildWater, carveWater, ColliderAcc, computeWater, waterTester, fillWet, raiseBanks, waterMask,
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

  const buildings = buildBuildings(data.buildings, grid, collider);
  let roads: GeomArrays | null = null;
  let rails: GeomArrays | null = null;
  let spawns: number[] = [];
  let traffic: BuiltTile['traffic'] = null;
  if (near) {
    // Tabliers de ponts : altitude des extrémités de la voie complète.
    const bridgeEnds: BridgeEnds = {};
    await Promise.all(data.roads.map(async (r, idx) => {
      if (!r.b || !r.e) return;
      const [a, c] = await Promise.all([fetchPointHeight(r.e[0], r.e[1]), fetchPointHeight(r.e[2], r.e[3])]);
      bridgeEnds[idx] = [a, c];
    }));
    const built = buildRoads(data.roads, grid, bridgeEnds, collider, waterTester(water.map((w) => w.ring)),
      quayed ? { water, vis, size: b.maxX - b.minX } : undefined);
    roads = built.geom;
    spawns = built.spawns;
    traffic = { roads: built.traffic, zebras: new Float32Array(built.zebras) };
    rails = buildRails(data.trams, grid);
  }

  const map = {
    roads: data.roads.filter((r) => r.c <= ROAD_CLASS.pedestrian).map((r) => ({ pts: new Float32Array(r.pts), w: r.w, c: r.c })),
    water: water.map((w) => new Float32Array(w.ring)),
    buildings: data.buildings.map((bd) => new Float32Array(bd.pts)),
  };

  return {
    key, i, j, lod,
    terrain,
    buildings,
    roads,
    rails,
    water: buildWater(water),
    trees: buildTrees(data.trees, grid, data.roads),
    props: near ? buildProps(data.roads, data.buildings, grid, collider, b) : new Float32Array(0),
    collider: collider ? collider.toArrays() : null,
    ortho,
    waterMask: mask,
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
  out.push(t.trees.buffer, t.props.buffer, t.spawns.buffer);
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
