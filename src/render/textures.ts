import * as THREE from 'three/webgpu';

/**
 * Matériaux CC0 d'ambientCG (public/textures/, voir scripts/fetch-textures.sh). `wall` et `facade` sont des atlas
 * (plusieurs matériaux par image, voir sampleAtlas dans materials.ts).
 * Préchargés au démarrage (loadTextures) avant la création des matériaux. Un fichier absent est remplacé
 * par un pixel neutre : le rendu reste correct, simplement sans ce détail.
 */
export type MatName = 'plaster' | 'stone' | 'wall' | 'facade' | 'asphalt' | 'paving' | 'cobble' | 'leaves' | 'bark' | 'grass' | 'roof' | 'ashlar';
export type MapKind = 'color' | 'normal' | 'roughness' | 'opacity';

const MATS: MatName[] = ['plaster', 'stone', 'wall', 'facade', 'asphalt', 'paving', 'cobble', 'leaves', 'bark', 'grass', 'roof', 'ashlar'];
const KINDS: MapKind[] = ['color', 'normal', 'roughness'];
/** Cartes d'opacité : seulement pour les feuillages. */
const OPACITY: MatName[] = ['leaves'];
const NEUTRAL: Record<MapKind, number[]> = { color: [128, 128, 128], normal: [128, 128, 255], roughness: [200, 200, 200], opacity: [255, 255, 255] };

const cache = new Map<string, THREE.Texture>();

function neutral(kind: MapKind): THREE.Texture {
  const [r, g, b] = NEUTRAL[kind];
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = kind === 'color' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

/** Charge toutes les textures (délai max `timeoutMs`, puis repli neutre pour celles qui manquent). */
export async function loadTextures(anisotropy: number, timeoutMs = 15000): Promise<number> {
  const loader = new THREE.TextureLoader();
  let ok = 0;
  const jobs: [MatName, MapKind][] = [...MATS.flatMap((m) => KINDS.map((k) => [m, k] as [MatName, MapKind])), ...OPACITY.map((m) => [m, 'opacity'] as [MatName, MapKind])];
  await Promise.all(jobs.map(async ([m, k]) => {
    const key = `${m}_${k}`;
    try {
      const t = await Promise.race([
        loader.loadAsync(`/textures/${key}.jpg`),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('délai dépassé')), timeoutMs)),
      ]);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.colorSpace = k === 'color' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.anisotropy = anisotropy;
      cache.set(key, t);
      ok++;
    } catch (err) {
      console.warn('[textures] absente :', key, err);
      cache.set(key, neutral(k));
    }
  }));
  return ok;
}

export function tex(name: MatName, kind: MapKind): THREE.Texture {
  const key = `${name}_${kind}`;
  let t = cache.get(key);
  if (!t) { t = neutral(kind); cache.set(key, t); }
  return t;
}
