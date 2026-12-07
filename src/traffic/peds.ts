import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { ROAD_CLASS } from '../data/types.ts';
import { walkOffset, type Half, type TrafficNetwork, type Zebra } from './network.ts';
import type { Agents } from './agents.ts';
import type { NpcCar } from './cars.ts';

/**
 * Avatars : Microsoft Rocketbox (licence MIT), convertis par scripts/pedestrians.py.
 * Vitesse de marche de l'animation d'origine (m/s), pour caler la cadence des pas.
 */
const AVATARS = ['female_01', 'female_02', 'female_04', 'female_09', 'female_12', 'female_17', 'male_01', 'male_03', 'male_04', 'male_06', 'male_12', 'male_16'];
const ANIM_SPEED = { f: 1.22, m: 1.0 };

interface Template { scene: THREE.Object3D; walk: THREE.AnimationClip; idle: THREE.AnimationClip; animSpeed: number; pool: THREE.Object3D[] }

/** Point de passage : 0 simple, 1 bord de trottoir avant de traverser, 2 fin de traversée, 3 écart (fuite). */
interface Waypoint { x: number; z: number; kind: 0 | 1 | 2 | 3 }

export interface Ped {
  x: number; z: number; y: number;
  yaw: number;
  /** Vitesse de marche propre. */
  speed: number;
  v: number;
  /** Paramètre de décalage sur le trottoir (0 bord de chaussée → 1 façades). */
  f: number;
  /** Voie suivie (-1 pendant une suite de points de passage) et côté (+1 : le long de (−uz, ux)). */
  h: number;
  s: number;
  endX: number; endZ: number;
  wps: Waypoint[];
  /** Voie à reprendre après les points de passage, repérée par les positions de ses nœuds. */
  after: { ax: number; az: number; bx: number; bz: number; s: number } | null;
  zebra: Zebra | null;
  registered: boolean;
  crossing: boolean;
  idle: number;
  fleeCool: number;
  tpl: Template;
  obj: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  walkA: THREE.AnimationAction;
  idleA: THREE.AnimationAction;
  animAcc: number;
  rayTimer: number;
  dead: boolean;
  /** Promène un chien. */
  pet: boolean;
}

export class Pedestrians {
  readonly peds: Ped[] = [];
  readonly group = new THREE.Group();
  private templates: Template[] = [];

  get ready() { return this.templates.length > 0; }

  async load(base: string) {
    const loader = new GLTFLoader();
    await Promise.all(AVATARS.map(async (name) => {
      try {
        const g = await loader.loadAsync(`${base}/${name}.glb`);
        const walk = g.animations.find((a) => a.name === 'walk'), idle = g.animations.find((a) => a.name === 'idle');
        if (!walk || !idle) return;
        g.scene.traverse((o) => {
          const m = o as THREE.SkinnedMesh;
          if (!m.isMesh) return;
          const src = m.material as THREE.MeshStandardMaterial;
          m.material = new THREE.MeshStandardNodeMaterial({ map: src.map, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.78, metalness: 0 });
          m.castShadow = true;
          m.receiveShadow = true;
          m.frustumCulled = false;
        });
        this.templates.push({ scene: g.scene, walk, idle, animSpeed: name.startsWith('f') ? ANIM_SPEED.f : ANIM_SPEED.m, pool: [] });
      } catch (err) {
        console.warn('[piétons] avatar indisponible', name, err);
      }
    }));
    this.group.name = 'traffic-peds';
  }

