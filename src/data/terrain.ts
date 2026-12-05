import { IGN_WMS } from '../config.ts';
import { boundsToLonLat, type TileBounds } from '../geo.ts';

/** Grille d'altitudes : n×n sommets, pas `step`, origine (minX, minZ). */
export interface HeightGrid {
  n: number;
  step: number;
  minX: number;
  minZ: number;
  h: Float32Array;
}

const NODATA_BELOW = -1000;

function wmsUrl(layer: string, s: number, w: number, n: number, e: number, px: number, format: string) {
  // WMS 1.3.0 + EPSG:4326 : ordre lat, lon.
  return `${IGN_WMS}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${layer}&STYLES=&CRS=EPSG:4326` +
    `&BBOX=${s.toFixed(7)},${w.toFixed(7)},${n.toFixed(7)},${e.toFixed(7)}&WIDTH=${px}&HEIGHT=${px}&FORMAT=${format}`;
}

/**
 * Altitudes RGE ALTI (IGN) en float32 brut. L'emprise est élargie d'un demi-pas
 * pour que les centres de pixels tombent exactement sur les sommets de la grille :
 * les bords de tuiles voisines partagent donc les mêmes valeurs (pas de couture).
 */
export async function fetchHeights(b: TileBounds, n: number, signal?: AbortSignal): Promise<HeightGrid> {
  const step = (b.maxX - b.minX) / (n - 1);
  const ll = boundsToLonLat(b, step / 2);
  const url = wmsUrl('ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES', ll.south, ll.west, ll.north, ll.east, n, 'image/x-bil;bits=32');
  let h: Float32Array;
  try {
    const res = await fetch(url, { signal });
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('bil')) throw new Error(`relief HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    if (buf.byteLength !== n * n * 4) throw new Error('relief : taille inattendue');
    h = new Float32Array(buf);
    fillNoData(h);
  } catch (err) {
    if (signal?.aborted) throw err;
    console.warn('[relief] indisponible, sol plat utilisé', err);
    h = new Float32Array(n * n).fill(168);
  }
  return { n, step, minX: b.minX, minZ: b.minZ, h };
}

function fillNoData(h: Float32Array) {
  let sum = 0, cnt = 0;
  for (const v of h) if (v > NODATA_BELOW) { sum += v; cnt++; }
  const mean = cnt ? sum / cnt : 168;
  for (let k = 0; k < h.length; k++) if (!(h[k] > NODATA_BELOW)) h[k] = mean;
}

/** Altitude interpolée sur la même triangulation que le maillage (diagonale haut-droite → bas-gauche). */
export function sampleHeight(g: HeightGrid, x: number, z: number): number {
  const n = g.n;
  let fx = (x - g.minX) / g.step, fz = (z - g.minZ) / g.step;
  fx = Math.min(Math.max(fx, 0), n - 1.0001);
  fz = Math.min(Math.max(fz, 0), n - 1.0001);
  const c = Math.floor(fx), r = Math.floor(fz);
  const u = fx - c, v = fz - r;
  const a = g.h[r * n + c], bb = g.h[r * n + c + 1], d = g.h[(r + 1) * n + c], e = g.h[(r + 1) * n + c + 1];
  if (u + v <= 1) return a + u * (bb - a) + v * (d - a);
  return e + (1 - u) * (d - e) + (1 - v) * (bb - e);
}

/** URL de l'orthophoto IGN couvrant exactement la tuile. */
export function orthoUrl(b: TileBounds, px: number): string {
  const ll = boundsToLonLat(b);
  return wmsUrl('ORTHOIMAGERY.ORTHOPHOTOS', ll.south, ll.west, ll.north, ll.east, px, 'image/jpeg');
}

/** Altitude ponctuelle (petite requête 3×3), mise en cache. */
const pointCache = new Map<string, Promise<number>>();
export function fetchPointHeight(x: number, z: number): Promise<number> {
  const key = `${Math.round(x)}_${Math.round(z)}`;
  let p = pointCache.get(key);
  if (!p) {
    // Culée de pont : le point OSM tombe souvent au bord du quai, où le relief plonge vers le lit du fleuve.
    // On retient le point le plus haut à ±10 m (niveau du quai et de la chaussée qui prolonge le pont).
    p = fetchHeights({ minX: x - 10, minZ: z - 10, maxX: x + 10, maxZ: z + 10 }, 5).then((g) => Math.max(...g.h));
    pointCache.set(key, p);
  }
  return p;
}
