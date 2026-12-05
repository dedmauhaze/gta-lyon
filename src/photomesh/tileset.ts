import { lonLatToLocal } from '../geo.ts';

/**
 * Photomaillage 3D de la Métropole de Lyon (été 2023, pixel 5,5 cm), 3D Tiles 1.0.
 * © Métropole de Lyon, Licence Ouverte 2.0 — https://data.grandlyon.com
 */
export const PHOTOMESH_ROOT = 'https://data.grandlyon.com/files/grandlyon/2023/mesh/';
export const PHOTOMESH_PYRAMID = `${PHOTOMESH_ROOT}pyramid/tileset.json`;
/** Écart géoïde ↔ ellipsoïde à Lyon (m) : hauteurs du maillage = altitude NGF + ~50 m. Affiné en jeu. */
export const GEOID_OFFSET = 49.8;

const DEG = 180 / Math.PI;

/** Nœud 3D Tiles (sous-ensemble utile). */
export interface RawTile {
  boundingVolume: { region?: number[] };
  geometricError: number;
  refine?: string;
  content?: { uri?: string; url?: string };
  children?: RawTile[];
}

/**
 * Index compact de la pyramide, parcours préfixe, 9 valeurs par nœud :
 * x0, z0, x1, z1 (repère local, m), y0, y1 (hauteur ellipsoïdale bornée, m), erreur géométrique, uri, nb d'enfants.
 * uri ≥ 0 : `p-NNNNN.b3dm` ; -1 : pas de contenu ; ≤ -2 : `ext[-uri - 2]` (sous-tileset ou autre fichier).
 */
export interface PhotoIndex {
  v: 1;
  base: string;
  ext: string[];
  n: number[];
}

export interface Box { x0: number; z0: number; x1: number; z1: number; y0: number; y1: number }

/** Région 3D Tiles [ouest, sud, est, nord, hmin, hmax] (radians) → boîte locale. Les hauteurs aberrantes sont bornées. */
export function regionToBox(r: number[]): Box {
  const [x0, z1] = lonLatToLocal(r[0] * DEG, r[1] * DEG);
  const [x1, z0] = lonLatToLocal(r[2] * DEG, r[3] * DEG);
  const y0 = Math.min(Math.max(r[4], 150), 600);
  const y1 = Math.max(Math.min(r[5], 1000), y0 + 1);
  return { x0, z0, x1, z1, y0, y1 };
}

const r1 = (v: number) => Math.round(v * 10) / 10;

/** Compacte une pyramide 3D Tiles en ne gardant que les nœuds qui recoupent `bounds` (repère local). */
export function compactTileset(root: RawTile, base: string, bounds: { x0: number; z0: number; x1: number; z1: number }): PhotoIndex {
  const out: PhotoIndex = { v: 1, base, ext: [], n: [] };
  const extIdx = new Map<string, number>();
  const hit = (b: Box) => b.x1 >= bounds.x0 && b.x0 <= bounds.x1 && b.z1 >= bounds.z0 && b.z0 <= bounds.z1;
  const walk = (t: RawTile) => {
    const b = regionToBox(t.boundingVolume.region ?? [0, 0, 0, 0, 0, 0]);
    const uri = t.content?.uri ?? t.content?.url;
    let code = -1;
    if (uri) {
      const m = /^p-(\d{5})\.b3dm$/.exec(uri);
      if (m) code = Number(m[1]);
      else {
        if (!extIdx.has(uri)) { extIdx.set(uri, out.ext.length); out.ext.push(uri); }
        code = -2 - extIdx.get(uri)!;
      }
    }
    const kids = (t.children ?? []).filter((c) => c.boundingVolume.region && hit(regionToBox(c.boundingVolume.region)));
    out.n.push(r1(b.x0), r1(b.z0), r1(b.x1), r1(b.z1), Math.round(b.y0), Math.round(b.y1), t.geometricError, code, kids.length);
    kids.forEach(walk);
  };
  walk(root);
  return out;
}

export function indexUri(index: PhotoIndex, code: number): string | null {
  if (code === -1) return null;
  if (code >= 0) return `p-${String(code).padStart(5, '0')}.b3dm`;
  return index.ext[-code - 2];
}
