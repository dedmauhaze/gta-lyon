/**
 * Précalcule l'index compact du photomaillage 3D Grand Lyon (public/photomesh/index.json) :
 * la pyramide source pèse ~21 Mo, l'index ne garde que l'emprise du jeu et les champs utiles.
 * Vérifie aussi le décodage de quelques tuiles (géoréférencement cohérent).
 * Usage : npm run photomesh-index
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { WORLD_BOUNDS } from '../src/config.ts';
import { lonLatToLocal } from '../src/geo.ts';
import { compactTileset, indexUri, PHOTOMESH_PYRAMID, type RawTile } from '../src/photomesh/tileset.ts';
import { parseB3dm } from '../src/photomesh/b3dm.ts';

const MARGIN = 2500;
const [x0, z1] = lonLatToLocal(WORLD_BOUNDS.west, WORLD_BOUNDS.south);
const [x1, z0] = lonLatToLocal(WORLD_BOUNDS.east, WORLD_BOUNDS.north);

const res = await fetch(PHOTOMESH_PYRAMID);
if (!res.ok) throw new Error(`pyramide HTTP ${res.status}`);
const json = (await res.json()) as { root: RawTile };
const base = PHOTOMESH_PYRAMID.replace(/tileset\.json$/, '');
const index = compactTileset(json.root, base, { x0: x0 - MARGIN, z0: z0 - MARGIN, x1: x1 + MARGIN, z1: z1 + MARGIN });
const nodes = index.n.length / 9;

// Contrôle : descend vers Bellecour (0, 0) et décode les tuiles rencontrées.
let p = 0;
const path: { ge: number; uri: string | null; box: number[] }[] = [];
const walk = (depth: number): void => {
  const n = index.n.slice(p, p + 9);
  path.push({ ge: n[6], uri: indexUri(index, n[7]), box: n.slice(0, 6) });
  p += 9;
  const kids = n[8];
  let chosen = false;
  for (let k = 0; k < kids; k++) {
    const c = index.n.slice(p, p + 9);
    const hit = !chosen && c[0] <= 0 && c[2] >= 0 && c[1] <= 0 && c[3] >= 0;
    if (hit) { chosen = true; walk(depth + 1); } else skip();
  }
};
const skip = (): void => { const kids = index.n[p + 8]; p += 9; for (let k = 0; k < kids; k++) skip(); };
walk(0);
console.log(`index : ${nodes} nœuds, ${index.ext.length} sous-tilesets`);
for (const step of path.slice(-4)) {
  if (!step.uri?.endsWith('.b3dm')) { console.log('  →', step.uri); continue; }
  const r = await fetch(new URL(step.uri, base));
  const c = parseB3dm(await r.arrayBuffer());
  let mx = Infinity, Mx = -Infinity, mz = Infinity, Mz = -Infinity;
  for (const part of c.parts) for (let k = 0; k < part.position.length; k += 3) {
    mx = Math.min(mx, part.position[k] + c.center[0]); Mx = Math.max(Mx, part.position[k] + c.center[0]);
    mz = Math.min(mz, part.position[k + 2] + c.center[2]); Mz = Math.max(Mz, part.position[k + 2] + c.center[2]);
  }
  console.log(`  ${step.uri} ge=${step.ge} boîte=[${step.box.join(', ')}] maillage x ${mx.toFixed(0)}..${Mx.toFixed(0)} z ${mz.toFixed(0)}..${Mz.toFixed(0)} h ${c.minY.toFixed(1)}..${c.maxY.toFixed(1)} parts=${c.parts.length} image=${c.parts[0]?.image?.size ?? 0} o`);
}

await mkdir(new URL('../public/photomesh/', import.meta.url), { recursive: true });
await writeFile(new URL('../public/photomesh/index.json', import.meta.url), JSON.stringify(index));
console.log('écrit public/photomesh/index.json');
