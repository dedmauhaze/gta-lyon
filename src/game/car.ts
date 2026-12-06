import * as THREE from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { Input } from './input.ts';
import { loadCarModel } from './carModel.ts';

const WHEEL_RADIUS = 0.366;
const REST = 0.32;
/** Longueur de suspension typique au repos (calage vertical du modèle détaillé). */
const RIDE = 0.28;
const WHEELS: [number, number, number][] = [
  [0.92, 0, 1.36], [-0.92, 0, 1.36], // avant (z+ = avant)
  [0.92, 0, -1.34], [-0.92, 0, -1.34],
];
const MASS = 1350;
const MAX_FORCE = 9000;
const MAX_SPEED = 52; // m/s ≈ 187 km/h
const IDLE = 850;
const REDLINE = 6300;
/** Vitesse (m/s) atteinte au régime maximal sur chaque rapport. */
const GEAR_TOP = [13, 21, 30, 39, 48, 58];
const BRAKE = 120;
/** Décélération visée au freinage franc (m/s²), complétée par une aide si les pneus n'y suffisent pas. */
const BRAKE_DECEL = 9;

export interface CarVisual {
  root: THREE.Group;
  wheels: THREE.Group[];
  spinners: THREE.Group[];
  brakeMat: THREE.MeshStandardNodeMaterial;
  headMat: THREE.MeshStandardNodeMaterial;
  headLight: THREE.SpotLight;
  /** Environnement de reflets dédié (modèle détaillé). */
  setEnv?: (t: THREE.Texture, intensity: number) => void;
}

