import * as THREE from 'three/webgpu';
import { tex } from '../render/textures.ts';

/**
 * Monuments phares sans scan libre, assemblés d'après photos et dimensions publiées :
 * socles, colonnes et bassins modélisés ici aux vraies proportions ; statues tirées de scans libres
 * de sculptures de même composition (public/models/monuments/part-*.glb, crédits dans CREDITS.txt),
 * recolorées selon le matériau réel (bronze, pierre, cuivre).
 * Repère d'une recette : origine au centre du monument, au sol ; face avant vers -z (nord quand cap = 0).
 */
export type PartLoader = (name: string) => Promise<THREE.Object3D>;

export interface LandmarkDef {
  title: string; lat: number; lon: number;
  /** Cap de la face avant, degrés depuis le nord, sens horaire. */
  heading: number;
  build(part: PartLoader): Promise<THREE.Object3D>;
}

// ---------- matériaux ----------
const STONE_TINT = { marbre: 0xf1ede4, calcaire: 0xd9cdb3, granit: 0x8d8a85, pierre: 0xc9bea6 } as const;
type Stone = keyof typeof STONE_TINT;
const stoneMats = new Map<Stone, THREE.MeshStandardMaterial>();
function stone(kind: Stone): THREE.MeshStandardMaterial {
  let m = stoneMats.get(kind);
  if (!m) {
    m = new THREE.MeshStandardMaterial({
      // Enduit clair (ambientCG) teinté : grain fin de la pierre de taille sans joints ni couleur parasite.
      color: STONE_TINT[kind], map: tex('plaster', 'color'), normalMap: tex('ashlar', 'normal'),
      roughness: kind === 'marbre' ? 0.5 : 0.85,
    });
    m.normalScale.set(0.35, 0.35);
    stoneMats.set(kind, m);
  }
  return m;
}
const BRONZE = { color: 0x5b4a33, metalness: 0.75, roughness: 0.45 };
const VERDIGRIS = { color: 0x5f7f6c, metalness: 0.35, roughness: 0.6 };
const LEAD = { color: 0x41484a, metalness: 0.6, roughness: 0.5 };
const STONE_FIG = { color: 0xd8cdb4, metalness: 0, roughness: 0.9 };
type Finish = typeof BRONZE;

/** Recolore une statue (garde le relief et l'occlusion des textures du scan, en niveaux de gris). */
function finish(obj: THREE.Object3D, f: Finish): THREE.Object3D {
  obj.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const src = mesh.material as THREE.MeshStandardMaterial;
    const m = src.clone();
    m.color.setHex(f.color);
    m.metalness = f.metalness;
    m.roughness = f.roughness;
    m.metalnessMap = null;
    m.roughnessMap = null;
    if (m.map) m.map = greyscale(m.map);
    mesh.material = m;
  });
  return obj;
}

const greyCache = new WeakMap<THREE.Texture, THREE.Texture>();
/** Texture de scan → luminance normalisée (le bronze n'hérite pas de la couleur du marbre ou de la pierre d'origine). */
function greyscale(t: THREE.Texture): THREE.Texture {
  const done = greyCache.get(t);
  if (done) return done;
  const img = t.image as CanvasImageSource & { width: number; height: number };
  if (!img?.width) return t;
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, c.width, c.height);
  let sum = 0;
  for (let i = 0; i < d.data.length; i += 4) sum += 0.3 * d.data[i] + 0.59 * d.data[i + 1] + 0.11 * d.data[i + 2];
  const k = 200 / Math.max(1, sum / (d.data.length / 4)); // luminance moyenne ramenée vers le blanc
  for (let i = 0; i < d.data.length; i += 4) {
    const y = Math.min(255, (0.3 * d.data[i] + 0.59 * d.data[i + 1] + 0.11 * d.data[i + 2]) * k);
    d.data[i] = d.data[i + 1] = d.data[i + 2] = y;
  }
  ctx.putImageData(d, 0, 0);
  const g = new THREE.CanvasTexture(c);
  g.flipY = t.flipY; g.colorSpace = THREE.SRGBColorSpace; g.wrapS = t.wrapS; g.wrapT = t.wrapT;
  greyCache.set(t, g);
  return g;
}

