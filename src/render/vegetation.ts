import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { attribute, float, hash, instanceIndex, mix, mx_noise_float, positionWorld, smoothstep, step, texture, uv, vec3, vec4, cameraPosition, max, luminance } from 'three/tsl';
import { tex } from './textures.ts';
import { nearMask } from './materials.ts';
import type { Quality } from './renderer.ts';

/**
 * Végétation basse des parcs.
 * - Arbustes, fougères, oseille, ortie : modèles Poly Haven (CC0), affichés seulement près de la caméra
 *   (les plus proches d'abord), avec une pousse progressive en bord de rayon au lieu d'une apparition brutale.
 * - Rosiers et massifs de fleurs : touffes en cartes croisées (peu coûteuses), visibles à toute distance,
 *   fleurs colorées par plages comme des parterres dessinés.
 * Instances par tuile : `group.userData.shrubs` = [x, y, z, cap, échelle, modèle] × n (voir SHRUB, build.ts).
 */
/** Fichiers Poly Haven (plusieurs variantes côte à côte par fichier) et facteur d'échelle vers la taille voulue. */
const MODELS: [string, number][] = [
  ['shrub_02', 1], ['shrub_03', 2.4], ['shrub_04', 2.8], ['fern_02', 1.6], ['shrub_sorrel_01', 5], ['weed_plant_02', 4],
];
const ROSE = 6, FLOWER = 7;
const DETAIL: Record<Quality, { n: number; range: number }> = {
  low: { n: 120, range: 25 },
  medium: { n: 380, range: 40 },
  high: { n: 700, range: 55 },
};

interface Part { geometry: THREE.BufferGeometry; material: THREE.Material }

/** Touffe en 3 cartes verticales croisées (60°) + une carte horizontale au sommet ; `part` 0 feuillage. */
export function createPlantCardGeometry(w: number, h: number, topR = 0.4, topY = 0.7): THREE.BufferGeometry {
  const P: number[] = [], N: number[] = [], U: number[] = [], I: number[] = [], F: number[] = [];
  const quad = (a: number[], b: number[], c: number[], d: number[], n: number[]) => {
    const o = P.length / 3;
    P.push(...a, ...b, ...c, ...d);
    for (let k = 0; k < 4; k++) { N.push(...n); F.push(n[1] > 0.9 ? 1 : 0); }
    U.push(0, 0, 1, 0, 1, 1, 0, 1);
    I.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  for (let k = 0; k < 3; k++) {
    const a = (k * Math.PI) / 3, c = Math.cos(a) * w / 2, s = Math.sin(a) * w / 2;
    // Cartes légèrement évasées vers le haut (touffe plus large au sommet).
    quad([-c * 0.7, 0, -s * 0.7], [c * 0.7, 0, s * 0.7], [c, h, s], [-c, h, -s], [-Math.sin(a), 0.3, Math.cos(a)]);
  }
  const r = w * topR, y = h * topY;
  quad([-r, y, -r], [-r, y, r], [r, y, r], [r, y, -r], [0, 1, 0]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
  g.setAttribute('cardTop', new THREE.Float32BufferAttribute(F, 1));
  g.setIndex(I);
  g.computeBoundingSphere();
  return g;
}

/** Feuillage (atlas CC0) semé de fleurs ; couleurs par plages (massifs) choisies dans `palette`. */
export function createBloomMaterial(palette: [number, number, number][], density: number): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ side: THREE.DoubleSide });
  const lu = uv();
  const leafOp = texture(tex('leaves', 'opacity'), lu.mul(0.8)).r;
  const leafTex = texture(tex('leaves', 'color'), lu.mul(0.8)).rgb;
  // Plages de couleur (parterres) : bruit lent sur la position, un peu de mélange par plante.
  const pick = mx_noise_float(positionWorld.xz.mul(0.18)).mul(0.5).add(0.5).mul(0.8).add(hash(instanceIndex).mul(0.2)).clamp(0, 0.999);
  let col: any = vec3(...palette[0]);
  for (let k = 1; k < palette.length; k++) col = mix(col, vec3(...palette[k]), step(k / palette.length, pick));
  // Fleurs : taches arrondies, surtout dans le haut de la touffe.
  const spot = mx_noise_float(positionWorld.mul(16)).add(mx_noise_float(positionWorld.mul(41)).mul(0.35));
  const flat = step(0.5, attribute('cardTop', 'float'));
  const top = smoothstep(0.25, 0.75, lu.y).max(flat);
  // Vue de dessus (carte horizontale) : tapis de fleurs, feuillage dans les interstices.
  const bloom = smoothstep(flat.mul(-0.18).add(density), flat.mul(-0.18).add(density + 0.08), spot).mul(top);
  const leaf = leafTex.div(max(luminance(leafTex), 0.04)).mul(vec3(0.16, 0.3, 0.08)).clamp(0, 1);
  const petal = col.mul(mx_noise_float(positionWorld.mul(40)).mul(0.25).add(0.9));
  m.colorNode = vec4(mix(leaf, petal, bloom), 1);
  m.roughnessNode = mix(float(0.85), float(0.6), bloom);
  // Au loin : touffe pleine (plus de scintillement des découpes).
  const far = smoothstep(12, 35, positionWorld.xz.distance(cameraPosition.xz));
  // Silhouette arrondie et frangée (plus de cartes carrées visibles).
  const round = lu.sub(0.5).length().add(mx_noise_float(vec3(lu.mul(7), 1.3)).mul(0.08)).lessThan(0.48);
  m.maskNode = nearMask().and(round).and(leafOp.add(bloom).add(far.mul(0.6)).greaterThan(0.45));
  return m;
}