/** Modèle de berline procédural (aucun asset externe). */
export function buildCarVisual(paint = 0x2a4c7a): CarVisual {
  const root = new THREE.Group();
  const body = new THREE.MeshPhysicalNodeMaterial({ color: paint, metalness: 0.55, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.06 });
  const glass = new THREE.MeshPhysicalNodeMaterial({ color: 0x0b0f14, metalness: 0.2, roughness: 0.05, clearcoat: 1 });
  const trim = new THREE.MeshStandardNodeMaterial({ color: 0x15171a, roughness: 0.55, metalness: 0.2 });
  const chrome = new THREE.MeshStandardNodeMaterial({ color: 0xd8dadd, roughness: 0.18, metalness: 1 });
  const brakeMat = new THREE.MeshStandardNodeMaterial({ color: 0x400606, emissive: 0xff1a10, emissiveIntensity: 0.4, roughness: 0.3 });
  const headMat = new THREE.MeshStandardNodeMaterial({ color: 0xe8eef5, emissive: 0xfff4e0, emissiveIntensity: 0.15, roughness: 0.1, metalness: 0.3 });

  const W = 1.8;
  // Carrosserie lissée par sections (loft) : profil d'une compacte moderne, passages de roues, pavillon fuyant.
  const Z0 = -2.22, Z1 = 2.25, N = 72, M = 28;
  const ZA = 0.62, ZB = -0.08, ZC = -1.02, ZD = -1.86; // pare-brise (bas, haut), lunette (haut, bas)
  const smooth = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const deck = (z: number) => z > ZA ? 0.25 - 0.13 * Math.pow((z - ZA) / (Z1 - ZA), 1.6) : z < ZD ? 0.27 - 0.1 * Math.pow((ZD - z) / (ZD - Z0), 2) : 0.25 + 0.02 * smooth(ZA, ZD, z);
  const arch = (z: number) => {
    let y = -0.4;
    for (const zw of [1.36, -1.34]) { const d = Math.abs(z - zw); if (d < 0.44) y = Math.max(y, -0.36 + Math.sqrt(0.44 * 0.44 - d * d)); }
    return y;
  };
  const halfW = (z: number) => (W / 2) * (1 - 0.07 * Math.pow(Math.abs(z - 0.1) / 2.2, 2));
  /** Arrondi des extrémités (0 aux bouts, 1 ailleurs). */
  const endF = (z: number) => {
    const r = 0.22;
    const d = z > Z1 - r ? (z - (Z1 - r)) / r : z < Z0 + r ? (Z0 + r - z) / r : 0;
    return Math.sqrt(Math.max(0, 1 - d * d));
  };
  const loft = (rings: number[][][], closed: boolean) => {
    const pos: number[] = [], idx: number[] = [];
    const m = rings[0].length;
    for (const r of rings) for (const p of r) pos.push(p[0], p[1], p[2]);
    const cols = closed ? m : m - 1;
    for (let i = 0; i < rings.length - 1; i++) for (let j = 0; j < cols; j++) {
      const j1 = (j + 1) % m, a = i * m + j, b = i * m + j1, c = (i + 1) * m + j1, d = (i + 1) * m + j;
      idx.push(a, d, c, a, c, b);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  };
  const bodyRings: number[][][] = [];
  for (let i = 0; i <= N; i++) {
    const z = Z1 - (i / N) * (Z1 - Z0);
    const e = endF(z), top = deck(z), bot = arch(z);
    const yc = (top + bot) / 2, h = ((top - bot) / 2) * (0.35 + 0.65 * e), w = halfW(z) * (0.25 + 0.75 * e) * (e > 0 ? 1 : 0.2);
    const ring: number[][] = [];
    for (let j = 0; j < M; j++) {
      const a = (j / M) * Math.PI * 2;
      const c = Math.cos(a), sn = Math.sin(a);
      // superellipse : flancs presque verticaux, arêtes arrondies ; épaule légèrement saillante
      const x = w * Math.sign(c) * Math.pow(Math.abs(c), 0.32);
      const y = yc + h * Math.sign(sn) * Math.pow(Math.abs(sn), 0.42);
      ring.push([x, y, z]);
    }
    bodyRings.push(ring);
  }
  const lowerMesh = new THREE.Mesh(loft(bodyRings, true), body);
  root.add(lowerMesh);

  // Habitacle : vitrages latéraux, pare-brise, pavillon peint, lunette arrière.
  const roofY = (z: number) => z > ZB ? deck(ZA) + (0.74 - deck(ZA)) * smooth(ZA, ZB, z) ** 0.8
    : z < ZC ? deck(ZD) + (0.74 - deck(ZD)) * smooth(ZD, ZC, z) ** 0.7 : 0.74 + 0.01 * Math.sin(((z - ZC) / (ZB - ZC)) * Math.PI);
  const cabinSlice = (z: number, k: number) => {
    const wb = halfW(z) - 0.05, wr = halfW(z) - 0.27, yb = deck(z), yr = roofY(z);
    const pts: number[][] = [];
    // de la ceinture gauche au pavillon, à travers le toit (bombé), puis ceinture droite
    pts.push([wb, yb, z]);
    for (let j = 0; j <= k; j++) {
      const t = j / k, x = wr - 2 * wr * t;
      pts.push([x, yr + 0.035 * (1 - (x / wr) ** 2) * smooth(0, 0.05, yr - yb), z]);
    }
    pts.push([-wb, yb, z]);
    return pts;
  };
  const range = (a: number, b: number, n: number) => Array.from({ length: n + 1 }, (_, i) => a + ((b - a) * i) / n);
  const zsFront = range(ZA, ZB, 10), zsRoof = range(ZB, ZC, 6), zsRear = range(ZC, ZD, 10);
  const strip = (zs: number[], mat: THREE.Material, from: number, to: number) => {
    const rings = zs.map((z) => cabinSlice(z, 8).slice(from, to + 1));
    root.add(new THREE.Mesh(loft(rings, false), mat));
  };
  // côtés vitrés (ceinture → bord de toit) sur toute la longueur de l'habitacle
  const allZ = [...zsFront, ...zsRoof.slice(1), ...zsRear.slice(1)];
  strip(allZ, glass, 0, 1);
  strip(allZ, glass, 9, 10);
  strip(zsFront, glass, 1, 9);
  strip(zsRoof, body, 1, 9);
  strip(zsRear, glass, 1, 9);
  // Montants de baie, milieu et arrière (peints) le long des arêtes du vitrage.
  const post = (a: number[], b: number[], r: number, mat: THREE.Material = body) => {
    const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b);
    const len = va.distanceTo(vb);
    const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 6), mat);
    m.position.copy(va).add(vb).multiplyScalar(0.5);
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), vb.clone().sub(va).normalize());
    root.add(m);
    return m;
  };
  for (const x of [-1, 1]) {
    const edge = (z: number) => { const sl = cabinSlice(z, 8); return [sl[1][0] * x, sl[1][1], z]; };
    const belt = (z: number) => [(halfW(z) - 0.05) * x, deck(z), z];
    // montant milieu noir mat, joint de vitrage discret
    const bp = [belt(-0.55), edge(-0.55)];
    post(bp[0], bp[1], 0.03, trim);
    const mirror = new THREE.Mesh(new THREE.SphereGeometry(0.1, 10, 8), body);
    mirror.scale.set(1, 0.65, 0.7);
    mirror.position.set(x * (W / 2 + 0.06), 0.34, 0.5);
    root.add(mirror);
    // jupe et bas de caisse noirs
    const skirt = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.08, 1.7), trim);
    skirt.position.set(x * (W / 2 - 0.02), -0.36, 0.01);
    root.add(skirt);
  }
  // Soubassement sombre (masque les passages de roues).
  const floor = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.3, 4.1), trim);
  floor.position.y = -0.3;
  root.add(floor);
  // Pare-chocs, calandre.
  const grille = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.13, 0.12), trim);
  grille.position.set(0, -0.1, 2.2);
  root.add(grille);
  for (const x of [-1, 1]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.07, 0.3), headMat);
    hl.position.set(x * 0.55, 0.06, 2.1);
    hl.rotation.x = 0.25;
    hl.rotation.y = x * 0.18;
    root.add(hl);
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.09, 0.14), brakeMat);
    tl.position.set(x * 0.58, 0.12, -2.1);
    root.add(tl);
  }
  const plate = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.11, 0.02), new THREE.MeshStandardNodeMaterial({ color: 0xf2f2f2, roughness: 0.4 }));
  plate.position.set(0, -0.25, 2.25);
  root.add(plate);
  const plateR = plate.clone();
  plateR.position.z = -2.18;
  root.add(plateR);

  // Roues.
  const tireGeo = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.24, 28, 1);
  tireGeo.rotateZ(Math.PI / 2);
  const tireMat = new THREE.MeshStandardNodeMaterial({ color: 0x111111, roughness: 0.85 });
  const rimGeo = new THREE.CylinderGeometry(0.22, 0.22, 0.25, 20);
  rimGeo.rotateZ(Math.PI / 2);
  const spokeGeo = new THREE.BoxGeometry(0.04, 0.4, 0.06);
  const wheels: THREE.Group[] = [];
  const spinners: THREE.Group[] = [];
  WHEELS.forEach(([x]) => {
    const pivot = new THREE.Group();
    const spin = new THREE.Group();
    spin.add(new THREE.Mesh(tireGeo, tireMat));
    const rim = new THREE.Mesh(rimGeo, chrome);
    spin.add(rim);
    for (let k = 0; k < 5; k++) {
      const sp = new THREE.Mesh(spokeGeo, trim);
      sp.position.x = Math.sign(x) * 0.13;
      sp.rotation.x = (k / 5) * Math.PI * 2;
      spin.add(sp);
    }
    pivot.add(spin);
    root.add(pivot);
    wheels.push(pivot);
    spinners.push(spin);
  });

  const headLight = new THREE.SpotLight(0xfff1dc, 0, 70, 0.55, 0.5, 1.4);
  headLight.position.set(0, 0.05, 2.2);
  headLight.target.position.set(0, -1.5, 14);
  root.add(headLight, headLight.target);

  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; }
  });
  return { root, wheels, spinners, brakeMat, headMat, headLight };
}