// ---------- géométrie ----------
/** Boîte posée (base à y), UV à l'échelle du mètre pour la texture de pierre. */
function block(w: number, h: number, d: number, y: number, mat: THREE.Material, x = 0, z = 0): THREE.Mesh {
  const g = new THREE.BoxGeometry(w, h, d);
  const uv = g.getAttribute('uv') as THREE.BufferAttribute, n = g.getAttribute('normal');
  for (let i = 0; i < uv.count; i++) {
    const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i));
    const [su, sv] = ax > 0.5 ? [d, h] : ay > 0.5 ? [w, d] : [w, h];
    uv.setXY(i, uv.getX(i) * su * 0.5, uv.getY(i) * sv * 0.5);
  }
  const m = new THREE.Mesh(g, mat);
  m.position.set(x, y + h / 2, z);
  return m;
}
/** Profil de révolution (rayon, hauteur) → solide posé. */
function lathe(profile: [number, number][], mat: THREE.Material, seg = 40): THREE.Mesh {
  const g = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), seg);
  const uv = g.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 8, uv.getY(i) * 3);
  return new THREE.Mesh(g, mat);
}
/** Mouluration : socle → corniche (boîtes empilées, chaque entrée [largeur, hauteur, profondeur]). */
function stack(parts: [number, number, number][], mat: THREE.Material, y0 = 0): { group: THREE.Group; top: number } {
  const group = new THREE.Group();
  let y = y0;
  for (const [w, h, d] of parts) { group.add(block(w, h, d, y, mat)); y += h; }
  return { group, top: y };
}
/** Pose une pièce : base à y, rotation autour de la verticale (degrés), décalage. */
function place(o: THREE.Object3D, y: number, rotDeg = 0, x = 0, z = 0, scale = 1): THREE.Object3D {
  o.position.set(x, y, z);
  o.rotation.y = THREE.MathUtils.degToRad(rotDeg);
  o.scale.setScalar(scale);
  return o;
}
/** Grille basse en fer forgé autour d'un rectangle. */
function railing(w: number, d: number, h: number): THREE.Group {
  const g = new THREE.Group();
  const iron = new THREE.MeshStandardMaterial({ color: 0x15191a, metalness: 0.6, roughness: 0.5 });
  const bar = new THREE.CylinderGeometry(0.018, 0.018, h, 5);
  const bars: THREE.Matrix4[] = [];
  const side = (x0: number, z0: number, x1: number, z1: number) => {
    const L = Math.hypot(x1 - x0, z1 - z0), n = Math.round(L / 0.14);
    for (let k = 0; k <= n; k++) bars.push(new THREE.Matrix4().makeTranslation(x0 + (x1 - x0) * k / n, h / 2, z0 + (z1 - z0) * k / n));
    const rail = new THREE.Mesh(new THREE.BoxGeometry(L, 0.05, 0.05), iron);
    rail.position.set((x0 + x1) / 2, h, (z0 + z1) / 2);
    rail.rotation.y = -Math.atan2(z1 - z0, x1 - x0);
    g.add(rail);
  };
  const W = w / 2, D = d / 2;
  side(-W, -D, W, -D); side(W, -D, W, D); side(W, D, -W, D); side(-W, D, -W, -D);
  const inst = new THREE.InstancedMesh(bar, iron, bars.length);
  bars.forEach((m, i) => inst.setMatrixAt(i, m));
  g.add(inst);
  return g;
}

