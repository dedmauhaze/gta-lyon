import * as THREE from 'three/webgpu';
import { color, luminance, texture, vec3 } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import type { TrafficNetwork } from './network.ts';
import type { Ped } from './peds.ts';
import type { Agents } from './agents.ts';

/**
 * Animaux de compagnie : quelques chiens tenus en laisse par des passants et quelques chats qui flânent
 * le long des façades. Modèles Sketchfab CC BY (public/models/animals/CREDITS.txt), animés.
 */
type Kind = 'dog' | 'cat';
type ClipKey = 'walk' | 'idle' | 'sit' | 'run';

interface Species {
  file: string;
  kind: Kind;
  /** Longueur totale visée (m), queue comprise. */
  len: number;
  /** Rotation à appliquer pour que le modèle regarde vers +z. */
  yaw0: number;
  clips: Record<ClipKey, RegExp>;
  /** Vitesse (m/s) correspondant à la cadence d'origine de la marche et de la course. */
  walkSpeed: number;
  runSpeed: number;
  /** L'animation « assis » est une transition jouée une fois (pose finale tenue). */
  sitOnce?: boolean;
  /** Variantes de pelage (teinte appliquée à la luminance de la texture) ; vide : couleurs d'origine. */
  tints?: (number | null)[];
}

const SPECIES: Species[] = [
  {
    file: 'labrador', kind: 'dog', len: 1.4, yaw0: 0, walkSpeed: 1.25, runSpeed: 3.2,
    clips: { walk: /walk_fwd_01$/, idle: /idle_sniff_01$/, sit: /idle_sit_pose_01$/, run: /trot_fwd_01$/ },
  },
  {
    file: 'pitbull', kind: 'dog', len: 1.05, yaw0: 0, walkSpeed: 1.15, runSpeed: 3.5, sitOnce: true,
    clips: { walk: /walkl?$/i, idle: /iddle|idle/i, sit: /\|sit$/i, run: /run$/i },
  },
  {
    file: 'chat_roux', kind: 'cat', len: 0.72, yaw0: Math.PI, walkSpeed: 0.55, runSpeed: 0.55,
    clips: { walk: /walk/i, idle: /^idle$/i, sit: /sittingidle/i, run: /walk/i },
    tints: [null, 0x8a8f96, 0x2b2a2a, 0xd9cdbd],
  },
];

interface Template {
  sp: Species;
  scene: THREE.Object3D;
  clips: Partial<Record<ClipKey, THREE.AnimationClip>>;
  pool: THREE.Object3D[];
  variants: Map<number | null, THREE.Material[]>;
  neck: string | null;
}

interface Pet {
  tpl: Template;
  obj: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  actions: Partial<Record<ClipKey, THREE.AnimationAction>>;
  state: ClipKey;
  x: number; z: number; y: number; yaw: number; v: number;
  /** Chien : maître et côté (+1 à sa droite) ; chat : voie suivie. */
  owner: Ped | null;
  side: number;
  h: number; s: number; endX: number; endZ: number;
  rest: number;
  sitAfter: number;
  flee: number;
  rayTimer: number;
  animAcc: number;
  neck: THREE.Object3D | null;
  hand: THREE.Object3D | null;
  leash: THREE.Line | null;
  dead: boolean;
}

const LEASH_PTS = 10;
const LEASH_LEN = 1.7;
const leashMat = new THREE.LineBasicNodeMaterial({ color: 0x1d1b19 });

export class Pets {
  readonly pets: Pet[] = [];
  readonly group = new THREE.Group();
  private templates: Template[] = [];
  private v = new THREE.Vector3();
  private w = new THREE.Vector3();

  get dogs() { return this.pets.filter((p) => !p.dead && p.tpl.sp.kind === 'dog').length; }
  get cats() { return this.pets.filter((p) => !p.dead && p.tpl.sp.kind === 'cat').length; }
  ready(kind: Kind) { return this.templates.some((t) => t.sp.kind === kind); }

