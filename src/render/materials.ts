import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraViewMatrix, clamp, float, floor, fract, fwidth, hash, max, min, mix, mx_noise_float,
  normalize, normalWorld, positionWorld, positionLocal, cameraPosition, screenCoordinate, smoothstep, step, time, uniform, uv, vec2, vec3, vec4, vertexColor,
  texture, cross, dot, pow, luminance, length, mrt, sin, cos, dFdx, dFdy,
} from 'three/tsl';
import { tex } from './textures.ts';

/** Facteur nuit (0 = jour, 1 = nuit) partagé par les matériaux émissifs. */
export const nightFactor = uniform(0);
/**
 * Mode hybride (ville photoréaliste) : les bâtiments procéduraux, aux arêtes nettes, recouvrent le photomaillage
 * près de la caméra (ses façades y sont déformées) puis s'effacent en fondu tramé au-delà de HYBRID_RANGE.
 */
export const hybrid = uniform(0);
export const HYBRID_RANGE: [number, number] = [105, 120];
/** Seuil tramé (par pixel) entre zone proche reconstruite et photomaillage lointain. */
function hybridReach() {
  // Bruit à gradient entrelacé (Jimenez) : trame régulière, bien moins granuleuse qu'un bruit blanc.
  const dither = fract(fract(floor(screenCoordinate.x).mul(0.06711056).add(floor(screenCoordinate.y).mul(0.00583715))).mul(52.9829189));
  return mix(float(HYBRID_RANGE[0]), float(HYBRID_RANGE[1]), dither);
}
const camDist = () => positionWorld.xz.distance(cameraPosition.xz);
/** Géométrie reconstruite : visible partout en mode procédural, seulement près de la caméra en mode hybride. */
export const nearMask = () => hybrid.lessThan(0.5).or(camDist().lessThan(hybridReach()));
/** Photomaillage : complément exact de nearMask (aucun trou, aucun recouvrement). */
export const farMask = () => camDist().greaterThanEqual(hybridReach());
/** Direction du soleil (monde, normalisée), mise à jour avec l'heure. */
export const sunDirU = uniform(new THREE.Vector3(0, 1, 0));
/** Humidité de la chaussée (0 sec → 1 trempé). */
export const wetness = uniform(0);

/** Rectangle anti-crénelé : 1 à l'intérieur de [a, b] sur la coordonnée x (fw = largeur de pixel). */
const band = (x: any, a: number | any, b: number | any, fw: any) =>
  smoothstep(float(a).sub(fw), float(a).add(fw), x).mul(float(1).sub(smoothstep(float(b).sub(fw), float(b).add(fw), x)));

const isStyle = (s: any, k: number) => step(abs(s.sub(k)), 0.1);

// ---------------------------------------------------------------------------
// Façades procédurales
// ---------------------------------------------------------------------------
/**
 * Échantillonne une case d'atlas (cases rangées ligne par ligne depuis le haut à gauche, comme les assemble
 * scripts/fetch-textures.sh) en répétant `uvT` dans la case. Les dérivées sont prises sur les coordonnées non
 * repliées : pas de couture de mipmap au bord des carreaux.
 */
function sampleAtlas(t: THREE.Texture, uvT: any, slot: any, cols: number, rows: number) {
  const PAD = 0.004;
  const row = floor(slot.add(0.5).div(cols));
  const cell = vec2(slot.sub(row.mul(cols)), float(rows - 1).sub(row));
  const sc = vec2((1 - 2 * PAD) / cols, (1 - 2 * PAD) / rows);
  const auv = cell.add(PAD).div(vec2(cols, rows)).add(fract(uvT).mul(sc));
  return texture(t, auv).grad(dFdx(uvT).mul(sc), dFdy(uvT).mul(sc));
}
/** Valeur par case : vals[i] quand slot == i. */
const bySlot = (slot: any, vals: number[]) => vals.reduce((acc: any, v, i) => acc.add(step(abs(slot.sub(i)), 0.1).mul(v)), float(0));
/** Tirage pondéré : seuils cumulés croissants → valeur (dernier seuil = 1). */
const pick = (r: any, opts: [number, number | any][]) => opts.reduce((acc: any, [t, v], i) => {
  const lo = i === 0 ? 0 : opts[i - 1][0];
  return acc.add(step(lo, r).mul(float(1).sub(step(t, r))).mul(v));
}, float(0));