  spawn(net: TrafficNetwork, h: Half, t: number, s: number) {
    const tpl = this.templates[Math.floor(Math.random() * this.templates.length)];
    const obj = tpl.pool.pop() ?? cloneSkinned(tpl.scene);
    const mixer = new THREE.AnimationMixer(obj);
    const walkA = mixer.clipAction(tpl.walk), idleA = mixer.clipAction(tpl.idle);
    walkA.play(); idleA.play();
    idleA.setEffectiveWeight(0);
    walkA.time = Math.random() * tpl.walk.duration;
    idleA.time = Math.random() * tpl.idle.duration;
    const f = Math.random();
    const off = walkOffset(h, f) * s;
    const x = net.xs[h.a] + h.ux * t - h.uz * off, z = net.zs[h.a] + h.uz * t + h.ux * off;
    const speed = 1.05 + Math.random() * 0.4;
    const p: Ped = {
      x, z, y: h.ya + (h.yb - h.ya) * (t / h.len) - 0.05, yaw: Math.atan2(h.ux, h.uz), speed, v: speed, f,
      h: h.id, s, endX: x, endZ: z, wps: [], after: null, zebra: null, registered: false, crossing: false,
      idle: Math.random() < 0.12 ? 3 + Math.random() * 8 : 0, fleeCool: 0,
      tpl, obj, mixer, walkA, idleA, animAcc: 0, rayTimer: Math.random() * 0.2, dead: false, pet: false,
    };
    // Les uns marchent dans le sens de la voie, les autres en sens inverse.
    if (Math.random() < 0.5) { p.h = h.twin; p.s = -s; }
    this.setEnd(net, p);
    obj.position.set(p.x, p.y, p.z);
    this.group.add(obj);
    this.peds.push(p);
    return p;
  }

  private release(p: Ped) {
    p.dead = true;
    this.leaveZebra(p);
    p.mixer.stopAllAction();
    p.mixer.uncacheRoot(p.obj);
    this.group.remove(p.obj);
    p.tpl.pool.push(p.obj);
  }

  private leaveZebra(p: Ped) {
    if (p.zebra) {
      if (p.crossing) p.zebra.crossing = Math.max(0, p.zebra.crossing - 1);
      else if (p.registered) p.zebra.waiting = Math.max(0, p.zebra.waiting - 1);
    }
    p.zebra = null; p.registered = false; p.crossing = false;
  }

  /** Coin de trottoir à atteindre au bout de la voie suivie. */
  private setEnd(net: TrafficNetwork, p: Ped) {
    const h = net.halves[p.h];
    [p.endX, p.endZ] = net.corner(h.b, net.sectorIn(h, p.s), p.f);
  }

  /** Arrivée à un coin : continuer, traverser (passage piéton) ou faire demi-tour. */
  private decide(net: TrafficNetwork, p: Ped) {
    const h = net.halves[p.h];
    const o = net.out[h.b], n = o.length;
    const k = net.sectorIn(h, p.s);
    const opts: { w: number; run: () => void }[] = [];
    const go = (hid: number, s: number) => { p.h = hid; p.s = s; this.setEnd(net, p); };
    if (n > 1) {
      const cont = o[k] === h.twin ? { id: o[(k + 1) % n], s: -1 } : { id: o[k], s: 1 };
      if (net.halves[cont.id].ped) opts.push({ w: 1, run: () => go(cont.id, cont.s) });
      // Traversées : la voie qui borde le secteur d'un côté ou de l'autre.
      for (const [edge, k2] of [[o[(k + 1) % n], (k + 1) % n], [o[k], (k - 1 + n) % n]] as [number, number][]) {
        const he = net.halves[edge];
        const zb = net.zebraAt.get(edge) ?? null;
        const free = he.c >= ROAD_CLASS.service;
        if (!zb && !free) continue;
        if (k2 === k) continue;
        const cands = [{ id: o[k2], s: 1 }, { id: o[(k2 + 1) % n], s: -1 }].filter((c) => net.halves[c.id].ped);
        if (!cands.length) continue;
        opts.push({
          w: zb ? 0.6 : 0.3,
          run: () => {
            const c = cands[Math.floor(Math.random() * cands.length)];
            const hc = net.halves[c.id];
            p.wps = [];
            if (zb) {
              const px = -zb.uz, pz = zb.ux, hw = zb.half + 0.85;
              const side = Math.sign((p.x - zb.x) * px + (p.z - zb.z) * pz) || 1;
              const jit = (Math.random() - 0.5) * 1.6;
              p.wps.push({ x: zb.x + px * hw * side + zb.ux * jit, z: zb.z + pz * hw * side + zb.uz * jit, kind: 1 });
              p.wps.push({ x: zb.x - px * hw * side + zb.ux * jit, z: zb.z - pz * hw * side + zb.uz * jit, kind: 2 });
              p.zebra = zb;
            }
            if (c.id !== edge) {
              const [cx, cz] = net.corner(h.b, k2, p.f);
              p.wps.push({ x: cx, z: cz, kind: 0 });
            }
            p.after = { ax: net.xs[hc.a], az: net.zs[hc.a], bx: net.xs[hc.b], bz: net.zs[hc.b], s: c.s };
            p.h = -1;
          },
        });
      }
    }
    if (!opts.length) { go(h.twin, -p.s); return; }
    let sum = 0;
    for (const op of opts) sum += op.w;
    let r = Math.random() * sum, i = 0;
    while (i < opts.length - 1 && (r -= opts[i].w) > 0) i++;
    opts[i].run();
    if (Math.random() < 0.035) p.idle = 2 + Math.random() * 7;
  }

