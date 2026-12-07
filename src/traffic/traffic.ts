import * as THREE from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { BuiltTile } from '../world/buildTypes.ts';
import { ROAD_CLASS } from '../data/types.ts';
import { TrafficNetwork, type Half, type TileTraffic } from './network.ts';
import { CarTraffic } from './cars.ts';
import { Pedestrians } from './peds.ts';
import { Pets } from './pets.ts';
import type { Agents } from './agents.ts';

export type TrafficQuality = 'low' | 'medium' | 'high';
const COUNTS: Record<TrafficQuality, { cars: number; peds: number; dogs: number; cats: number }> = {
  low: { cars: 14, peds: 28, dogs: 1, cats: 1 },
  medium: { cars: 24, peds: 50, dogs: 3, cats: 2 },
  high: { cars: 34, peds: 75, dogs: 4, cats: 3 },
};
const CAR_RING = [35, 230], CAR_DROP = 270;
const PED_RING = [18, 120], PED_DROP = 150;
const CAT_RING = [15, 90], CAT_DROP = 130;
/** En dessous de cette distance, rien n'apparaît dans le champ de la caméra. */
const HIDDEN_SPAWN = 90;

/** Poids d'apparition par classe de voie (longueur × poids). */
const CAR_W = [0.6, 0.9, 1.6, 1.6, 1.2, 0.8, 0.05, 0];
const PED_W = [0, 0, 1.2, 1.3, 1.4, 1.2, 0, 2.4];

/**
 * Population de la ville : voitures PNJ sur les voies, piétons sur les trottoirs et les rues piétonnes.
 * Les agents vivent autour du joueur (apparition hors champ, disparition au loin) et suivent un réseau
 * reconstruit à partir des tuiles proches chargées.
 */
export class Traffic {
  readonly group = new THREE.Group();
  readonly cars: CarTraffic;
  readonly peds = new Pedestrians();
  /** Quelques chiens en laisse et chats errants, peu nombreux. */
  readonly pets = new Pets();
  net: TrafficNetwork | null = null;
  quality: TrafficQuality = 'medium';
  enabled = true;
  private signature = '';
  private checkTimer = 0;
  private carPick: { ids: number[]; cum: number[] } = { ids: [], cum: [] };
  private pedPick: { ids: number[]; cum: number[] } = { ids: [], cum: [] };
  private fill = 0;
  private frustum = new THREE.Frustum();
  private m = new THREE.Matrix4();
  private v = new THREE.Vector3();
  private ray: RAPIER.Ray;
  readonly agents: Agents;

  constructor(world: RAPIER.World, R: typeof RAPIER) {
    this.cars = new CarTraffic(world, R, COUNTS.high.cars);
    this.group.name = 'traffic';
    this.group.add(this.cars.renderer.group, this.peds.group, this.pets.group);
    this.ray = new R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    const world_ = world, ray = this.ray, flags = R.QueryFilterFlags.ONLY_FIXED;
    this.agents = {
      player: null,
      peds: this.peds.peds,
      ground(x, z, yHint) {
        ray.origin = { x, y: yHint + 1.2, z };
        const hit = world_.castRay(ray, 4, true, flags);
        return hit ? yHint + 1.2 - hit.timeOfImpact : null;
      },
    };
  }

  /** Charge les modèles (voiture allégée, avatars) ; la circulation démarre dès que possible. */
  async load() {
    await Promise.all([
      this.cars.load('/models/npc-car.glb').catch((err) => console.warn('[circulation] voiture détaillée indisponible', err)),
      this.peds.load('/models/peds'),
      this.pets.load('/models/animals'),
    ]);
  }