export function createBuildingMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial();
  const info = attribute('info', 'vec4');
  const seed = info.x;
  const face = info.y;
  const style = info.z;
  const base = vertexColor();

  const s0 = isStyle(style, 0), s1 = isStyle(style, 1), s2 = isStyle(style, 2), s3 = isStyle(style, 3), s4 = isStyle(style, 4);
  const s5 = isStyle(style, 5); // serre : verrière
  const bay = s0.mul(3.3).add(s1.mul(3.6)).add(s2.mul(5.5)).add(s3.mul(1.9)).add(s4.mul(7.0)).add(s5.mul(7.0));
  const floorH = s0.mul(3.25).add(s1.mul(2.9)).add(s2.mul(9.0)).add(s3.mul(3.6)).add(s4.mul(6.0)).add(s5.mul(6.0));
  const winW = s0.mul(0.42).add(s1.mul(0.36)).add(s2.mul(0.22)).add(s3.mul(0.82)).add(s4.mul(0.5));
  const winBottom0 = s0.mul(0.25).add(s1.mul(0.3)).add(s2.mul(0.2)).add(s3.mul(0.12)).add(s4.mul(0.55));
  const winTop = s0.mul(0.86).add(s1.mul(0.8)).add(s2.mul(0.9)).add(s3.mul(0.92)).add(s4.mul(0.85));

  // Matériau de mur réel (atlas CC0 « wall », voir fetch-textures.sh), un par bâtiment selon son style :
  // 0-3 enduits, 4 pierre de taille, 5 pierre dorée, 6 brique, 7 béton. Une partie des tours de bureaux reçoit
  // une façade photographiée (atlas « facade ») à la place des fenêtres dessinées.
  const r1 = fract(seed.mul(5.13)), plasterSlot = floor(fract(seed.mul(17.31)).mul(3.999));
  const usePhoto = s3.mul(step(r1, 0.6));
  const wallSlot = s0.mul(pick(r1, [[0.55, plasterSlot], [0.84, 4], [0.95, 5], [1, 6]]))
    .add(s1.mul(pick(r1, [[0.65, plasterSlot], [0.85, 5], [1, 6]])))
    .add(s2.mul(pick(r1, [[0.6, 4], [1, 5]])))
    .add(s3.mul(pick(r1, [[0.85, 7], [1, plasterSlot]])))
    .add(s4.mul(pick(r1, [[0.4, 7], [0.75, 6], [1, plasterSlot]])));
  const facadeSlot = floor(fract(seed.mul(23.7)).mul(3.999));

  const cell = vec2(uv().x.div(bay), uv().y.div(floorH));
  const f = fract(cell);
  const id = floor(cell);
  const fw = max(fwidth(cell.x), fwidth(cell.y));
  const aa = clamp(fw, 0.002, 0.5);
  // Le motif s'estompe au loin pour éviter le scintillement.
  const detail = float(1).sub(smoothstep(0.12, 0.45, fw));

  const groundFloor = step(id.y, 0.5); // rez-de-chaussée
  // Commerces seulement sur une partie des immeubles (rues commerçantes) et des bureaux ; ailleurs, le rez-de-chaussée
  // est habité (fenêtres, volets). Dans un immeuble commerçant, une travée sur cinq est l'allée (porte d'immeuble).
  const bayRnd = hash(id.x.mul(5.7).add(seed.mul(313.0)));
  const hasShops = s0.mul(step(fract(seed.mul(41.3)), 0.45)).add(s3.mul(step(fract(seed.mul(41.3)), 0.3)));
  const ground = groundFloor.mul(hasShops).mul(step(0.2, bayRnd)); // travée de boutique
  // Porte d'immeuble en bois (allée) : dans les travées non commerçantes du rez-de-chaussée, une sur trois environ.
  const entrance = groundFloor.mul(float(1).sub(ground)).mul(s0.add(s1).min(1))
    .mul(step(bayRnd, mix(float(0.12), float(0.2), hasShops)).add(step(0.93, bayRnd).mul(float(1).sub(hasShops))).min(1));
  // Types de face : 0 mur, 1 toit plat, 2 pan de toit, 3 modénature (corniche, balcon), 4 garde-corps ajouré.
  const isWallF = float(1).sub(step(0.5, face));
  const isOrn = step(2.5, face).mul(float(1).sub(step(3.5, face)));
  const isRail = step(3.5, face);
  // Balcon filant en relief aux 2e et 5e étages (même condition que hasBalconies côté géométrie) :
  // les fenêtres de ces étages deviennent des portes-fenêtres.
  const balcony = s0.add(s1).min(1)
    .mul(step(abs(id.y.sub(2)), 0.1).add(step(abs(id.y.sub(5)), 0.1)).min(1))
    .mul(step(0.4, fract(seed.mul(3.3)))).mul(step(0.25, fract(seed.mul(13.7))));
  const winBottom = mix(winBottom0, float(0.03), balcony);
  const hw = winW.mul(0.5);
  const winUpper = band(f.x, float(0.5).sub(hw), float(0.5).add(hw), aa).mul(band(f.y, winBottom, winTop, aa)).mul(float(1).sub(entrance));
  // Devanture : porte vitrée d'un côté, allège peinte sous la vitrine ; une boutique sur cinq a son rideau baissé.
  const shopRnd = hash(id.x.mul(3.1).add(seed.mul(911.0)));
  const doorX0 = mix(float(0.69), float(0.07), step(0.5, fract(shopRnd.mul(7.7))));
  const doorX1 = doorX0.add(0.24);
  const door = band(f.x, doorX0, doorX1, aa);
  const riser = band(f.y, 0.0, 0.16, aa).mul(float(1).sub(door));
  const isShutDown = step(0.88, shopRnd);
  const shopArea = band(f.x, 0.07, 0.93, aa).mul(band(f.y, 0.0, 0.78, aa)).mul(float(1).sub(s4)).mul(float(1).sub(s2));
  const shop = shopArea.mul(float(1).sub(riser)).mul(float(1).sub(isShutDown));
  const windowMask = mix(winUpper.mul(float(1).sub(usePhoto)), shop, ground).mul(detail).mul(isWallF);

  // Fenêtres en retrait (parallaxe) : la vitre est 25 cm derrière la façade, l'embrasure apparaît selon l'angle de vue.
  const Vp = normalize(cameraPosition.sub(positionWorld));
  const Tp = normalize(cross(vec3(0, 1, 0), normalWorld).add(vec3(1e-4, 0, 0)));
  const vn = max(dot(Vp, normalWorld), 0.15);
  const DEPTH = 0.25;
  const fs = vec2(
    f.x.sub(dot(Vp, Tp).mul(DEPTH).div(vn).div(bay)),
    f.y.sub(Vp.y.mul(DEPTH).div(vn).div(floorH)),
  );
  const glassUpper = band(fs.x, float(0.5).sub(hw), float(0.5).add(hw), aa).mul(band(fs.y, winBottom, winTop, aa));
  const glassShop = band(fs.x, 0.07, 0.93, aa).mul(band(fs.y, 0.0, 0.78, aa)).mul(float(1).sub(s4)).mul(float(1).sub(s2));
  const glassMask = mix(glassUpper, glassShop, ground).mul(windowMask);
  const reveal = windowMask.sub(glassMask).clamp(0, 1);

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

  // Coordonnées en mètres le long du mur ; taille réelle d'un carreau de texture par matériau.
  const wuv = uv();
  const wallUV = wuv.div(bySlot(wallSlot, [2.6, 2.4, 2.8, 2.5, 4.2, 2.8, 1.3, 3.0]));
  // Façades photographiées : ~6 étages (3,3 m) par carreau, 8 pour la grille fine de Facade006.
  const facadeUV = wuv.div(mix(float(19.5), float(26.0), step(2.5, facadeSlot)));
  const sample = (k: 'color' | 'normal' | 'roughness') =>
    mix(sampleAtlas(tex('wall', k), wallUV, wallSlot, 4, 2), sampleAtlas(tex('facade', k), facadeUV, facadeSlot, 2, 2), usePhoto);
  const albedo = sample('color').rgb;
  // Enduits : teinte de la palette lyonnaise conservée, on n'emprunte à la photo que ses variations (normalisées).
  // Pierre, brique, béton et façades photographiées : couleur réelle du matériau, à peine teintée.
  const texVar = albedo.div(max(luminance(albedo), 0.05)).mul(luminance(albedo).div(0.55)).clamp(0, 2);
  const keepTex = mix(bySlot(wallSlot, [0, 0, 0, 0, 0.85, 0.9, 0.9, 0.75]), float(1), usePhoto);
  const wallTint = mix(base.rgb.mul(mix(float(1), texVar, float(0.6))), albedo.mul(base.rgb.div(max(luminance(base.rgb), 0.05)).mul(0.12).add(0.88)), keepTex);
  // Coulures sous les appuis de fenêtre (eau de pluie) : traînées verticales irrégulières qui s'estompent vers le bas.
  const streakN = mx_noise_float(vec3(uv().x.mul(6.0), uv().y.mul(0.4), seed.mul(10.0))).mul(0.5).add(0.5);
  const streak = band(f.x, float(0.5).sub(hw), float(0.5).add(hw), aa).mul(smoothstep(winBottom.sub(0.45), winBottom, f.y))
    .mul(step(f.y, winBottom)).mul(streakN).mul(float(1).sub(ground)).mul(float(1).sub(s3)).mul(detail).mul(0.16);
  const wall = wallTint.mul(float(1).add(grime).sub(streak)).mul(float(1).sub(ledge));

  // Fenêtres : encadrement clair, ombre portée du linteau, vitre qui reflète le ciel (Fresnel).
  const hwF = hw.add(0.05);
  const frame = band(f.x, float(0.5).sub(hwF), float(0.5).add(hwF), aa).mul(band(f.y, winBottom.sub(0.04), winTop.add(0.04), aa))
    .mul(float(1).sub(ground)).mul(float(1).sub(s3)).mul(detail).mul(isWallF);
  const winV = f.y.sub(winBottom).div(winTop.sub(winBottom));
  const lintelShadow = smoothstep(0.75, 1.0, winV).mul(0.55);
  const winVs = fs.y.sub(winBottom).div(winTop.sub(winBottom));
  const mullion = band(fs.x, -0.012, 0.012, aa).add(band(fs.x.sub(0.5), -0.012, 0.012, aa)).min(1)
    .add(band(winVs, 0.6, 0.63, aa)).min(1).mul(float(1).sub(ground)).mul(float(1).sub(s3));
  const V = normalize(cameraPosition.sub(positionWorld));
  const fres = pow(float(1).sub(abs(dot(normalWorld, V))), 3);
  const skyRefl = mix(vec3(0.45, 0.52, 0.60), vec3(0.78, 0.84, 0.92), V.y.mul(-1).add(0.5).clamp(0, 1));
  const interior = mix(vec3(0.05, 0.055, 0.06), vec3(0.12, 0.11, 0.10), winSeed);
  // Vitrines : intérieur éclairé et coloré (marchandises), moins de reflet que les fenêtres d'étage.
  // Intérieur de boutique en fausse profondeur : mur du fond 1,4 m derrière la vitre, étagères tous les 45 cm
  // chargées d'articles colorés (teinte par article), sol sombre. Plus sombre que la rue en plein jour.
  const shopSeed = hash(id.x.mul(7.0).add(seed.mul(4271.0)));
  const D2 = 1.4;
  const fb = vec2(f.x.sub(dot(Vp, Tp).mul(D2).div(vn).div(bay)), f.y.sub(Vp.y.mul(D2).div(vn).div(floorH)));
  const bx = fb.x.mul(bay), by = fb.y.mul(floorH);
  const shelfF = fract(by.div(0.45));
  const itemId = floor(vec2(bx.div(0.17), by.div(0.45)));
  const itemH = hash(itemId.x.mul(1.73).add(itemId.y.mul(31.1)).add(shopSeed.mul(77.0)));
  const itemCol = mix(mix(vec3(0.62, 0.22, 0.16), vec3(0.18, 0.32, 0.55), step(0.33, itemH)),
    mix(vec3(0.78, 0.72, 0.52), vec3(0.20, 0.45, 0.28), step(0.8, itemH)), step(0.6, itemH));
  const shelves = band(by, 0.45, 2.3, float(0.01));
  const item = step(0.1, shelfF).mul(step(shelfF, itemH.mul(0.4).add(0.35)))
    .mul(band(fract(bx.div(0.17)), 0.1, 0.9, float(0.02))).mul(step(0.15, itemH)).mul(shelves);
  const board = step(shelfF, 0.06).mul(shelves);
  const backWall = mix(vec3(0.58, 0.53, 0.45), vec3(0.42, 0.45, 0.48), shopSeed);
  const goods = mix(mix(backWall, itemCol, item), vec3(0.32, 0.24, 0.17), board);
  const shopFloor = step(by, 0.05);
  // Deux boutiques sur trois : pas de rayonnages visibles, salle sombre (café, agence, restaurant) éclairée par le haut.
  const shelfShop = step(fract(shopSeed.mul(3.7)), 0.35);
  const goodsMuted = mix(vec3(luminance(goods)), goods, 0.55);
  const room = mix(vec3(0.10, 0.085, 0.07), vec3(0.30, 0.24, 0.17), smoothstep(1.2, 2.6, by)).mul(hash(floor(bx.div(0.9)).add(shopSeed.mul(9.0))).mul(0.3).add(0.85));
  const shopInterior = mix(mix(room, goodsMuted, shelfShop), vec3(0.08, 0.07, 0.06), shopFloor).mul(0.5);
  const winInterior = mix(interior, shopInterior, ground);
  const reflAmt = mix(fres.mul(0.75).add(0.25), fres.mul(0.7).add(0.18), ground);
  const glassCol = mix(winInterior, skyRefl, reflAmt).mul(float(1).sub(lintelShadow.mul(float(1).sub(ground))));
  const frameCol = mix(vec3(0.86, 0.84, 0.80), vec3(0.32, 0.30, 0.28), step(0.7, fract(seed.mul(11.3))));

  let color: any = mix(wall, frameCol, frame.mul(0.9));
  // Embrasure : même matériau que le mur, dans l'ombre du retrait.
  color = mix(color, wall.mul(0.55), reveal);
  color = mix(color, glassCol, glassMask);
  color = mix(color, frameCol.mul(0.9), mullion.mul(glassMask));
  color = mix(color, shutterColor.mul(texVar.mul(0.3).add(0.7)), shutterMask);
  // Devanture : encadrement peint (vert anglais, bordeaux, noir, bleu nuit) et enseigne au-dessus de la vitrine.
  const shopHue = fract(seed.mul(5.9).add(id.x.mul(0.37)));
  const shopPaint = mix(mix(mix(vec3(0.07, 0.13, 0.10), vec3(0.20, 0.07, 0.07), step(0.2, shopHue)), vec3(0.22, 0.14, 0.08), step(0.35, shopHue)),
    mix(mix(vec3(0.04, 0.04, 0.045), vec3(0.20, 0.20, 0.20), step(0.62, shopHue)), vec3(0.07, 0.09, 0.15), step(0.88, shopHue)), step(0.5, shopHue));
  const shopZone = ground.mul(float(1).sub(s4)).mul(float(1).sub(s2)).mul(isWallF).mul(detail);
  const shopFrame = band(f.x, 0.04, 0.96, aa).mul(band(f.y, 0.0, 0.9, aa)).sub(shopArea).clamp(0, 1);
  const sign = band(f.x, 0.07, 0.93, aa).mul(band(f.y, 0.81, 0.89, aa)).mul(step(0.5, fract(shopRnd.mul(19.3))));
  const doorRail = band(f.y, 0.0, 0.1, aa).mul(door);
  const bar = (x: any, c: any) => band(x, c.sub(0.012), c.add(0.012), aa);
  const shopBars = bar(f.x, doorX0).add(bar(f.x, doorX1)).add(band(f.y, 0.655, 0.675, aa)).add(bar(f.x, float(0.5).add(fract(shopRnd.mul(3.3)).sub(0.5).mul(0.1))).mul(float(1).sub(door)))
    .min(1);
  const panels = riser.add(doorRail).add(shopBars).min(1).mul(shopArea).mul(shopZone);
  color = mix(color, shopPaint.mul(texVar.mul(0.25).add(0.75)), shopFrame.add(sign).add(panels).min(1).mul(shopZone));
  // Rideau métallique baissé (une boutique sur cinq) : lames horizontales galvanisées, coffre en haut.
  const closedShop = isShutDown.mul(shopZone);
  const slat = fract(f.y.mul(floorH).div(0.09));
  const shutterMetal = mix(vec3(0.46, 0.47, 0.48), vec3(0.34, 0.35, 0.36), smoothstep(0.7, 0.95, slat))
    .mul(mx_noise_float(positionWorld.mul(vec3(0.8, 3.0, 0.8))).mul(0.08).add(1)).mul(float(1).add(grime));
  color = mix(color, shutterMetal, closedShop.mul(band(f.x, 0.07, 0.93, aa)).mul(band(f.y, 0.0, 0.8, aa)));
  // Enseigne : simple plaque claire centrée (pas de faux lettrage), une enseigne sur deux.
  const plateW = fract(shopRnd.mul(13.1)).mul(0.3).add(0.25);
  const plate = band(f.x, float(0.5).sub(plateW.mul(0.5)), float(0.5).add(plateW.mul(0.5)), aa).mul(band(f.y, 0.825, 0.875, aa)).mul(sign).mul(shopZone);
  color = mix(color, mix(vec3(0.85, 0.80, 0.66), vec3(0.9, 0.9, 0.88), step(0.5, shopRnd)), plate.mul(0.5));
  // Porte d'immeuble : vantaux en bois peint à panneaux, imposte vitrée, encadrement de pierre.
  const dX = band(f.x, 0.26, 0.74, aa), dY = band(f.y, 0.0, 0.8, aa);
  const dSurround = band(f.x, 0.22, 0.78, aa).mul(band(f.y, 0.0, 0.84, aa)).sub(dX.mul(dY)).clamp(0, 1);
  const leaf = fract(f.x.sub(0.26).div(0.24));
  const panelsD = band(leaf, 0.15, 0.85, aa).mul(band(fract(f.y.div(0.2)), 0.12, 0.88, aa));
  const transom = band(f.y, 0.66, 0.78, aa);
  const doorHue = fract(seed.mul(8.1));
  const doorWood = mix(mix(vec3(0.20, 0.12, 0.07), vec3(0.08, 0.14, 0.11), step(0.55, doorHue)), vec3(0.10, 0.10, 0.12), step(0.85, doorHue));
  const doorCol = mix(mix(doorWood.mul(0.75), doorWood, panelsD), skyRefl.mul(0.35), transom);
  const entr = entrance.mul(isWallF).mul(detail);
  color = mix(color, doorCol, dX.mul(dY).mul(entr));
  color = mix(color, wall.mul(1.08), dSurround.mul(entr).mul(0.7));

  // Garde-corps en fer forgé (immeubles anciens) : balcon filant au 2e et au 5e, appuis de fenêtre ailleurs.
  const oldStyle = s0.add(s1).min(1).mul(float(1).sub(ground)).mul(detail);
  const railTop = winBottom.add(0.3);
  const railX = band(f.x, float(0.5).sub(hw).sub(0.03), float(0.5).add(hw).add(0.03), aa);
  const railZone = band(f.y, winBottom.sub(0.02), railTop, aa).mul(railX).mul(oldStyle).mul(step(0.25, fract(seed.mul(13.7))))
    .mul(float(1).sub(balcony)).mul(isWallF);
  const bars = smoothstep(0.55, 0.75, fract(uv().x.div(0.12))).add(band(f.y, railTop.sub(0.035), railTop, aa))
    .add(band(f.y, winBottom.sub(0.02), winBottom.add(0.02), aa)).min(1);
  color = mix(color, vec3(0.05, 0.05, 0.055), railZone.mul(bars));

  // Toits : bruit + lignes de tuiles / zinc sur les pans.
  const roofNoise = mx_noise_float(positionWorld.mul(0.35)).mul(0.08).add(1);
  const roofLines = step(0.5, face.sub(1)).mul(smoothstep(0.0, 0.12, fract(positionWorld.y.mul(3.0))).mul(0.12).add(0.88));
  // Pans de toit : tuiles canal (texture CC0 projetée dans le plan du pan), teintées par la couleur du toit
  // (terre cuite ou ardoise/zinc) ; mousse et salissures à grande échelle.
  const Nr = normalWorld;
  const Tr = normalize(cross(vec3(0, 1, 0), Nr).add(vec3(1e-4, 0, 0)));
  const Br = cross(Nr, Tr);
  const roofUV = vec2(dot(positionWorld, Tr), dot(positionWorld, Br)).div(2.2);
  const roofT = texture(tex('roof', 'color'), roofUV).rgb;
  const roofVar = roofT.div(max(luminance(roofT), 0.05)).mul(luminance(roofT).div(0.45)).clamp(0, 2);
  const slope = step(1.5, face).mul(step(face, 2.5));
  const roofDirt = mx_noise_float(positionWorld.mul(0.08)).mul(0.5).add(0.5);
  // Tuiles canal lyonnaises (toits terre cuite) : ondulation des tuiles, rangs qui se recouvrent, teinte par tuile.
  const terracotta = step(base.b.mul(1.35), base.r).mul(slope);
  const rm = vec2(dot(positionWorld, Tr), dot(positionWorld, Br));
  const TW = 0.24, TL = 0.42;
  const wave = sin(rm.x.mul(Math.PI * 2 / TW));
  const rowF = fract(rm.y.div(TL));
  const tileId = vec2(floor(rm.x.div(TW)), floor(rm.y.div(TL)));
  const tileVar = hash(tileId.x.mul(12.7).add(tileId.y.mul(57.3)));
  const canalShade = wave.mul(0.18).add(0.86).mul(smoothstep(0.0, 0.18, rowF).mul(0.25).add(0.75))
    .mul(tileVar.mul(0.24).add(0.88));
  const canalTint = mix(vec3(1), vec3(0.78, 0.82, 0.70), step(0.9, tileVar).mul(roofDirt));
  // Au loin, l'ondulation (24 cm) scintillerait : on la fond vers sa teinte moyenne.
  const canalFar = smoothstep(0.25, 0.7, fwidth(rm.x).div(TW));
  const tileShade = mix(mix(roofLines, roofVar, 0.85), mix(canalShade.mul(canalTint), float(0.84), canalFar), terracotta);
  const roofColor = base.rgb.mul(roofNoise).mul(mix(float(1), tileShade, slope))
    .mul(mix(float(1), roofDirt.mul(0.35).add(0.72), slope));
  const isRoof = step(0.5, face).mul(float(1).sub(step(2.5, face)));
  // Modénature : pierre claire (teinte du mur éclaircie), grain du matériau et salissures.
  const ornColor = base.rgb.mul(mix(float(1), texVar, float(0.6))).mul(float(1).add(grime.mul(0.7)));
  // Garde-corps en fer forgé : barreaux, main courante, lisse basse et volutes simplifiées.
  const ru = uv().x, rv = uv().y;
  const railKeep = step(fract(ru.div(0.11)), 0.22)
    .add(step(rv, 0.06)).add(step(0.93, rv)).add(band(rv, 0.16, 0.2, float(0.002)))
    .add(step(abs(length(vec2(fract(ru.div(0.44)).sub(0.5).mul(0.44), rv.sub(0.84))).sub(0.07)), 0.012))
    .min(1);
  const ironCol = vec3(0.045, 0.045, 0.05);
  const facadeCol = mix(mix(color, roofColor, isRoof), ornColor, isOrn);
  // Serre : carreaux de verre (reflet du ciel, végétation derrière) sur une ossature de fer peinte en blanc.
  const gcell = uv().div(vec2(0.5, 0.75));
  const gfw = max(fwidth(gcell.x), fwidth(gcell.y));
  const gaa = clamp(gfw, 0.002, 0.5);
  const paneMask = band(fract(gcell.x), 0.06, 0.94, gaa).mul(band(fract(gcell.y), 0.05, 0.95, gaa));
  const ribs = float(1).sub(paneMask).mul(float(1).sub(smoothstep(0.15, 0.5, gfw)).mul(0.8).add(0.2));
  const plants = mix(vec3(0.10, 0.17, 0.10), vec3(0.22, 0.32, 0.18), mx_noise_float(positionWorld.mul(0.7)).mul(0.5).add(0.5));
  const paneTint = hash(floor(gcell.x).mul(3.7).add(floor(gcell.y).mul(17.3))).mul(0.12).add(0.94);
  const glassHouse = mix(mix(plants, skyRefl.mul(0.85), fres.mul(0.45).add(isRoof.mul(0.3)).add(0.08).clamp(0, 1)).mul(paneTint), vec3(0.86, 0.88, 0.85), ribs);
  m.colorNode = vec4(mix(mix(facadeCol, ironCol, isRail), glassHouse, s5), 1);

  const texRough = sample('roughness').r;
  m.roughnessNode = mix(mix(mix(mix(mix(texRough.mul(0.3).add(0.62), texRough, usePhoto), float(0.08), windowMask), float(0.75), isRoof), float(0.45), isRail), float(0.12), s5);

  // Relief des matériaux : carte de normales en espace tangent (murs verticaux : T = haut × N, B = haut).
  const nT = sample('normal').xyz.mul(2).sub(1);
  const isWallN = isWallF.add(isOrn).mul(float(1).sub(windowMask)).mul(float(1).sub(frame)).mul(float(1).sub(s5));
  const N = normalWorld;
  const T = normalize(cross(vec3(0, 1, 0), N).add(vec3(1e-4, 0, 0)));
  const bumped = normalize(T.mul(nT.x).add(vec3(0, 1, 0).mul(nT.y)).add(N.mul(nT.z)));
  const nR = texture(tex('roof', 'normal'), roofUV).xyz.mul(2).sub(1);
  // Tuiles canal : normale inclinée selon l'ondulation (dérivée du sinus) et ressaut au bas de chaque rang.
  const canalN = normalize(Tr.mul(cos(rm.x.mul(Math.PI * 2 / TW)).mul(-0.45)).add(Br.mul(step(rowF, 0.08).mul(0.5))).add(Nr));
  const roofBump = normalize(mix(Tr.mul(nR.x).add(Br.mul(nR.y)).add(Nr.mul(nR.z)), mix(canalN, Nr, canalFar), terracotta));
  const nWorld = normalize(mix(mix(N, bumped, isWallN.mul(0.9)), roofBump, slope.mul(float(1).sub(s5))));
  m.normalNode = normalize(cameraViewMatrix.mul(vec4(nWorld, 0)).xyz);
  m.maskNode = nearMask().and(railKeep.mul(isRail).add(float(1).sub(isRail)).greaterThan(0.5));
  m.metalnessNode = float(0);

  // Nuit : fenêtres allumées aléatoirement, vitrines éclairées.
  const lit = step(0.55, hash(winSeed.mul(91.7))).mul(float(1).sub(closed));
  const warm = mix(vec3(1.0, 0.72, 0.42), vec3(0.85, 0.9, 1.0), step(0.85, winSeed));
  const shopGlow = ground.mul(1.6);
  // Façades photographiées : les vitrages (peu rugueux) s'allument travée par travée, sur la trame de la photo.
  const officeId = floor(facadeUV.mul(vec2(bySlot(facadeSlot, [6, 4, 4, 14]), bySlot(facadeSlot, [6, 6, 6, 8]))));
  const officeLit = step(0.6, hash(officeId.x.mul(7.3).add(officeId.y.mul(113.0)).add(seed.mul(5113.0))));
  const photoGlass = float(1).sub(smoothstep(0.25, 0.5, texRough)).mul(officeLit).mul(usePhoto).mul(float(1).sub(ground));
  m.emissiveNode = warm.mul(windowMask.mul(lit.add(shopGlow)).add(photoGlass.mul(0.8)).mul(nightFactor).mul(isWallF).mul(float(1).sub(s5)).mul(1.4));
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
  const isZebra = isStyle(kind, 4);
  const isAsphalt = isStyle(kind, 0).add(isZebra), isSidewalk = isStyle(kind, 1), isPaving = isStyle(kind, 2), isStone = isStyle(kind, 3);

  const ribbonW = roadW.add(isSidewalk.mul(4.8));
  const lateral = uv().x.sub(0.5).mul(ribbonW); // mètres depuis l'axe
  const aw = clamp(fwidth(lateral), 0.01, 1.0);
  const al = clamp(fwidth(along), 0.01, 4.0);

  // Asphalte : grain fin + plaques + traces d'usure au centre des voies.
  const p = positionWorld.xz;
  const n1 = mx_noise_float(vec3(p.mul(0.25), 0)).mul(0.5).add(0.5);
  const n2 = mx_noise_float(vec3(p.mul(3.0), 1)).mul(0.5).add(0.5);
  // Textures CC0 (repère monde, pas d'étirement le long des rubans).
  // Parapets et murs de quai (faces verticales) : projection sur le plan vertical, pas d'étirement en bandes.
  const vertUV = vec2(positionWorld.x.add(positionWorld.z), positionWorld.y);
  const uvA = p.div(2.5), uvP = p.div(2.0), uvC = mix(vertUV, p, step(0.5, abs(normalWorld.y))).div(1.4);
  const tA = texture(tex('asphalt', 'color'), uvA).rgb;
  const tPraw = texture(tex('paving', 'color'), uvP).rgb;
  // Dalles lyonnaises : gris clair, peu saturé (la texture source est beige).
  const tP = mix(tPraw, vec3(luminance(tPraw)), 0.7).mul(vec3(0.97, 0.97, 0.95));
  // Faces verticales (murs de quai, flancs et parapets de ponts) : pierre de taille appareillée.
  const vertical = float(1).sub(step(0.5, abs(normalWorld.y)));
  const uvV = vertUV.div(2.4);
  const tC = mix(texture(tex('cobble', 'color'), uvC).rgb, texture(tex('ashlar', 'color'), uvV).rgb, vertical);
  const asphaltBase = tA.mul(0.75).mul(n1.mul(0.3).add(0.85)).mul(n2.mul(0.1).add(0.95));
  // Reprises d'enrobé (rectangles plus sombres), tampons de regard en fonte et grilles d'avaloir.
  const patchN = mx_noise_float(vec3(floor(p.div(vec2(3.0, 6.0))).mul(0.37), 9)).mul(0.5).add(0.5);
  const patch = step(0.72, patchN).mul(isAsphalt).mul(float(1).sub(isZebra));
  const mhAlong = fract(along.div(37.0)).sub(0.5).mul(37.0);
  const mhLat = lateral.sub(roadW.mul(0.22));
  const mhR = length(vec2(mhAlong, mhLat));
  const manhole = step(mhR, 0.33).mul(isAsphalt).mul(step(5.0, roadW));
  const mhRing = band(mhR, 0.28, 0.33, aw.add(0.005));
  const mhGrid = band(fract(mhAlong.mul(6.0)), 0.0, 0.5, aw.mul(6)).mul(0.25).add(0.75);
  const gratD = vec2(fract(along.div(23.0)).sub(0.5).mul(23.0), abs(lateral).sub(roadW.mul(0.5).sub(0.35)));
  const grate = step(abs(gratD.x), 0.45).mul(step(abs(gratD.y), 0.2)).mul(isAsphalt).mul(step(cls, 5.5));
  const iron = vec3(0.075, 0.07, 0.065);
  const asphalt = mix(mix(asphaltBase.mul(mix(float(1), float(0.72), patch)), iron.mul(mhGrid).mul(float(1).add(mhRing.mul(0.6))), manhole),
    iron.mul(band(fract(gratD.x.mul(5.0)), 0.0, 0.55, aw.mul(5)).mul(0.6).add(0.4)), grate);

  // Marquages.
  const marked = step(cls, 5.5).mul(step(5.4, roadW));
  const centre = band(lateral, -0.07, 0.07, aw).mul(band(fract(along.div(9.0)), 0.0, 0.5, al.div(9.0))).mul(float(1).sub(oneway));
  const edgeD = abs(lateral).sub(roadW.mul(0.5).sub(0.45));
  const edges = band(edgeD, -0.06, 0.06, aw).mul(step(cls, 3.5));
  const paintWear = smoothstep(0.25, 0.6, mx_noise_float(vec3(p.mul(1.7), 2)).mul(0.5).add(0.5));
  // Passage piéton : bandes de 50 cm espacées de 50 cm, usées au passage des roues.
  const zebra = band(fract(lateral.div(1.0).add(0.25)), 0.0, 0.5, aw).mul(isZebra)
    .mul(smoothstep(0.15, 0.45, mx_noise_float(vec3(p.mul(2.3), 5)).mul(0.5).add(0.5)).mul(0.35).add(0.65));
  const paint = centre.mul(float(1).sub(isZebra)).add(edges).mul(marked).mul(paintWear).mul(isAsphalt).add(zebra).min(1);

  // Trottoirs : dalles texturées, bordure granit.
  const curbD = abs(lateral).sub(roadW.mul(0.5));
  const curb = band(curbD, 0.0, 0.25, aw);
  const sidewalk = mix(tP.mul(0.9).mul(n1.mul(0.15).add(0.92)), vec3(0.62, 0.61, 0.58).mul(tA.mul(1.6).add(0.5)), curb);

  // Rues piétonnes : dalles plus claires.
  const paving = tP.mul(vec3(1.12, 1.04, 0.92)).mul(n1.mul(0.15).add(0.92));

  const stone = vertexColor().rgb.mul(tC.div(max(luminance(tC), 0.05)).mul(0.9)).mul(n1.mul(0.15).add(0.92));

  let color: any = asphalt.mul(isAsphalt).add(sidewalk.mul(isSidewalk)).add(paving.mul(isPaving)).add(stone.mul(isStone));
  color = mix(color, vec3(0.82, 0.82, 0.78), paint);
  // Chaussée mouillée : plus sombre et plus brillante.
  const wet = wetness.mul(isAsphalt.add(isPaving).add(isSidewalk).min(1));
  m.colorNode = vec4(color.mul(float(1).sub(wet.mul(0.45))), 1);
  const texRough = texture(tex('asphalt', 'roughness'), uvA).r.mul(isAsphalt)
    .add(texture(tex('paving', 'roughness'), uvP).r.mul(isSidewalk.add(isPaving)))
    .add(texture(tex('cobble', 'roughness'), uvC).r.mul(isStone));
  m.roughnessNode = mix(mix(texRough, float(0.55), paint), float(0.08), wet.mul(smoothstep(0.35, 0.7, n1)));
  // Normal map (sol horizontal : T = +X, B = -Z, N = +Y), atténuée sur la peinture et l'eau.
  const nT = texture(tex('asphalt', 'normal'), uvA).rgb.mul(isAsphalt)
    .add(texture(tex('paving', 'normal'), uvP).rgb.mul(isSidewalk.add(isPaving)))
    .add(texture(tex('cobble', 'normal'), uvC).rgb.mul(isStone)).mul(2).sub(1);
  const flat = paint.add(wet.mul(0.6)).min(1);
  const nGround = normalize(mix(vec3(nT.x, nT.z, nT.y.negate()), vec3(0, 1, 0), flat));
  const nA = texture(tex('ashlar', 'normal'), uvV).rgb.mul(2).sub(1);
  const Tv = normalize(cross(vec3(0, 1, 0), normalWorld).add(vec3(1e-4, 0, 0)));
  const nWall = normalize(Tv.mul(nA.x).add(vec3(0, 1, 0).mul(nA.y)).add(normalWorld.mul(nA.z)));
  const nWorld = mix(mix(normalWorld, nWall, vertical.mul(isStone)), nGround, step(0.5, normalWorld.y));
  m.normalNode = normalize(cameraViewMatrix.mul(vec4(nWorld, 0)).xyz);
  m.metalnessNode = float(0);
  m.maskNode = nearMask();
  return m;
}

