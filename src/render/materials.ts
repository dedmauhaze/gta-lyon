import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraViewMatrix, clamp, float, floor, fract, fwidth, hash, max, min, mix, mx_noise_float,
  normalize, normalWorld, positionWorld, positionLocal, normalLocal, cameraPosition, screenCoordinate, smoothstep, step, time, uniform, uv, vec2, vec3, vec4, vertexColor,
} from 'three/tsl';

/** Facteur nuit (0 = jour, 1 = nuit) partagé par les matériaux émissifs. */
export const nightFactor = uniform(0);
/**
 * Mode hybride (ville photoréaliste) : les bâtiments procéduraux, aux arêtes nettes, recouvrent le photomaillage
 * près de la caméra (ses façades y sont déformées) puis s'effacent en fondu tramé au-delà de HYBRID_RANGE.
 */
export const hybrid = uniform(0);
export const HYBRID_RANGE: [number, number] = [70, 120];
/** Humidité de la chaussée (0 sec → 1 trempé). */
export const wetness = uniform(0);

/** Rectangle anti-crénelé : 1 à l'intérieur de [a, b] sur la coordonnée x (fw = largeur de pixel). */
const band = (x: any, a: number | any, b: number | any, fw: any) =>
  smoothstep(float(a).sub(fw), float(a).add(fw), x).mul(float(1).sub(smoothstep(float(b).sub(fw), float(b).add(fw), x)));

const isStyle = (s: any, k: number) => step(abs(s.sub(k)), 0.1);