  /** Reconstruit le réseau si l'ensemble des tuiles proches a changé. */
  private syncNetwork(tiles: Iterable<{ key: string; lod: string; data: BuiltTile }>) {
    const near: { key: string; t: TileTraffic }[] = [];
    for (const t of tiles) if (t.lod === 'near' && t.data.traffic) near.push({ key: t.key, t: t.data.traffic });
    const sig = near.map((n) => n.key).sort().join('|');
    if (sig === this.signature) return;
    this.signature = sig;
    const prev = this.net;
    // Les piétons sur une voie la repèrent par ses nœuds (les identifiants changent).
    if (prev) for (const p of this.peds.peds) if (p.h >= 0) {
      const h = prev.halves[p.h];
      p.after = { ax: prev.xs[h.a], az: prev.zs[h.a], bx: prev.xs[h.b], bz: prev.zs[h.b], s: p.s };
      p.h = -1;
    }
    const net = new TrafficNetwork(near.map((n) => n.t), prev ?? undefined);
    this.net = net;
    if (prev) this.pets.rebind(prev, net);
    for (const c of this.cars.cars) if (!this.cars.reattach(net, c)) this.cars.remove(c);
    const pick = (w: number[], ok: (h: Half) => boolean) => {
      const ids: number[] = [], cum: number[] = [];
      let acc = 0;
      for (const h of net.halves) {
        const k = w[h.c] ?? 0;
        if (!k || !ok(h)) continue;
        acc += h.len * k;
        ids.push(h.id); cum.push(acc);
      }
      return { ids, cum };
    };
    this.carPick = pick(CAR_W, (h) => h.car && h.len > 4 && h.c !== ROAD_CLASS.service);
    this.pedPick = pick(PED_W, (h) => h.ped && h.len > 2 && h.id % 2 === 0);
  }