const ROSE_COLORS: [number, number, number][] = [[0.62, 0.03, 0.06], [0.85, 0.32, 0.45], [0.92, 0.88, 0.8], [0.9, 0.62, 0.12], [0.88, 0.38, 0.26]];
const FLOWER_COLORS: [number, number, number][] = [[0.8, 0.08, 0.1], [0.95, 0.75, 0.1], [0.45, 0.2, 0.62], [0.95, 0.92, 0.88], [0.92, 0.42, 0.08], [0.85, 0.3, 0.55]];

export class Vegetation {
  readonly group = new THREE.Group();
  private q_: Quality = 'medium';
  get quality() { return this.q_; }
  set quality(q: Quality) { this.q_ = q; this.lastX = Infinity; }
  /** Variantes (chacune : ses maillages instanciés) par modèle. */
  private inst: THREE.InstancedMesh[][][] = [];
  private lastX = Infinity;
  private lastZ = Infinity;
  private lastCount = -1;
  private m = new THREE.Matrix4();
  private qt = new THREE.Quaternion();
  private p = new THREE.Vector3();
  private s = new THREE.Vector3();
  private up = new THREE.Vector3(0, 1, 0);
  /** Cartes croisées partagées par les tuiles (rosiers, fleurs). */
  readonly roseGeo = createPlantCardGeometry(0.75, 0.75);
  readonly flowerGeo = createPlantCardGeometry(0.45, 0.3, 0.68, 0.85);
  readonly roseMat = createBloomMaterial(ROSE_COLORS, 0.3);
  readonly flowerMat = createBloomMaterial(FLOWER_COLORS, 0.08);

  constructor() { this.group.name = 'vegetation'; }

  async load(base = '/models/vegetation/') {
    const loader = new GLTFLoader();
    const gltfs = await Promise.all(MODELS.map(([n]) => loader.loadAsync(`${base}${n}.glb`).catch(() => null)));
    const MAX = DETAIL.high.n;
    gltfs.forEach((g, k) => {
      const variants: Part[][] = [];
      if (g) {
        g.scene.updateMatrixWorld(true);
        // Nœuds de premier niveau : variantes posées côte à côte (sauf si ce sont les feuilles d'une même plante).
        const nodes = g.scene.children;
        const spread = nodes.reduce((m, a) => Math.max(m, ...nodes.map((b) => a.position.distanceTo(b.position))), 0);
        const groups = spread > 0.4 ? nodes.map((n) => [n]) : [nodes];
        for (const grp of groups) {
          const parts: Part[] = [];
          const origin = grp.length === 1 ? grp[0].getWorldPosition(new THREE.Vector3()) : new THREE.Vector3();
          for (const n of grp) n.traverse((o) => {
            const mesh = o as THREE.Mesh;
            if (!mesh.isMesh) return;
            const geo = mesh.geometry.clone();
            geo.applyMatrix4(mesh.matrixWorld);
            geo.translate(-origin.x, 0, -origin.z);
            geo.scale(MODELS[k][1], MODELS[k][1], MODELS[k][1]);
            const mat = mesh.material as THREE.MeshStandardMaterial;
            mat.side = THREE.DoubleSide;
            parts.push({ geometry: geo, material: mat });
          });
          if (!parts.length) continue;
          // Base au sol (y = 0).
          const box = new THREE.Box3();
          for (const pt of parts) { pt.geometry.computeBoundingBox(); box.union(pt.geometry.boundingBox!); }
          for (const pt of parts) { pt.geometry.translate(0, -box.min.y, 0); pt.geometry.computeBoundingSphere(); }
          variants.push(parts);
        }
      }
      this.inst[k] = variants.map((parts) => parts.map((pt) => {
        const im = new THREE.InstancedMesh(pt.geometry, pt.material, MAX);
        im.count = 0;
        im.receiveShadow = true;
        im.frustumCulled = false;
        this.group.add(im);
        return im;
      }));
    });
    this.lastX = Infinity;
  }

