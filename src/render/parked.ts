import * as THREE from 'three/webgpu';
import { CarRenderer, type NpcCar } from '../traffic/cars.ts';
import { CAR_COLORS } from './props.ts';
import type { Quality } from './renderer.ts';

/** Voitures garées détaillées autour de la caméra, par niveau de qualité (au-delà : silhouettes procédurales). */
const DETAIL: Record<Quality, { n: number; range: number }> = {
  low: { n: 0, range: 0 },
  medium: { n: 36, range: 55 },
  high: { n: 80, range: 75 },
};
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/** Instances procédurales de voitures garées d'une tuile : `userData.cars` = [x, y, z, cap] × n. */
type CarMesh = THREE.InstancedMesh & { userData: { cars?: Float32Array; hidden?: Set<number> } };

const hash = (x: number, z: number, k: number) => {
  const s = Math.sin(x * 12.9898 + z * 78.233 + k * 37.719) * 43758.5453;
  return s - Math.floor(s);
};

/**
 * Remplace, près de la caméra, les silhouettes procédurales des voitures garées par les modèles 3D de la
 * circulation (mêmes glTF, chargés une fois). Les instances procédurales correspondantes sont masquées.
 */
export class ParkedCars {
  readonly renderer = new CarRenderer(DETAIL.high.n);
  private q_: Quality = 'medium';
  get quality() { return this.q_; }
  set quality(q: Quality) { this.q_ = q; this.lastX = Infinity; }
  private ready = false;
  /** Modèles assez courts pour une place de stationnement (≈ 5,6 m entre deux voitures). */
  private fit: number[] = [];
  private lastX = Infinity;
  private lastZ = Infinity;
  private lastCount = -1;
  private shown: NpcCar[] = [];
  private mtx = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private p = new THREE.Vector3();
  private one = new THREE.Vector3(1, 1, 1);
  private up = new THREE.Vector3(0, 1, 0);

  async load(url: string) {
    await this.renderer.load(url);
    this.fit = this.renderer.models.map((m, i) => (m.parts.length && m.half * 2 <= 4.9 ? i : -1)).filter((i) => i >= 0);
    this.ready = this.fit.length > 0;
    this.lastX = Infinity;
  }

  /** À appeler à chaque image ; ne recalcule la sélection que si la caméra a bougé ou si les tuiles ont changé. */
  update(groups: Iterable<THREE.Object3D>, camX: number, camZ: number) {
    const meshes: CarMesh[] = [];
    for (const g of groups) for (const o of g.children) if ((o as CarMesh).userData.cars) meshes.push(o as CarMesh);
    const cfg = this.ready ? DETAIL[this.q_] : DETAIL.low;
    if (meshes.length === this.lastCount && (camX - this.lastX) ** 2 + (camZ - this.lastZ) ** 2 < 9) return;
    this.lastX = camX; this.lastZ = camZ; this.lastCount = meshes.length;

    // Les plus proches d'abord, dans le rayon de détail.
    const near: { m: CarMesh; k: number; d: number }[] = [];
    const R2 = cfg.range * cfg.range;
    for (const m of meshes) {
      const c = m.userData.cars!;
      for (let k = 0; k < c.length / 4; k++) {
        const d = (c[k * 4] - camX) ** 2 + (c[k * 4 + 2] - camZ) ** 2;
        if (d < R2) near.push({ m, k, d });
      }
    }
    near.sort((a, b) => a.d - b.d);
    near.length = Math.min(near.length, cfg.n);

    const want = new Map<CarMesh, Set<number>>();
    for (const e of near) (want.get(e.m) ?? want.set(e.m, new Set()).get(e.m)!).add(e.k);
    for (const m of meshes) {
      const hidden = m.userData.hidden ?? (m.userData.hidden = new Set());
      const w = want.get(m);
      let dirty = false;
      for (const k of hidden) if (!w?.has(k)) { this.restore(m, k); hidden.delete(k); dirty = true; }
      if (w) for (const k of w) if (!hidden.has(k)) { m.setMatrixAt(k, ZERO); hidden.add(k); dirty = true; }
      if (dirty) m.instanceMatrix.needsUpdate = true;
    }

    this.shown = near.map(({ m, k }) => {
      const c = m.userData.cars!, x = c[k * 4], z = c[k * 4 + 2];
      const model = this.fit[Math.floor(hash(x, z, 1) * this.fit.length)];
      return {
        x, y: c[k * 4 + 1], z, yaw: c[k * 4 + 3], pitch: 0, spin: 0, model,
        variant: model === 0 ? Math.floor(hash(x, z, 2) * 5) : 0,
        color: CAR_COLORS[Math.floor(hash(x, z, 3) * CAR_COLORS.length)],
      } as NpcCar;
    });
    this.renderer.update(this.shown, camX, camZ);
  }

  private restore(m: CarMesh, k: number) {
    const c = m.userData.cars!;
    this.q.setFromAxisAngle(this.up, c[k * 4 + 3]);
    this.p.set(c[k * 4], c[k * 4 + 1], c[k * 4 + 2]);
    m.setMatrixAt(k, this.mtx.compose(this.p, this.q, this.one));
  }
}
