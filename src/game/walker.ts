import * as THREE from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/** Capsule : 1,72 m de haut, centre à HALF + RADIUS au-dessus des pieds. */
const RADIUS = 0.3;
const HALF = 0.56;
const CENTER = HALF + RADIUS;
const WALK = 1.45;
const RUN = 4.3;
const GRAVITY = 18;
const JUMP = 4.6;
/** Distance parcourue par cycle d'animation (m), allongée de 20 % pour éviter des jambes trop rapides en jeu. */
const STRIDE = { walk: 1.214 * 1.2, run: 2.112 * 1.2 };

export interface WalkInput {
  /** Direction voulue dans le plan (monde), norme ≤ 1. */
  x: number;
  z: number;
  run: boolean;
  jump: boolean;
}

/**
 * Joueur à pied : capsule cinématique Rapier (contrôleur de personnage : marches, pentes, murs),
 * avatar Microsoft Rocketbox (MIT) animé marche / course / attente, calées sur la vitesse réelle.
 */
export class Walker {
  readonly root = new THREE.Group();
  readonly body: RAPIER.RigidBody;
  private collider: RAPIER.Collider;
  private ctrl: RAPIER.KinematicCharacterController;
  yaw = 0;
  /** Vitesse horizontale (m/s). */
  speed = 0;
  vx = 0;
  vz = 0;
  private vy = 0;
  private grounded = false;
  private phase = 0;
  private mixer: THREE.AnimationMixer | null = null;
  private actions: Record<'walk' | 'run' | 'idle', THREE.AnimationAction> | null = null;
  private fallback: THREE.Mesh | null = null;
  private readonly pos = new THREE.Vector3();

