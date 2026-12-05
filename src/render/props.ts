import * as THREE from 'three/webgpu';
import { float, max, mix, step, vec4, vertexColor } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { nearMask, nightFactor } from './materials.ts';

/**
 * Mobilier urbain procédural (aucun asset externe) : lanterne de style lyonnais, potelet, feu tricolore, banc.
 * Chaque modèle a deux groupes : 0 structure (couleurs par sommet), 1 parties lumineuses.
 */
type Part = [THREE.BufferGeometry, number[], 0 | 1];

function paint(g: THREE.BufferGeometry, c: number[]) {
  const n = g.attributes.position.count, col = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) col.set(c, k * 3);
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.deleteAttribute('uv');
  return g.index ? g.toNonIndexed() : g;
}

function assemble(parts: Part[]): THREE.BufferGeometry {
  const body = mergeGeometries(parts.filter((p) => p[2] === 0).map(([g, c]) => paint(g, c)));
  const lit = parts.some((p) => p[2] === 1) ? mergeGeometries(parts.filter((p) => p[2] === 1).map(([g, c]) => paint(g, c))) : null;
  const all = mergeGeometries(lit ? [body, lit] : [body], true);
  all.computeBoundingSphere();
  return all;
}

const at = (g: THREE.BufferGeometry, x: number, y: number, z: number) => g.translate(x, y, z);
const IRON = [0.07, 0.09, 0.08], DARK = [0.05, 0.05, 0.055], GREY = [0.32, 0.33, 0.34];

function lamp(): THREE.BufferGeometry {
  const arm = new THREE.TorusGeometry(0.45, 0.035, 6, 12, Math.PI / 2);
  arm.rotateY(Math.PI / 2);
  return assemble([
    [at(new THREE.CylinderGeometry(0.16, 0.2, 0.9, 10), 0, 0.05, 0), IRON, 0], // socle (enterré de 40 cm)
    [at(new THREE.CylinderGeometry(0.07, 0.1, 4.3, 8), 0, 2.6, 0), IRON, 0],
    [at(new THREE.SphereGeometry(0.1, 8, 6), 0, 4.8, 0), IRON, 0],
    [at(arm, 0, 4.35, 0.45), IRON, 0],
    [at(new THREE.CylinderGeometry(0.03, 0.03, 0.2, 6), 0, 4.7, 0.9), IRON, 0],
    [at(new THREE.CylinderGeometry(0.24, 0.12, 0.42, 6), 0, 4.38, 0.9), [1.0, 0.86, 0.6], 1], // lanterne
    [at(new THREE.ConeGeometry(0.3, 0.22, 6), 0, 4.7, 0.9), IRON, 0],
  ]);
}

function bollard(): THREE.BufferGeometry {
  return assemble([
    [at(new THREE.CylinderGeometry(0.065, 0.075, 1.25, 10), 0, 0.22, 0), [0.24, 0.12, 0.09], 0],
    [at(new THREE.SphereGeometry(0.075, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2), 0, 0.85, 0), [0.24, 0.12, 0.09], 0],
    [at(new THREE.TorusGeometry(0.07, 0.012, 4, 12).rotateX(Math.PI / 2), 0, 0.7, 0), [0.75, 0.7, 0.6], 0],
  ]);
}

function signal(): THREE.BufferGeometry {
  const disc = (y: number, c: number[]) => [at(new THREE.CylinderGeometry(0.085, 0.085, 0.04, 12).rotateX(Math.PI / 2), 0, y, 0.15), c, 1] as Part;
  return assemble([
    [at(new THREE.CylinderGeometry(0.06, 0.07, 3.6, 8), 0, 1.4, 0), GREY, 0],
    [at(new THREE.BoxGeometry(0.3, 0.92, 0.24), 0, 2.85, 0.02), DARK, 0],
    [at(new THREE.BoxGeometry(0.22, 0.28, 0.16), 0, 1.5, 0.1), DARK, 0], // répétiteur piéton
    disc(3.12, [2.2, 0.12, 0.06]), // rouge allumé
    disc(2.85, [0.25, 0.17, 0.02]),
    disc(2.58, [0.02, 0.2, 0.08]),
    disc(1.5, [0.3, 0.05, 0.03]),
  ]);
}

function bench(): THREE.BufferGeometry {
  const wood = [0.42, 0.27, 0.15];
  const parts: Part[] = [];
  for (let k = 0; k < 3; k++) parts.push([at(new THREE.BoxGeometry(1.8, 0.04, 0.1), 0, 0.45, -0.12 + k * 0.12), wood, 0]);
  for (let k = 0; k < 2; k++) parts.push([at(new THREE.BoxGeometry(1.8, 0.1, 0.035).rotateX(-0.2), 0, 0.62 + k * 0.14, -0.22 - k * 0.03), wood, 0]);
  for (const x of [-0.75, 0.75]) {
    parts.push([at(new THREE.BoxGeometry(0.06, 0.85, 0.06), x, 0.05, 0.1), IRON, 0]);
    parts.push([at(new THREE.BoxGeometry(0.06, 1.1, 0.06).rotateX(-0.2), x, 0.25, -0.2), IRON, 0]);
  }
  return assemble(parts);
}

export function createPropGeometries(): THREE.BufferGeometry[] {
  return [lamp(), bollard(), signal(), bench()];
}

export function createPropMaterials(): THREE.Material[] {
  const body = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.35 });
  body.maskNode = nearMask();
  const glow = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.2, metalness: 0 });
  const c = vertexColor();
  // Feux tricolores : couleur > 1 = toujours allumé ; lanternes : allumées la nuit.
  const always = step(1.01, max(c.r, c.g));
  glow.colorNode = vec4(c.rgb.min(1), 1);
  // Feux éteints (couleurs sombres) : aucune lueur, même la nuit.
  glow.emissiveNode = c.rgb.mul(mix(nightFactor.mul(3.5).mul(step(0.5, c.r)), float(1.2), always));
  glow.maskNode = nearMask();
  return [body, glow];
}
