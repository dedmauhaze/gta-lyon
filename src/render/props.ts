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
 * Voitures en stationnement (≈ 1 500 triangles) : trois gabarits (citadine à hayon, berline à malle, SUV), carrosserie
 * blanche teintée par instance, vitrage sombre, boucliers en plastique noir, rétroviseurs, roues, feux.
 * Repère : avant vers +z, sol à y = 0.
 */
const CAR_SHAPES = [
  { L: 3.95, hw: 0.84, belt: 0.95, roof: 1.48, bot: 0.27, wr: 0.31, cabBack: -1.78, roofBack: -1.5, roofFront: 0.2, cabFront: 0.95, trunk: false },
  { L: 4.65, hw: 0.9, belt: 0.97, roof: 1.44, bot: 0.25, wr: 0.32, cabBack: -1.55, roofBack: -0.95, roofFront: 0.35, cabFront: 1.2, trunk: true },
  { L: 4.5, hw: 0.94, belt: 1.1, roof: 1.74, bot: 0.36, wr: 0.37, cabBack: -2.08, roofBack: -1.92, roofFront: 0.45, cabFront: 1.3, trunk: false },
];
export const CAR_VARIANTS = CAR_SHAPES.length;

function parkedCar(v: number): THREE.BufferGeometry {
  const S = CAR_SHAPES[v];
  const PAINT = [1, 1, 1], GLASS = [0.05, 0.06, 0.07], TYRE = [0.035, 0.035, 0.035], PLASTIC = [0.08, 0.08, 0.085];
  const half = S.L / 2;
  const N = 34, M = 20, WZ = [half - 0.88, -half + 0.82];
  const hoodZ = S.cabFront - 0.05;
  const top = (z: number) => {
    if (z > hoodZ) return S.belt - 0.2 * Math.pow((z - hoodZ) / (half - hoodZ), 1.5);
    if (S.trunk && z < S.cabBack) return S.belt + 0.03 - 0.08 * Math.pow((S.cabBack - z) / (S.cabBack + half), 2);
    return S.belt + 0.01;
  };
  const rings: number[][][] = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N, z = -half + t * S.L;
    const endR = Math.sin(Math.min(1, Math.min(t, 1 - t) * 9) * Math.PI / 2); // arrondi aux extrémités
    const hw = S.hw * (0.82 + 0.18 * endR) * (1 - 0.035 * Math.pow(2 * t - 1, 2));
    const tp = top(z) - 0.06 * (1 - endR);
    let bot = S.bot + 0.1 * (1 - endR);
    for (const zw of WZ) { const d = Math.abs(z - zw); const R = S.wr + 0.1; if (d < R) bot = Math.max(bot, S.wr + 0.02 + Math.sqrt(R * R - d * d) * 0.82); }
    const ring: number[][] = [];
    for (let j = 0; j < M; j++) {
      const a = (j / M) * Math.PI * 2;
      const c = Math.cos(a), sn = Math.sin(a);
      // Section en « super-ellipse » : flancs presque droits, arêtes adoucies ; épaule plus marquée en haut.
      const ex = Math.sign(c) * Math.pow(Math.abs(c), 0.32), ey = Math.sign(sn) * Math.pow(Math.abs(sn), 0.45);
      const shoulder = sn > 0 ? 1 - 0.07 * Math.pow(sn, 6) : 1;
      ring.push([ex * hw * shoulder, (tp + bot) / 2 + ey * (tp - bot) / 2, z]);
    }
    rings.push(ring);
  }
  // Habitacle : vitrage en trapèze (base enfouie dans la caisse), pavillon peint par-dessus.
  const roofY = (z: number) => {
    if (z < S.roofBack) return S.belt + (S.roof - S.belt) * Math.max(0, (z - S.cabBack) / (S.roofBack - S.cabBack));
    if (z > S.roofFront) return S.roof - (S.roof - S.belt) * Math.min(1, (z - S.roofFront) / (S.cabFront - S.roofFront));
    return S.roof;
  };
  const cab: number[][][] = [];
  const C = 16, cw = S.hw - 0.06;
  for (let i = 0; i <= C; i++) {
    const z = S.cabBack + (i / C) * (S.cabFront - S.cabBack);
    const y = Math.max(S.belt + 0.01, roofY(z));
    const k = (y - S.belt) / (S.roof - S.belt);
    cab.push([[cw - 0.08, S.belt - 0.08, z], [cw - 0.15 * k, y, z], [-(cw - 0.15 * k), y, z], [-(cw - 0.08), S.belt - 0.08, z]]);
  }
  const rl = S.roofFront - S.roofBack, rw = 2 * (cw - 0.15) - 0.06;
  const parts: Part[] = [
    [loft(rings), PAINT, 0],
    [loft(cab), GLASS, 0],
    [at(new THREE.BoxGeometry(rw, 0.04, rl - 0.06), 0, S.roof + 0.01, (S.roofFront + S.roofBack) / 2), PAINT, 0], // pavillon
  ];
  // Boucliers en plastique noir, calandre, rétroviseurs.
  for (const zs of [1, -1]) {
    parts.push([at(new THREE.BoxGeometry(S.hw * 1.72, 0.17, 0.12), 0, S.bot + 0.14, zs * (half - 0.05)), PLASTIC, 0]);
  }
  parts.push([at(new THREE.BoxGeometry(S.hw * 0.9, 0.14, 0.05), 0, S.belt - 0.3, half - 0.04), PLASTIC, 0]);
  for (const x of [1, -1]) {
    parts.push([at(new THREE.BoxGeometry(0.16, 0.1, 0.07), x * (cw + 0.04), S.belt + 0.08, S.cabFront - 0.18), PAINT, 0]);
  }
  for (const [x, z] of [[1, WZ[0]], [-1, WZ[0]], [1, WZ[1]], [-1, WZ[1]]]) {
    const wx = x * (S.hw - 0.1);
    parts.push([at(new THREE.CylinderGeometry(S.wr, S.wr, 0.21, 18).rotateZ(Math.PI / 2), wx, S.wr, z), TYRE, 0]);
    parts.push([at(new THREE.CylinderGeometry(S.wr * 0.62, S.wr * 0.62, 0.22, 10).rotateZ(Math.PI / 2), wx, S.wr, z), [0.5, 0.51, 0.53], 0]);
  }
  for (const x of [1, -1]) {
    parts.push([at(new THREE.BoxGeometry(0.34, 0.09, 0.08), x * (S.hw - 0.3), S.belt - 0.16, half - 0.06), [0.86, 0.86, 0.82], 0]); // phares
    parts.push([at(new THREE.BoxGeometry(0.34, 0.1, 0.08), x * (S.hw - 0.28), S.belt - 0.08, -half + 0.04), [0.55, 0.03, 0.03], 0]); // feux
  }
  parts.push([at(new THREE.BoxGeometry(0.5, 0.11, 0.03), 0, S.bot + 0.3, half + 0.02), [0.84, 0.84, 0.82], 0]); // plaques
  parts.push([at(new THREE.BoxGeometry(0.5, 0.11, 0.03), 0, S.belt - 0.38, -half - 0.01), [0.84, 0.84, 0.82], 0]);
  return assemble(parts);
}

export function createParkedCarGeometries(): THREE.BufferGeometry[] {
  return CAR_SHAPES.map((_, v) => parkedCar(v));
}

export function createPropGeometries(): THREE.BufferGeometry[] {
  return [lamp(), bollard(), signal(), bench(), parkedCar(0)];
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
