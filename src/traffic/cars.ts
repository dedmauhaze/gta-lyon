import * as THREE from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CAR_COLORS, createPropGeometries } from '../render/props.ts';
import { MODEL_SCALE } from '../game/carModel.ts';
import { ROAD_CLASS } from '../data/types.ts';
import { SPEED_LIMIT, type Half, type TrafficNetwork, type Zebra } from './network.ts';
import type { Agents } from './agents.ts';

/** Véhicule PNJ. Repère : cap 0 = +z, position au sol (centre de la caisse). */
export interface NpcCar {
  id: number;
  x: number; z: number; y: number;
  yaw: number; pitch: number;
  v: number;
  /** Itinéraire : demi-arêtes à parcourir, la première est en cours. */
  path: number[];
  /** Position dans la bande de roulement (0 → 1, vers le trottoir de droite). */
  frac: number;
  /** Tempérament : facteur sur la vitesse souhaitée. */
  temper: number;
  color: number;
  /** Modèle 3D (0 : voiture de base déclinée en silhouettes, voir VARIANTS ; sinon modèle Sketchfab). */
  model: number;
  /** Silhouette du modèle de base (voir VARIANTS). */
  variant: number;
  /** Demi-longueur (m). */
  half: number;
  wait: number;
  spin: number;
  body: RAPIER.RigidBody;
  /** Prochain passage piéton sur l'itinéraire et distance (pour les piétons qui hésitent à traverser). */
  zebra: Zebra | null;
  zebraDist: number;
  /** Échantillons de la trajectoire à venir [x, z, abscisse] × n (recalculés à chaque image). */
  samples: number[];
  dead: boolean;
  gone: boolean;
  /** Au bout d'une impasse (arrêtée en attendant de disparaître). */
  ended: boolean;
}

export const CAR_HALF_LEN = 2.15;
const LOOK = 52;
const IDM = { a: 1.6, b: 2.6, T: 1.25, s0: 2.2 };
const DETAIL_RANGE = 95;
/**
 * Silhouettes dérivées du modèle : largeur, hauteur, longueur de caisse, échelle des roues.
 * Coupé d'origine, citadine, berline, SUV, break.
 */
const VARIANTS = [
  { sx: 1, sy: 1, sz: 1, ws: 1, p: 0.12 },
  { sx: 0.95, sy: 1.1, sz: 0.8, ws: 0.92, p: 0.3 },
  { sx: 1, sy: 1.1, sz: 1.06, ws: 1, p: 0.25 },
  { sx: 1.06, sy: 1.3, sz: 1.02, ws: 1.12, p: 0.18 },
  { sx: 1, sy: 1.16, sz: 1.13, ws: 1.02, p: 0.15 },
];
const pickVariant = () => { let r = Math.random(), i = 0; while (i < VARIANTS.length - 1 && (r -= VARIANTS[i].p) > 0) i++; return i; };

interface Part { mesh: THREE.InstancedMesh; local: THREE.Matrix4; wheel: boolean; paint: boolean; pivot: THREE.Vector3; n: number }