// ---------------------------------------------------------------------------
// Relief drapé de l'orthophoto
// ---------------------------------------------------------------------------
export function createTerrainMaterial(map: THREE.Texture | null, waterMask: THREE.Texture | null = null,
  grassMask: THREE.Texture | null = null): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial(map ? { map } : { color: 0x7a8a6a });
  m.roughness = 1;
  m.metalness = 0;
  // Sol découpé au contour exact du fleuve (les murs de quai prennent le relais jusqu'à l'eau).
  m.maskNode = waterMask ? nearMask().and(texture(waterMask, uv()).r.lessThan(0.5)) : nearMask();
  if (map) {
    const p = positionWorld.xz;
    // L'orthophoto (≈ 25 cm/px) est floue de près et contient voitures, ombres et toits : elle ne sert qu'à
    // classer le sol (végétation ou minéral) et à le teinter. Le détail vient de vraies textures CC0.
    const ortho = (texture(map) as any).level(float(3)).rgb.pow(1.12);
    const orthoSharp = texture(map).rgb.pow(1.12).mul(1.05);
    // Herbe : teinte verte de l'orthophoto, ou espace vert OSM (pelouse, bois : toujours ; parc : sauf allées
    // claires). L'orthophoto de fin de journée est trop sombre pour reconnaître seule les pelouses à l'ombre.
    const orthoGreen = smoothstep(0.015, 0.06, ortho.g.sub(ortho.r.add(ortho.b).mul(0.5)));
    const gmt = grassMask ? texture(grassMask, uv()) : vec4(0);
    const gm = gmt.r;
    const parkGrass = smoothstep(0.45, 0.62, gm).mul(float(1).sub(smoothstep(0.32, 0.45, luminance(ortho))));
    // Places piétonnes (masque ≈ 40/255) : sol minéral (sable stabilisé), jamais de pelouse.
    const plaza = smoothstep(0.25, 0.45, gmt.g);
    const parkPlaza = smoothstep(0.7, 0.9, gmt.g);
    const green = max(orthoGreen, max(smoothstep(0.8, 0.95, gm), parkGrass)).mul(float(1).sub(plaza));
    const grassT = texture(tex('grass', 'color'), p.div(3.0)).rgb;
    const paveT = texture(tex('paving', 'color'), p.div(2.0)).rgb;
    const stoneT = texture(tex('stone', 'color'), positionWorld.xy.add(positionWorld.zy).div(2.5)).rgb;
    const grass = grassT.mul(ortho.div(max(luminance(ortho), 0.04)).mul(0.35).add(0.75)).mul(0.85);
    const mineral = vec3(luminance(paveT)).mul(vec3(0.98, 0.96, 0.92)).mul(luminance(ortho).mul(1.2).add(0.55).min(1.25));
    // Pentes raides (berges, talus) : maçonnerie plutôt qu'une orthophoto étirée.
    const steep = float(1).sub(smoothstep(0.55, 0.85, normalWorld.y));
    const sand = vec3(0.74, 0.66, 0.52).mul(luminance(paveT).mul(0.5).add(0.62)).mul(mx_noise_float(positionWorld.mul(0.9)).mul(0.08).add(1));
    const ground = mix(mix(mix(mineral, sand, parkPlaza.mul(0.85)), grass, green), stoneT.mul(0.85), steep);
    // De près : sol texturé ; au loin (vue drone) : orthophoto, plus lisible.
    const far = smoothstep(60, 180, camDist());
    m.colorNode = vec4(mix(ground, orthoSharp, far), 1);
    m.roughnessNode = mix(float(0.95), float(0.85), green);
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
  // Au loin, vagues aplanies : le fleuve devient un miroir calme (reflet net des façades et du ciel) au lieu d'un
  // bruit de normales qui donnait un aspect de gravier en vue rasante.
  const calm = float(1).sub(smoothstep(60, 320, camDist()).mul(0.85));
  const nWorld = normalize(vec3(dx.mul(-0.35).mul(calm), 1, dz.mul(-0.35).mul(calm)));
  m.normalNode = normalize(cameraViewMatrix.mul(vec4(nWorld, 0)).xyz);
  m.colorNode = vec4(mix(vec3(0.05, 0.11, 0.12), vec3(0.08, 0.16, 0.15), mx_noise_float(vec3(p.mul(0.01), 0)).mul(0.5).add(0.5)), 1);
  m.roughnessNode = mix(float(0.04), float(0.1), smoothstep(80, 400, camDist()));
  m.metalness = 0;
  m.specularIntensity = 1;
  m.ior = 1.333;
  // Poids des reflets en espace écran (Fresnel de Schlick, eau F0 ≈ 0,02), lu par le post-traitement.
  const Vw = normalize(cameraPosition.sub(positionWorld));
  const fresW = float(0.02).add(pow(float(1).sub(max(dot(Vw, nWorld), 0)), 5).mul(0.98));
  m.mrtNode = mrt({ refl: fresW.mul(nearMask().select(float(1), float(0))) });
  // Mode photoréaliste : l'eau passe au-dessus de la surface photographiée du fleuve (reflets figés, bateaux
  // aplatis, scintillement de profondeur). Les quais et les ponts du maillage restent au-dessus.
  m.positionNode = positionLocal.add(vec3(0, hybrid.mul(0.6), 0));
  m.polygonOffset = true;
  m.polygonOffsetFactor = -2;
  m.polygonOffsetUnits = -4;
  return m;
}

