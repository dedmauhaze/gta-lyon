import { OVERPASS_ENDPOINTS } from '../config.ts';
import { boundsToLonLat, tileBounds, type TileBounds } from '../geo.ts';
import { overpassQuery, processOsm, type OverpassJson } from './process.ts';
import type { TileData } from './types.ts';

/** Les requêtes Overpass portent sur des blocs de CHUNK×CHUNK tuiles (moins d'appels). */
const CHUNK = 2;
const CACHE_NAME = 'lyon-osm-v1';
const chunkRequests = new Map<string, Promise<OverpassJson>>();
let endpointIndex = 0;

async function cached(key: string, load: () => Promise<OverpassJson>): Promise<OverpassJson> {
  const url = `https://cache.local/${key}`;
  let cache: Cache | undefined;
  try {
    cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(url);
    if (hit) return await hit.json();
  } catch { /* Cache API indisponible (navigation privée…) */ }
  const json = await load();
  try { await cache?.put(url, new Response(JSON.stringify(json), { headers: { 'content-type': 'application/json' } })); } catch { /* quota */ }
  return json;
}

async function overpass(query: string): Promise<OverpassJson> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < OVERPASS_ENDPOINTS.length * 2; attempt++) {
    const url = OVERPASS_ENDPOINTS[endpointIndex % OVERPASS_ENDPOINTS.length];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      endpointIndex++; // serveur suivant
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

function chunkData(ci: number, cj: number): Promise<OverpassJson> {
  const key = `${ci}_${cj}`;
  let p = chunkRequests.get(key);
  if (!p) {
    const b0 = tileBounds(ci * CHUNK, cj * CHUNK);
    const b: TileBounds = { minX: b0.minX, minZ: b0.minZ, maxX: b0.minX + (b0.maxX - b0.minX) * CHUNK, maxZ: b0.minZ + (b0.maxZ - b0.minZ) * CHUNK };
    const ll = boundsToLonLat(b, 20);
    p = cached(`chunk2_${key}`, () => overpass(overpassQuery(ll.south, ll.west, ll.north, ll.east)));
    p.catch(() => chunkRequests.delete(key));
    chunkRequests.set(key, p);
  }
  return p;
}

/** Données d'une tuile : d'abord les tuiles précalculées servies par le site, sinon Overpass en direct. */
export async function loadTileData(i: number, j: number): Promise<TileData> {
  try {
    const res = await fetch(`/tiles/osm/${i}_${j}.json`);
    if (res.ok && (res.headers.get('content-type') ?? '').includes('json')) return await res.json();
  } catch { /* pas de tuile précalculée */ }
  const json = await chunkData(Math.floor(i / CHUNK), Math.floor(j / CHUNK));
  return processOsm(json, i, j, tileBounds(i, j));
}