  constructor(world: RAPIER.World, private R: typeof RAPIER) {
    this.body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -1000, 0));
    this.collider = world.createCollider(R.ColliderDesc.capsule(HALF, RADIUS).setFriction(0), this.body);
    this.collider.setEnabled(false);
    this.ctrl = world.createCharacterController(0.03);
    this.ctrl.setUp({ x: 0, y: 1, z: 0 });
    this.ctrl.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
    this.ctrl.setMinSlopeSlideAngle((60 * Math.PI) / 180);
    // Bordures de trottoir et marches franchies sans sauter ; collé au sol dans les descentes.
    this.ctrl.enableAutostep(0.38, 0.15, false);
    this.ctrl.enableSnapToGround(0.4);
    this.ctrl.setSlideEnabled(true);
    this.root.name = 'player-walker';
    this.root.visible = false;
    // Silhouette de secours tant que l'avatar n'est pas chargé.
    const g = new THREE.CapsuleGeometry(RADIUS * 0.8, HALF * 2, 4, 10);
    g.translate(0, CENTER, 0);
    this.fallback = new THREE.Mesh(g, new THREE.MeshStandardNodeMaterial({ color: 0x3a4b63, roughness: 0.8 }));
    this.fallback.castShadow = true;
    this.root.add(this.fallback);
  }

  async load(url: string) {
    const g = await new GLTFLoader().loadAsync(url);
    const clip = (n: string) => g.animations.find((a) => a.name === n);
    const walk = clip('walk'), run = clip('run'), idle = clip('idle');
    if (!walk || !run || !idle) throw new Error('animations walk/run/idle manquantes');
    g.scene.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (!m.isMesh) return;
      const src = m.material as THREE.MeshStandardMaterial;
      m.material = new THREE.MeshStandardNodeMaterial({ map: src.map, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.75, metalness: 0 });
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = false;
    });
    if (this.fallback) { this.root.remove(this.fallback); this.fallback.geometry.dispose(); this.fallback = null; }
    this.root.add(g.scene);
    this.mixer = new THREE.AnimationMixer(g.scene);
    const a = { walk: this.mixer.clipAction(walk), run: this.mixer.clipAction(run), idle: this.mixer.clipAction(idle) };
    for (const k of ['walk', 'run'] as const) a[k].timeScale = 0; // phase pilotée par la distance parcourue
    for (const act of Object.values(a)) act.play();
    this.actions = a;
    this.animate(0);
  }

  get active() { return this.root.visible; }

  /** Pieds du personnage. */
  get position(): THREE.Vector3 {
    const t = this.body.translation();
    return this.pos.set(t.x, t.y - CENTER, t.z);
  }

  /** Apparition debout (y = sol sous les pieds) ou disparition (retour dans la voiture). */
  setActive(on: boolean, x = 0, y = 0, z = 0, yaw = 0) {
    this.root.visible = on;
    this.collider.setEnabled(on);
    if (!on) { this.body.setTranslation({ x: 0, y: -1000, z: 0 }, true); return; }
    this.body.setTranslation({ x, y: y + CENTER + 0.05, z }, true);
    this.body.setNextKinematicTranslation({ x, y: y + CENTER + 0.05, z });
    this.yaw = yaw;
    this.vx = this.vz = this.vy = this.speed = 0;
    this.grounded = false;
    this.sync();
  }

  /** Pas physique : à appeler avant world.step(). */
  step(inp: WalkInput, dt: number) {
    const m = Math.min(1, Math.hypot(inp.x, inp.z));
    const target = m * (inp.run ? RUN : WALK);
    // Accélération franche, arrêt rapide (≈ 0,15 s), comme un personnage d'action.
    const tx = m > 0 ? (inp.x / Math.max(m, 1e-6)) * target : 0, tz = m > 0 ? (inp.z / Math.max(m, 1e-6)) * target : 0;
    const k = 1 - Math.exp(-dt * (m > 0 ? 12 : 14));
    this.vx += (tx - this.vx) * k;
    this.vz += (tz - this.vz) * k;
    if (m > 0.05) {
      const want = Math.atan2(inp.x, inp.z);
      let d = want - this.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      this.yaw += d * (1 - Math.exp(-dt * 12));
    }
    if (this.grounded) {
      this.vy = inp.jump ? JUMP : -1;
    } else {
      this.vy = Math.max(-40, this.vy - GRAVITY * dt);
    }
    const desired = { x: this.vx * dt, y: this.vy * dt, z: this.vz * dt };
    this.ctrl.computeColliderMovement(this.collider, desired, this.R.QueryFilterFlags.EXCLUDE_SENSORS);
    const mv = this.ctrl.computedMovement();
    this.grounded = this.ctrl.computedGrounded();
    if (this.grounded && this.vy < 0) this.vy = -1;
    // Contre un mur : la vitesse réelle tombe, l'animation suit.
    if (dt > 0) {
      const rx = mv.x / dt, rz = mv.z / dt;
      const real = Math.hypot(rx, rz), want = Math.hypot(this.vx, this.vz);
      if (real < want * 0.6) { this.vx = rx; this.vz = rz; }
    }
    const t = this.body.translation();
    this.body.setNextKinematicTranslation({ x: t.x + mv.x, y: t.y + mv.y, z: t.z + mv.z });
    this.speed = Math.hypot(this.vx, this.vz);
  }

  /** Repli si le personnage passe sous le sol (tuile rechargée, chute hors du monde). */
  rescue(groundAt: (x: number, z: number) => number | null) {
    const p = this.position;
    if (p.y > -50) return false;
    const y = groundAt(p.x, p.z);
    if (y === null) return false;
    this.setActive(true, p.x, y, p.z, this.yaw);
    return true;
  }

  /** Visuel : position, orientation et animations. */
  sync(dt = 0) {
    const t = this.body.translation();
    this.root.position.set(t.x, t.y - CENTER - 0.02, t.z);
    this.root.rotation.y = this.yaw;
    this.animate(dt);
  }

  private animate(dt: number) {
    const a = this.actions;
    if (!a || !this.mixer) return;
    const s = this.grounded || this.speed < 0.1 ? this.speed : this.speed * 0.6;
    // 0 : marche, 1 : course ; mélange entre 2 et 3,5 m/s.
    const b = THREE.MathUtils.smoothstep(s, 2, 3.5);
    const moving = THREE.MathUtils.smoothstep(s, 0.08, 0.6);
    const stride = THREE.MathUtils.lerp(STRIDE.walk, STRIDE.run, b);
    this.phase = (this.phase + (s * dt) / stride) % 1;
    a.walk.time = this.phase * a.walk.getClip().duration;
    a.run.time = this.phase * a.run.getClip().duration;
    a.walk.setEffectiveWeight(moving * (1 - b));
    a.run.setEffectiveWeight(moving * b);
    a.idle.setEffectiveWeight(1 - moving);
    this.mixer.update(dt);
  }
}