export function createRailMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ color: 0x9a9ca0, roughness: 0.35, metalness: 0.9 });
  m.polygonOffset = true;
  m.polygonOffsetFactor = -4;
  m.polygonOffsetUnits = -4;
  m.maskNode = nearMask();
  return m;
}

// ---------------------------------------------------------------------------
// Arbres (géométrie unique instanciée)
// ---------------------------------------------------------------------------
/**
 * Arbre d'alignement (platane / tilleul) : tronc et branches maîtresses texturés d'écorce, houppier en cartes
 * de feuillage (texture CC0 avec opacité), orientées au hasard dans un ellipsoïde. Attribut `part` : 0 bois, 1 feuilles.
 */
/** Silhouettes : 0 platane (large), 1 tilleul (ovoïde haut), 2 jeune arbre (petit, houppier rond). */
const TREE_SHAPES = [
  { seed: 7, trunk: 3.4, r0: 0.17, r1: 0.27, cy: 5.4, rx: 2.9, ry: 1.9, cards: 110 },
  { seed: 31, trunk: 3.9, r0: 0.15, r1: 0.24, cy: 6.1, rx: 2.2, ry: 2.6, cards: 100 },
  { seed: 101, trunk: 2.6, r0: 0.1, r1: 0.16, cy: 4.3, rx: 1.9, ry: 1.6, cards: 70 },
];
export const TREE_VARIANTS = TREE_SHAPES.length;