  /** Reprend une voie après les points de passage (ou après reconstruction du réseau). */
  private resume(net: TrafficNetwork, p: Ped): boolean {
    if (p.after) {
      const a = net.findNode(p.after.ax, p.after.az), b = net.findNode(p.after.bx, p.after.bz);
      const hid = a >= 0 && b >= 0 ? net.out[a].find((id) => net.halves[id].b === b) : undefined;
      if (hid !== undefined) {
        p.h = hid; p.s = p.after.s; p.after = null;
        this.setEnd(net, p);
        return true;
      }
    }
    return this.reattach(net, p);
  }

  /** Voie piétonne la plus proche dans le sens de marche. */
  reattach(net: TrafficNetwork, p: Ped): boolean {
    let best = -1, bs = 1, bd = 3;
    const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
    net.near(p.x, p.z, 30, (h) => {
      if (!h.ped || h.ux * fx + h.uz * fz < 0.2) return;
      const { t, lat } = net.project(h, p.x, p.z);
      if (t >= h.len - 0.05) return;
      const s = lat >= 0 ? 1 : -1;
      const d = Math.abs(Math.abs(lat) - walkOffset(h, p.f));
      if (d < bd) { bd = d; best = h.id; bs = s; }
    });
    if (best < 0) return false;
    p.h = best; p.s = bs; p.after = null;
    this.setEnd(net, p);
    return true;
  }

  /** Traversée sûre : aucune voiture ne va passer le passage dans les prochaines secondes. */
  private safeToCross(p: Ped, cars: NpcCar[], agents: Agents): boolean {
    const zb = p.zebra!;
    const px = -zb.uz, pz = zb.ux;
    const ax = zb.x - px * (zb.half + 1), az = zb.z - pz * (zb.half + 1), bx = zb.x + px * (zb.half + 1), bz = zb.z + pz * (zb.half + 1);
    for (const c of cars) {
      if (c.v < 1.2 || (c.x - zb.x) ** 2 + (c.z - zb.z) ** 2 > 60 * 60) continue;
      // Distance de la voiture au passage le long de sa trajectoire prévue.
      const S = c.samples, dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
      for (let k = 0; k < S.length; k += 3) {
        const t = Math.max(0, Math.min(1, ((S[k] - ax) * dx + (S[k + 1] - az) * dz) / l2));
        if ((ax + dx * t - S[k]) ** 2 + (az + dz * t - S[k + 1]) ** 2 > 2.2 * 2.2) continue;
        if (S[k + 2] < Math.max(10, c.v * 3.2)) return false;
        break;
      }
    }
    const pl = agents.player;
    if (pl && pl.v > 2) {
      const rx = zb.x - pl.x, rz = zb.z - pl.z, d = Math.hypot(rx, rz);
      const toward = (rx * pl.vx + rz * pl.vz) / (d || 1);
      if (d < 45 && toward > 2 && d / toward < 4.5) return false;
    }
    return true;
  }

