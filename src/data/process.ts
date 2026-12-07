import { lonLatToLocal, type TileBounds } from '../geo.ts';
import { centroid, clipPolygon, clipPolyline, signedArea } from './clip.ts';
import { BARRIER, GREEN, ROAD_CLASS, type BarrierData, type BuildingData, type GreenArea, type RoadData, type TileData } from './types.ts';

/** Éléments Overpass (`out geom`). */
interface OsmNode { type: 'node'; id: number; lat: number; lon: number; tags?: Record<string, string> }
interface OsmWay { type: 'way'; id: number; geometry?: { lat: number; lon: number }[]; tags?: Record<string, string> }
interface OsmRel {
  type: 'relation'; id: number; tags?: Record<string, string>;
  members?: { type: string; role: string; geometry?: { lat: number; lon: number }[] }[];
}
type OsmElement = OsmNode | OsmWay | OsmRel;
export interface OverpassJson { elements: OsmElement[] }

const ROAD_TYPES: Record<string, [number, number]> = {
  // highway: [classe, largeur par défaut]
  motorway: [ROAD_CLASS.motorway, 14], motorway_link: [ROAD_CLASS.motorway, 7],
  trunk: [ROAD_CLASS.trunk, 12], trunk_link: [ROAD_CLASS.trunk, 7],
  primary: [ROAD_CLASS.primary, 11], primary_link: [ROAD_CLASS.primary, 7],
  secondary: [ROAD_CLASS.secondary, 9.5], secondary_link: [ROAD_CLASS.secondary, 6.5],
  tertiary: [ROAD_CLASS.tertiary, 8], tertiary_link: [ROAD_CLASS.tertiary, 6],
  unclassified: [ROAD_CLASS.residential, 6.5], residential: [ROAD_CLASS.residential, 6.5],
  living_street: [ROAD_CLASS.residential, 5.5], road: [ROAD_CLASS.residential, 6],
  service: [ROAD_CLASS.service, 4.2],
  pedestrian: [ROAD_CLASS.pedestrian, 7],
};

/** Requête Overpass pour une emprise lon/lat. */
export function overpassQuery(s: number, w: number, n: number, e: number): string {
  const bb = `${s.toFixed(6)},${w.toFixed(6)},${n.toFixed(6)},${e.toFixed(6)}`;
  // Ponts : l'ouvrage entier et les voies qui s'y raccordent, même hors emprise (calage du tablier sur ses culées).
  const m = 0.006;
  const bb2 = `${(s - m).toFixed(6)},${(w - m).toFixed(6)},${(n + m).toFixed(6)},${(e + m).toFixed(6)}`;
  return `[out:json][timeout:120];
way["highway"]["bridge"]["bridge"!="no"](${bb2})->.br;
node(w.br)->.bn;
(
.br;
way(bn.bn)["highway"];
way["highway"](${bb});
way["building"](${bb});
way["natural"="water"](${bb});
way["waterway"="riverbank"](${bb});
relation["natural"="water"](${bb});
relation["waterway"="riverbank"](${bb});
way["railway"="tram"](${bb});
node["natural"="tree"](${bb});
way["leisure"~"^(park|garden)$"](${bb});
way["landuse"~"^(forest|grass|meadow|village_green|recreation_ground|flowerbed)$"](${bb});
way["natural"~"^(wood|scrub|tree_row)$"](${bb});
relation["leisure"="park"](${bb});
relation["natural"="wood"](${bb});
relation["landuse"="forest"](${bb});
way["barrier"~"^(fence|railings|wall|hedge|city_wall)$"](${bb});
node["barrier"="gate"](${bb});
);out geom qt;`;
}

const toLocal = (g: { lat: number; lon: number }[]): number[] => {
  const out: number[] = [];
  for (const p of g) { const [x, z] = lonLatToLocal(p.lon, p.lat); out.push(x, z); }
  return out;
};

const num = (v: string | undefined): number | undefined => {
  if (!v) return undefined;
  const f = parseFloat(v.replace(',', '.'));
  return Number.isFinite(f) ? f : undefined;
};

