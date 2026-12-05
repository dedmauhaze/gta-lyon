/**
 * Précalcule les tuiles OSM (public/tiles/osm/{i}_{j}.json) pour éviter d'interroger
 * Overpass en direct. Usage : npm run bake [-- --area=presquile|lyon]
 */
import { mkdir, writeFile, access, readdir } from 'node:fs/promises';
import { lonLatToLocal, tileBounds, tileOf, boundsToLonLat } from '../src/geo.ts';
import { overpassQuery, processOsm, type OverpassJson } from '../src/data/process.ts';
import { OVERPASS_ENDPOINTS, WORLD_BOUNDS } from '../src/config.ts';

const AREAS = {
  presquile: { south: 45.738, west: 4.805, north: 45.788, east: 4.866 }, // + parc de la Tête d'Or entier
  lyon: WORLD_BOUNDS,
};
const arg = process.argv.find((a) => a.startsWith('--area='))?.split('=')[1] ?? 'presquile';
const area = AREAS[arg as keyof typeof AREAS];
if (!area) throw new Error(`zone inconnue : ${arg}`);
const force = process.argv.includes('--force');
const CHUNK = 2;
const OUT = new URL('../public/tiles/osm/', import.meta.url);

const [x0, z1] = lonLatToLocal(area.west, area.south);
const [x1, z0] = lonLatToLocal(area.east, area.north);
const [i0, j0] = tileOf(x0, z0);
const [i1, j1] = tileOf(x1, z1);

async function overpass(q: string): Promise<OverpassJson> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const url = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length];
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(q),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'lyon-open-world-bake/0.1' },
        signal: AbortSignal.timeout(180000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as OverpassJson;
    } catch (err) {
      console.warn(`  ${url} : ${err} (nouvel essai)`);
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
    }
  }
  throw new Error('Overpass indisponible');
}

await mkdir(OUT, { recursive: true });
const exists = (f: URL) => access(f).then(() => true, () => false);
let n = 0;
let failed = 0;
for (let cj = Math.floor(j0 / CHUNK); cj <= Math.floor(j1 / CHUNK); cj++) {
  for (let ci = Math.floor(i0 / CHUNK); ci <= Math.floor(i1 / CHUNK); ci++) {
    const tiles: [number, number][] = [];
    for (let dj = 0; dj < CHUNK; dj++) for (let di = 0; di < CHUNK; di++) tiles.push([ci * CHUNK + di, cj * CHUNK + dj]);
    if (!force && (await Promise.all(tiles.map(([i, j]) => exists(new URL(`${i}_${j}.json`, OUT))))).every(Boolean)) continue;
    const b0 = tileBounds(ci * CHUNK, cj * CHUNK);
    const span = b0.maxX - b0.minX;
    const ll = boundsToLonLat({ minX: b0.minX, minZ: b0.minZ, maxX: b0.minX + span * CHUNK, maxZ: b0.minZ + span * CHUNK }, 20);
    console.log(`bloc ${ci},${cj}…`);
    let json: OverpassJson;
    try {
      json = await overpass(overpassQuery(ll.south, ll.west, ll.north, ll.east));
    } catch (err) {
      // Serveurs saturés : on garde les tuiles existantes de ce bloc et on continue.
      console.warn(`  bloc ${ci},${cj} ignoré : ${err}`);
      failed++;
      continue;
    }
    for (const [i, j] of tiles) {
      const data = processOsm(json, i, j, tileBounds(i, j));
      await writeFile(new URL(`${i}_${j}.json`, OUT), JSON.stringify(data));
      n++;
    }
    await new Promise((r) => setTimeout(r, 2000)); // politesse envers les serveurs Overpass
  }
}
// Index des tuiles disponibles (utilisé par la grande carte).
const names = (await readdir(OUT)).filter((f) => /^-?\d+_-?\d+\.json$/.test(f)).map((f) => f.slice(0, -5)).sort();
await writeFile(new URL('index.json', OUT), JSON.stringify(names));
console.log(`${n} tuiles écrites dans public/tiles/osm/ (${names.length} au total), ${failed} bloc(s) ignoré(s)`);