// ---------------------------------------------------------------------------
// Façades procédurales
// ---------------------------------------------------------------------------
export function createBuildingMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial();
  const info = attribute('info', 'vec4');
  const seed = info.x;
  const face = info.y;
  const style = info.z;
  const base = vertexColor();

  const s0 = isStyle(style, 0), s1 = isStyle(style, 1), s2 = isStyle(style, 2), s3 = isStyle(style, 3), s4 = isStyle(style, 4);
  const bay = s0.mul(3.3).add(s1.mul(3.6)).add(s2.mul(5.5)).add(s3.mul(1.9)).add(s4.mul(7.0));
  const floorH = s0.mul(3.25).add(s1.mul(2.9)).add(s2.mul(9.0)).add(s3.mul(3.6)).add(s4.mul(6.0));
  const winW = s0.mul(0.42).add(s1.mul(0.36)).add(s2.mul(0.22)).add(s3.mul(0.82)).add(s4.mul(0.5));
  const winBottom = s0.mul(0.25).add(s1.mul(0.3)).add(s2.mul(0.2)).add(s3.mul(0.12)).add(s4.mul(0.55));
  const winTop = s0.mul(0.86).add(s1.mul(0.8)).add(s2.mul(0.9)).add(s3.mul(0.92)).add(s4.mul(0.85));

  const cell = vec2(uv().x.div(bay), uv().y.div(floorH));
  const f = fract(cell);
  const id = floor(cell);
  const fw = max(fwidth(cell.x), fwidth(cell.y));
  const aa = clamp(fw, 0.002, 0.5);
  // Le motif s'estompe au loin pour éviter le scintillement.
  const detail = float(1).sub(smoothstep(0.12, 0.45, fw));

  const ground = step(id.y, 0.5); // rez-de-chaussée
  const hw = winW.mul(0.5);
  const winUpper = band(f.x, float(0.5).sub(hw), float(0.5).add(hw), aa).mul(band(f.y, winBottom, winTop, aa));
  const shop = band(f.x, 0.07, 0.93, aa).mul(band(f.y, 0.04, 0.78, aa)).mul(float(1).sub(s4)).mul(float(1).sub(s2));
  const windowMask = mix(winUpper, shop, ground).mul(detail);

  // Volets : fréquents sur les immeubles anciens et les maisons.
  const winSeed = hash(id.x.mul(17.0).add(id.y.mul(131.0)).add(seed.mul(9973.0)));
  const hasShutters = step(0.35, fract(seed.mul(7.31))).mul(s0.add(s1)).mul(float(1).sub(ground));
  const shutterL = band(f.x, float(0.5).sub(hw).sub(0.13), float(0.5).sub(hw), aa);
  const shutterR = band(f.x, float(0.5).add(hw), float(0.5).add(hw).add(0.13), aa);
  const shutterY = band(f.y, winBottom, winTop, aa);
  const closed = step(0.82, winSeed).mul(hasShutters);
  const shutterMask = shutterL.add(shutterR).mul(shutterY).mul(hasShutters).mul(float(1).sub(closed)).add(winUpper.mul(closed)).mul(detail);
  const shutterHue = fract(seed.mul(3.7));
  const shutterColor = mix(mix(vec3(0.22, 0.32, 0.26), vec3(0.55, 0.42, 0.30), step(0.5, shutterHue)), vec3(0.30, 0.38, 0.48), step(0.8, shutterHue));

  // Corniches et bandeaux entre étages.
  const ledge = band(f.y, 0.0, 0.05, aa).mul(s0.add(s2)).mul(detail).mul(0.25);
  // Salissures : bas des murs et bruit à grande échelle.
  const grime = mx_noise_float(positionWorld.mul(vec3(0.15, 0.6, 0.15))).mul(0.06)
    .add(float(1).sub(smoothstep(0.0, 4.0, uv().y)).mul(-0.08));
  const wall = base.rgb.mul(float(1).add(grime)).mul(float(1).sub(ledge));

  const glassTint = mix(vec3(0.10, 0.13, 0.16), vec3(0.16, 0.20, 0.22), winSeed);
  let color: any = mix(wall, glassTint, windowMask);
  color = mix(color, shutterColor, shutterMask);

  // Toits : bruit + lignes de tuiles / zinc sur les pans.
  const roofNoise = mx_noise_float(positionWorld.mul(0.35)).mul(0.08).add(1);
  const roofLines = step(0.5, face.sub(1)).mul(smoothstep(0.0, 0.12, fract(positionWorld.y.mul(3.0))).mul(0.12).add(0.88));
  const roofColor = base.rgb.mul(roofNoise).mul(mix(float(1), roofLines, step(1.5, face)));
  const isRoof = step(0.5, face);
  m.colorNode = vec4(mix(color, roofColor, isRoof), 1);

  m.roughnessNode = mix(mix(float(0.88), float(0.12), windowMask), float(0.75), isRoof);

  // Hybride : murs légèrement avancés pour masquer les façades ondulées du maillage, fondu tramé avec la distance.
  const isWall = float(1).sub(step(0.5, face));
  m.positionNode = positionLocal.add(normalLocal.mul(isWall.mul(hybrid).mul(0.6)));
  const camD = positionWorld.xz.distance(cameraPosition.xz);
  const dither = hash(floor(screenCoordinate.x).add(floor(screenCoordinate.y).mul(4099)));
  const reach = mix(float(HYBRID_RANGE[0]), float(HYBRID_RANGE[1]), dither);
  m.maskNode = hybrid.lessThan(0.5).or(camD.lessThan(reach));
  m.metalnessNode = float(0);

  // Nuit : fenêtres allumées aléatoirement, vitrines éclairées.
  const lit = step(0.55, hash(winSeed.mul(91.7))).mul(float(1).sub(closed));
  const warm = mix(vec3(1.0, 0.72, 0.42), vec3(0.85, 0.9, 1.0), step(0.85, winSeed));
  const shopGlow = ground.mul(1.6);
  m.emissiveNode = warm.mul(windowMask.mul(lit.add(shopGlow)).mul(nightFactor).mul(float(1).sub(isRoof)).mul(1.4));
  return m;
}