/** Axe de moindre dispersion des sommets (géométrie × matrice) : l'essieu d'une roue. */
function axleOf(geo: THREE.BufferGeometry, mat: THREE.Matrix4) {
  const pos = geo.getAttribute('position'), v = new THREE.Vector3(), mean = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) mean.add(v.fromBufferAttribute(pos, i).applyMatrix4(mat));
  mean.divideScalar(pos.count);
  const c = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(mat).sub(mean);
    const a = [v.x, v.y, v.z];
    for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) c[r * 3 + k] += a[r] * a[k];
  }
  // Jacobi 3×3 : vecteurs propres de la covariance.
  const V = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let it = 0; it < 30; it++) {
    let p = 0, q = 1;
    if (Math.abs(c[2]) > Math.abs(c[p * 3 + q])) { p = 0; q = 2; }
    if (Math.abs(c[5]) > Math.abs(c[p * 3 + q])) { p = 1; q = 2; }
    if (Math.abs(c[p * 3 + q]) < 1e-12) break;
    const th = 0.5 * Math.atan2(2 * c[p * 3 + q], c[q * 3 + q] - c[p * 3 + p]);
    const cs = Math.cos(th), sn = Math.sin(th);
    for (let k = 0; k < 3; k++) { // C ← C·J puis Jᵀ·C, V ← V·J
      const a = c[k * 3 + p], b = c[k * 3 + q];
      c[k * 3 + p] = cs * a - sn * b; c[k * 3 + q] = sn * a + cs * b;
    }
    for (let k = 0; k < 3; k++) {
      const a = c[p * 3 + k], b = c[q * 3 + k];
      c[p * 3 + k] = cs * a - sn * b; c[q * 3 + k] = sn * a + cs * b;
    }
    for (let k = 0; k < 3; k++) {
      const a = V[k * 3 + p], b = V[k * 3 + q];
      V[k * 3 + p] = cs * a - sn * b; V[k * 3 + q] = sn * a + cs * b;
    }
  }
  let m = 0;
  for (let k = 1; k < 3; k++) if (c[k * 4] < c[m * 4]) m = k;
  return new THREE.Vector3(V[m], V[3 + m], V[6 + m]).normalize();
}
/** Modèle détaillé : pièces instanciées, dimensions (m), rayon de roue, poids de tirage. */
interface CarModel { parts: Part[]; half: number; halfW: number; height: number; wheelR: number; weight: number }

/** Manifeste des modèles Sketchfab (public/models/traffic/models.json, écrit par scripts/sketchfab.py). */
interface ModelInfo { file: string; name: string; author: string; url: string; license: string; length: number; weight?: number }

/** glTF partagés entre la circulation et les voitures garées (géométries et textures chargées une fois). */
const gltfCache = new Map<string, ReturnType<GLTFLoader['loadAsync']>>();
const loadGltf = (url: string) => gltfCache.get(url) ?? gltfCache.set(url, new GLTFLoader().loadAsync(url)).get(url)!;

/** Rendu instancié : modèles détaillés (proches) et voiture simplifiée (loin). */
export class CarRenderer {
  readonly group = new THREE.Group();
  /** 0 : voiture de base (silhouettes VARIANTS) ; suivants : modèles du manifeste. */
  readonly models: CarModel[] = [{ parts: [], half: CAR_HALF_LEN, halfW: 0.9, height: 1.3, wheelR: 0.37, weight: 1 }];
  private far: THREE.InstancedMesh;
  private tmp = new THREE.Matrix4();
  private tmp2 = new THREE.Matrix4();
  private spinM = new THREE.Matrix4();
  private varM = new THREE.Matrix4();
  private wheelM = new THREE.Matrix4();
  private wt = new THREE.Vector3();
  private col = new THREE.Color();

  constructor(private max: number) {
    this.group.name = 'traffic-cars';
    const farGeo = createPropGeometries()[4];
    const farMat = new THREE.MeshPhysicalNodeMaterial({ vertexColors: true, roughness: 0.4, metalness: 0.25, clearcoat: 0.7, clearcoatRoughness: 0.12 });
    this.far = new THREE.InstancedMesh(farGeo, farMat, max);
    this.far.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.far.frustumCulled = false;
    this.far.castShadow = true;
    this.far.receiveShadow = true;
    this.far.count = 0;
    this.group.add(this.far);
  }