  update(dt: number, net: TrafficNetwork, cars: NpcCar[], agents: Agents, camX: number, camZ: number) {
    const pl = agents.player;
    for (const p of this.peds) {
      if (p.dead) continue;
      let moving = true;
      let speed = p.speed;
      p.fleeCool = Math.max(0, p.fleeCool - dt);

      // La voiture du joueur fonce droit dessus : écart sur le côté.
      if (pl && pl.v > 4 && !p.fleeCool) {
        const rx = p.x - pl.x, rz = p.z - pl.z, d = Math.hypot(rx, rz);
        if (d < 11) {
          const ux = pl.vx / pl.v, uz = pl.vz / pl.v;
          const along = rx * ux + rz * uz, lat = -rx * uz + rz * ux;
          if (along > 0 && Math.abs(lat) < 2.2) {
            const side = lat >= 0 ? 1 : -1;
            p.wps.unshift({ x: p.x - uz * side * 3.2 + ux * 0.8, z: p.z + ux * side * 3.2 + uz * 0.8, kind: 3 });
            p.fleeCool = 2;
            p.idle = 0;
          }
        }
      }

      let tx: number, tz: number;
      const wp = p.wps[0];
      if (wp) {
        tx = wp.x; tz = wp.z;
        if (wp.kind === 3) speed = 3.6;
        else if (wp.kind === 1 && p.zebra) {
          const dd = Math.hypot(tx - p.x, tz - p.z);
          if (!p.registered && dd < 6) { p.registered = true; p.zebra.waiting++; }
        } else if (wp.kind === 2 && p.crossing) speed *= 1.12;
      } else if (p.h >= 0) {
        tx = p.endX; tz = p.endZ;
      } else {
        if (!this.resume(net, p)) { this.release(p); continue; }
        tx = p.endX; tz = p.endZ;
      }

      if (p.idle > 0) { p.idle -= dt; moving = false; }
      const dx = tx - p.x, dz = tz - p.z, dl = Math.hypot(dx, dz);
      const step = speed * dt;
      if (moving && dl <= Math.max(0.25, step)) {
        p.x = tx; p.z = tz;
        if (wp) {
          if (wp.kind === 1 && p.zebra && !p.crossing) {
            // Au bord du trottoir : on attend qu'aucune voiture n'arrive.
            if (!this.safeToCross(p, cars, agents)) moving = false;
            else {
              if (p.registered) p.zebra.waiting = Math.max(0, p.zebra.waiting - 1);
              p.zebra.crossing++;
              p.registered = false;
              p.crossing = true;
              p.wps.shift();
            }
          } else {
            if (wp.kind === 2) this.leaveZebra(p);
            p.wps.shift();
            if (!p.wps.length && p.h < 0 && !this.resume(net, p)) { this.release(p); continue; }
            if (wp.kind === 3 && p.h >= 0) this.setEnd(net, p);
          }
        } else {
          this.decide(net, p);
        }
      } else if (moving && dl > 0.001) {
        p.x += (dx / dl) * step;
        p.z += (dz / dl) * step;
        const want = Math.atan2(dx, dz);
        let da = want - p.yaw;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        p.yaw += da * Math.min(1, dt * 7);
      }
      p.v += ((moving ? speed : 0) - p.v) * Math.min(1, dt * 6);

      // Altitude : sol statique (trottoir, chaussée, ponts).
      p.rayTimer -= dt;
      if (p.rayTimer <= 0) {
        p.rayTimer = 0.12 + Math.random() * 0.08;
        let yEst = p.y;
        if (p.h >= 0) { const h = net.halves[p.h], t = net.project(h, p.x, p.z).t; yEst = h.ya + (h.yb - h.ya) * (t / h.len); }
        const g = agents.ground(p.x, p.z, Math.max(p.y, yEst) + 0.4);
        if (g !== null && g < p.y + 0.45) p.y = g;
        else if (g === null) p.y = yEst - 0.05;
      }

      // Animation : marche calée sur la vitesse, attente sinon ; mise à jour espacée au loin.
      const dist2 = (p.x - camX) ** 2 + (p.z - camZ) ** 2;
      p.obj.visible = dist2 < 140 * 140;
      if (!p.obj.visible) continue;
      const wWalk = Math.min(1, p.v / 0.6);
      p.walkA.setEffectiveWeight(wWalk);
      p.idleA.setEffectiveWeight(1 - wWalk);
      p.walkA.setEffectiveTimeScale(Math.max(0.3, p.v / p.tpl.animSpeed));
      p.animAcc += dt;
      const every = dist2 < 45 * 45 ? 0 : dist2 < 90 * 90 ? 1 / 20 : 1 / 10;
      if (p.animAcc >= every) { p.mixer.update(p.animAcc); p.animAcc = 0; }
      p.obj.position.set(p.x, p.y, p.z);
      p.obj.rotation.y = p.yaw;
    }
  }

  sweep(shouldRemove: (p: Ped) => boolean) {
    for (let i = this.peds.length - 1; i >= 0; i--) {
      const p = this.peds[i];
      if (!p.dead && shouldRemove(p)) this.release(p);
      if (p.dead) this.peds.splice(i, 1);
    }
  }
}
