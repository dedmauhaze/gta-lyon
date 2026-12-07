import * as THREE from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';
import { FAR_RADIUS, NEAR_RADIUS, WORLD_BOUNDS } from '../config.ts';
import { lonLatToLocal, tileKey, tileOf } from '../geo.ts';
import type { BuiltTile, GeomArrays } from './buildTypes.ts';
import type { WorkerRequest, WorkerResponse } from './tileWorker.ts';
import { loadKit, type KitPrefabs } from '../render/kit.ts';
import { createParkedCarGeometries, createParkedCarMaterial, createPropGeometries, createPropMaterials } from '../render/props.ts';

/** Type de mobilier « voiture garée » (PROP.car côté construction). */
const CAR_TYPE = 4;
import {
  createBuildingMaterial, createRailMaterial, createRoadMaterial, createTerrainMaterial, createTreeGeometry,
  createTreeMaterial, createWaterMaterial, createRailingMaterial, createWallMaterial, createHedgeMaterial, createGiltMaterial, createLanternMaterial, hybrid, TREE_VARIANTS,
} from '../render/materials.ts';
import { Vegetation } from '../render/vegetation.ts';

type Lod = 'near' | 'far';

interface Tile {
  key: string;
  i: number;
  j: number;
  lod: Lod;
  group: THREE.Group;
  terrainMat: THREE.Material;
  texture: THREE.Texture | null;
  collider: RAPIER.Collider | null;
  data: BuiltTile;
}

const [minWX, maxWZ] = lonLatToLocal(WORLD_BOUNDS.west, WORLD_BOUNDS.south);
const [maxWX, minWZ] = lonLatToLocal(WORLD_BOUNDS.east, WORLD_BOUNDS.north);
const [minTI, minTJ] = tileOf(minWX, minWZ);
const [maxTI, maxTJ] = tileOf(maxWX, maxWZ);

/** Maillages remplacés par le photomaillage quand il est actif. */
/** (Vide : en mode hybride, chaque matériau masque lui-même sa partie lointaine.) */
const PROCEDURAL = new Set<string>();