export function createTreeGeometry(variant = 0): THREE.BufferGeometry {
  const S = TREE_SHAPES[variant];
  const pos: number[] = [], nrm: number[] = [], uvs: number[] = [], part: number[] = [], cuv: number[] = [];
  let seed = S.seed;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let leafRep = 4;
  const uvOff = [0, 0];
  const push = (g: THREE.BufferGeometry, p: number) => {
    const ng = g.index ? g.toNonIndexed() : g;
    ng.computeVertexNormals();
    const P = ng.attributes.position.array, N = ng.attributes.normal.array, U = ng.attributes.uv.array;
    for (let k = 0; k < P.length / 3; k++) {
      pos.push(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]);
      if (p >= 1) {
        // Feuillage : normale sphérique depuis le centre du houppier (éclairage volumique, pas de plans visibles).
        const nx = P[k * 3], ny = (P[k * 3 + 1] - S.cy) * 1.4, nz = P[k * 3 + 2];
        const l = Math.hypot(nx, ny, nz) || 1;
        nrm.push(nx / l, ny / l, nz / l);
        // Atlas de 4 feuilles répété : feuilles d'environ 25 cm, décalage aléatoire par grappe.
        uvs.push(U[k * 2] * leafRep + uvOff[0], U[k * 2 + 1] * leafRep + uvOff[1]);
        cuv.push(p === 2 ? 0.5 : U[k * 2], p === 2 ? 0.5 : U[k * 2 + 1]);
      } else {
        nrm.push(N[k * 3], N[k * 3 + 1], N[k * 3 + 2]);
        uvs.push(U[k * 2], U[k * 2 + 1]);
        cuv.push(0.5, 0.5);
      }
      part.push(p);
    }
  };
  // Tronc + 4 branches maîtresses.
  const trunk = new THREE.CylinderGeometry(S.r0, S.r1, S.trunk, 9, 1, true);
  trunk.translate(0, S.trunk / 2, 0);
  const tu = trunk.attributes.uv as THREE.BufferAttribute;
  for (let k = 0; k < tu.count; k++) tu.setXY(k, tu.getX(k) * 1.2, tu.getY(k) * 2.2);
  push(trunk, 0);
  for (let b = 0; b < 4; b++) {
    const bl = S.rx * 0.9;
    const br = new THREE.CylinderGeometry(0.06 * S.r1 / 0.27, 0.13 * S.r1 / 0.27, bl, 6, 1, true);
    br.translate(0, bl / 2, 0);
    br.rotateZ((0.55 + rnd() * 0.25) * (S.rx / S.ry > 1.2 ? 1 : 0.6));
    br.rotateY((b / 4) * Math.PI * 2 + rnd());
    br.translate(0, S.trunk - 0.3, 0);
    push(br, 0);
  }
  // Cœur du houppier : volume opaque plus sombre qui comble les trous entre les cartes (sinon effet pointillé).
  const core = new THREE.IcosahedronGeometry(1, 2);
  core.scale(S.rx * 0.8, S.ry * 0.76, S.rx * 0.8);
  core.translate(0, S.cy, 0);
  leafRep = 3; uvOff[0] = 0.3; uvOff[1] = 0.7;
  push(core, 2);
  // Houppier : cartes de feuillage (deux plans croisés par grappe).
  for (let c = 0; c < S.cards; c++) {
    let x = 0, y = 0, z = 0;
    do { x = rnd() * 2 - 1; y = rnd() * 2 - 1; z = rnd() * 2 - 1; } while (x * x + y * y + z * z > 1);
    const size = 1.6 + rnd() * 0.8;
    leafRep = size / 0.45; // feuillage plus fin et plus dense (moins d'effet « pixels » de loin)
    uvOff[0] = rnd(); uvOff[1] = rnd();
    for (const rot of [0, Math.PI / 2]) {
      const q = new THREE.PlaneGeometry(size, size);
      q.rotateY(rot);
      q.rotateX((rnd() - 0.5) * 1.2);
      q.rotateY(rnd() * Math.PI * 2);
      q.translate(x * S.rx, S.cy + y * S.ry, z * S.rx);
      push(q, 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute('part', new THREE.Float32BufferAttribute(part, 1));
  g.setAttribute('cuv', new THREE.Float32BufferAttribute(cuv, 2));
  g.computeBoundingSphere();
  return g;
}

export function createTreeMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ side: THREE.DoubleSide });
  const part = attribute('part', 'float');
  const isLeaf = step(0.5, part);
  const isCore = step(1.5, part);
  const bark = texture(tex('bark', 'color'), uv()).rgb;
  // Feuillage procédural : touffes organiques par bruit (pas de motif répété de l'atlas de feuilles).
  const lu = uv();
  const n1 = mx_noise_float(vec3(lu.mul(1.4), 3.1)), n2 = mx_noise_float(vec3(lu.mul(3.6), 7.7));
  // Bords des cartes arrondis : plus de silhouettes carrées.
  const edge = smoothstep(0.25, 0.5, length(attribute('cuv', 'vec2').sub(0.5)));
  const foliage = n1.mul(0.65).add(n2.mul(0.35)).sub(edge.mul(0.9));
  // De près : vraies feuilles (atlas CC0 avec opacité) ; au loin : touffes de bruit, plus stables.
  const leafOp = texture(tex('leaves', 'opacity'), lu).r;
  const leafTex = texture(tex('leaves', 'color'), lu).rgb;
  const nearLeaf = float(1).sub(smoothstep(14, 30, camDist()));
  // Variation de teinte par arbre et par grappe (saison, exposition).
  const tint = mx_noise_float(positionWorld.mul(0.35)).mul(0.18).add(1);
  const treeHue = mx_noise_float(positionWorld.mul(0.04)).mul(0.5).add(0.5);
  // Occlusion approximative : le bas et l'intérieur du houppier sont plus sombres.
  const crownAO = smoothstep(3.2, 7.2, positionLocal.y).mul(0.45).add(0.55);
  const green = mix(mix(vec3(0.13, 0.22, 0.06), vec3(0.34, 0.46, 0.14), n2.mul(0.5).add(0.5).add(n1.mul(0.3)).clamp(0, 1)),
    mix(vec3(0.20, 0.27, 0.07), vec3(0.42, 0.44, 0.16), n2.mul(0.5).add(0.5)), treeHue.mul(0.5));
  const leafVar = leafTex.div(max(luminance(leafTex), 0.04)).mul(luminance(leafTex).div(0.3)).clamp(0, 2);
  const leafCol = green.mul(mix(float(1), leafVar, nearLeaf.mul(0.8))).mul(tint).mul(crownAO).mul(mix(float(1), float(0.4), isCore));
  m.colorNode = vec4(mix(bark, leafCol, isLeaf), 1);
  m.roughnessNode = mix(float(0.9), float(0.7), isLeaf);
  // Transluscence : feuilles vues à contre-jour, le soleil passe au travers (lisière lumineuse du houppier).
  const toFrag = normalize(positionWorld.sub(cameraPosition));
  const back = pow(max(dot(toFrag, sunDirU), 0), 5).mul(smoothstep(-0.05, 0.1, sunDirU.y));
  const edgeLit = float(1).sub(isCore).mul(smoothstep(4.0, 7.5, positionLocal.y).mul(0.5).add(0.5));
  m.emissiveNode = mix(leafCol, vec3(0.30, 0.30, 0.10), 0.35).mul(back).mul(edgeLit).mul(isLeaf).mul(nearLeaf.mul(0.25).add(0.2));
  // Découpe : plus couvrante au loin (le houppier reste plein, sans pointillés).
  const thr = mix(float(0.02), float(-0.25), smoothstep(8, 60, camDist()));
  const cutFar = foliage.greaterThan(thr);
  // De près : mêmes touffes organiques, mais leurs bords sont découpés feuille à feuille.
  const cutNear = foliage.greaterThan(thr.sub(0.08)).and(leafOp.greaterThan(0.4).or(foliage.greaterThan(thr.add(0.22))));
  const leafKeep = nearLeaf.greaterThan(0.5).select(cutNear, cutFar);
  m.maskNode = nearMask().and(isLeaf.lessThan(0.5).or(isCore.greaterThan(0.5)).or(leafKeep));
  return m;
}