// ---------- recettes ----------
export const LANDMARKS: LandmarkDef[] = [
  {
    // Lemot (1825) sur le piédestal de 1715, allégories du Rhône (est) et de la Saône (ouest) des frères Coustou.
    // Le roi regarde au nord (Robert de Cotte). Piédestal de marbre blanc, grille basse.
    title: 'Statue équestre de Louis XIV', lat: 45.7578371, lon: 4.8321925, heading: 0,
    async build(part) {
      const g = new THREE.Group();
      const marbre = stone('marbre'), granit = stone('granit');
      g.add(block(10.5, 0.35, 15, 0, granit));
      g.add(railing(9.5, 14, 1.1).translateY(0.35));
      const ped = stack([[4.6, 0.5, 8.6], [4.2, 0.35, 8.2], [3.6, 3.6, 7.6], [4.0, 0.25, 8.0], [4.4, 0.4, 8.4]], marbre, 0.35);
      g.add(ped.group);
      // Ressauts latéraux portant les allégories assises.
      for (const s of [1, -1]) g.add(block(1.4, 1.0, 3.6, 0.35, marbre, s * 2.9, 0));
      const [rider, rhone, saone] = await Promise.all([part('part-cavalier'), part('part-assis'), part('part-assis')]);
      g.add(place(finish(rider, BRONZE), ped.top, 180));
      g.add(place(finish(rhone, BRONZE), 1.35, 90, 2.9, 0, 0.85)); // Rhône à l'est
      g.add(place(finish(saone, BRONZE), 1.35, -90, -2.9, 0, 0.85)); // Saône à l'ouest
      return g;
    },
  },
  {
    // Textor (1888) : Ampère assis, piédestal de pierre orné de lions.
    title: 'Statue de Monsieur Ampère', lat: 45.7531458, lon: 4.8288284, heading: 180,
    async build(part) {
      const g = new THREE.Group();
      const p = stone('calcaire');
      g.add(block(5.2, 0.3, 5.2, 0, stone('granit')));
      const ped = stack([[3.4, 0.6, 3.4], [3.0, 0.3, 3.0], [2.5, 2.4, 2.5], [2.9, 0.3, 2.9]], p, 0.3);
      g.add(ped.group);
      const [fig, l1, l2] = await Promise.all([part('part-assis'), part('part-lion'), part('part-lion')]);
      g.add(place(finish(fig, BRONZE), ped.top, 180, 0, 0, 0.8));
      g.add(place(finish(l1, STONE_FIG), 0.9, -90, -1.3, -1.9, 0.9));
      g.add(place(finish(l2, STONE_FIG), 0.9, -90, 1.3, -1.9, 0.9));
      return g;
    },
  },
  {
    // Statue de pierre d'Élie Ottavy (1947), 2,80 m, sur haut piédestal au centre de la place de la Croix-Rousse.
    title: 'Statue de Joseph Marie Jacquard', lat: 45.77452, lon: 4.83171, heading: 180,
    async build(part) {
      const g = new THREE.Group();
      const p = stone('pierre');
      const ped = stack([[3.2, 0.4, 3.2], [2.6, 0.5, 2.6], [1.9, 2.6, 1.9], [2.3, 0.35, 2.3]], p);
      g.add(ped.group);
      g.add(place(finish(await part('part-debout'), STONE_FIG), ped.top, 90));
      return g;
    },
  },
  {
    // Christiane Guillaubey (2000) : Saint-Exupéry assis au sommet d'une colonne de marbre blanc (> 5 m),
    // le Petit Prince debout derrière lui ; statue en cuivre.
    title: 'Saint-Exupéry et le Petit Prince', lat: 45.7574332, lon: 4.8299141, heading: 90,
    async build(part) {
      const g = new THREE.Group();
      const m = stone('marbre');
      g.add(block(1.8, 0.9, 1.8, 0, m));
      const col = lathe([[0, 0], [0.62, 0], [0.62, 0.25], [0.5, 0.35], [0.46, 0.5], [0.42, 4.6], [0.55, 4.75], [0.7, 4.9], [0.7, 5.1], [0, 5.1]], m);
      col.position.y = 0.9;
      g.add(col);
      const [ex, prince] = await Promise.all([part('part-assis'), part('part-debout')]);
      g.add(place(finish(ex, VERDIGRIS), 6.0 - 0.15, 180, 0, 0.05, 0.5));
      g.add(place(finish(prince, VERDIGRIS), 6.0, 90, 0.35, 0.45, 0.34));
      return g;
    },
  },
  {
    // Peynot et Blavette (1889-1890) : la République en bronze (7,5 m) tenant un lion et un rameau d'olivier,
    // sur un haut piédestal de pierre (allégories latérales déposées en 1975).
    title: 'À la gloire de la République', lat: 45.7506743, lon: 4.8281689, heading: 0,
    async build(part) {
      const g = new THREE.Group();
      const p = stone('calcaire');
      const ped = stack([[9, 0.5, 9], [7.4, 1.2, 7.4], [6.6, 0.5, 6.6], [4.6, 6.2, 4.6], [5.4, 0.6, 5.4], [4.2, 1.4, 4.2], [4.6, 0.3, 4.6]], p);
      g.add(ped.group);
      g.add(place(finish(await part('part-allegorie'), BRONZE), ped.top, 180));
      return g;
    },
  },
  {
    // Bartholdi (1889-1892) : char de la France (Marianne) tiré par quatre chevaux-fleuves, sur un rocher
    // au centre d'un bassin de 15 m ; plomb sur armature de fer, 4,85 m de haut.
    title: 'Fontaine Bartholdi', lat: 45.7676311, lon: 4.8334608, heading: 0,
    async build(part) {
      const g = new THREE.Group();
      const lead = new THREE.MeshStandardMaterial({ color: LEAD.color, metalness: LEAD.metalness, roughness: LEAD.roughness });
      const water = new THREE.MeshStandardMaterial({ color: 0x2f4c52, metalness: 0.2, roughness: 0.08, transparent: true, opacity: 0.85 });
      g.add(lathe([[0, 0], [7.5, 0], [7.5, 0.75], [7.1, 0.75], [7.0, 0.3], [0, 0.3]], stone('granit'), 64));
      const w = new THREE.Mesh(new THREE.CircleGeometry(7.05, 64), water);
      w.rotation.x = -Math.PI / 2; w.position.y = 0.6;
      g.add(w);
      // Vasque supérieure et rocher central.
      g.add(lathe([[0, 0.3], [4.2, 0.3], [4.4, 0.9], [4.0, 1.05], [2.8, 1.2], [2.0, 2.0], [0, 2.0]], lead, 48));
      g.add(place(finish(await part('part-apollon'), LEAD), 1.6, 0, 0, 0, 0.8)); // ~9 m d'envergure
      return g;
    },
  },
];