// ---------------------------------------------------------------------------
// Chaussées, trottoirs, pavés
// ---------------------------------------------------------------------------
export function createRoadMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial();
  m.polygonOffset = true;
  m.polygonOffsetFactor = -2;
  m.polygonOffsetUnits = -2;
  const info = attribute('info', 'vec4');
  const cls = info.x, roadW = info.y, oneway = info.z, kind = info.w;
  const along = uv().y;
  const isAsphalt = isStyle(kind, 0), isSidewalk = isStyle(kind, 1), isPaving = isStyle(kind, 2), isStone = isStyle(kind, 3);

  const ribbonW = roadW.add(isSidewalk.mul(4.8));
  const lateral = uv().x.sub(0.5).mul(ribbonW); // mètres depuis l'axe
  const aw = clamp(fwidth(lateral), 0.01, 1.0);
  const al = clamp(fwidth(along), 0.01, 4.0);

  // Asphalte : grain fin + plaques + traces d'usure au centre des voies.
  const p = positionWorld.xz;
  const n1 = mx_noise_float(vec3(p.mul(0.25), 0)).mul(0.5).add(0.5);
  const n2 = mx_noise_float(vec3(p.mul(3.0), 1)).mul(0.5).add(0.5);
  const asphalt = vec3(0.105, 0.105, 0.11).mul(n1.mul(0.35).add(0.8)).mul(n2.mul(0.15).add(0.92));

  // Marquages.
  const marked = step(cls, 5.5).mul(step(5.4, roadW));
  const centre = band(lateral, -0.07, 0.07, aw).mul(band(fract(along.div(9.0)), 0.0, 0.5, al.div(9.0))).mul(float(1).sub(oneway));
  const edgeD = abs(lateral).sub(roadW.mul(0.5).sub(0.45));
  const edges = band(edgeD, -0.06, 0.06, aw).mul(step(cls, 3.5));
  const paintWear = smoothstep(0.25, 0.6, mx_noise_float(vec3(p.mul(1.7), 2)).mul(0.5).add(0.5));
  const paint = centre.add(edges).mul(marked).mul(paintWear).mul(isAsphalt);

  // Trottoirs : dalles 0,6 m, bordure granit.
  const tile = fract(p.div(0.6));
  const tileLines = max(band(tile.x, 0.0, 0.04, 0.02), band(tile.y, 0.0, 0.04, 0.02));
  const curbD = abs(lateral).sub(roadW.mul(0.5));
  const curb = band(curbD, 0.0, 0.25, aw);
  const sidewalk = mix(vec3(0.46, 0.45, 0.43).mul(n1.mul(0.2).add(0.9)).mul(float(1).sub(tileLines.mul(0.18))), vec3(0.62, 0.61, 0.58), curb);

  // Rues piétonnes : grandes dalles claires.
  const slab = fract(p.div(vec2(1.2, 0.8)));
  const slabLines = max(band(slab.x, 0.0, 0.025, 0.02), band(slab.y, 0.0, 0.035, 0.02));
  const paving = vec3(0.66, 0.6, 0.52).mul(n1.mul(0.18).add(0.9)).mul(float(1).sub(slabLines.mul(0.2)));

  const stone = vertexColor().rgb.mul(n1.mul(0.2).add(0.9));

  let color: any = asphalt.mul(isAsphalt).add(sidewalk.mul(isSidewalk)).add(paving.mul(isPaving)).add(stone.mul(isStone));
  color = mix(color, vec3(0.82, 0.82, 0.78), paint);
  // Chaussée mouillée : plus sombre et plus brillante.
  const wet = wetness.mul(isAsphalt.add(isPaving).add(isSidewalk).min(1));
  m.colorNode = vec4(color.mul(float(1).sub(wet.mul(0.45))), 1);
  m.roughnessNode = mix(mix(float(0.92), float(0.55), paint), float(0.08), wet.mul(smoothstep(0.35, 0.7, n1)));
  m.metalnessNode = float(0);
  return m;
}

// ---------------------------------------------------------------------------
// Relief drapé de l'orthophoto
// ---------------------------------------------------------------------------
export function createTerrainMaterial(map: THREE.Texture | null): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial(map ? { map } : { color: 0x7a8a6a });
  m.roughness = 1;
  m.metalness = 0;
  if (map) {
    // Léger contraste + grain de détail au sol proche.
    const grain = mx_noise_float(vec3(positionWorld.xz.mul(1.5), 0)).mul(0.06).add(1);
    // Pentes raides (berges, talus) : maçonnerie plutôt qu'une orthophoto étirée.
    const steep = float(1).sub(smoothstep(0.55, 0.85, normalWorld.y));
    const stone = vec3(0.42, 0.40, 0.37).mul(mx_noise_float(positionWorld.mul(0.8)).mul(0.12).add(1));
    m.colorNode = vec4(mix(THREE.TSL.texture(map).rgb.pow(1.12).mul(1.05).mul(grain), stone, steep), 1);
  }
  return m;
}