/** Véhicule physique Rapier (raycast vehicle) + rendu. */
export class Car {
  readonly body: RAPIER.RigidBody;
  readonly controller: RAPIER.DynamicRayCastVehicleController;
  visual: CarVisual;
  private steer = 0;
  speed = 0; // m/s, signé
  rpm = 900;
  /** Rapport engagé (boîte auto 6 rapports) et charge moteur 0..1 : servent au son. */
  gear = 1;
  load = 0;
  braking = false;
  /** Pédale filtrée : un appui bref passe les rapports tôt, un appui long fait monter dans les tours. */
  private pedal = 0;
  private shiftT = 0;

  constructor(private world: RAPIER.World, R: typeof RAPIER, scene: THREE.Scene) {
    const bodyDesc = R.RigidBodyDesc.dynamic().setLinearDamping(0.05).setAngularDamping(1.2).setCanSleep(false).setCcdEnabled(true);
    this.body = world.createRigidBody(bodyDesc);
    const col = R.ColliderDesc.cuboid(0.88, 0.36, 2.2)
      .setTranslation(0, 0.02, 0)
      .setFriction(0.3)
      .setMassProperties(MASS, { x: 0, y: -0.42, z: 0.05 }, { x: 2100, y: 2300, z: 520 }, { x: 0, y: 0, z: 0, w: 1 });
    world.createCollider(col, this.body);

    this.controller = world.createVehicleController(this.body);
    this.controller.indexUpAxis = 1;
    this.controller.setIndexForwardAxis = 2;
    WHEELS.forEach(([x, y, z], k) => {
      this.controller.addWheel({ x, y, z }, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, REST, WHEEL_RADIUS);
      this.controller.setWheelSuspensionStiffness(k, 32);
      this.controller.setWheelSuspensionCompression(k, 3.4);
      this.controller.setWheelSuspensionRelaxation(k, 5.2);
      this.controller.setWheelMaxSuspensionForce(k, 60000);
      this.controller.setWheelMaxSuspensionTravel(k, 0.25);
      this.controller.setWheelFrictionSlip(k, k < 2 ? 2.6 : 2.4);
      this.controller.setWheelSideFrictionStiffness(k, k < 2 ? 1.3 : 1.6);
    });

    this.visual = buildCarVisual();
    scene.add(this.visual.root);
  }