export const clamp01 = (x: any) => min(max(x, 0), 1);

// ---------------------------------------------------------------------------
// Clôtures : grilles en fer forgé, murs de pierre, haies taillées
// ---------------------------------------------------------------------------
/** Couleurs du fer forgé des grilles (vert sombre) et des pointes dorées. */
export const IRON_GREEN = vec3(0.035, 0.075, 0.05);
export const GILT = vec3(1.0, 0.76, 0.33);

/**
 * Grille : plan vertical dont les barreaux, lisses et pointes de lance sont découpés au shader.
 * uv = (distance le long de la clôture, hauteur au-dessus du sol) en mètres ; hauteur totale dans color.r.
 */
export function createRailingMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ side: THREE.DoubleSide });
  const u = uv().x, v = uv().y, H = vertexColor().r;
  const SP = 0.12;
  const fu = fwidth(u);
  // Barreaux : largeur minimale d'un pixel au loin (pas de scintillement ni de disparition).
  const w = min(max(float(0.011), fu.mul(0.6)), SP * 0.3);
  const dx = abs(fract(u.div(SP)).sub(0.5)).mul(SP);
  // Pointe de lance au-dessus de la lisse haute : losange qui s'affine.
  const t = clamp(v.sub(H.sub(0.2)).div(0.2), 0, 1);
  const spear = t.lessThan(0.35).select(mix(float(1), float(2.8), t.div(0.35)), mix(float(2.8), float(0), t.sub(0.35).div(0.65)));
  const bar = dx.lessThan(w.mul(spear)).and(v.lessThan(H));
  const fv = max(fwidth(v), 0.004);
  const rail = abs(v.sub(0.14)).lessThan(max(float(0.03), fv)).or(abs(v.sub(H.sub(0.28))).lessThan(max(float(0.025), fv)));
  // Volutes : petit anneau entre les barreaux sous la lisse haute.
  const ring = abs(vec2(fract(u.div(SP).add(0.5)).sub(0.5).mul(SP), v.sub(H.sub(0.4))).length().sub(0.04)).lessThan(max(float(0.007), fu.mul(0.5)));
  // H nul : pièce pleine (fûts de lanternes, chapeaux).
  const solid = H.lessThan(0.01);
  m.maskNode = nearMask().and(bar.or(rail).or(ring).or(solid));
  // Pointes dorées (grilles hautes des parcs et des hôtels particuliers).
  const gold = step(0.3, t).mul(solid.select(float(0), float(1)));
  const grime = mx_noise_float(positionWorld.mul(1.7)).mul(0.25).add(0.9);
  m.colorNode = vec4(mix(IRON_GREEN.mul(grime), GILT, gold), 1);
  m.metalnessNode = mix(float(0.5), float(0.8), gold);
  m.roughnessNode = mix(float(0.45), float(0.32), gold);
  // L'éclairage d'ambiance est faible : un léger éclat propre garde l'or lisible.
  m.emissiveNode = GILT.mul(gold).mul(0.1);
  return m;
}