  async load(base: string) {
    const loader = new GLTFLoader();
    this.group.name = 'traffic-pets';
    await Promise.all(SPECIES.map(async (sp) => {
      try {
        const g = await loader.loadAsync(`${base}/${sp.file}.glb`);
        const clips: Template['clips'] = {};
        for (const k of Object.keys(sp.clips) as ClipKey[]) clips[k] = g.animations.find((a) => sp.clips[k].test(a.name));
        if (!clips.walk || !clips.idle) { console.warn('[animaux] animations manquantes', sp.file); return; }
        const root = this.normalize(g.scene, clips.walk, sp);
        let neck: string | null = null;
        root.traverse((o) => { if (/neck/i.test(o.name) && !/attach/i.test(o.name)) neck = o.name; });
        const variants = new Map<number | null, THREE.Material[]>();
        this.templates.push({ sp, scene: root, clips, pool: [], variants, neck });
      } catch (err) {
        console.warn('[animaux] modèle indisponible', sp.file, err);
      }
    }));
  }

  /** Met le modèle à l'échelle (longueur visée), pattes au sol, tourné vers +z ; matériaux du moteur. */
  private normalize(scene: THREE.Object3D, walk: THREE.AnimationClip, sp: Species): THREE.Object3D {
    const mixer = new THREE.AnimationMixer(scene);
    mixer.clipAction(walk).play();
    mixer.update(0.01);
    scene.updateMatrixWorld(true);
    const box = new THREE.Box3(), v = new THREE.Vector3();
    scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      // Les objets non déformés (sol de présentation, gizmos) ne font pas partie de l'animal.
      if (!(m as THREE.SkinnedMesh).isSkinnedMesh) { m.visible = false; return; }
      const n = m.geometry.attributes.position.count;
      for (let k = 0; k < n; k += 4) { m.getVertexPosition(k, v); box.expandByPoint(v.applyMatrix4(m.matrixWorld)); }
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = false;
    });
    mixer.stopAllAction();
    mixer.uncacheRoot(scene);
    const size = box.getSize(v);
    const k = sp.len / Math.max(size.x, size.z, 1e-6);
    const holder = new THREE.Group();
    const inner = new THREE.Group();
    inner.rotation.y = sp.yaw0;
    inner.scale.setScalar(k);
    inner.position.y = -box.min.y * k;
    inner.add(scene);
    holder.add(inner);
    return holder;
  }

  /** Matériaux d'une variante de pelage, partagés entre les animaux qui la portent. */
  private materials(tpl: Template, obj: THREE.Object3D, tint: number | null) {
    let mats = tpl.variants.get(tint);
    const meshes: THREE.Mesh[] = [];
    obj.traverse((o) => { if ((o as THREE.Mesh).isMesh && o.visible) meshes.push(o as THREE.Mesh); });
    if (!mats) {
      mats = meshes.map((m) => {
        const src = m.material as THREE.MeshStandardMaterial;
        const mat = new THREE.MeshStandardNodeMaterial({
          map: src.map, normalMap: src.normalMap, color: src.color, transparent: src.transparent, opacity: src.opacity,
          alphaTest: src.transparent ? 0 : 0.5, side: THREE.DoubleSide, roughness: 0.85, metalness: 0,
        });
        // Pelage : luminance de la texture teintée (gris, noir, crème…) pour varier les chats.
        if (tint !== null && src.map && /fur|somali/i.test(src.name ?? '')) {
          mat.colorNode = vec3(luminance(texture(src.map).rgb).mul(1.6)).mul(color(tint));
        }
        return mat;
      });
      tpl.variants.set(tint, mats);
    }
    meshes.forEach((m, i) => { m.material = mats![i]; });
  }

  private create(tpl: Template, x: number, z: number, y: number, yaw: number): Pet {
    const obj = tpl.pool.pop() ?? cloneSkinned(tpl.scene);
    const tints = tpl.sp.tints;
    if (!obj.userData.tinted) {
      this.materials(tpl, obj, tints ? tints[Math.floor(Math.random() * tints.length)] : null);
      obj.userData.tinted = true;
    }
    const mixer = new THREE.AnimationMixer(obj);
    const actions: Pet['actions'] = {};
    for (const k of Object.keys(tpl.clips) as ClipKey[]) {
      const c = tpl.clips[k];
      if (!c) continue;
      const a = mixer.clipAction(c);
      a.play();
      a.time = Math.random() * c.duration;
      a.setEffectiveWeight(k === 'walk' ? 1 : 0);
      if (k === 'sit' && tpl.sp.sitOnce) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
      actions[k] = a;
    }
    let neck: THREE.Object3D | null = null;
    if (tpl.neck) neck = obj.getObjectByName(tpl.neck) ?? null;
    obj.position.set(x, y, z);
    obj.rotation.y = yaw;
    this.group.add(obj);
    const p: Pet = {
      tpl, obj, mixer, actions, state: 'walk', x, z, y, yaw, v: 0, owner: null, side: 1,
      h: -1, s: 1, endX: x, endZ: z, rest: 0, sitAfter: 0, flee: 0, rayTimer: 0, animAcc: 0,
      neck, hand: null, leash: null, dead: false,
    };
    this.pets.push(p);
    return p;
  }

  /** Un chien rejoint un passant (qui ralentit un peu le pas). */
  spawnDog(owner: Ped) {
    const dogs = this.templates.filter((t) => t.sp.kind === 'dog');
    if (!dogs.length) return;
    const tpl = dogs[Math.floor(Math.random() * dogs.length)];
    const p = this.create(tpl, owner.x, owner.z, owner.y, owner.yaw);
    p.owner = owner;
    p.side = Math.random() < 0.5 ? 1 : -1;
    owner.speed = Math.min(owner.speed, 1.15);
    owner.pet = true;
    p.hand = owner.obj.getObjectByName(p.side > 0 ? 'Bip01_R_Hand' : 'Bip01_L_Hand') ?? null;
    if (p.hand && p.neck) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(LEASH_PTS * 3), 3));
      p.leash = new THREE.Line(geo, leashMat);
      p.leash.frustumCulled = false;
      this.group.add(p.leash);
    }
    this.placeDog(p, 0, true);
  }

  /** Un chat sur un trottoir, près des façades. */
  spawnCat(net: TrafficNetwork, hid: number, t: number, s: number) {
    const cats = this.templates.filter((tp) => tp.sp.kind === 'cat');
    if (!cats.length) return;
    const tpl = cats[Math.floor(Math.random() * cats.length)];
    const h = net.halves[hid];
    const off = this.catOffset(net, hid) * s;
    const x = net.xs[h.a] + h.ux * t - h.uz * off, z = net.zs[h.a] + h.uz * t + h.ux * off;
    const p = this.create(tpl, x, z, h.ya + (h.yb - h.ya) * (t / h.len), Math.atan2(h.ux, h.uz));
    p.h = hid; p.s = s;
    // La plupart des chats sont posés quelque part ; certains se promènent.
    p.rest = Math.random() < 0.6 ? 4 + Math.random() * 20 : 0;
    p.sitAfter = 1.5;
    this.setEnd(net, p);
  }

  private catOffset(net: TrafficNetwork, hid: number) {
    const h = net.halves[hid];
    return h.c === 7 ? h.w / 2 * 0.8 : h.w / 2 + 2.1;
  }

  private setEnd(net: TrafficNetwork, p: Pet) {
    const h = net.halves[p.h];
    [p.endX, p.endZ] = net.corner(h.b, net.sectorIn(h, p.s), 1);
  }

  /** Au coin : le chat tourne avec le trottoir, ou fait demi-tour. */
  private turn(net: TrafficNetwork, p: Pet) {
    const h = net.halves[p.h];
    const o = net.out[h.b], n = o.length;
    const k = net.sectorIn(h, p.s);
    const cont = o[k] === h.twin ? { id: o[(k + 1) % n], s: -1 } : { id: o[k], s: 1 };
    if (n > 1 && net.halves[cont.id].ped && Math.random() < 0.8) { p.h = cont.id; p.s = cont.s; }
    else { p.h = h.twin; p.s = -p.s; }
    this.setEnd(net, p);
  }

  /** Reprend une voie après reconstruction du réseau (identifiants changés). */
  rebind(prev: TrafficNetwork, net: TrafficNetwork) {
    for (const p of this.pets) {
      if (p.owner || p.h < 0 || p.dead) continue;
      const h = prev.halves[p.h];
      const a = net.findNode(prev.xs[h.a], prev.zs[h.a]), b = net.findNode(prev.xs[h.b], prev.zs[h.b]);
      const hid = a >= 0 && b >= 0 ? net.out[a].find((id) => net.halves[id].b === b) : undefined;
      if (hid === undefined) { this.release(p); continue; }
      p.h = hid;
      this.setEnd(net, p);
    }
  }

  private setState(p: Pet, st: ClipKey) {
    if (!p.actions[st]) st = st === 'run' ? 'walk' : 'idle';
    if (st === 'sit' && p.state !== 'sit' && p.tpl.sp.sitOnce) p.actions.sit!.reset().play();
    p.state = st;
  }

  private release(p: Pet) {
    if (p.dead) return;
    p.dead = true;
    if (p.owner) p.owner.pet = false;
    p.mixer.stopAllAction();
    p.mixer.uncacheRoot(p.obj);
    this.group.remove(p.obj);
    p.tpl.pool.push(p.obj);
    if (p.leash) { this.group.remove(p.leash); p.leash.geometry.dispose(); p.leash = null; }
  }

  /** Position du chien à côté de son maître, un peu devant. */
  private placeDog(p: Pet, dt: number, snap = false) {
    const o = p.owner!;
    const fx = Math.sin(o.yaw), fz = Math.cos(o.yaw);
    const rx = -fz, rz = fx;
    const lead = o.v > 0.3 ? 0.55 : 0.2;
    const tx = o.x + fx * lead + rx * p.side * 0.75, tz = o.z + fz * lead + rz * p.side * 0.75;
    if (snap) { p.x = tx; p.z = tz; p.y = o.y; p.yaw = o.yaw; return; }
    const dx = tx - p.x, dz = tz - p.z, d = Math.hypot(dx, dz);
    const run = o.v > 2.2;
    const speed = Math.min(run ? 5 : 2.6, o.v + d * 2.2);
    const step = Math.min(d, speed * dt);
    if (d > 0.02) { p.x += (dx / d) * step; p.z += (dz / d) * step; }
    const moving = step / Math.max(dt, 1e-4);
    p.v += (moving - p.v) * Math.min(1, dt * 8);
    const want = p.v > 0.25 && d > 0.05 ? Math.atan2(dx, dz) : o.yaw;
    let da = want - p.yaw;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    p.yaw += da * Math.min(1, dt * 6);
    if (p.v > 2.3) this.setState(p, 'run');
    else if (p.v > 0.3) { this.setState(p, 'walk'); p.rest = 0; }
    else {
      p.rest += dt;
      this.setState(p, p.rest > 3 ? 'sit' : 'idle');
    }
  }

  private updateCat(p: Pet, dt: number, net: TrafficNetwork, agents: Agents) {
    const pl = agents.player;
    p.flee = Math.max(0, p.flee - dt);
    // Une voiture approche vite : le chat file le long du mur.
    if (pl && pl.v > 3 && !p.flee && (p.x - pl.x) ** 2 + (p.z - pl.z) ** 2 < 10 * 10) { p.flee = 3; p.rest = 0; }
    const moving = p.rest <= 0;
    if (!moving) p.rest -= dt;
    let speed = p.flee ? 1.8 : p.tpl.sp.walkSpeed;
    const dx = p.endX - p.x, dz = p.endZ - p.z, dl = Math.hypot(dx, dz);
    if (moving) {
      const step = speed * dt;
      if (dl <= Math.max(0.2, step)) {
        p.x = p.endX; p.z = p.endZ;
        this.turn(net, p);
        if (!p.flee && Math.random() < 0.35) { p.rest = 3 + Math.random() * 15; p.sitAfter = 1 + Math.random() * 2; }
      } else {
        p.x += (dx / dl) * step; p.z += (dz / dl) * step;
        let da = Math.atan2(dx, dz) - p.yaw;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        p.yaw += da * Math.min(1, dt * 5);
      }
      // Petite pause de temps en temps pour regarder autour.
      if (!p.flee && Math.random() < dt * 0.05) { p.rest = 1.5 + Math.random() * 4; p.sitAfter = 99; }
    } else speed = 0;
    p.v += (speed - p.v) * Math.min(1, dt * 6);
    if (p.v > 0.12) this.setState(p, 'walk');
    else this.setState(p, p.rest > 0 && (p.sitAfter -= dt) <= 0 ? 'sit' : 'idle');
    if (p.h >= 0) {
      const h = net.halves[p.h];
      const t = Math.max(0, Math.min(h.len, net.project(h, p.x, p.z).t));
      p.y = h.ya + (h.yb - h.ya) * (t / h.len);
    }
  }

  update(dt: number, net: TrafficNetwork, agents: Agents, camX: number, camZ: number) {
    for (const p of this.pets) {
      if (p.dead) continue;
      if (p.owner) {
        if (p.owner.dead) { this.release(p); continue; }
        this.placeDog(p, dt);
      } else this.updateCat(p, dt, net, agents);

      // Altitude : sol statique (trottoir, ponts).
      p.rayTimer -= dt;
      if (p.rayTimer <= 0) {
        p.rayTimer = 0.15 + Math.random() * 0.1;
        const base = p.owner ? p.owner.y : p.y;
        const g = agents.ground(p.x, p.z, base + 0.3);
        p.y = g !== null && g < base + 0.45 ? g : base;
      }

      const dist2 = (p.x - camX) ** 2 + (p.z - camZ) ** 2;
      p.obj.visible = dist2 < 110 * 110;
      if (p.leash) p.leash.visible = p.obj.visible && dist2 < 70 * 70;
      if (!p.obj.visible) continue;
      // Mélange des animations vers l'état courant ; cadence de marche calée sur la vitesse.
      const fade = Math.min(1, dt * 5);
      for (const k of Object.keys(p.actions) as ClipKey[]) {
        const a = p.actions[k]!;
        const w = a.getEffectiveWeight();
        a.setEffectiveWeight(w + ((k === p.state ? 1 : 0) - w) * fade);
      }
      const sp = p.tpl.sp;
      p.actions.walk?.setEffectiveTimeScale(Math.max(0.4, Math.min(1.8, p.v / sp.walkSpeed)));
      if (p.actions.run && p.state === 'run') p.actions.run.setEffectiveTimeScale(Math.max(0.6, Math.min(1.6, p.v / sp.runSpeed)));
      p.animAcc += dt;
      const every = dist2 < 40 * 40 ? 0 : 1 / 15;
      if (p.animAcc >= every) { p.mixer.update(p.animAcc); p.animAcc = 0; }
      p.obj.position.set(p.x, p.y, p.z);
      p.obj.rotation.y = p.yaw;
      if (p.leash) this.updateLeash(p);
    }
  }

  /** Laisse : de la main du maître au cou du chien, avec un peu de mou. */
  private updateLeash(p: Pet) {
    if (!p.leash?.visible) return;
    p.owner!.obj.updateMatrixWorld(true);
    p.obj.updateMatrixWorld(true);
    const a = p.hand!.getWorldPosition(this.v), b = p.neck!.getWorldPosition(this.w);
    const d = a.distanceTo(b);
    const sag = Math.max(0.03, (LEASH_LEN - d) * 0.45);
    const arr = p.leash.geometry.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < LEASH_PTS; i++) {
      const t = i / (LEASH_PTS - 1);
      arr.setXYZ(i, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t - sag * 4 * t * (1 - t), a.z + (b.z - a.z) * t);
    }
    arr.needsUpdate = true;
  }

  sweep(shouldRemove: (p: { x: number; z: number; dog: boolean }) => boolean) {
    for (let i = this.pets.length - 1; i >= 0; i--) {
      const p = this.pets[i];
      if (!p.dead && shouldRemove({ x: p.x, z: p.z, dog: !!p.owner })) this.release(p);
      if (p.dead) this.pets.splice(i, 1);
    }
  }
}
