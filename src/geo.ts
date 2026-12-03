import { ORIGIN, TILE_SIZE } from './config.ts';

const R = 6378137;
const DEG = Math.PI / 180;
const COS_LAT = Math.cos(ORIGIN.lat * DEG);

/** Projection équirectangulaire locale (erreur < 1 cm/km à l'échelle de Lyon). */
export function lonLatToLocal(lon: number, lat: number): [number, number] {
  const x = (lon - ORIGIN.lon) * DEG * R * COS_LAT;
  const z = -(lat - ORIGIN.lat) * DEG * R;
  return [x, z];
}

export function localToLonLat(x: number, z: number): [number, number] {
  const lon = ORIGIN.lon + x / (R * COS_LAT * DEG);
  const lat = ORIGIN.lat - z / (R * DEG);
  return [lon, lat];
}

export interface TileBounds { minX: number; minZ: number; maxX: number; maxZ: number }

/** La tuile (i, j) couvre x ∈ [i·T, (i+1)·T], z ∈ [j·T, (j+1)·T]. */
export function tileBounds(i: number, j: number): TileBounds {
  return { minX: i * TILE_SIZE, minZ: j * TILE_SIZE, maxX: (i + 1) * TILE_SIZE, maxZ: (j + 1) * TILE_SIZE };
}

export function tileOf(x: number, z: number): [number, number] {
  return [Math.floor(x / TILE_SIZE), Math.floor(z / TILE_SIZE)];
}

export const tileKey = (i: number, j: number) => `${i}_${j}`;

/** Emprise lon/lat (S, W, N, E) d'un rectangle local, éventuellement élargi de `pad` mètres. */
export function boundsToLonLat(b: TileBounds, pad = 0) {
  const [west, north] = localToLonLat(b.minX - pad, b.minZ - pad);
  const [east, south] = localToLonLat(b.maxX + pad, b.maxZ + pad);
  return { south, west, north, east };
}
