import * as THREE from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';

/** Caméra de poursuite amortie, orbite à la souris, anti-traversée des murs. */
export class ChaseCamera {
  private pos = new THREE.Vector3();
  private look = new THREE.Vector3();
  private yaw = 0;
  private pitch = 0.22;
  private dist = 7.5;
  private dragging = false;
  private idle = 0;
  private initialized = false;
  mode: 'chase' | 'hood' = 'chase';
  /** Inclinaison de repos (rad) : plus plongeante en ville photoréaliste, où les façades vues de près sont moins nettes. */
  restPitch = 0.22;
  /** Obstacles visuels supplémentaires (photomaillage) : distance du premier impact, ou null. */
  occluder: ((origin: THREE.Vector3, dir: THREE.Vector3, len: number) => number | null) | null = null;

  constructor(private camera: THREE.PerspectiveCamera, el: HTMLElement, private world: RAPIER.World, private R: typeof RAPIER) {
    el.addEventListener('pointerdown', (e) => { this.dragging = true; el.setPointerCapture(e.pointerId); });
    el.addEventListener('pointerup', () => { this.dragging = false; this.idle = 0; });
    el.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      this.yaw -= e.movementX * 0.005;
      this.pitch = THREE.MathUtils.clamp(this.pitch + e.movementY * 0.004, -0.05, 1.2);
    });
    el.addEventListener('wheel', (e) => { this.dist = THREE.MathUtils.clamp(this.dist + e.deltaY * 0.01, 4, 25); }, { passive: true });
  }

  /** Cap suivi à pied : rejoint celui du personnage quand il avance (vitesse réglée par `follow`). */
  private footHeading = 0;
  private wasFoot = false;

  snap() { this.initialized = false; }

  /** Cap horizontal de la caméra (direction de la vue), pour orienter les déplacements à pied. */
  get viewHeading() {
    const d = this.look.clone().sub(this.pos);
    return Math.atan2(d.x, d.z);
  }

  /**
   * `foot` : suivi du joueur à pied (caméra plus proche, sans recentrage brutal) ;
   * `follow` (0..1) règle la vitesse à laquelle la caméra repasse derrière lui.
   */
  update(dt: number, target: THREE.Vector3, quat: THREE.Quaternion, speed: number, exclude: RAPIER.RigidBody, foot?: { follow: number }) {
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
    fwd.y = 0;
    if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, 1);
    fwd.normalize();
    let heading = Math.atan2(fwd.x, fwd.z);
    if (foot) {
      if (!this.wasFoot) { this.footHeading = this.initialized ? this.viewHeading : heading; this.yaw = 0; }
      // À pied, l'orbite à la souris déplace directement le cap suivi.
      this.footHeading += this.yaw;
      this.yaw = 0;
      const d = Math.atan2(Math.sin(heading - this.footHeading), Math.cos(heading - this.footHeading));
      if (!this.dragging) this.footHeading += d * (1 - Math.exp(-dt * 2.2 * foot.follow));
      heading = this.footHeading;
      fwd.set(Math.sin(heading), 0, Math.cos(heading));
    } else if (this.wasFoot) {
      // Retour en voiture : on garde l'angle de vue courant et on revient derrière en douceur.
      this.yaw = Math.atan2(Math.sin(this.footHeading + this.yaw - heading), Math.cos(this.footHeading + this.yaw - heading));
      this.idle = 0;
    }
    this.wasFoot = !!foot;

    if (this.mode === 'hood' && !foot) {
      const p = new THREE.Vector3(0, 0.55, 0.4).applyQuaternion(quat).add(target);
      this.camera.position.copy(p);
      this.camera.lookAt(p.clone().add(new THREE.Vector3(0, 0.45, 10).applyQuaternion(quat)));
      this.camera.fov = 70;
      this.camera.updateProjectionMatrix();
      return;
    }

    // Retour progressif derrière la voiture après une orbite.
    if (!this.dragging) {
      this.idle += dt;
      if (this.idle > 1.2) {
        if (!foot) this.yaw *= Math.exp(-dt * 2.5);
        this.pitch += (this.restPitch - this.pitch) * (1 - Math.exp(-dt * 2));
      }
    }
    const speedK = Math.min(Math.abs(speed) / 40, 1);
    const dist = foot ? this.dist * 0.5 : this.dist + speedK * 2.5;
    const a = heading + Math.PI + this.yaw;
    const desired = new THREE.Vector3(
      target.x + Math.sin(a) * Math.cos(this.pitch) * dist,
      target.y + 1.4 + Math.sin(this.pitch) * dist,
      target.z + Math.cos(a) * Math.cos(this.pitch) * dist,
    );
    const lookAt = target.clone().add(new THREE.Vector3(0, 1.1, 0)).addScaledVector(fwd, foot ? 0.6 : 2 + speedK * 3);

    // Anti-collision : on raccourcit la caméra si un mur s'interpose.
    const origin = target.clone().add(new THREE.Vector3(0, 1.4, 0));
    const dir = desired.clone().sub(origin);
    const len = dir.length();
    dir.normalize();
    const hit = this.world.castRay(new this.R.Ray(origin, dir), len, true, undefined, undefined, undefined, exclude);
    let toi = hit ? hit.timeOfImpact : len;
    const vis = this.occluder?.(origin, dir, toi);
    if (vis != null) toi = Math.min(toi, vis);
    if (toi < len) desired.copy(origin).addScaledVector(dir, Math.max(1.5, toi - 0.4));

    if (!this.initialized) { this.pos.copy(desired); this.look.copy(lookAt); this.initialized = true; }
    const k = 1 - Math.exp(-dt * 6);
    this.pos.lerp(desired, k);
    this.look.lerp(lookAt, 1 - Math.exp(-dt * 10));
    this.camera.position.copy(this.pos);
    this.camera.lookAt(this.look);
    const fov = 60 + speedK * 12;
    if (Math.abs(this.camera.fov - fov) > 0.05) {
      this.camera.fov += (fov - this.camera.fov) * k;
      this.camera.updateProjectionMatrix();
    }
  }
}