  /** Remplace le modèle procédural par le modèle détaillé dès qu'il est chargé (repli silencieux sinon). */
  async loadModel(url: string, scene: THREE.Scene) {
    try {
      const v = await loadCarModel(url, WHEELS, -RIDE, 0x6e0b0e);
      scene.remove(this.visual.root);
      this.visual = v;
      scene.add(v.root);
    } catch (err) {
      console.warn('[voiture] modèle détaillé indisponible, modèle procédural conservé', err);
    }
  }

  /** Place la voiture (cap en radians, 0 = +z). */
  place(x: number, y: number, z: number, heading: number) {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), heading);
    this.body.setTranslation({ x, y: y + 1.1, z }, true);
    this.body.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }

  setFrozen(frozen: boolean) {
    this.body.setBodyType(frozen ? 2 /* KinematicPositionBased */ : 0 /* Dynamic */, true);
  }

  /** Applique les commandes avant le pas physique. */
  drive(input: Input, dt: number) {
    const c = this.controller;
    this.speed = c.currentVehicleSpeed();
    const v = this.speed;
    const throttle = input.throttle; // -1..1

    // Direction progressive, moins braquée à haute vitesse.
    const maxSteer = THREE.MathUtils.lerp(0.6, 0.17, Math.min(Math.abs(v) / 32, 1));
    const target = input.steer * maxSteer;
    this.steer += (target - this.steer) * Math.min(1, dt * (input.steer === 0 ? 10 : 7));

    let engine = 0, brake = 0;
    if (throttle > 0) {
      if (v < -0.8) brake = BRAKE * throttle;
      else engine = MAX_FORCE * throttle * Math.max(0, 1 - (v / MAX_SPEED) ** 2);
    } else if (throttle < 0) {
      if (v > 0.8) brake = BRAKE * -throttle;
      else engine = MAX_FORCE * 0.45 * throttle * Math.max(0, 1 - (-v / 14) ** 2);
    } else {
      brake = 7; // frein moteur : la voiture ralentit franchement quand on lâche l'accélérateur
    }
    // Aide au freinage : complète les freins pour atteindre BRAKE_DECEL (sinon arrêt trop long).
    const braking = (throttle < 0 && v > 0.8) || (throttle > 0 && v < -0.8);
    if (braking && Math.abs(v) > 0.5 && this.grounded()) {
      const lv = this.body.linvel();
      const sp = Math.hypot(lv.x, lv.z);
      if (sp > 0.5) {
        const dv = Math.min(sp, BRAKE_DECEL * 0.6 * Math.abs(throttle) * dt);
        this.body.applyImpulse({ x: (-lv.x / sp) * dv * MASS, y: 0, z: (-lv.z / sp) * dv * MASS }, true);
      }
    }
    this.braking = brake > 2 || input.handbrake;

    for (let k = 0; k < 4; k++) {
      const front = k < 2;
      c.setWheelSteering(k, front ? this.steer : 0);
      // Traction intégrale répartie 40/60.
      c.setWheelEngineForce(k, engine * (front ? 0.2 : 0.3));
      c.setWheelBrake(k, brake * (front ? 0.6 : 0.4) + (!front && input.handbrake ? 60 : 0));
      c.setWheelFrictionSlip(k, !front && input.handbrake ? 1.1 : front ? 2.6 : 2.4);
    }
    this.updateGearbox(throttle, v, dt);
  }

  /**
   * Régime simulé d'une boîte automatique : rapports fixes (régime ∝ vitesse), passage montant plus
   * tard quand on accélère longtemps, rétrogradage au ralentissement, patinage d'embrayage au démarrage
   * et brève chute de régime pendant chaque passage.
   */
  private updateGearbox(throttle: number, v: number, dt: number) {
    const sp = Math.abs(v);
    // Charge : accélérateur en marche avant, ou marche arrière (frein à l'arrêt) ; pas en freinant.
    const want = (throttle > 0 && v > -0.8) || (throttle < 0 && v < 0.8) ? Math.abs(throttle) : 0;
    this.pedal += (want - this.pedal) * Math.min(1, dt * (want > this.pedal ? 1.2 : 4));
    this.load += (want - this.load) * Math.min(1, dt * 12);
    const top = GEAR_TOP[this.gear - 1];
    const wheelRpm = (sp / top) * REDLINE;
    this.shiftT = Math.max(0, this.shiftT - dt);
    if (this.shiftT === 0) {
      const up = 2300 + 3700 * this.pedal ** 1.5;
      const down = 1250 + 1900 * this.pedal ** 2;
      if (this.gear < GEAR_TOP.length && wheelRpm > up) { this.gear++; this.shiftT = 0.3; }
      else if (this.gear > 1 && wheelRpm < down) { this.gear--; this.shiftT = 0.25; }
    }
    const geared = (sp / GEAR_TOP[this.gear - 1]) * REDLINE;
    // Convertisseur de couple : le moteur monte dans les tours avant que la voiture n'avance.
    const slipRpm = this.gear === 1 ? IDLE + this.load * 2200 * Math.max(0, 1 - sp / 7) : IDLE;
    let target = Math.max(geared, slipRpm, IDLE);
    if (this.load < 0.05 && sp < 0.5) target = IDLE;
    target = Math.min(REDLINE + 250, target);
    // Montée vive sous charge, retombée plus lente (inertie du volant moteur).
    const rate = target > this.rpm ? (this.shiftT > 0 ? 9 : 7) : this.shiftT > 0 ? 14 : 5;
    this.rpm += (target - this.rpm) * Math.min(1, dt * rate);
  }

  private grounded(): boolean {
    for (let k = 0; k < 4; k++) if (this.controller.wheelIsInContact(k)) return true;
    return false;
  }
  /** À appeler juste avant world.step(). */
  updatePhysics(dt: number) {
    this.controller.updateVehicle(dt);
  }

  private probe: RAPIER.Ray | null = null;
  /**
   * Garde-fou : une surface fixe juste au-dessus du centre de la caisse (entre +0,3 et +2,5 m) signifie que la
   * voiture a traversé un maillage de collision (bosse, bordure, raccord de tuiles). On la remonte à la surface.
   * Les tabliers de pont (plus de 3 m au-dessus de la chaussée) ne sont pas concernés.
   */
  recoverIfUnderground(R: typeof RAPIER): boolean {
    const t = this.body.translation();
    this.probe ??= new R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    this.probe.origin = { x: t.x, y: t.y + 2.5, z: t.z };
    const hit = this.world.castRay(this.probe, 2.2, true, R.QueryFilterFlags.ONLY_FIXED);
    if (!hit) return false;
    const y = t.y + 2.5 - hit.timeOfImpact;
    this.body.setTranslation({ x: t.x, y: y + WHEEL_RADIUS + RIDE + 0.1, z: t.z }, true);
    const v = this.body.linvel();
    this.body.setLinvel({ x: v.x, y: Math.max(v.y, 0), z: v.z }, true);
    return true;
  }

  sync(night: number) {
    const t = this.body.translation(), r = this.body.rotation();
    const v = this.visual;
    v.root.position.set(t.x, t.y, t.z);
    v.root.quaternion.set(r.x, r.y, r.z, r.w);
    for (let k = 0; k < 4; k++) {
      const len = this.controller.wheelSuspensionLength(k) ?? REST;
      const [x, y, z] = WHEELS[k];
      v.wheels[k].position.set(x, y - len, z);
      v.wheels[k].rotation.y = this.controller.wheelSteering(k) ?? 0;
      v.spinners[k].rotation.x = this.controller.wheelRotation(k) ?? 0;
    }
    v.brakeMat.emissiveIntensity = this.braking ? 3.2 : 0.35 + night * 0.8;
    v.headMat.emissiveIntensity = 0.15 + night * 4;
    v.headLight.intensity = night * 60;
  }

  get position(): THREE.Vector3 {
    const t = this.body.translation();
    return new THREE.Vector3(t.x, t.y, t.z);
  }

  get quaternion(): THREE.Quaternion {
    const r = this.body.rotation();
    return new THREE.Quaternion(r.x, r.y, r.z, r.w);
  }

  /** Glisse des pneus (0..1) : vitesse latérale, plus freinage appuyé à vitesse élevée. */
  get slip(): number {
    const v = this.body.linvel();
    const local = new THREE.Vector3(v.x, v.y, v.z).applyQuaternion(this.quaternion.invert());
    const lateral = THREE.MathUtils.clamp((Math.abs(local.x) - 1.2) / 4, 0, 1);
    const braking = this.braking && Math.abs(this.speed) > 12 ? 0.35 : 0;
    return Math.max(lateral, braking);
  }

  /** La voiture est-elle retournée ? */
  isFlipped(): boolean {
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.quaternion);
    return up.y < 0.2;
  }

  dispose() {
    this.world.removeVehicleController(this.controller);
    this.world.removeRigidBody(this.body);
  }
}
