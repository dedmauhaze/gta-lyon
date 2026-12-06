import * as THREE from 'three/webgpu';
import RAPIER from '@dimforge/rapier3d-compat';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { lonLatToLocal } from '../geo.ts';
import { LANDMARKS, type LandmarkDef } from './landmarks.ts';

/**
 * Vrais monuments et statues de Lyon : scans 3D (Sketchfab, licences Creative Commons, crédits dans
 * public/models/monuments/CREDITS.txt) posés à leur position OSM. Chargés à l'approche, déchargés au loin.
 */
interface MonumentDef { file: string; title: string; lat: number | null; lon: number | null; heading: number; height: number }
interface Placed {
  title: string; heading: number; x: number; z: number;
  /** Scan seul (fichier GLB) ou monument assemblé (landmarks.ts). */
  file?: string; landmark?: LandmarkDef;
  state: 'idle' | 'loading' | 'shown';
  object?: THREE.Object3D; collider?: RAPIER.Collider;
}

const LOAD_DIST = 450, UNLOAD_DIST = 650;
const BASE = '/models/monuments';

export class Monuments {
  readonly group = new THREE.Group();
  private items: Placed[] = [];
  private loader = new GLTFLoader();

  constructor(private world: RAPIER.World, private R: typeof RAPIER) {
    this.group.name = 'monuments';
  }

  async load() {
    const res = await fetch(`${BASE}/monuments.json`);
    if (!res.ok) return;
    const defs = (await res.json()) as MonumentDef[];
    const at = (lon: number, lat: number) => { const [x, z] = lonLatToLocal(lon, lat); return { x, z, state: 'idle' as const }; };
    this.items = [
      ...defs.filter((d) => d.lat !== null && d.lon !== null).map((d) => ({ title: d.title, heading: d.heading, file: d.file, ...at(d.lon!, d.lat!) })),
      ...LANDMARKS.map((l) => ({ title: l.title, heading: l.heading, landmark: l, ...at(l.lon, l.lat) })),
    ];
  }

  /** Points pour la carte (titre et position locale). */
  list() { return this.items.map((m) => ({ title: m.title, x: m.x, z: m.z })); }

  /** Pièces d'assemblage : chargées une fois, clonées à chaque usage. */
  private parts = new Map<string, Promise<THREE.Object3D>>();
  private part = (name: string) => {
    let p = this.parts.get(name);
    if (!p) { p = this.loader.loadAsync(`${BASE}/${name}.glb`).then((g) => g.scene); this.parts.set(name, p); }
    return p.then((o) => o.clone(true));
  };

  /** `groundReady(x, z)` : le collider du sol est chargé à cet endroit (sinon on attend pour poser le monument). */
  update(px: number, pz: number, groundReady: (x: number, z: number) => boolean) {
    for (const m of this.items) {
      const d = Math.hypot(m.x - px, m.z - pz);
      if (m.state === 'idle' && d < LOAD_DIST && groundReady(m.x, m.z)) this.show(m);
      else if (m.state === 'shown' && d > UNLOAD_DIST) this.hide(m);
    }
  }

  private groundAt(x: number, z: number): number | null {
    const hit = this.world.castRay(new this.R.Ray({ x, y: 600, z }, { x: 0, y: -1, z: 0 }), 1200, true, this.R.QueryFilterFlags.ONLY_FIXED);
    return hit ? 600 - hit.timeOfImpact : null;
  }

  private async show(m: Placed) {
    m.state = 'loading';
    try {
      const obj = m.landmark ? await m.landmark.build(this.part) : (await this.loader.loadAsync(`${BASE}/${m.file}`)).scene;
      const y = this.groundAt(m.x, m.z);
      if (y === null || m.state !== 'loading') { m.state = 'idle'; return; }
      obj.position.set(m.x, y - 0.05, m.z); // base légèrement enterrée (scans au sol irrégulier)
      obj.rotation.y = THREE.MathUtils.degToRad(-m.heading);
      obj.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = mesh.receiveShadow = true;
        const mat = mesh.material as THREE.MeshStandardMaterial;
        if (mat.isMeshStandardMaterial && !m.landmark) { mat.side = THREE.DoubleSide; mat.envMapIntensity = 0.6; }
      });
      obj.updateMatrixWorld(true);
      m.collider = this.collider(obj);
      this.group.add(obj);
      m.object = obj;
      m.state = 'shown';
    } catch (err) {
      console.warn('[monuments]', m.title, err);
      m.state = 'idle';
      this.items = this.items.filter((i) => i !== m);
    }
  }

  /** Enveloppe convexe d'un sous-échantillon des sommets (bassins, socles : la voiture bute dessus). */
  private collider(obj: THREE.Object3D): RAPIER.Collider | undefined {
    const pts: number[] = [];
    const v = new THREE.Vector3();
    obj.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const pos = mesh.geometry.getAttribute('position');
      const step = Math.max(1, Math.floor(pos.count / 1500));
      for (let i = 0; i < pos.count; i += step) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
        pts.push(v.x, v.y, v.z);
      }
    });
    const desc = pts.length >= 12 ? this.R.ColliderDesc.convexHull(new Float32Array(pts)) : null;
    return desc ? this.world.createCollider(desc.setFriction(0.8)) : undefined;
  }

  private hide(m: Placed) {
    if (m.collider) this.world.removeCollider(m.collider, false);
    if (m.object) {
      this.group.remove(m.object);
      m.object.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        if (m.landmark) return; // géométries et textures partagées (pièces en cache, pierre commune) : gardées
        mesh.geometry.dispose();
        const mat = mesh.material as THREE.MeshStandardMaterial;
        mat.map?.dispose(); mat.normalMap?.dispose(); mat.roughnessMap?.dispose(); mat.metalnessMap?.dispose();
        mat.dispose();
      });
    }
    m.object = m.collider = undefined;
    m.state = 'idle';
  }
}