  /** Pièces instanciées d'un glTF ; les roues sont les nœuds « Wheel… » (pivot = origine du nœud). */
  private async parts(url: string, scale: number, paintRe: RegExp) {
    const gltf = await loadGltf(url);
    const model = gltf.scene;
    model.updateMatrixWorld(true);
    const S = new THREE.Matrix4().makeScale(scale, scale, scale);
    const parts: Part[] = [];
    const byWheel = new Map<THREE.Object3D, { part: Part; geo: THREE.BufferGeometry }[]>();
    model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      let wheelNode: THREE.Object3D | null = m;
      while (wheelNode && !/^Wheel/.test(wheelNode.name)) wheelNode = wheelNode.parent;
      const mat = (m.material as THREE.MeshStandardMaterial).clone();
      // Carrosserie teintée par instance seulement si sa couleur ne vient pas d'une texture.
      const paint = paintRe.test(mat.name) && !mat.map;
      if (paint) mat.color.setRGB(1, 1, 1);
      const inst = new THREE.InstancedMesh(m.geometry, mat, this.max);
      inst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      inst.frustumCulled = false;
      inst.castShadow = !/Interior|Glass|glass|window/i.test(mat.name);
      inst.receiveShadow = true;
      inst.count = 0;
      if (paint) inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.max * 3).fill(1), 3);
      this.group.add(inst);
      const world = S.clone().multiply(m.matrixWorld);
      const pivot = new THREE.Vector3();
      let local = world;
      if (wheelNode) {
        pivot.setFromMatrixPosition(S.clone().multiply(wheelNode.matrixWorld));
        // Roue : géométrie exprimée autour de son pivot, à l'échelle du modèle.
        local = new THREE.Matrix4().makeScale(scale, scale, scale).multiply(new THREE.Matrix4().copy(wheelNode.matrixWorld).invert().multiply(m.matrixWorld));
      }
      const part: Part = { mesh: inst, local, wheel: !!wheelNode, paint, pivot, n: 0 };
      parts.push(part);
      if (wheelNode) byWheel.set(wheelNode, [...(byWheel.get(wheelNode) ?? []), { part, geo: m.geometry }]);
    });
    // Roues exportées braquées ou carrossées (essieu ≠ X) : on les redresse, sinon elles
    // tournent de travers autour de l'axe X. L'essieu est lu sur le pneu (plus grande pièce).
    for (const list of byWheel.values()) {
      let big = list[0];
      for (const it of list) {
        it.geo.computeBoundingSphere();
        if (it.geo.boundingSphere!.radius > big.geo.boundingSphere!.radius) big = it;
      }
      const axle = axleOf(big.geo, big.part.local);
      const fix = new THREE.Matrix4().makeRotationFromQuaternion(
        new THREE.Quaternion().setFromUnitVectors(axle, new THREE.Vector3(Math.sign(axle.x) || 1, 0, 0)));
      for (const it of list) it.part.local.premultiply(fix);
    }
    const box = new THREE.Box3().setFromObject(model).applyMatrix4(S);
    const wheels = parts.filter((p) => p.wheel);
    const wheelR = wheels.length ? wheels.reduce((a, p) => a + p.pivot.y, 0) / wheels.length : 0.37;
    return { parts, box, wheelR };
  }

  async load(url: string) {
    const base = await this.parts(url, MODEL_SCALE, /^Paint 1/);
    this.models[0].parts = base.parts;
    let list: ModelInfo[] = [];
    try {
      const r = await fetch('/models/traffic/models.json');
      if (r.ok) list = await r.json();
    } catch { /* pas de modèles supplémentaires */ }
    await Promise.all(list.map(async (info) => {
      try {
        const m = await this.parts(`/models/traffic/${info.file}`, 1, /paint|body|carpaint|kuzov/i);
        const size = m.box.getSize(new THREE.Vector3());
        this.models.push({ parts: m.parts, half: size.z / 2, halfW: size.x / 2, height: size.y, wheelR: m.wheelR,
          weight: info.weight ?? (info.length > 5 ? 0.35 : 1) });
      } catch (err) { console.warn('[circulation] modèle indisponible', info.file, err); }
    }));
    // Voiture de base : un quart du trafic quand d'autres modèles sont disponibles.
    if (this.models.length > 1) this.models[0].weight = (this.models.slice(1).reduce((a, m) => a + m.weight, 0)) / 3;
  }

  pick() {
    let r = Math.random() * this.models.reduce((a, m) => a + m.weight, 0), i = 0;
    while (i < this.models.length - 1 && (r -= this.models[i].weight) > 0) i++;
    return i;
  }

  update(cars: NpcCar[], camX: number, camZ: number) {
    let nf = 0;
    for (const md of this.models) for (const p of md.parts) p.n = 0;
    const m = this.tmp, q = new THREE.Quaternion(), e = new THREE.Euler(0, 0, 0, 'YXZ'), p = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1);
    for (const c of cars) {
      e.set(-c.pitch, c.yaw, 0);
      q.setFromEuler(e);
      p.set(c.x, c.y, c.z);
      m.compose(p, q, one);
      const md = this.models[c.model] ?? this.models[0];
      const near = md.parts.length > 0 && (c.x - camX) ** 2 + (c.z - camZ) ** 2 < DETAIL_RANGE * DETAIL_RANGE;
      this.col.setHex(c.color);
      const vr = c.model === 0 ? VARIANTS[c.variant] : VARIANTS[0];
      this.varM.makeScale(vr.sx, vr.sy, vr.sz);
      if (near) {
        this.spinM.makeRotationX((c.spin * 0.37) / (md.wheelR * vr.ws));
        for (const part of md.parts) {
          if (part.wheel) {
            // Roue : posée au sol (rayon × échelle), écartement et empattement suivent la caisse.
            this.wt.set(part.pivot.x * vr.sx, part.pivot.y * vr.ws, part.pivot.z * vr.sz);
            this.wheelM.makeScale(vr.ws, vr.ws, vr.ws).setPosition(this.wt);
            this.tmp2.multiplyMatrices(m, this.wheelM).multiply(this.spinM).multiply(part.local);
          } else this.tmp2.multiplyMatrices(m, this.varM).multiply(part.local);
          part.mesh.setMatrixAt(part.n, this.tmp2);
          if (part.paint) part.mesh.setColorAt(part.n, this.col);
          part.n++;
        }
      } else {
        // Loin : silhouette simplifiée à la taille du modèle.
        if (c.model !== 0) this.varM.makeScale(md.halfW / 0.9, md.height / 1.3, md.half / CAR_HALF_LEN);
        this.far.setMatrixAt(nf, this.tmp2.multiplyMatrices(m, this.varM));
        this.far.setColorAt(nf, this.col);
        nf++;
      }
    }
    for (const md of this.models) for (const part of md.parts) {
      part.mesh.count = part.n;
      part.mesh.instanceMatrix.needsUpdate = true;
      if (part.mesh.instanceColor) part.mesh.instanceColor.needsUpdate = true;
    }
    this.far.count = nf;
    this.far.instanceMatrix.needsUpdate = true;
    if (this.far.instanceColor) this.far.instanceColor.needsUpdate = true;
  }
}