  /** Construit les rosiers et fleurs d'une tuile (instances permanentes, ajoutées au groupe de la tuile). */
  addTileBlooms(group: THREE.Group, shrubs: Float32Array) {
    for (const [kind, geo, mat] of [[ROSE, this.roseGeo, this.roseMat], [FLOWER, this.flowerGeo, this.flowerMat]] as const) {
      let n = 0;
      for (let k = 5; k < shrubs.length; k += 6) if (shrubs[k] === kind) n++;
      if (!n) continue;
      const im = new THREE.InstancedMesh(geo, mat, n);
      let i = 0;
      for (let k = 0; k < shrubs.length; k += 6) {
        if (shrubs[k + 5] !== kind) continue;
        const sc = shrubs[k + 4];
        this.qt.setFromAxisAngle(this.up, shrubs[k + 3]);
        this.p.set(shrubs[k], shrubs[k + 1] - 0.05, shrubs[k + 2]);
        this.s.set(sc, sc * (0.85 + ((sc * 7.3) % 0.3)), sc);
        im.setMatrixAt(i++, this.m.compose(this.p, this.qt, this.s));
      }
      im.receiveShadow = true;
      im.computeBoundingSphere();
      im.name = 'blooms';
      group.add(im);
    }
  }

  /** À chaque image : arbustes détaillés les plus proches ; recalcul seulement si la caméra a bougé. */
  update(groups: Iterable<THREE.Object3D>, camX: number, camZ: number) {
    if (!this.inst.length) return;
    const lists: Float32Array[] = [];
    for (const g of groups) { const s = g.userData.shrubs as Float32Array | undefined; if (s?.length) lists.push(s); }
    if (lists.length === this.lastCount && (camX - this.lastX) ** 2 + (camZ - this.lastZ) ** 2 < 9) return;
    this.lastX = camX; this.lastZ = camZ; this.lastCount = lists.length;
    const cfg = DETAIL[this.q_];
    const R2 = cfg.range * cfg.range;
    const near: { s: Float32Array; k: number; d: number }[] = [];
    for (const s of lists) for (let k = 0; k < s.length; k += 6) {
      if (s[k + 5] >= ROSE) continue;
      const d = (s[k] - camX) ** 2 + (s[k + 2] - camZ) ** 2;
      if (d < R2) near.push({ s, k, d });
    }
    near.sort((a, b) => a.d - b.d);
    near.length = Math.min(near.length, cfg.n);
    const counts = this.inst.map((v) => v.map(() => 0));
    const edge = Math.sqrt(near.length ? near[near.length - 1].d : R2);
    for (const { s, k, d } of near) {
      const model = s[k + 5], vars = this.inst[model];
      if (!vars?.length) continue;
      const v = Math.floor(Math.abs(Math.sin(s[k] * 12.9898 + s[k + 2] * 78.233) * 43758.5453) % 1 * vars.length);
      // Pousse progressive sur les derniers 25 % du rayon effectif (pas d'apparition brutale).
      const grow = Math.min(1, (edge - Math.sqrt(d)) / (edge * 0.25) + 0.05);
      const sc = s[k + 4] * grow;
      this.qt.setFromAxisAngle(this.up, s[k + 3]);
      this.p.set(s[k], s[k + 1] - 0.05, s[k + 2]);
      this.s.set(sc, sc, sc);
      this.m.compose(this.p, this.qt, this.s);
      for (const im of vars[v]) im.setMatrixAt(counts[model][v], this.m);
      counts[model][v]++;
    }
    this.inst.forEach((vars, model) => vars.forEach((ims, v) => {
      for (const im of ims) { im.count = counts[model][v]; im.instanceMatrix.needsUpdate = true; }
    }));
  }
}