function greenKind(t: Record<string, string>): number | undefined {
  // Roseraies (garden:type=rosarium) et massifs de fleurs : plantations basses denses.
  if (t['garden:type'] === 'rosarium' || t.plant === 'rose') return GREEN.rose;
  if (t.landuse === 'flowerbed') return GREEN.flowers;
  if (t.natural === 'wood' || t.landuse === 'forest') return GREEN.wood;
  if (t.natural === 'scrub') return GREEN.scrub;
  if (t.leisure === 'park' || t.leisure === 'garden') return GREEN.park;
  if (t.landuse === 'grass' || t.landuse === 'meadow' || t.landuse === 'village_green' || t.landuse === 'recreation_ground') return GREEN.grass;
  return undefined;
}

/** Hash entier stable → [0, 1). */
export function hash01(n: number): number {
  let h = n | 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function roadOf(tags: Record<string, string>): { c: number; w: number } | null {
  const t = ROAD_TYPES[tags.highway];
  if (!t) return null;
  if (tags.tunnel && tags.tunnel !== 'no') return null;
  if (tags.area === 'yes') return null;
  let w = t[1];
  const lanes = num(tags.lanes);
  const width = num(tags.width);
  if (width && width > 2 && width < 40) w = width;
  else if (lanes) w = Math.max(w * 0.6, Math.min(lanes * 3.3 + 0.8, 24));
  return { c: t[0], w };
}

function buildingOf(tags: Record<string, string>, id: number): Omit<BuildingData, 'pts'> | null {
  const b = tags.building ?? tags['building:part'];
  if (!b || b === 'no' || b === 'roof') return null;
  const r = hash01(id);
  let s = 0;
  if (b === 'greenhouse' || b === 'glasshouse') s = 5;
  else if (['church', 'cathedral', 'chapel', 'basilica', 'religious'].includes(b) || tags.amenity === 'place_of_worship') s = 2;
  else if (['house', 'detached', 'semidetached_house', 'terrace', 'bungalow'].includes(b)) s = 1;
  else if (['commercial', 'office', 'retail', 'hospital', 'university', 'school', 'public', 'civic', 'government', 'hotel'].includes(b)) s = 3;
  else if (['industrial', 'warehouse', 'garage', 'garages', 'shed', 'hangar', 'service', 'parking', 'transportation'].includes(b)) s = 4;

  const levels = num(tags['building:levels']);
  const roofLevels = num(tags['roof:levels']) ?? 0;
  let h = num(tags.height);
  if (!h && levels) h = levels * 3.1 + roofLevels * 1.6 + (s === 3 ? 1.5 : 0.8);
  if (!h) {
    if (s === 1) h = 7 + r * 3;
    else if (s === 4) h = b === 'shed' || b === 'garage' || b === 'garages' ? 3 : 9;
    else if (s === 2) h = 22;
    else h = 14 + r * 8; // immeubles lyonnais : R+4 à R+6
  }
  const m = num(tags.min_height) ?? ((num(tags['building:min_level']) ?? 0) * 3.1);
  return { h: Math.min(h, 320), m: m > 0 ? m : undefined, s, r };
}

/** Assemble les ways membres d'une relation en anneaux fermés. */
function stitchRings(parts: number[][]): number[][] {
  const rings: number[][] = [];
  const open = parts.map((p) => p.slice());
  const eq = (a: number[], ai: number, b: number[], bi: number) => Math.abs(a[ai] - b[bi]) < 0.05 && Math.abs(a[ai + 1] - b[bi + 1]) < 0.05;
  while (open.length) {
    let cur = open.pop()!;
    let guard = 0;
    while (!eq(cur, 0, cur, cur.length - 2) && guard++ < 10000) {
      const endI = cur.length - 2;
      const k = open.findIndex((p) => eq(p, 0, cur, endI) || eq(p, p.length - 2, cur, endI));
      if (k < 0) break;
      let p = open.splice(k, 1)[0];
      if (!eq(p, 0, cur, endI)) p = reversePts(p);
      cur = cur.concat(p.slice(2));
    }
    if (eq(cur, 0, cur, cur.length - 2) && cur.length >= 8) rings.push(cur.slice(0, -2));
  }
  return rings;
}

function reversePts(p: number[]): number[] {
  const out: number[] = [];
  for (let k = p.length - 2; k >= 0; k -= 2) out.push(p[k], p[k + 1]);
  return out;
}

const round = (a: number[]) => a.map((v) => Math.round(v * 10) / 10);

const isBridge = (t: Record<string, string>) => !!t.bridge && t.bridge !== 'no';

/**
 * Culées des ponts. Les voies de pont reliées entre elles forment un ouvrage ; ses culées sont les extrémités
 * raccordées à une voie au sol (ou sans suite). Pour chaque voie de pont : distances (le long de l'ouvrage)
 * de ses deux extrémités aux culées les plus proches.
 */
function bridgeAbutments(json: OverpassJson): Map<number, { a: number[]; l: number }> {
  const out = new Map<number, { a: number[]; l: number }>();
  const key = (p: { lat: number; lon: number }) => `${p.lat},${p.lon}`;
  const ground = new Set<string>();
  const ways: { id: number; g: { lat: number; lon: number }[]; pts: number[] }[] = [];
  for (const el of json.elements) {
    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;
    const t = el.tags ?? {};
    if (!ROAD_TYPES[t.highway]) continue;
    if (isBridge(t)) ways.push({ id: el.id, g: el.geometry, pts: toLocal(el.geometry) });
    else for (const p of el.geometry) ground.add(key(p));
  }
  if (!ways.length) return out;
  // Graphe des sommets des voies de pont.
  const idx = new Map<string, number>();
  const xy: number[] = [];
  const adj: [number, number][][] = [];
  const node = (p: { lat: number; lon: number }, x: number, z: number) => {
    const k = key(p);
    let i = idx.get(k);
    if (i === undefined) { i = adj.length; idx.set(k, i); adj.push([]); xy.push(x, z); }
    return i;
  };
  const ends: [number, number][] = [];
  for (const w of ways) {
    let prev = -1;
    for (let q = 0; q < w.g.length; q++) {
      const i = node(w.g[q], w.pts[q * 2], w.pts[q * 2 + 1]);
      if (prev >= 0 && prev !== i) {
        const d = Math.hypot(xy[i * 2] - xy[prev * 2], xy[i * 2 + 1] - xy[prev * 2 + 1]);
        adj[i].push([prev, d]); adj[prev].push([i, d]);
      }
      prev = i;
    }
    ends.push([idx.get(key(w.g[0]))!, idx.get(key(w.g[w.g.length - 1]))!]);
  }
  const abut = new Set<number>();
  ends.forEach(([a, b], wi) => {
    for (const [i, p] of [[a, ways[wi].g[0]], [b, ways[wi].g[ways[wi].g.length - 1]]] as const) {
      if (ground.has(key(p)) || adj[i].length <= 1) abut.add(i);
    }
  });
  // Distances le long de l'ouvrage depuis chaque culée (Dijkstra ; graphes de quelques centaines de sommets).
  const dist = new Map<number, Float64Array>();
  for (const s of abut) {
    const d = new Float64Array(adj.length).fill(Infinity);
    d[s] = 0;
    const heap: [number, number][] = [[0, s]];
    while (heap.length) {
      let bi = 0;
      for (let q = 1; q < heap.length; q++) if (heap[q][0] < heap[bi][0]) bi = q;
      const [du, u] = heap[bi];
      heap[bi] = heap[heap.length - 1]; heap.pop();
      if (du > d[u]) continue;
      for (const [v, w] of adj[u]) if (du + w < d[v]) { d[v] = du + w; heap.push([d[v], v]); }
    }
    dist.set(s, d);
  }
  ways.forEach((w, wi) => {
    const [i0, i1] = ends[wi];
    let l = 0;
    for (let k = 2; k < w.pts.length; k += 2) l += Math.hypot(w.pts[k] - w.pts[k - 2], w.pts[k + 1] - w.pts[k - 1]);
    const near: [number, number, number][] = [];
    for (const [s, d] of dist) if (Number.isFinite(d[i0]) || Number.isFinite(d[i1])) near.push([s, d[i0], d[i1]]);
    near.sort((p, q) => Math.min(p[1], p[2]) - Math.min(q[1], q[2]));
    const a: number[] = [];
    for (const [s, d0, d1] of near.slice(0, 4)) {
      a.push(xy[s * 2], xy[s * 2 + 1], Number.isFinite(d0) ? d0 : d1 + l, Number.isFinite(d1) ? d1 : d0 + l);
    }
    if (a.length) out.set(w.id, { a: round(a), l: Math.round(l * 10) / 10 });
  });
  return out;
}

/**
 * Convertit une réponse Overpass en données de tuile.
 * Les bâtiments sont attribués à la tuile qui contient leur centroïde ;
 * routes, eau et tram sont découpés aux bords de la tuile.
 */
export function processOsm(json: OverpassJson, i: number, j: number, b: TileBounds): TileData {
  const roads: RoadData[] = [];
  const buildings: BuildingData[] = [];
  const water: number[][] = [];
  const islands: number[][] = [];
  const guessedIdx: number[] = [];
  const trams: number[][] = [];
  const trees: number[] = [];
  const green: GreenArea[] = [];
  const addGreen = (k: number, ring: number[]) => {
    const clipped = clipPolygon(ring, b);
    if (clipped.length >= 6) green.push({ k, pts: round(clipped) });
  };
  const inside = (x: number, z: number) => x >= b.minX && x < b.maxX && z >= b.minZ && z < b.maxZ;
  const seenBuildings = new Set<number>();
  const barriers: BarrierData[] = [];
  const gates: number[] = [];
  const abutments = bridgeAbutments(json);

  for (const el of json.elements) {
    const tags = el.tags ?? {};
    if (el.type === 'node') {
      if (tags.natural === 'tree') {
        const [x, z] = lonLatToLocal(el.lon, el.lat);
        if (inside(x, z)) trees.push(Math.round(x * 10) / 10, Math.round(z * 10) / 10);
      } else if (tags.barrier === 'gate') {
        const [x, z] = lonLatToLocal(el.lon, el.lat);
        if (inside(x, z)) gates.push(Math.round(x * 10) / 10, Math.round(z * 10) / 10);
      }
      continue;
    }
    if (el.type === 'way') {
      if (!el.geometry || el.geometry.length < 2) continue;
      const pts = toLocal(el.geometry);
      // Clôtures : grille (fence, railings), mur, haie. Indépendant des autres attributs (un contour de parc
      // peut porter à la fois leisure=park et barrier=fence).
      if (tags.barrier && /^(fence|railings|wall|hedge|city_wall)$/.test(tags.barrier)) {
        const k = tags.barrier === 'hedge' ? BARRIER.hedge : tags.barrier === 'wall' || tags.barrier === 'city_wall' ? BARRIER.wall : BARRIER.railings;
        const h = num(tags.height);
        for (const piece of clipPolyline(pts, b)) {
          const bar: BarrierData = { k, pts: round(piece) };
          if (h && h > 0.3 && h < 8) bar.h = h;
          barriers.push(bar);
        }
      }
      if (tags.highway) {
        // Places et esplanades piétonnes (surfaces) : sol minéral, jamais de pelouse forcée ni de plantations.
        if (tags.area === 'yes' && /^(pedestrian|footway)$/.test(tags.highway) && pts.length >= 8) {
          addGreen(GREEN.plaza, pts.slice(0, -2));
          continue;
        }
        const r = roadOf(tags);
        if (!r) continue;
        for (const piece of clipPolyline(pts, b)) {
          const road: RoadData = { pts: round(piece), w: Math.round(r.w * 10) / 10, c: r.c };
          if (isBridge(tags)) {
            road.b = 1;
            road.e = round([pts[0], pts[1], pts[pts.length - 2], pts[pts.length - 1]]) as [number, number, number, number];
            const ab = abutments.get(el.id);
            if (ab) { road.a = ab.a; road.l = ab.l; }
          }
          if (tags.oneway === 'yes') road.o = 1;
          roads.push(road);
        }
      } else if (tags.building || tags['building:part']) {
        if (seenBuildings.has(el.id)) continue;
        const info = buildingOf(tags, el.id);
        if (!info) continue;
        let ring = pts.slice(0, -2); // l'anneau OSM est fermé
        if (ring.length < 6) continue;
        const [cx, cz] = centroid(ring);
        if (!inside(cx, cz)) continue;
        if (signedArea(ring) < 0) ring = reversePts(ring);
        seenBuildings.add(el.id);
        const guessed = !tags.height && !tags['building:levels'];
        const area = Math.abs(signedArea(ring));
        // Kiosque, édicule, local technique : sans hauteur connue, une petite emprise ne fait pas une tour de 20 m.
        if (guessed && area < 30) info.h = Math.min(info.h, 3.5 + info.r);
        // Serres : verrière basse, plus haute pour les grands palmariums (Grandes Serres du parc de la Tête d'Or).
        if (guessed && info.s === 5) info.h = area > 1500 ? 13 : area > 300 ? 8 : 4.5;
        if (guessed && info.s !== 5) guessedIdx.push(buildings.length);
        buildings.push({ pts: round(ring), ...info });
      } else if (tags.railway === 'tram') {
        for (const piece of clipPolyline(pts, b)) trams.push(round(piece));
      } else if (tags.natural === 'water' || tags.waterway === 'riverbank') {
        const clipped = clipPolygon(pts.slice(0, -2), b);
        if (clipped.length) water.push(round(clipped));
      } else if (tags.natural === 'tree_row') {
        // Alignement d'arbres : un arbre tous les ~9 m le long de la ligne.
        for (let k = 0; k + 3 < pts.length; k += 2) {
          const dx = pts[k + 2] - pts[k], dz = pts[k + 3] - pts[k + 1];
          const n = Math.max(1, Math.round(Math.hypot(dx, dz) / 9));
          for (let s = 0; s < n; s++) {
            const x = pts[k] + (dx * s) / n, z = pts[k + 1] + (dz * s) / n;
            if (inside(x, z)) trees.push(Math.round(x * 10) / 10, Math.round(z * 10) / 10);
          }
        }
      } else {
        const k = greenKind(tags);
        if (k !== undefined && pts.length >= 8) addGreen(k, pts.slice(0, -2));
      }
      continue;
    }
    if (el.type === 'relation' && greenKind(tags) !== undefined) {
      const outers = (el.members ?? [])
        .filter((m) => m.type === 'way' && m.role !== 'inner' && m.geometry && m.geometry.length > 1)
        .map((m) => toLocal(m.geometry!));
      for (const ring of stitchRings(outers)) addGreen(greenKind(tags)!, ring);
      continue;
    }
    if (el.type === 'relation' && (tags.natural === 'water' || tags.waterway === 'riverbank')) {
      const outers = (el.members ?? [])
        .filter((m) => m.type === 'way' && m.role !== 'inner' && m.geometry && m.geometry.length > 1)
        .map((m) => toLocal(m.geometry!));
      for (const ring of stitchRings(outers)) {
        const clipped = clipPolygon(ring, b);
        if (clipped.length) water.push(round(clipped));
      }
      // Îles (membres « inner ») : terre ferme au milieu de l'eau (Île du Souvenir, Grande Île du parc…).
      const inners = (el.members ?? [])
        .filter((m) => m.type === 'way' && m.role === 'inner' && m.geometry && m.geometry.length > 1)
        .map((m) => toLocal(m.geometry!));
      for (const ring of stitchRings(inners)) {
        const clipped = clipPolygon(ring, b);
        if (clipped.length) islands.push(round(clipped));
      }
    }
  }
  // Pavillons de parc (buvettes, théâtre de Guignol, abris d'animaux…) sans hauteur connue : un ou deux niveaux,
  // pas un immeuble lyonnais de 20 m au milieu des pelouses.
  const parks = green.filter((a) => a.k === GREEN.park);
  for (const k of guessedIdx) {
    const bd = buildings[k];
    const [cx, cz] = centroid(bd.pts);
    if (parks.some((a) => inRing(cx, cz, a.pts))) bd.h = Math.min(bd.h, 4.5 + bd.r * 2.5);
  }
  return { v: 1, i, j, roads, buildings, water, islands, trams, trees, green, barriers, gates };
}

function inRing(x: number, z: number, r: number[]): boolean {
  let ins = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const zi = r[i + 1], zj = r[j + 1];
    if ((zi > z) !== (zj > z) && x < ((r[j] - r[i]) * (z - zi)) / (zj - zi) + r[i]) ins = !ins;
  }
  return ins;
}