/** Circulation : itinéraires aléatoires, suivi de voie, distance de sécurité (IDM), priorité aux piétons. */
export class CarTraffic {
  readonly cars: NpcCar[] = [];
  readonly renderer: CarRenderer;
  private nextId = 0;

  constructor(private world: RAPIER.World, private R: typeof RAPIER, readonly max: number) {
    this.renderer = new CarRenderer(max);
  }

  load(url: string) { return this.renderer.load(url); }

  /** Décalage latéral de la voie suivie sur h. */
  private lane(h: Half, frac: number) {
    const width = h.bandHi - h.bandLo;
    // Deux files seulement sur les bandes larges (les chaussées séparées voisines restent à distance).
    const f = width > (h.bandLo < 0 ? 7.2 : 5.6) ? frac : 0.5;
    return h.bandLo + width * f;
  }

  spawn(net: TrafficNetwork, h: Half, t: number) {
    const frac = Math.random() < 0.5 ? 0.27 : 0.73;
    const L = this.lane(h, frac);
    const x = net.xs[h.a] + h.ux * t - h.uz * L, z = net.zs[h.a] + h.uz * t + h.ux * L;
    const desc = this.R.RigidBodyDesc.kinematicPositionBased().setTranslation(x, h.ya + 0.75, z);
    const body = this.world.createRigidBody(desc);
    const model = this.renderer.pick(), md = this.renderer.models[model];
    const variant = model === 0 ? pickVariant() : 0, vr = VARIANTS[variant];
    const hx = md.halfW * 0.97 * vr.sx, hy = md.height * 0.47 * vr.sy, hz = md.half * 0.98 * vr.sz;
    // Corps centré à 0,75 m au-dessus du sol : la boîte part du bas de caisse (≈ 0,2 m).
    this.world.createCollider(this.R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(0, 0.2 + hy - 0.75, 0).setFriction(0.6), body);
    const v = SPEED_LIMIT[h.c] * 0.6;
    const car: NpcCar = {
      id: this.nextId++,
      x, z, y: h.ya + (h.yb - h.ya) * (t / h.len), yaw: Math.atan2(h.ux, h.uz), pitch: 0, v,
      path: [h.id], frac, temper: (0.88 + Math.random() * 0.2) * (md.half > 2.6 ? 0.9 : 1), color: CAR_COLORS[Math.floor(Math.random() * CAR_COLORS.length)],
      model, variant, half: md.half * vr.sz,
      wait: 0, spin: 0, body, zebra: null, zebraDist: Infinity, samples: [], dead: false, gone: false, ended: false,
    };
    this.plan(net, car);
    this.cars.push(car);
    return car;
  }

