import * as THREE from 'three/webgpu';
import { abs, float, floor, fract, sin, instanceIndex, max, mix, step, varying, vec3, vec4, vertexColor } from 'three/tsl';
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

/** Surface lissée par sections (anneaux fermés de même taille). */
function loft(rings: number[][][]): THREE.BufferGeometry {
  const pos: number[] = [], idx: number[] = [];
  const m = rings[0].length;
  for (const r of rings) for (const q of r) pos.push(q[0], q[1], q[2]);
  for (let i = 0; i < rings.length - 1; i++) for (let j = 0; j < m; j++) {
    const a = i * m + j, b = i * m + ((j + 1) % m), c = (i + 1) * m + j, d = (i + 1) * m + ((j + 1) % m);
    idx.push(a, c, b, b, c, d);
  }
  // Bouchons avant/arrière (éventail).
  for (const [i, flip] of [[0, true], [rings.length - 1, false]] as [number, boolean][]) {
    const base = pos.length / 3;
    let cx = 0, cy = 0, cz = 0;
    for (const q of rings[i]) { cx += q[0] / m; cy += q[1] / m; cz += q[2] / m; }
    pos.push(cx, cy, cz);
    for (let j = 0; j < m; j++) {
      const a = i * m + j, b = i * m + ((j + 1) % m);
      if (flip) idx.push(base, a, b); else idx.push(base, b, a);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/**
 * Voiture en stationnement (≈ 700 triangles) : carrosserie teintée par instance (blanc ici), vitrage sombre,
 * roues, feux. Repère : avant vers +z, sol à y = 0.
 */
function parkedCar(): THREE.BufferGeometry {
  const PAINT = [1, 1, 1], GLASS = [0.05, 0.06, 0.07], TYRE = [0.035, 0.035, 0.035];
  const N = 22, M = 12, WZ = [1.32, -1.3];
  const rings: number[][][] = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N, z = -2.1 + t * 4.2;
    const endR = Math.sin(Math.min(1, Math.min(t, 1 - t) * 8) * Math.PI / 2); // arrondi aux extrémités
    const hw = 0.86 * (0.84 + 0.16 * endR) * (1 - 0.04 * Math.pow(2 * t - 1, 2));
    // Capot plongeant à l'avant, malle à l'arrière.
    const top = z > 0.8 ? 0.94 - 0.2 * Math.pow((z - 0.8) / 1.3, 1.6) : z < -1.45 ? 0.98 - 0.12 * Math.pow((-1.45 - z) / 0.65, 2) : 0.96 + 0.02 * (z < 0 ? 1 : 0);
    // Passages de roues : le bas de caisse remonte au-dessus de chaque roue.
    let bot = 0.26 + 0.08 * (1 - endR);
    for (const zw of WZ) { const d = Math.abs(z - zw); if (d < 0.45) bot = Math.max(bot, 0.3 + Math.sqrt(0.45 * 0.45 - d * d) * 0.85); }
    const ring: number[][] = [];
    for (let j = 0; j < M; j++) {
      const a = (j / M) * Math.PI * 2;
      const c = Math.cos(a), s = Math.sin(a);
      const ex = Math.sign(c) * Math.pow(Math.abs(c), 0.4), ey = Math.sign(s) * Math.pow(Math.abs(s), 0.4);
      ring.push([ex * hw, (top + bot) / 2 + ey * (top - bot) / 2, z]);
    }
    rings.push(ring);
  }
  // Habitacle : vitrage (lunette, vitres, pare-brise) en trapèze, pavillon peint par-dessus.
  const roofY = (z: number) => z < -1.0 ? 0.94 + 0.52 * Math.min(1, (z + 1.42) / 0.42) : z > 0.15 ? 1.46 - 0.52 * Math.min(1, (z - 0.15) / 0.75) : 1.46;
  const cab: number[][][] = [];
  const C = 12;
  for (let i = 0; i <= C; i++) {
    const z = -1.42 + (i / C) * 2.32;
    const y = Math.max(0.95, roofY(z));
    const k = (y - 0.94) / 0.52;
    // Base de l'habitacle enfouie dans la caisse (plus étroite, plus basse) : aucune surface coplanaire avec la
    // carrosserie, donc pas de scintillement peinture/vitrage.
    cab.push([[0.72, 0.86, z], [0.79 - 0.14 * k, y, z], [-(0.79 - 0.14 * k), y, z], [-0.72, 0.86, z]]);
  }
  const parts: Part[] = [
    [loft(rings), PAINT, 0],
    [loft(cab), GLASS, 0],
    [at(new THREE.BoxGeometry(1.2, 0.04, 1.04), 0, 1.47, -0.43), PAINT, 0], // pavillon
  ];
  for (const [x, z] of [[0.76, WZ[0]], [-0.76, WZ[0]], [0.76, WZ[1]], [-0.76, WZ[1]]]) {
    parts.push([at(new THREE.CylinderGeometry(0.32, 0.32, 0.2, 14).rotateZ(Math.PI / 2), x, 0.32, z), TYRE, 0]);
    parts.push([at(new THREE.CylinderGeometry(0.2, 0.2, 0.21, 8).rotateZ(Math.PI / 2), x, 0.32, z), [0.5, 0.51, 0.53], 0]);
  }
  for (const x of [0.52, -0.52]) {
    parts.push([at(new THREE.BoxGeometry(0.36, 0.09, 0.08), x, 0.74, 1.99), [0.86, 0.86, 0.82], 0]); // phares
    parts.push([at(new THREE.BoxGeometry(0.36, 0.1, 0.08), x, 0.84, -2.02), [0.55, 0.03, 0.03], 0]); // feux
  }
  parts.push([at(new THREE.BoxGeometry(0.5, 0.11, 0.03), 0, 0.5, 2.08), [0.84, 0.84, 0.82], 0]); // plaques
  parts.push([at(new THREE.BoxGeometry(0.5, 0.11, 0.03), 0, 0.58, -2.1), [0.84, 0.84, 0.82], 0]);
  return assemble(parts);
}

export function createPropGeometries(): THREE.BufferGeometry[] {
  return [lamp(), bollard(), signal(), bench(), parkedCar()];
}

/** Teintes courantes du parc automobile (blanc, gris, noir, argent, bleu, rouge…), en linéaire. */
export const CAR_COLORS = [0xf2f2f0, 0xe8e8e6, 0x9a9da2, 0x5c6066, 0x1c1d20, 0xb8bcc2, 0x2c3e66, 0x7a1418, 0x2f4a3a, 0x8a7a60, 0xc9c2b0, 0x123050];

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

/**
 * Voitures garées : matériau par partie, décodé depuis la couleur de sommet (blanc = carrosserie, teinte tirée par
 * instance ; vitrage sombre très lisse ; pneus mats ; jantes métalliques). La teinte vient de l'indice d'instance,
 * ce qui laisse les autres parties intactes (une couleur d'instance les teinterait toutes).
 */
export function createParkedCarMaterial(): THREE.Material {
  const m = new THREE.MeshPhysicalNodeMaterial();
  const vc = vertexColor();
  const isPaint = step(0.95, vc.r).mul(step(0.95, vc.b));
  const isGlass = step(0.065, vc.b).mul(step(vc.b, 0.075)).mul(step(vc.r, 0.055));
  const isTyre = step(vc.r, 0.04);
  const isRim = step(abs(vc.g.sub(0.51)), 0.005);
  const pick = varying(floor(fract(sin(float(instanceIndex).mul(12.9898).add(4.1)).mul(43758.5453)).mul(CAR_COLORS.length)));
  const lin = (h: number) => { const c = new THREE.Color(h); return vec3(c.r, c.g, c.b); };
  let paintCol: any = lin(CAR_COLORS[0]);
  CAR_COLORS.forEach((h, i) => { if (i) paintCol = mix(paintCol, lin(h), step(i - 0.5, pick)); });
  m.colorNode = vec4(mix(mix(vc.rgb, vec3(0.012, 0.014, 0.016), isGlass), paintCol, isPaint), 1);
  m.roughnessNode = mix(mix(mix(mix(float(0.55), float(0.32), isPaint), float(0.03), isGlass), float(0.88), isTyre), float(0.28), isRim);
  m.metalnessNode = mix(mix(float(0), float(0.3), isPaint), float(0.9), isRim);
  m.clearcoatNode = isPaint.add(isGlass).min(1);
  m.clearcoatRoughnessNode = float(0.06);
  m.maskNode = nearMask();
  return m;
}