/** Murs (pierre calcaire, appareillage) et haies (feuillage dense taillé) : couleur de base dans color. */
export function createWallMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial();
  const st = texture(tex('ashlar', 'color'), uv().mul(vec2(0.5, 0.5))).rgb;
  m.colorNode = vec4(st.mul(vertexColor().rgb).mul(1.6), 1);
  m.roughnessNode = float(0.9);
  m.maskNode = nearMask();
  return m;
}

export function createHedgeMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial();
  const lu = uv().mul(0.9);
  const leaf = texture(tex('leaves', 'color'), lu).rgb;
  const op = texture(tex('leaves', 'opacity'), lu).r;
  const n = mx_noise_float(positionWorld.mul(2.3)).mul(0.5).add(0.5);
  const base = vertexColor().rgb;
  // Creux d'ombre entre les feuilles (l'opacité de l'atlas sert de cavité).
  m.colorNode = vec4(base.mul(leaf.div(max(luminance(leaf), 0.05)).mul(0.6).add(0.4)).mul(op.mul(0.6).add(0.4)).mul(n.mul(0.4).add(0.8)), 1);
  m.roughnessNode = float(0.85);
  m.maskNode = nearMask();
  return m;
}

/** Dorure à la feuille (ornements des portes monumentales). */
export function createGiltMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ metalness: 0.8, roughness: 0.32 });
  const c = GILT.mul(mx_noise_float(positionWorld.mul(6)).mul(0.12).add(0.95));
  m.colorNode = vec4(c, 1);
  m.emissiveNode = c.mul(0.1);
  m.maskNode = nearMask();
  return m;
}

/** Verre des lanternes : allumé la nuit. */
export function createLanternMaterial(): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.15, metalness: 0 });
  m.colorNode = vec4(0.85, 0.8, 0.65, 1);
  m.emissiveNode = vec3(1.0, 0.72, 0.38).mul(nightFactor.mul(6).add(0.05));
  m.maskNode = nearMask();
  return m;
}
