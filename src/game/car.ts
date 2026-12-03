import * as THREE from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { Input } from './input.ts';

const WHEEL_RADIUS = 0.34;
const REST = 0.32;
const WHEELS: [number, number, number][] = [
  [0.8, 0, 1.36], [-0.8, 0, 1.36], // avant (z+ = avant)
  [0.8, 0, -1.34], [-0.8, 0, -1.34],
];
const MASS = 1350;
const MAX_FORCE = 9000;
const MAX_SPEED = 52; // m/s ≈ 187 km/h
const BRAKE = 85;

export interface CarVisual {
  root: THREE.Group;
  wheels: THREE.Group[];
  spinners: THREE.Group[];
  brakeMat: THREE.MeshStandardNodeMaterial;
  headMat: THREE.MeshStandardNodeMaterial;
  headLight: THREE.SpotLight;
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
  // Profil latéral (z = longueur, y = hauteur) avec passages de roues.
  const s = new THREE.Shape();
  s.moveTo(-2.18, -0.42);
  s.lineTo(-1.34 - 0.44, -0.42);
  s.absarc(-1.34, -0.36, 0.44, Math.PI, 0, true);
  s.lineTo(1.36 - 0.44, -0.42);
  s.absarc(1.36, -0.36, 0.44, Math.PI, 0, true);
  s.lineTo(2.14, -0.42);
  s.quadraticCurveTo(2.26, -0.4, 2.25, -0.12);
  s.quadraticCurveTo(2.24, 0.06, 2.0, 0.13);
  s.lineTo(0.62, 0.24);
  s.lineTo(-1.6, 0.27);
  s.quadraticCurveTo(-2.12, 0.27, -2.2, 0.08);
  s.lineTo(-2.22, -0.3);
  s.closePath();
  const lower = new THREE.ExtrudeGeometry(s, { depth: W - 0.16, bevelEnabled: true, bevelThickness: 0.08, bevelSize: 0.06, bevelSegments: 4, curveSegments: 14 });
  lower.rotateY(-Math.PI / 2);
  lower.translate((W - 0.16) / 2, 0, 0);
  const lowerMesh = new THREE.Mesh(lower, body);
  root.add(lowerMesh);

  // Habitacle vitré.
  const c = new THREE.Shape();
  c.moveTo(0.66, 0.2);
  c.quadraticCurveTo(0.2, 0.58, -0.05, 0.7);
  c.lineTo(-1.05, 0.72);
  c.quadraticCurveTo(-1.55, 0.6, -1.85, 0.24);
  c.closePath();
  const cw = W - 0.42;
  const cabin = new THREE.ExtrudeGeometry(c, { depth: cw, bevelEnabled: true, bevelThickness: 0.06, bevelSize: 0.05, bevelSegments: 3, curveSegments: 10 });
  cabin.rotateY(-Math.PI / 2);
  cabin.translate(cw / 2, 0, 0);
  root.add(new THREE.Mesh(cabin, glass));
  // Pavillon peint.
  const roof = new THREE.Mesh(new THREE.BoxGeometry(cw + 0.06, 0.05, 0.98), body);
  roof.position.set(0, 0.765, -0.55);
  root.add(roof);
  // Montants.
  for (const x of [-1, 1]) {
    const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.62, 0.08), body);
    pillar.position.set(x * (cw / 2 + 0.03), 0.46, 0.28);
    pillar.rotation.x = -0.82;
    root.add(pillar);
    const mirror = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.11, 0.08), body);
    mirror.position.set(x * (W / 2 + 0.05), 0.3, 0.5);
    root.add(mirror);
  }
  // Soubassement sombre (masque les passages de roues).
  const floor = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.3, 4.1), trim);
  floor.position.y = -0.3;
  root.add(floor);
  // Pare-chocs, calandre.
  const grille = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.16, 0.05), trim);
  grille.position.set(0, -0.08, 2.28);
  root.add(grille);
  for (const x of [-1, 1]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.1, 0.05), headMat);
    hl.position.set(x * 0.6, 0.02, 2.25);
    hl.rotation.y = x * 0.18;
    root.add(hl);
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.1, 0.05), brakeMat);
    tl.position.set(x * 0.62, 0.1, -2.25);
    root.add(tl);
  }
  const plate = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.11, 0.02), new THREE.MeshStandardNodeMaterial({ color: 0xf2f2f2, roughness: 0.4 }));
  plate.position.set(0, -0.22, 2.31);
  root.add(plate);
  const plateR = plate.clone();
  plateR.position.z = -2.3;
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
  readonly visual: CarVisual;
  private steer = 0;
  speed = 0; // m/s, signé
  rpm = 900;
  braking = false;

  constructor(private world: RAPIER.World, R: typeof RAPIER, scene: THREE.Scene) {
    const bodyDesc = R.RigidBodyDesc.dynamic().setLinearDamping(0.05).setAngularDamping(0.4).setCanSleep(false).setCcdEnabled(true);
    this.body = world.createRigidBody(bodyDesc);
    const col = R.ColliderDesc.cuboid(0.88, 0.36, 2.2)
      .setTranslation(0, 0.02, 0)
      .setFriction(0.3)
      .setMassProperties(MASS, { x: 0, y: -0.25, z: 0.05 }, { x: 2100, y: 2300, z: 520 }, { x: 0, y: 0, z: 0, w: 1 });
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
      this.controller.setWheelSideFrictionStiffness(k, 1.0);
    });

    this.visual = buildCarVisual();
    scene.add(this.visual.root);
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
    const maxSteer = THREE.MathUtils.lerp(0.62, 0.13, Math.min(Math.abs(v) / 38, 1));
    const target = input.steer * maxSteer;
    this.steer += (target - this.steer) * Math.min(1, dt * (input.steer === 0 ? 7 : 4.5));

    let engine = 0, brake = 0;
    if (throttle > 0) {
      if (v < -0.8) brake = BRAKE * throttle;
      else engine = MAX_FORCE * throttle * Math.max(0, 1 - (v / MAX_SPEED) ** 2);
    } else if (throttle < 0) {
      if (v > 0.8) brake = BRAKE * -throttle;
      else engine = MAX_FORCE * 0.45 * throttle * Math.max(0, 1 - (-v / 14) ** 2);
    } else {
      brake = 1.2; // frein moteur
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
    // Régime moteur simulé (boîte auto 6 rapports).
    const ratios = [0, 9, 15, 22, 30, 40, 60];
    const sp = Math.abs(v);
    let gear = 1;
    while (gear < 6 && sp > ratios[gear]) gear++;
    const lo = ratios[gear - 1], hi = ratios[gear];
    const targetRpm = 900 + ((sp - lo) / (hi - lo)) * 5200 * (gear === 1 ? 1 : 0.75) + (gear > 1 ? 1300 : 0) + Math.abs(throttle) * 400;
    this.rpm += (Math.min(6800, targetRpm) - this.rpm) * Math.min(1, dt * 6);
  }

  /** À appeler juste avant world.step(). */
  updatePhysics(dt: number) {
    this.controller.updateVehicle(dt);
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