// ---------------------------------------------------------------------------
// Eau (Rhône / Saône)
// ---------------------------------------------------------------------------
export function createWaterMaterial(): THREE.MeshPhysicalNodeMaterial {
  const m = new THREE.MeshPhysicalNodeMaterial();
  const p = positionWorld.xz;
  const t = time.mul(0.6);
  const e = 0.6;
  const h = (q: any) => mx_noise_float(vec3(q.mul(0.12), t.mul(0.4))).mul(1.0)
    .add(mx_noise_float(vec3(q.mul(0.5).add(vec2(t, t.mul(0.7))), 3)).mul(0.35))
    .add(mx_noise_float(vec3(q.mul(1.8).sub(vec2(t.mul(1.3), 0)), 7)).mul(0.12));
  const dx = h(p.add(vec2(e, 0))).sub(h(p.sub(vec2(e, 0))));
  const dz = h(p.add(vec2(0, e))).sub(h(p.sub(vec2(0, e))));
  const nWorld = normalize(vec3(dx.mul(-0.35), 1, dz.mul(-0.35)));
  m.normalNode = normalize(cameraViewMatrix.mul(vec4(nWorld, 0)).xyz);
  m.colorNode = vec4(mix(vec3(0.05, 0.11, 0.12), vec3(0.08, 0.16, 0.15), mx_noise_float(vec3(p.mul(0.01), 0)).mul(0.5).add(0.5)), 1);
  m.roughness = 0.04;
  m.metalness = 0;
  m.specularIntensity = 1;
  m.ior = 1.333;
  return m;
}

export function createRailMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ color: 0x9a9ca0, roughness: 0.35, metalness: 0.9 });
  m.polygonOffset = true;
  m.polygonOffsetFactor = -4;
  m.polygonOffsetUnits = -4;
  return m;
}

// ---------------------------------------------------------------------------
// Arbres (géométrie unique instanciée)
// ---------------------------------------------------------------------------
export function createTreeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const trunk = new THREE.CylinderGeometry(0.16, 0.26, 3.2, 7, 1, true);
  trunk.translate(0, 1.6, 0);
  paint(trunk, [0.30, 0.24, 0.18]);
  parts.push(trunk);
  // Houppier : plusieurs icosaèdres déformés (silhouette de platane / tilleul).
  const blobs: [number, number, number, number][] = [[0, 5.6, 0, 2.6], [1.3, 4.9, 0.6, 1.9], [-1.2, 5.1, -0.5, 2.0], [0.3, 6.7, -0.9, 1.7], [-0.4, 4.6, 1.3, 1.6]];
  blobs.forEach(([x, y, z, r], k) => {
    const g = new THREE.IcosahedronGeometry(r, 1);
    const pos = g.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < pos.count; v++) {
      const px = pos.getX(v), py = pos.getY(v), pz = pos.getZ(v);
      const d = 1 + 0.22 * Math.sin(px * 3.1 + k) * Math.cos(pz * 2.7 + py * 1.3);
      pos.setXYZ(v, px * d, py * d * 0.85, pz * d);
    }
    g.translate(x, y, z);
    paint(g, k % 2 ? [0.20, 0.30, 0.13] : [0.24, 0.35, 0.15]);
    parts.push(g.index ? g.toNonIndexed() : g);
  });
  const merged = mergeSimple(parts.map((p) => (p.index ? p.toNonIndexed() : p)));
  merged.computeVertexNormals();
  return merged;
}

function paint(g: THREE.BufferGeometry, c: number[]) {
  const n = g.attributes.position.count;
  const col = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) col.set(c, k * 3);
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
}

function mergeSimple(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const total = list.reduce((s, g) => s + g.attributes.position.count, 0);
  const pos = new Float32Array(total * 3), col = new Float32Array(total * 3);
  let o = 0;
  for (const g of list) {
    pos.set(g.attributes.position.array as Float32Array, o * 3);
    col.set(g.attributes.color.array as Float32Array, o * 3);
    o += g.attributes.position.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return out;
}

export function createTreeMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.92 });
  // Variation de teinte par instance + bruit de feuillage.
  const leaf = mx_noise_float(positionWorld.mul(1.8)).mul(0.18).add(1);
  m.colorNode = vec4(vertexColor().rgb.mul(leaf), 1);
  return m;
}

export const clamp01 = (x: any) => min(max(x, 0), 1);