function toGeometry(g: GeomArrays): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(g.position, 3));
  if (g.normal) geo.setAttribute('normal', new THREE.BufferAttribute(g.normal, 3));
  if (g.uv) geo.setAttribute('uv', new THREE.BufferAttribute(g.uv, 2));
  if (g.color) geo.setAttribute('color', new THREE.BufferAttribute(g.color, 3));
  if (g.info) geo.setAttribute('info', new THREE.BufferAttribute(g.info, 4));
  geo.setIndex(new THREE.BufferAttribute(g.index, 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

/**
 * Streaming de la ville par tuiles autour d'un point focal.
 * - LOD « near » (rayon NEAR_RADIUS) : routes, rails, collisions, orthophoto HD.
 * - LOD « far » (jusqu'à FAR_RADIUS) : relief, orthophoto basse résolution, bâtiments.
 */
export class TileManager {
  readonly root = new THREE.Group();
  readonly tiles = new Map<string, Tile>();
  private pending = new Map<string, Lod>();
  private queue: { i: number; j: number; lod: Lod; d: number }[] = [];
  private workers: Worker[] = [];
  private nextWorker = 0;
  private readonly maxInFlight = 4;
  private center: [number, number] = [Infinity, Infinity];
  private readonly buildingMat = createBuildingMaterial();
  private readonly roadMat = createRoadMaterial();
  private readonly waterMat = createWaterMaterial();
  private readonly railMat = createRailMaterial();
  private readonly treeGeos = Array.from({ length: TREE_VARIANTS }, (_, v) => createTreeGeometry(v));
  private readonly treeMat = createTreeMaterial();
  private readonly barrierMats = { iron: createRailingMaterial(), wall: createWallMaterial(), hedge: createHedgeMaterial(), gold: createGiltMaterial(), glass: createLanternMaterial() };
  /** Végétation basse des parcs (rosiers et fleurs par tuile ; arbustes détaillés autour de la caméra). */
  readonly vegetation = new Vegetation();
  private readonly propGeos = createPropGeometries();
  private readonly carGeos = createParkedCarGeometries();
  private readonly propMats = createPropMaterials();
  private readonly carMat = createParkedCarMaterial();
  /** Appelé quand une tuile change (minicarte, apparition). */
  onTileChange: (() => void) | null = null;
  errors = 0;
  /** Photomaillage actif : la géométrie procédurale (relief, bâtiments, routes, arbres) est masquée, les collisions restent. */
  private photo = false;

  constructor(private world: RAPIER.World, private rapier: typeof RAPIER, private anisotropy: number) {
    this.root.name = 'city';
    const n = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 2));
    for (let k = 0; k < n; k++) {
      const w = new Worker(new URL('./tileWorker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (ev: MessageEvent<WorkerResponse>) => this.onMessage(ev.data);
      this.workers.push(w);
    }
    loadKit(undefined, anisotropy).then((k) => {
      this.kit = k;
      for (const t of this.tiles.values()) if (t.lod === 'near') { this.addKit(t.group, t.data.props); this.applyPhoto(t.group); }
    }).catch((err) => console.warn('[mobilier] kit indisponible', err));
  }

  private kit: KitPrefabs | null = null;
  /** Mobilier du kit CC0 (corbeilles, arceaux, bornes incendie, abris) : un InstancedMesh par gabarit et matériau. */
  private addKit(group: THREE.Group, props: Float32Array) {
    if (!this.kit || group.userData.kit) return;
    group.userData.kit = true;
    // Kit chargé après la tuile : on retire les versions procédurales des gabarits qu'il remplace.
    for (const o of group.children.filter((c) => c.name === 'props' && this.kit!.has(c.userData.propType))) {
      (o as THREE.InstancedMesh).dispose();
      group.remove(o);
    }
    const mtx = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    for (const [type, parts] of this.kit) {
      const idx: number[] = [];
      for (let o = 0; o < props.length; o += 5) if (props[o + 4] === type) idx.push(o);
      if (!idx.length) continue;
      for (const part of parts) {
        const inst = new THREE.InstancedMesh(part.geometry, part.material, idx.length);
        idx.forEach((o, n) => {
          q.setFromAxisAngle(up, props[o + 3]);
          p.set(props[o], props[o + 1], props[o + 2]);
          inst.setMatrixAt(n, mtx.compose(p, q, one));
        });
        inst.castShadow = true;
        inst.receiveShadow = true;
        inst.computeBoundingSphere();
        inst.name = 'props';
        group.add(inst);
      }
    }
  }

  /** Nombre de tuiles proches prêtes autour du point focal (pour l'écran de chargement). */
  readiness(): { ready: number; total: number } {
    const [ci, cj] = this.center;
    let ready = 0, total = 0;
    for (let dj = -NEAR_RADIUS; dj <= NEAR_RADIUS; dj++) for (let di = -NEAR_RADIUS; di <= NEAR_RADIUS; di++) {
      total++;
      if (this.tiles.get(tileKey(ci + di, cj + dj))?.lod === 'near') ready++;
    }
    return { ready, total };
  }

  isNearReady(x: number, z: number): boolean {
    const [i, j] = tileOf(x, z);
    return this.tiles.get(tileKey(i, j))?.lod === 'near';
  }

  update(x: number, z: number) {
    const [ci, cj] = tileOf(x, z);
    if (ci !== this.center[0] || cj !== this.center[1]) {
      this.center = [ci, cj];
      this.retarget(ci, cj);
    }
    this.pump();
  }

  private wanted(ci: number, cj: number): Map<string, { i: number; j: number; lod: Lod; d: number }> {
    const out = new Map<string, { i: number; j: number; lod: Lod; d: number }>();
    for (let dj = -FAR_RADIUS; dj <= FAR_RADIUS; dj++) for (let di = -FAR_RADIUS; di <= FAR_RADIUS; di++) {
      const i = ci + di, j = cj + dj;
      if (i < minTI || i > maxTI || j < minTJ || j > maxTJ) continue;
      const d = Math.max(Math.abs(di), Math.abs(dj));
      out.set(tileKey(i, j), { i, j, lod: d <= NEAR_RADIUS ? 'near' : 'far', d: Math.hypot(di, dj) });
    }
    return out;
  }

  private retarget(ci: number, cj: number) {
    const want = this.wanted(ci, cj);
    // Déchargement / rétrogradation.
    for (const [key, t] of this.tiles) {
      const w = want.get(key);
      if (!w) this.unload(t);
      else if (w.lod === 'far' && t.lod === 'near') this.dropNearDetail(t);
    }
    for (const [key, lod] of this.pending) {
      if (!want.has(key)) {
        this.pending.delete(key);
        for (const w of this.workers) w.postMessage({ type: 'cancel', key } satisfies WorkerRequest);
      } else if (lod !== want.get(key)!.lod) this.pending.delete(key);
    }
    this.queue = [...want.values()]
      .filter((w) => {
        const key = tileKey(w.i, w.j);
        const t = this.tiles.get(key);
        return (!t || (w.lod === 'near' && t.lod === 'far')) && this.pending.get(key) !== w.lod;
      })
      // Proches d'abord, puis par distance.
      .sort((a, b) => (a.lod === b.lod ? a.d - b.d : a.lod === 'near' ? -1 : 1));
  }

  private pump() {
    while (this.pending.size < this.maxInFlight && this.queue.length) {
      const w = this.queue.shift()!;
      const key = tileKey(w.i, w.j);
      this.pending.set(key, w.lod);
      const worker = this.workers[this.nextWorker++ % this.workers.length];
      worker.postMessage({ type: 'build', i: w.i, j: w.j, lod: w.lod } satisfies WorkerRequest);
    }
  }

  private onMessage(msg: WorkerResponse) {
    if (msg.type === 'error') {
      console.warn(`[tuile ${msg.key}]`, msg.message);
      this.errors++;
      if (this.pending.get(msg.key) === msg.lod) {
        this.pending.delete(msg.key);
        // Nouvelle tentative plus tard.
        const [i, j] = msg.key.split('_').map(Number);
        setTimeout(() => {
          const want = this.wanted(this.center[0], this.center[1]).get(msg.key);
          if (want && !this.pending.has(msg.key) && this.tiles.get(msg.key)?.lod !== want.lod) this.queue.push({ i, j, lod: want.lod, d: want.d });
        }, 4000);
      }
      return;
    }
    const t = msg.tile;
    if (this.pending.get(t.key) !== t.lod) { t.ortho?.close(); return; }
    this.pending.delete(t.key);
    const old = this.tiles.get(t.key);
    if (old) this.unload(old);
    this.add(t);
    this.onTileChange?.();
  }

  private add(data: BuiltTile) {
    const group = new THREE.Group();
    group.name = `tile_${data.key}`;
    let texture: THREE.Texture | null = null;
    if (data.ortho) {
      texture = new THREE.Texture(data.ortho as unknown as HTMLImageElement);
      texture.flipY = false;
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = this.anisotropy;
      texture.generateMipmaps = true;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.needsUpdate = true;
    }
    let maskTex: THREE.DataTexture | null = null;
    if (data.waterMask) {
      maskTex = new THREE.DataTexture(data.waterMask, 512, 512, THREE.RedFormat, THREE.UnsignedByteType);
      maskTex.magFilter = maskTex.minFilter = THREE.LinearFilter;
      maskTex.wrapS = maskTex.wrapT = THREE.ClampToEdgeWrapping;
      maskTex.needsUpdate = true;
    }
    let grassTex: THREE.DataTexture | null = null;
    if (data.greenMask) {
      grassTex = new THREE.DataTexture(data.greenMask, 256, 256, THREE.RGFormat, THREE.UnsignedByteType);
      grassTex.magFilter = grassTex.minFilter = THREE.LinearFilter;
      grassTex.wrapS = grassTex.wrapT = THREE.ClampToEdgeWrapping;
      grassTex.needsUpdate = true;
    }
    const terrainMat = createTerrainMaterial(texture, maskTex, grassTex);
    if (maskTex) terrainMat.userData.mask = maskTex;
    if (grassTex) terrainMat.userData.grass = grassTex;
    const terrain = new THREE.Mesh(toGeometry(data.terrain), terrainMat);
    terrain.receiveShadow = true;
    terrain.name = 'terrain';
    group.add(terrain);

    if (data.buildings) {
      const m = new THREE.Mesh(toGeometry(data.buildings), this.buildingMat);
      m.castShadow = true;
      m.receiveShadow = true;
      m.name = 'buildings';
      group.add(m);
    }
    if (data.roads) {
      const m = new THREE.Mesh(toGeometry(data.roads), this.roadMat);
      m.receiveShadow = true;
      m.name = 'roads';
      group.add(m);
    }
    if (data.rails) {
      const m = new THREE.Mesh(toGeometry(data.rails), this.railMat);
      m.receiveShadow = true;
      m.name = 'rails';
      group.add(m);
    }
    if (data.water) {
      const m = new THREE.Mesh(toGeometry(data.water), this.waterMat);
      m.receiveShadow = true;
      m.name = 'water';
      group.add(m);
    }
    if (data.barriers) {
      for (const k of ['iron', 'wall', 'hedge', 'gold', 'glass'] as const) {
        const g = data.barriers[k];
        if (!g) continue;
        const m = new THREE.Mesh(toGeometry(g), this.barrierMats[k]);
        m.castShadow = k === 'wall' || k === 'hedge';
        m.receiveShadow = true;
        m.name = 'barriers';
        group.add(m);
      }
    }
    if (data.landmarks.length) group.userData.landmarks = data.landmarks;
    if (data.shrubs.length) {
      group.userData.shrubs = data.shrubs;
      this.vegetation.addTileBlooms(group, data.shrubs);
    }
    const nTrees = data.trees.length / 4;
    if (nTrees) {
      // Trois silhouettes d'arbres (tirées par position), échelle légèrement anisotrope : plus de clones.
      const variantOf = (k: number) => Math.floor(Math.abs(Math.sin(data.trees[k * 4] * 3.17 + data.trees[k * 4 + 2] * 1.93) * 9631.7) % 1 * TREE_VARIANTS);
      const counts = new Array(TREE_VARIANTS).fill(0);
      for (let k = 0; k < nTrees; k++) counts[variantOf(k)]++;
      const mtx = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
      const up = new THREE.Vector3(0, 1, 0);
      this.treeGeos.forEach((geo, v) => {
        if (!counts[v]) return;
        const inst = new THREE.InstancedMesh(geo, this.treeMat, counts[v]);
        let n = 0;
        for (let k = 0; k < nTrees; k++) {
          if (variantOf(k) !== v) continue;
          const o = k * 4, sc = data.trees[o + 3];
          const h = Math.abs(Math.sin(data.trees[o] * 7.7 + data.trees[o + 2] * 3.3) * 4271.3) % 1;
          q.setFromAxisAngle(up, (data.trees[o] * 13.37 + data.trees[o + 2] * 7.1) % (Math.PI * 2));
          s.set(sc * (0.92 + 0.16 * h), sc * (0.9 + 0.2 * ((h * 7.3) % 1)), sc * (0.92 + 0.16 * ((h * 3.1) % 1)));
          p.set(data.trees[o], data.trees[o + 1] - 0.2, data.trees[o + 2]);
          inst.setMatrixAt(n++, mtx.compose(p, q, s));
        }
        inst.castShadow = true;
        inst.receiveShadow = true;
        inst.computeBoundingSphere();
        inst.name = 'trees';
        group.add(inst);
      });
    }

    // Mobilier urbain : un InstancedMesh par type.
    const nProps = data.props.length / 5;
    if (nProps) {
      const counts = new Array(16).fill(0);
      for (let k = 0; k < nProps; k++) counts[data.props[k * 5 + 4]]++;
      const mtx = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), p = new THREE.Vector3();
      const up = new THREE.Vector3(0, 1, 0);
      this.propGeos.forEach((geo, type) => {
        // Gabarit du kit CC0 disponible (banc…) : il remplace la version procédurale.
        if (!counts[type] || (data.lod === 'near' && this.kit?.has(type))) return;
        // Voitures : un gabarit par véhicule (citadine, berline, SUV), tiré par position.
        const variants = type === CAR_TYPE ? this.carGeos.length : 1;
        const variantOf = (o: number) => type === CAR_TYPE
          ? Math.floor(Math.abs(Math.sin(data.props[o] * 5.31 + data.props[o + 2] * 2.77) * 7919.3) % 1 * variants) : 0;
        for (let v = 0; v < variants; v++) {
          let cnt = 0;
          for (let k = 0; k < nProps; k++) if (data.props[k * 5 + 4] === type && variantOf(k * 5) === v) cnt++;
          if (!cnt) continue;
          const vgeo = type === CAR_TYPE ? this.carGeos[v] : geo;
          const inst = new THREE.InstancedMesh(vgeo, type === CAR_TYPE ? this.carMat : this.propMats, cnt);
          // Voitures garées : positions gardées pour les remplacer de près par des modèles détaillés (ParkedCars).
          const cars = type === CAR_TYPE ? new Float32Array(cnt * 4) : null;
          let n = 0;
          for (let k = 0; k < nProps; k++) {
            const o = k * 5;
            if (data.props[o + 4] !== type || variantOf(o) !== v) continue;
            q.setFromAxisAngle(up, data.props[o + 3]);
            p.set(data.props[o], data.props[o + 1], data.props[o + 2]);
            cars?.set([data.props[o], data.props[o + 1], data.props[o + 2], data.props[o + 3]], n * 4);
            inst.setMatrixAt(n++, mtx.compose(p, q, one));
          }
          if (cars) inst.userData.cars = cars;
          inst.userData.propType = type;
          inst.castShadow = type !== 1;
          inst.receiveShadow = true;
          inst.computeBoundingSphere();
          inst.name = 'props';
          group.add(inst);
        }
      });
    }

    let collider: RAPIER.Collider | null = null;
    if (data.collider && data.collider.index.length) {
      const desc = this.rapier.ColliderDesc.trimesh(data.collider.position, data.collider.index)
        .setFriction(1.0);
      collider = this.world.createCollider(desc);
    }

    if (data.lod === 'near') this.addKit(group, data.props);
    this.applyPhoto(group);
    this.root.add(group);
    this.tiles.set(data.key, { key: data.key, i: data.i, j: data.j, lod: data.lod, group, terrainMat, texture, collider, data });
  }

  /** Passage near → far sans recharger : on retire collisions, routes et rails. */
  private dropNearDetail(t: Tile) {
    if (t.collider) { this.world.removeCollider(t.collider, false); t.collider = null; }
    for (const o of t.group.children.filter((c) => c.name === 'roads' || c.name === 'barriers')) { (o as THREE.Mesh).geometry.dispose(); t.group.remove(o); }
    for (const o of t.group.children.filter((c) => c.name === 'blooms')) { (o as THREE.InstancedMesh).dispose(); t.group.remove(o); }
    delete t.group.userData.shrubs;
    // Mobilier (géométries partagées : on ne libère que les instances).
    for (const o of t.group.children.filter((c) => c.name === 'props')) { (o as THREE.InstancedMesh).dispose(); t.group.remove(o); }
    t.group.userData.kit = false;
    t.lod = 'far';
  }

  private unload(t: Tile) {
    this.tiles.delete(t.key);
    this.root.remove(t.group);
    t.group.traverse((o) => {
      // Géométries partagées (monuments clonés) : jamais libérées avec la tuile.
      if ((o as THREE.Mesh).isMesh && !(o as THREE.InstancedMesh).isInstancedMesh && !o.userData.shared) (o as THREE.Mesh).geometry.dispose();
      if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
    });
    (t.terrainMat.userData.mask as THREE.Texture | undefined)?.dispose();
    (t.terrainMat.userData.grass as THREE.Texture | undefined)?.dispose();
    t.terrainMat.dispose();
    t.texture?.dispose();
    (t.data.ortho as ImageBitmap | null)?.close?.();
    if (t.collider) this.world.removeCollider(t.collider, false);
  }

  /** Bascule rendu photoréaliste (photomaillage) / procédural. */
  setPhotoMode(on: boolean) {
    this.photo = on;
    hybrid.value = on ? 1 : 0;
    for (const t of this.tiles.values()) this.applyPhoto(t.group);
  }

  private applyPhoto(group: THREE.Group) {
    for (const o of group.children) if (PROCEDURAL.has(o.name)) o.visible = !this.photo;
  }

  /** Points de chaussée (x, y, z) dans un rayon donné, pour recaler le photomaillage. */
  roadSamples(x: number, z: number, radius: number, max: number): number[][] {
    const out: number[][] = [];
    for (const t of this.tiles.values()) {
      if (t.lod !== 'near') continue;
      const s = t.data.spawns;
      for (let k = 0; k < s.length; k += 4) {
        if ((s[k] - x) ** 2 + (s[k + 2] - z) ** 2 < radius * radius) out.push([s[k], s[k + 1], s[k + 2]]);
      }
    }
    // Sous-échantillonnage régulier.
    const step = Math.max(1, Math.floor(out.length / max));
    return out.filter((_, k) => k % step === 0).slice(0, max);
  }

  /** Point de route le plus proche (pour faire apparaître le véhicule). */
  nearestSpawn(x: number, z: number): [number, number, number, number] | null {
    let best: [number, number, number, number] | null = null;
    let bestD = Infinity;
    for (const t of this.tiles.values()) {
      const s = t.data.spawns;
      for (let k = 0; k < s.length; k += 4) {
        const d = (s[k] - x) ** 2 + (s[k + 2] - z) ** 2;
        if (d < bestD) { bestD = d; best = [s[k], s[k + 1], s[k + 2], s[k + 3]]; }
      }
    }
    return best;
  }

  /**
   * Point de chaussée le plus proche (projection exacte sur l'axe des voies des tuiles proches, ponts et
   * allées comprises) : [x, y, z, cap] ; null si aucune tuile proche n'a de réseau dans `maxD` mètres.
   */
  nearestRoadPoint(x: number, z: number, maxD = Infinity): [number, number, number, number] | null {
    let best: [number, number, number, number] | null = null;
    let bestD = maxD * maxD;
    for (const t of this.tiles.values()) {
      const tr = t.lod === 'near' ? t.data.traffic : null;
      if (!tr) continue;
      for (const r of tr.roads) {
        const p = r.pts, ys = r.ys;
        for (let k = 0; k + 3 < p.length; k += 2) {
          const ax = p[k], az = p[k + 1], dx = p[k + 2] - ax, dz = p[k + 3] - az;
          const l2 = dx * dx + dz * dz;
          if (l2 < 1e-6) continue;
          const f = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2));
          const px = ax + dx * f, pz = az + dz * f;
          const d = (px - x) ** 2 + (pz - z) ** 2;
          if (d < bestD) {
            bestD = d;
            const i = k / 2;
            best = [px, ys[i] + (ys[i + 1] - ys[i]) * f, pz, Math.atan2(dx, dz)];
          }
        }
      }
    }
    return best;
  }

  /** Vrai si (x, z) tombe dans un bâtiment (à `margin` mètres près) ou dans l'eau (hors îles). */
  blockedAt(x: number, z: number, margin = 2.5): boolean {
    const probes = [[0, 0], [margin, 0], [-margin, 0], [0, margin], [0, -margin]];
    for (const t of this.tiles.values()) {
      const m = t.data.map;
      for (const b of m.buildings) for (const [dx, dz] of probes) if (inRing(x + dx, z + dz, b)) return true;
      if (m.water.some((w) => inRing(x, z, w)) && !m.islands.some((w) => inRing(x, z, w))) return true;
    }
    return false;
  }

  stats() {
    let tris = 0;
    for (const t of this.tiles.values()) t.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && m.geometry.index) tris += (m.geometry.index.count / 3) * ((o as THREE.InstancedMesh).count ?? 1);
    });
    return { tiles: this.tiles.size, pending: this.pending.size, queued: this.queue.length, tris };
  }
}

/** Point dans un polygone (anneau x, z aplati). */
function inRing(x: number, z: number, r: ArrayLike<number>): boolean {
  let inside = false;
  for (let a = 0, n = r.length / 2, b = n - 1; a < n; b = a++) {
    const xa = r[a * 2], za = r[a * 2 + 1], xb = r[b * 2], zb = r[b * 2 + 1];
    if ((za > z) !== (zb > z) && x < ((xb - xa) * (z - za)) / (zb - za) + xa) inside = !inside;
  }
  return inside;
}