  private sample(p: { ids: number[]; cum: number[] }): Half | null {
    if (!p.ids.length || !this.net) return null;
    const r = Math.random() * p.cum[p.cum.length - 1];
    let lo = 0, hi = p.cum.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (p.cum[m] < r) lo = m + 1; else hi = m; }
    return this.net.halves[p.ids[lo]];
  }

  private hidden(x: number, y: number, z: number, px: number, pz: number) {
    const d = Math.hypot(x - px, z - pz);
    return this.fill > 0 || d > HIDDEN_SPAWN || !this.frustum.containsPoint(this.v.set(x, y + 1, z));
  }

  /** Temps simulé (s). */
  time = 0;

  update(dt: number, tiles: Iterable<{ key: string; lod: string; data: BuiltTile }>, player: Agents['player'], camera: THREE.Camera) {
    this.time += dt;
    this.checkTimer -= dt;
    if (this.checkTimer <= 0 || !this.net) { this.checkTimer = 0.5; this.syncNetwork(tiles); }
    const net = this.net;
    if (!net || !player) return;
    this.agents.player = player;
    this.m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.m);
    this.fill = Math.max(0, this.fill - dt);
    const px = player.x, pz = player.z;
    const want = this.enabled ? COUNTS[this.quality] : { cars: 0, peds: 0, dogs: 0, cats: 0 };

    // Apparitions (quelques essais par image).
    const burst = this.fill > 0 ? 40 : 1;
    for (let tries = 0; tries < 6 * burst && this.cars.cars.length < want.cars; tries++) {
      const h = this.sample(this.carPick);
      if (!h) break;
      const t = Math.random() * h.len;
      const x = net.xs[h.a] + h.ux * t, z = net.zs[h.a] + h.uz * t;
      const d = Math.hypot(x - px, z - pz);
      if (d < CAR_RING[0] || d > CAR_RING[1]) continue;
      if (!this.hidden(x, h.ya, z, px, pz)) continue;
      if (this.cars.cars.some((c) => (c.x - x) ** 2 + (c.z - z) ** 2 < 14 * 14)) continue;
      this.cars.spawn(net, h, t);
    }
    if (this.peds.ready) {
      for (let tries = 0; tries < 8 * burst && this.peds.peds.length < want.peds; tries++) {
        const h = this.sample(this.pedPick);
        if (!h) break;
        const t = Math.random() * h.len;
        const x = net.xs[h.a] + h.ux * t, z = net.zs[h.a] + h.uz * t;
        const d = Math.hypot(x - px, z - pz);
        if (d < PED_RING[0] || d > PED_RING[1]) continue;
        if (!this.hidden(x, h.ya, z, px, pz)) continue;
        this.peds.spawn(net, h, t, Math.random() < 0.5 ? 1 : -1);
      }
    }

    // Animaux : un chien rejoint un passant hors champ ; un chat près des façades.
    if (this.pets.ready('dog') && this.pets.dogs < want.dogs) {
      for (let tries = 0; tries < 4; tries++) {
        const p = this.peds.peds[Math.floor(Math.random() * this.peds.peds.length)];
        if (!p || p.dead || p.pet || p.h < 0 || p.wps.length) continue;
        const d = Math.hypot(p.x - px, p.z - pz);
        if (d < PED_RING[0] || d > PED_RING[1] - 10 || !this.hidden(p.x, p.y, p.z, px, pz)) continue;
        this.pets.spawnDog(p);
        break;
      }
    }
    if (this.pets.ready('cat') && this.pets.cats < want.cats) {
      for (let tries = 0; tries < 4; tries++) {
        const h = this.sample(this.pedPick);
        if (!h) break;
        const t = Math.random() * h.len;
        const x = net.xs[h.a] + h.ux * t, z = net.zs[h.a] + h.uz * t;
        const d = Math.hypot(x - px, z - pz);
        if (d < CAT_RING[0] || d > CAT_RING[1] || !this.hidden(x, h.ya, z, px, pz)) continue;
        this.pets.spawnCat(net, h.id, t, Math.random() < 0.5 ? 1 : -1);
        break;
      }
    }

    this.cars.update(dt, net, this.agents);
    this.peds.update(dt, net, this.cars.cars, this.agents, camera.position.x, camera.position.z);

    // Disparitions : trop loin, ou en surnombre (réglage de densité), hors champ de préférence.
    let carExcess = this.cars.cars.length - want.cars;
    for (const c of this.cars.cars) {
      const d = Math.hypot(c.x - px, c.z - pz);
      const unseen = !this.frustum.containsPoint(this.v.set(c.x, c.y + 1, c.z)) || d > 160;
      if (d > CAR_DROP || (unseen && (carExcess > 0 || (c.ended && c.wait > 2) || c.wait > 40))) {
        if (!c.dead) { this.cars.remove(c); carExcess--; }
      }
    }
    this.cars.sweep();
    let pedExcess = this.peds.peds.length - want.peds;
    this.peds.sweep((p) => {
      const d = Math.hypot(p.x - px, p.z - pz);
      if (d > PED_DROP) return true;
      if (pedExcess > 0 && !this.frustum.containsPoint(this.v.set(p.x, p.y + 1, p.z))) { pedExcess--; return true; }
      return false;
    });
    this.pets.update(dt, net, this.agents, camera.position.x, camera.position.z);
    let dogExcess = this.pets.dogs - want.dogs, catExcess = this.pets.cats - want.cats;
    this.pets.sweep((a) => {
      if (a.dog) return dogExcess-- > 0 && !this.frustum.containsPoint(this.v.set(a.x, 1, a.z));
      const d = Math.hypot(a.x - px, a.z - pz);
      return d > CAT_DROP || (catExcess-- > 0 && !this.frustum.containsPoint(this.v.set(a.x, 1, a.z)));
    });
    this.cars.render(camera.position.x, camera.position.z);
  }

  /** Premières secondes : remplissage immédiat, y compris dans le champ (la ville n'est pas vide au départ). */
  populate() { this.fill = 1.5; }

  stats() { return { cars: this.cars.cars.length, peds: this.peds.peds.length, dogs: this.pets.dogs, cats: this.pets.cats }; }
}