  remove(car: NpcCar) {
    car.dead = true;
    if (car.gone) return;
    car.gone = true;
    this.world.removeRigidBody(car.body);
  }

  /** Prolonge l'itinéraire jusqu'à ~LOOK m devant (choix aléatoire aux carrefours, tout droit privilégié). */
  plan(net: TrafficNetwork, car: NpcCar) {
    let total = 0;
    for (const id of car.path) total += net.halves[id].len;
    while (total < LOOK + 20 && car.path.length < 40) {
      const last = net.halves[car.path[car.path.length - 1]];
      const opts = net.out[last.b].filter((id) => id !== last.twin && net.halves[id].car);
      let next: number;
      if (!opts.length) return; // impasse (ou bord du réseau chargé) : la voiture s'arrêtera au bout
      {
        let sum = 0;
        const w = opts.map((id) => {
          const h = net.halves[id];
          const cos = h.ux * last.ux + h.uz * last.uz;
          let k = 0.2 + Math.max(0, cos) ** 2 * 2.2;
          if (h.c === ROAD_CLASS.service) k *= 0.12;
          else if (h.c <= ROAD_CLASS.secondary) k *= 1.4;
          sum += k;
          return k;
        });
        let r = Math.random() * sum, i = 0;
        while (i < w.length - 1 && (r -= w[i]) > 0) i++;
        next = opts[i];
      }
      car.path.push(next);
      total += net.halves[next].len;
    }
  }

  /** Remet une voiture sur le réseau après reconstruction du graphe ; false si impossible. */
  reattach(net: TrafficNetwork, car: NpcCar): boolean {
    let best = -1, bd = 3.5;
    const fx = Math.sin(car.yaw), fz = Math.cos(car.yaw);
    net.near(car.x, car.z, 30, (h) => {
      if (!h.car || h.ux * fx + h.uz * fz < 0.6) return;
      const { t, lat } = net.project(h, car.x, car.z);
      const ex = net.xs[h.a] + h.ux * t, ez = net.zs[h.a] + h.uz * t;
      const d = Math.hypot(car.x - ex, car.z - ez) - Math.abs(lat) + Math.abs(lat - this.lane(h, car.frac));
      if (d < bd && t < h.len - 0.01) { bd = d; best = h.id; }
    });
    if (best < 0) return false;
    car.path = [best];
    this.plan(net, car);
    return true;
  }

  /** Ligne de conduite : points des voies successives, raccordés à l'intersection de leurs axes. */
  private chain(net: TrafficNetwork, car: NpcCar): number[] {
    const pts: number[] = [];
    let px = 0, pz = 0, pux = 0, puz = 0;
    car.path.forEach((id, k) => {
      const h = net.halves[id];
      const L = this.lane(h, car.frac);
      const ax = net.xs[h.a] - h.uz * L, az = net.zs[h.a] + h.ux * L;
      if (k === 0) pts.push(ax, az);
      else {
        // Raccord : intersection des deux axes de voie, à défaut le milieu.
        const det = pux * h.uz - puz * h.ux;
        let jx = (px + ax) / 2, jz = (pz + az) / 2;
        if (Math.abs(det) > 0.17) {
          const rx = ax - px, rz = az - pz;
          const t = (rx * h.uz - rz * h.ux) / det;
          const ix = px + pux * t, iz = pz + puz * t;
          if (Math.hypot(ix - net.xs[h.a], iz - net.zs[h.a]) < 7) { jx = ix; jz = iz; }
        }
        pts[pts.length - 2] = jx; pts[pts.length - 1] = jz;
      }
      px = net.xs[h.b] - h.uz * L; pz = net.zs[h.b] + h.ux * L; pux = h.ux; puz = h.uz;
      pts.push(px, pz);
    });
    return pts;
  }

