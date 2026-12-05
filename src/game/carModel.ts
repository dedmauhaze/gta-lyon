import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { CarVisual } from './car.ts';

/**
 * Modèle de voiture détaillé : « Car Concept » d'Eric Chadwick (Darmstadt Graphics Group, CC BY 4.0), dérivé
 * d'un modèle du domaine public de Unity Fan. Logos retirés et textures recompressées (public/models/car.glb).
 *
 * Le modèle est mis à l'échelle et recalé sur le châssis physique : roues aux positions `wheels`, centre de roue
 * à `wheelY` sous l'origine du châssis au repos.
 */
export const MODEL_SCALE = 0.964;
const WHEEL_NODES = ['WheelFrontL', 'WheelFrontR', 'WheelRearL', 'WheelRearR'];

function plateTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = '#f4f4f0'; g.fillRect(0, 0, 512, 128);
  // Bandeaux bleus (format européen), numéro fictif.
  g.fillStyle = '#1f3c99'; g.fillRect(0, 0, 54, 128); g.fillRect(458, 0, 54, 128);
  g.fillStyle = '#ffffff'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center';
  g.fillText('F', 27, 108);
  g.fillStyle = '#f2c500'; g.beginPath(); g.arc(27, 40, 15, 0, Math.PI * 2); g.lineWidth = 3; g.strokeStyle = '#f2c500'; g.stroke();
  g.fillStyle = '#ffffff'; g.font = 'bold 30px sans-serif'; g.fillText('69', 485, 108);
  g.fillStyle = '#111'; g.font = 'bold 78px sans-serif'; g.fillText('LY-069-GL', 256, 92);
  g.strokeStyle = '#222'; g.lineWidth = 6; g.strokeRect(3, 3, 506, 122);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export async function loadCarModel(url: string, wheels: [number, number, number][], wheelY: number, paint?: number): Promise<CarVisual> {
  const gltf = await new GLTFLoader().loadAsync(url);
  const model = gltf.scene;
  const root = new THREE.Group();
  root.name = 'car';
  const holder = new THREE.Group();
  holder.scale.setScalar(MODEL_SCALE);
  root.add(holder);
  holder.add(model);
  model.updateMatrixWorld(true);

  let brakeMat: THREE.MeshStandardMaterial | null = null;
  let headMat: THREE.MeshStandardMaterial | null = null;
  const seen = new Set<THREE.Material>();
  const reflective: THREE.MeshStandardMaterial[] = [];
  model.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    // Intérieur : invisible dans les ombres portées (coût), le reste projette et reçoit.
    const interior = /^Interior|Engine|Axles|Brake/.test(m.name) || /^Interior/.test(m.parent?.name ?? '');
    m.castShadow = !interior;
    m.receiveShadow = true;
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    for (const mat of mats as THREE.MeshPhysicalMaterial[]) {
      if (seen.has(mat)) continue;
      seen.add(mat);
      // Atlas de logos retiré : plus d'émission parasite.
      if (mat.emissiveMap && mat.name !== 'Dashboard') { mat.emissiveMap = null; mat.emissive.set(0); }
      if (mat.name === 'License') { mat.map = plateTexture(); mat.color.set(0xffffff); mat.roughness = 0.5; }
      if (mat.name === 'Glass' || mat.transmission > 0) {
        // Transmission (passe de rendu supplémentaire) remplacée par un vitrage teinté réfléchissant.
        mat.transmission = 0;
        mat.transparent = true;
        mat.opacity = 0.42;
        mat.color.set(0x0c1014);
        mat.roughness = 0.03;
        mat.metalness = 0;
        mat.depthWrite = false;
      }
      if (/^Paint 1/.test(mat.name)) {
        if (paint !== undefined) mat.color.set(paint);
        mat.clearcoat = 1;
        mat.clearcoatRoughness = 0.04;
        mat.roughness = 0.38;
        mat.metalness = 0.45;
      }
      if (/^Paint|Glass|Mirror|Rim|Hardware|Panel/.test(mat.name) || mat.name === 'Glass') reflective.push(mat);
      if (mat.name === 'Brakelight') brakeMat = mat;
      if (mat.name === 'Headlight') headMat = mat;
      mat.needsUpdate = true;
    }
  });

  // Roues : pivots de braquage / rotation aux positions du châssis physique ; on efface la pose d'exposition
  // (roues braquées) en ne gardant que la position du moyeu.
  const pivots: THREE.Group[] = [], spinners: THREE.Group[] = [];
  const centers: THREE.Vector3[] = [];
  WHEEL_NODES.forEach((name) => {
    const n = model.getObjectByName(name);
    if (!n) throw new Error(`roue absente : ${name}`);
    const c = new THREE.Vector3();
    n.getWorldPosition(c);
    centers.push(c);
  });
  // Recalage : centre des essieux du modèle sur ceux du châssis.
  const zModel = (centers[0].z + centers[2].z) / 2 * MODEL_SCALE, zPhys = (wheels[0][2] + wheels[2][2]) / 2;
  const yModel = centers[0].y * MODEL_SCALE;
  holder.position.set(0, wheelY - yModel, zPhys - zModel);
  WHEEL_NODES.forEach((name, k) => {
    const n = model.getObjectByName(name)!;
    const pivot = new THREE.Group(), spin = new THREE.Group();
    pivot.add(spin);
    root.add(pivot);
    spin.scale.setScalar(MODEL_SCALE);
    n.removeFromParent();
    n.position.set(0, 0, 0);
    n.quaternion.identity();
    n.scale.set(1, 1, 1);
    n.matrixAutoUpdate = true;
    // Repère de roue : le modèle est en Z-haut sous une matrice de racine ; la roue est déjà orientée
    // dans le repère du véhicule une fois sa rotation remise à zéro (axe de rotation = x).
    spin.add(n);
    pivot.position.set(wheels[k][0], wheelY, wheels[k][2]);
    pivots.push(pivot);
    spinners.push(spin);
  });

  const headLight = new THREE.SpotLight(0xfff1dc, 0, 70, 0.55, 0.5, 1.4);
  headLight.position.set(0, 0.0, 2.1);
  headLight.target.position.set(0, -1.5, 14);
  root.add(headLight, headLight.target);

  if (!brakeMat || !headMat) throw new Error('matériaux de feux absents');
  /** Reflets à pleine intensité (l'environnement global est atténué pour l'éclairage ambiant de la ville). */
  const setEnv = (t: THREE.Texture, intensity: number) => {
    for (const m of reflective) { m.envMap = t; m.envMapIntensity = intensity; m.needsUpdate = true; }
  };
  return { root, wheels: pivots, spinners, brakeMat: brakeMat as never, headMat: headMat as never, headLight, setEnv };
}
