import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * Mobilier urbain du kit « Sidewalk and street furniture kit » (Innerscene, CC0).
 * Le fichier regroupe les objets par matériau le long d'une bande de trottoir : chaque gabarit est découpé
 * dans une emprise (x, z) du kit, ramené à l'origine (base au sol, face avant = +z, côté chaussée).
 */
interface PrefabDef { type: number; x: [number, number]; z: [number, number]; ox: number; oz: number }
const DEFS: PrefabDef[] = [
  { type: 3, x: [-14.9, -12.7], z: [-4.0, -2.8], ox: -13.8, oz: -3.5 }, // banc (lattes bois, piétement acier)
  { type: 5, x: [-11.6, -10.8], z: [-4.3, -3.3], ox: -11.2, oz: -3.8 }, // corbeille
  { type: 6, x: [-6.7, -4.1], z: [-3.2, -2.0], ox: -5.4, oz: -2.6 }, // arceaux vélo (3)
  { type: 7, x: [11.8, 12.6], z: [-1.1, -0.3], ox: 12.2, oz: -0.7 }, // borne incendie
  { type: 8, x: [-2.2, 3.0], z: [-4.0, -1.7], ox: 0.4, oz: -2.85 }, // abri voyageurs
];
const GROUND = /Asphalt|Paving|Kerbs|Gutter|Tree|Car glass|Cast iron/;

export interface KitPart { geometry: THREE.BufferGeometry; material: THREE.Material }
export type KitPrefabs = Map<number, KitPart[]>;

export async function loadKit(url = '/models/furniture/kit.glb', anisotropy = 4): Promise<KitPrefabs> {
  const gltf = await new GLTFLoader().loadAsync(url);
  gltf.scene.updateMatrixWorld(true);
  const out: KitPrefabs = new Map();
  for (const d of DEFS) out.set(d.type, []);
  gltf.scene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || GROUND.test(mesh.name)) return;
    const src = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
    src.applyMatrix4(mesh.matrixWorld);
    const pos = src.getAttribute('position'), nrm = src.getAttribute('normal'), uv = src.getAttribute('uv');
    const mat = mesh.material as THREE.MeshStandardMaterial;
    if (mat.map) mat.map.anisotropy = anisotropy;
    for (const d of DEFS) {
      const P: number[] = [], N: number[] = [], U: number[] = [];
      let minY = Infinity;
      for (let t = 0; t < pos.count; t += 3) {
        const cx = (pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2)) / 3, cz = (pos.getZ(t) + pos.getZ(t + 1) + pos.getZ(t + 2)) / 3;
        if (cx < d.x[0] || cx > d.x[1] || cz < d.z[0] || cz > d.z[1]) continue;
        for (let v = t; v < t + 3; v++) {
          P.push(pos.getX(v) - d.ox, pos.getY(v), pos.getZ(v) - d.oz);
          minY = Math.min(minY, pos.getY(v));
          if (nrm) N.push(nrm.getX(v), nrm.getY(v), nrm.getZ(v));
          if (uv) U.push(uv.getX(v), uv.getY(v));
        }
      }
      if (!P.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
      if (N.length) g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
      else g.computeVertexNormals();
      if (U.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
      out.get(d.type)!.push({ geometry: g, material: mat });
      (g.userData as { minY: number }).minY = minY;
    }
  });
  // Base de chaque gabarit au niveau du sol.
  for (const parts of out.values()) {
    const base = Math.min(...parts.map((p) => (p.geometry.userData as { minY: number }).minY));
    for (const p of parts) { p.geometry.translate(0, -base, 0); p.geometry.computeBoundingSphere(); }
  }
  return out;
}