  update(dt: number, net: TrafficNetwork, agents: Agents) {
    for (const car of this.cars) {
      if (car.dead || !car.path.length) { car.dead = true; continue; }
      let pts = this.chain(net, car);
      // Projection sur la ligne de conduite ; on avance dans l'itinéraire quand le premier tronçon est dépassé.
      let seg = 0, segT = 0, best = Infinity;
      for (let k = 0; k + 3 < pts.length && k < 6; k += 2) {
        const ax = pts[k], az = pts[k + 1], bx = pts[k + 2], bz = pts[k + 3];
        const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1;
        const t = Math.max(0, Math.min(1, ((car.x - ax) * dx + (car.z - az) * dz) / l2));
        const d = Math.hypot(ax + dx * t - car.x, az + dz * t - car.z);
        if (d < best - 0.01) { best = d; seg = k / 2; segT = t; }
      }
      if ((seg > 0 || segT >= 0.999) && car.path.length > 1) {
        car.path.splice(0, Math.min(seg > 0 ? seg : 1, car.path.length - 1));
        this.plan(net, car);
        pts = this.chain(net, car);
        seg = 0;
        const ax = pts[0], az = pts[1], dx = pts[2] - ax, dz = pts[3] - az, l2 = dx * dx + dz * dz || 1;
        segT = Math.max(0, Math.min(1, ((car.x - ax) * dx + (car.z - az) * dz) / l2));
        best = Math.hypot(ax + dx * segT - car.x, az + dz * segT - car.z);
      }
      if (best > 6) { car.dead = true; continue; }

      // Échantillons tous les 2 m sur LOOK m, et courbure à venir (vitesse de virage).
      const S = car.samples; S.length = 0;
      let d = 0, cx = pts[0] + (pts[2] - pts[0]) * segT, cz = pts[1] + (pts[3] - pts[1]) * segT;
      let vCurve = Infinity, prevUx = Math.sin(car.yaw), prevUz = Math.cos(car.yaw);
      let tx = cx, tz = cz;
      const Ld = Math.max(3.2, Math.min(14, 2.5 + car.v * 0.55));
      let gotTarget = false;
      for (let k = 2; k < pts.length && d < LOOK; k += 2) {
        const bx = pts[k], bz = pts[k + 1];
        const sl = Math.hypot(bx - cx, bz - cz);
        if (sl < 1e-3) continue;
        const ux = (bx - cx) / sl, uz = (bz - cz) / sl;
        const cos = Math.max(-1, Math.min(1, ux * prevUx + uz * prevUz));
        const ang = Math.acos(cos);
        if (ang > 0.12 && d > 0) {
          const vt = Math.max(2.4, 15 * Math.pow(1 - ang / Math.PI, 1.8));
          vCurve = Math.min(vCurve, Math.sqrt(vt * vt + 2 * 2.2 * d));
        }
        prevUx = ux; prevUz = uz;
        for (let s = 0; s < sl; s += 2) S.push(cx + ux * s, cz + uz * s, d + s);
        if (!gotTarget && d + sl >= Ld) { tx = cx + ux * (Ld - d); tz = cz + uz * (Ld - d); gotTarget = true; }
        d += sl; cx = bx; cz = bz;
      }
      if (!gotTarget) { tx = cx; tz = cz; }
      // Fin d'itinéraire (impasse) : arrêt au bout ; la voiture disparaîtra hors du champ.
      car.ended = d < LOOK;

      // Obstacles : véhicule devant, piétons sur la chaussée, passages piétons occupés.
      const h0 = net.halves[car.path[0]];
      const limit = Math.min(SPEED_LIMIT[h0.c] * car.temper, vCurve);
      let gap = Infinity, vLead = 0;
      const fx = Math.sin(car.yaw), fz = Math.cos(car.yaw);
      const consider = (ox: number, oz: number, oyaw: number, ov: number, isPlayer: boolean, other: NpcCar | null) => {
        const rx = ox - car.x, rz = oz - car.z;
        const dist2 = rx * rx + rz * rz;
        if (dist2 > (LOOK + 5) ** 2 || rx * fx + rz * fz < -1) return;
        // Centre, avant et arrière : une voiture en travers barre la voie même si son centre est à côté.
        const oh = other ? other.half : CAR_HALF_LEN;
        const ofx0 = Math.sin(oyaw) * oh * 0.85, ofz0 = Math.cos(oyaw) * oh * 0.85;
        let k = nearestSample(S, ox, oz, 1.9);
        for (const sgn of [1, -1]) {
          const kk = nearestSample(S, ox + ofx0 * sgn, oz + ofz0 * sgn, 1.3);
          if (kk >= 0 && (k < 0 || kk < k)) k = kk;
        }
        if (k < 0) return;
        const along = S[k * 3 + 2];
        const ofx = Math.sin(oyaw), ofz = Math.cos(oyaw);
        const sx = k + 1 < S.length / 3 ? S[k * 3 + 3] - S[k * 3] : fx, sz = k + 1 < S.length / 3 ? S[k * 3 + 4] - S[k * 3 + 1] : fz;
        const sl = Math.hypot(sx, sz) || 1;
        const dot = (ofx * sx + ofz * sz) / sl;
        // Sens opposé : seulement s'il est dans notre voie, et pas indéfiniment (évite les face-à-face bloqués).
        if (dot < -0.6 && (nearestSample(S, ox, oz, 0.9) < 0 || car.wait > 12)) return;
        // Même sens (file, insertion) : seul celui qui est devant compte ; à hauteur égale, priorité fixe.
        if (dot >= 0.6 && other) {
          const rel = rx * fx + rz * fz;
          if (rel < 0 || (rel < 1 && other.id > car.id)) return;
        }
        if (Math.abs(dot) < 0.6 && !isPlayer && other) {
          // Conflit en carrefour : le plus proche du point de conflit passe ; délai de grâce contre les blocages.
          const theirs = Math.hypot(S[k * 3] - ox, S[k * 3 + 1] - oz);
          if (car.wait > 7 || theirs > along + 1) return;
        }
        const g = along - car.half - oh - 0.4;
        if (g < gap) { gap = g; vLead = Math.max(0, ov * dot); }
      };
      for (const o of this.cars) if (o !== car && !o.dead) consider(o.x, o.z, o.yaw, o.v, false, o);
      if (agents.player) consider(agents.player.x, agents.player.z, agents.player.yaw, agents.player.v, true, null);
      for (const p of agents.peds) {
        if ((p.x - car.x) ** 2 + (p.z - car.z) ** 2 > LOOK * LOOK) continue;
        const k = nearestSample(S, p.x, p.z, 1.45);
        if (k < 0) continue;
        const g = S[k * 3 + 2] - car.half - 1.6;
        if (g < gap) { gap = g; vLead = 0; }
      }
      car.zebra = null; car.zebraDist = Infinity;
      net.nearZebras(car.x + fx * 25, car.z + fz * 25, 30, (zb) => {
        const px = -zb.uz, pz = zb.ux; // travers de la chaussée
        const k = nearestSampleSegment(S, zb.x - px * zb.half, zb.z - pz * zb.half, zb.x + px * zb.half, zb.z + pz * zb.half, 1.3);
        if (k < 0) return;
        const along = S[k * 3 + 2];
        if (along < car.zebraDist) { car.zebraDist = along; car.zebra = zb; }
        if (!zb.crossing && !zb.waiting) return;
        const stop = along - car.half - 1.0;
        // Piétons seulement en attente : on ne pile pas si l'arrêt demanderait un freinage d'urgence.
        if (!zb.crossing && stop > 0 && (car.v * car.v) / (2 * stop) > 4.5) return;
        if (stop < gap) { gap = Math.max(0, stop); vLead = 0; }
      });

      if (car.ended) {
        const g = d - 1;
        if (g < gap) { gap = Math.max(0, g); vLead = 0; }
      }
      // Modèle IDM.
      const v0 = Math.max(0.1, limit);
      let acc = IDM.a * (1 - Math.pow(car.v / v0, 4));
      if (gap < Infinity) {
        const sStar = IDM.s0 * 0.5 + car.v * IDM.T + (car.v * (car.v - vLead)) / (2 * Math.sqrt(IDM.a * IDM.b));
        acc -= IDM.a * Math.pow(Math.max(0, sStar) / Math.max(0.2, gap), 2);
      }
      acc = Math.max(-8, acc);
      car.v = Math.max(0, car.v + acc * dt);
      if (gap < 0.6) car.v = Math.min(car.v, Math.max(0, gap));
      car.wait = car.v < 0.5 ? car.wait + dt : 0;

      // Suivi de trajectoire (poursuite pure), rayon de braquage borné.
      const dx = tx - car.x, dz = tz - car.z;
      const dl = Math.hypot(dx, dz);
      if (dl > 0.01) {
        const alpha = Math.atan2(dx * fz - dz * fx, dx * fx + dz * fz); // > 0 : cible à gauche… en repère x/z
        let yawRate = (2 * Math.max(car.v, 0.5) * Math.sin(alpha)) / Math.max(dl, 2);
        const maxRate = Math.max(car.v, 1) / 4.2;
        yawRate = Math.max(-maxRate, Math.min(maxRate, yawRate));
        car.yaw += yawRate * dt;
      }
      car.x += Math.sin(car.yaw) * car.v * dt;
      car.z += Math.cos(car.yaw) * car.v * dt;
      car.spin += (car.v / 0.37) * dt;

      // Hauteur et tangage : chaussée sous l'avant et l'arrière (collisions statiques uniquement).
      const t0 = net.project(h0, car.x, car.z).t;
      const yEst = h0.ya + (h0.yb - h0.ya) * (t0 / h0.len);
      const wb = Math.min(car.half * 0.63, 2.4);
      const yf = agents.ground(car.x + fx * wb, car.z + fz * wb, Math.max(yEst, car.y));
      const yb = agents.ground(car.x - fx * wb, car.z - fz * wb, Math.max(yEst, car.y));
      const yy = yf !== null && yb !== null ? (yf + yb) / 2 : yEst;
      car.y += (yy - car.y) * Math.min(1, dt * 12);
      car.pitch = yf !== null && yb !== null ? Math.atan2(yf - yb, 2 * wb) : 0;
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(-car.pitch, car.yaw, 0, 'YXZ'));
      car.body.setNextKinematicTranslation({ x: car.x, y: car.y + 0.75, z: car.z });
      car.body.setNextKinematicRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
    }
  }

  sweep() {
    for (let i = this.cars.length - 1; i >= 0; i--) {
      const c = this.cars[i];
      if (c.dead) { this.remove(c); this.cars.splice(i, 1); }
    }
  }

  render(camX: number, camZ: number) { this.renderer.update(this.cars, camX, camZ); }
}

/** Indice de l'échantillon [x, z, s] le plus proche à moins de r, ou -1. */
function nearestSample(S: number[], x: number, z: number, r: number): number {
  let best = -1, bd = r * r;
  for (let k = 0; k < S.length; k += 3) {
    const d = (S[k] - x) ** 2 + (S[k + 1] - z) ** 2;
    if (d < bd) { bd = d; best = k / 3; }
  }
  return best;
}

/** Premier échantillon à moins de r du segment [a, b]. */
function nearestSampleSegment(S: number[], ax: number, az: number, bx: number, bz: number, r: number): number {
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1;
  for (let k = 0; k < S.length; k += 3) {
    const t = Math.max(0, Math.min(1, ((S[k] - ax) * dx + (S[k + 1] - az) * dz) / l2));
    if ((ax + dx * t - S[k]) ** 2 + (az + dz * t - S[k + 1]) ** 2 < r * r) return k / 3;
  }
  return -1;
}

