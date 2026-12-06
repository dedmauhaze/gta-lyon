import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * Monuments sculptés posés sur leur socle (construit avec la tuile). Scans photogrammétriques sous licence
 * libre, crédits dans public/models/park/CREDITS.txt.
 * id 0 : « Centauresse et Faune » (Augustin Courtet, 1849), scan de B. Champier, CC BY 4.0.
 */
const MODELS: { url: string; height: number; turn: number }[] = [
  // Hauteur du scan (haut du piédestal + groupe sculpté ≈ 2,4 m) ; `turn` aligne sa face principale sur le cap.
  { url: '/models/park/centauresse.glb', height: 3.6, turn: -2.2 },
];

export class Landmarks {
  private models: (THREE.Object3D | null)[] = [];

  async load() {
    const loader = new GLTFLoader();
    this.models = await Promise.all(MODELS.map(async (m) => {
      const g = await loader.loadAsync(m.url).catch(() => null);
      if (!g) return null;
      const root = g.scene;
      root.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(root);
      const c = box.getCenter(new THREE.Vector3());
      // Base : 1er centile des sommets (un scan traîne souvent quelques fragments isolés sous le socle).
      const ys: number[] = [], v = new THREE.Vector3();
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        const pos = mesh.geometry.getAttribute('position');
        for (let k = 0; k < pos.count; k += 7) ys.push(v.fromBufferAttribute(pos, k).applyMatrix4(mesh.matrixWorld).y);
      });
      ys.sort((a, b) => a - b);
      const base = ys.length ? ys[Math.floor(ys.length * 0.01)] : box.min.y;
      const s = m.height / (box.max.y - base);
      // Centré, base à y = 0, mis à l'échelle ; le tout dans un pivot orientable.
      const inner = new THREE.Group();
      inner.add(root);
      root.position.set(-c.x, -base, -c.z);
      inner.scale.setScalar(s);
      inner.rotation.y = m.turn;
      const pivot = new THREE.Group();
      pivot.add(inner);
      root.traverse((o) => { const mesh = o as THREE.Mesh; if (mesh.isMesh) { mesh.castShadow = true; mesh.receiveShadow = true; mesh.userData.shared = true; } });
      return pivot;
    }));
  }

  /** À chaque image : pose les monuments des tuiles qui en contiennent (une seule fois par tuile). */
  update(groups: Iterable<THREE.Object3D>) {
    if (!this.models.length) return;
    for (const g of groups) {
      const l = g.userData.landmarks as Float32Array | undefined;
      if (!l?.length || g.userData.landmarksPlaced) continue;
      g.userData.landmarksPlaced = true;
      for (let k = 0; k < l.length; k += 5) {
        const src = this.models[l[k]];
        if (!src) continue;
        const o = src.clone();
        o.position.set(l[k + 1], l[k + 2], l[k + 3]);
        o.rotation.y = l[k + 4];
        o.name = 'landmark';
        g.add(o);
      }
    }
  }
}
