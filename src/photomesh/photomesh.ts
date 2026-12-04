import * as THREE from 'three/webgpu';
import { abs, cameraPosition, cross, dFdx, dFdy, float, mix, mx_noise_float, normalize, output, positionWorld, smoothstep, vec3, vec4 } from 'three/tsl';
import { lonLatToLocal } from '../geo.ts';
import { WORLD_BOUNDS } from '../config.ts';
import type { Quality } from '../render/renderer.ts';
import type { PhotoRequest, PhotoResponse } from './photoWorker.ts';
import { GEOID_OFFSET, indexUri, regionToBox, type Box, type PhotoIndex, type RawTile } from './tileset.ts';

type State = 'none' | 'loading' | 'ready' | 'failed';

interface PNode {
  id: number;
  box: Box;
  ge: number;
  /** Contenu b3dm (null : nœud sans contenu). */
  url: string | null;
  /** Sous-tileset à greffer avant de pouvoir afficher / raffiner ce nœud. */
  extUrl: string | null;
  extState: 'none' | 'loading' | 'failed';
  children: PNode[];
  state: State;
  obj: THREE.Mesh[] | null;
  lastUsed: number;
}

interface Want { n: PNode; pri: number }

/** Réglages par niveau de qualité : seuil d'erreur écran (px), erreur géométrique minimale, budget de tuiles, texture max. */
const SETTINGS: Record<Quality, { sse: number; minGE: number; budget: number; maxTex: number; inFlight: number }> = {
  // minGE 1.2 ≈ tuiles de 70 m (~7 cm/pixel) ; 0.6 ≈ 35 m (~3,5 cm/pixel). Les feuilles (18 m) sont inutiles en conduite.
  low: { sse: 40, minGE: 2.4, budget: 120, maxTex: 512, inFlight: 4 },
  medium: { sse: 28, minGE: 0.3, budget: 220, maxTex: 1024, inFlight: 6 },
  high: { sse: 18, minGE: 0.3, budget: 360, maxTex: 1024, inFlight: 8 },
};

/** Mailles grossières (vues de loin) : texture réduite pour économiser la mémoire vidéo. */
const COARSE_GE = 2.4;
/** Distance (m) à laquelle le seuil d'erreur écran double. */
const HORIZON = 500;
/** Au-delà (m), plus de raffinement : le brouillard masque les détails. */
const MAX_REFINE_DIST = 2500;

/**
 * Micro-détail procédural appliqué près de la caméra : grain d'enrobé / de dalles au sol, d'enduit sur les murs.
 * Les photos (5,5 cm/pixel) paraissent floues vues à hauteur de rue ; ce grain fin redonne de la netteté perçue.
 */
const DETAIL = (() => {
  const p = positionWorld;
  const n = normalize(cross(dFdx(p), dFdy(p)));
  const ground = smoothstep(0.75, 0.9, abs(n.y));
  const near = float(1).sub(smoothstep(12, 55, p.distance(cameraPosition)));
  const g1 = mx_noise_float(p.mul(9)).mul(0.07);
  const g2 = mx_noise_float(p.mul(31)).mul(0.05);
  const wall = mx_noise_float(p.mul(vec3(6, 14, 6))).mul(0.045);
  const detail = float(1).add(mix(wall, g1.add(g2), ground).mul(near));
  return vec4(output.rgb.mul(detail), output.a);
})();

const tmpBox = new THREE.Box3();
const ZERO = vec3(0, 0, 0);
const tmpMat = new THREE.Matrix4();
const rayc = new THREE.Raycaster();

/**
 * Streaming du photomaillage 3D Grand Lyon (3D Tiles, raffinement REPLACE).
 * Sélection par erreur écran, chargement du grossier vers le fin, jamais de trou (le parent reste affiché
 * tant que tous ses enfants ne sont pas prêts), cache LRU borné.
 */
export class PhotoMesh {
  readonly group = new THREE.Group();
  enabled = true;
  /** Hauteur ellipsoïdale − altitude NGF (m), recalée en jeu sur les routes. */
  offset = GEOID_OFFSET;
  failed = false;
  /** Vrai quand la vue courante est entièrement couverte au niveau de détail visé et que rien n'est en attente. */
  settled = false;
  bytes = 0;
  quality: Quality = 'medium';

  private root: PNode | null = null;
  private nodes: PNode[] = [];
  private workers: Worker[] = [];
  private nextWorker = 0;
  private loading = 0;
  private extLoading = 0;
  private frame = 0;
  private sel: PNode[] = [];
  private shown: PNode[] = [];
  private wants: Want[] = [];
  private extWants: Want[] = [];
  private loaded = new Set<PNode>();
  private materials = new Set<THREE.MeshBasicNodeMaterial>();
  private frustum = new THREE.Frustum();
  private cam = new THREE.Vector3();
  private K = 1;
  private tint = new THREE.Color(1, 1, 1);

  constructor(private anisotropy: number) {
    this.group.name = 'photomesh';
    const n = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 2));
    for (let k = 0; k < n; k++) {
      const w = new Worker(new URL('./photoWorker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (ev: MessageEvent<PhotoResponse>) => this.onMessage(ev.data);
      this.workers.push(w);
    }
  }

  /** Charge l'index de la pyramide (précalculé, sinon construit depuis la source). */
  init(): Promise<boolean> {
    this.initPromise ??= this.load();
    return this.initPromise;
  }

  private initPromise: Promise<boolean> | null = null;

  private async load(): Promise<boolean> {
    try {
      let index: PhotoIndex | null = null;
      try {
        const res = await fetch('/photomesh/index.json');
        if (res.ok && res.headers.get('content-type')?.includes('json')) index = await res.json();
      } catch { /* index absent : repli */ }
      if (!index) index = await this.indexFromWorker();
      this.buildTree(index);
      return true;
    } catch (err) {
      console.warn('[photomaillage] indisponible', err);
      this.failed = true;
      return false;
    }
  }

  private indexFromWorker(): Promise<PhotoIndex> {
    const [x0, z1] = lonLatToLocal(WORLD_BOUNDS.west, WORLD_BOUNDS.south);
    const [x1, z0] = lonLatToLocal(WORLD_BOUNDS.east, WORLD_BOUNDS.north);
    const w = new Worker(new URL('./photoWorker.ts', import.meta.url), { type: 'module' });
    return new Promise((resolve, reject) => {
      w.onmessage = (ev: MessageEvent<PhotoResponse>) => {
        w.terminate();
        if (ev.data.type === 'index' && ev.data.index) resolve(ev.data.index);
        else reject(new Error(ev.data.type === 'index' ? ev.data.message : 'réponse inattendue'));
      };
      w.postMessage({ type: 'index', bounds: { x0, z0, x1, z1 } } satisfies PhotoRequest);
    });
  }

  private makeNode(box: Box, ge: number, url: string | null, extUrl: string | null): PNode {
    const n: PNode = { id: this.nodes.length, box, ge, url, extUrl, extState: 'none', children: [], state: 'none', obj: null, lastUsed: -1 };
    this.nodes.push(n);
    return n;
  }

  private buildTree(index: PhotoIndex) {
    const a = index.n;
    let p = 0;
    const read = (): PNode => {
      const box = { x0: a[p], z0: a[p + 1], x1: a[p + 2], z1: a[p + 3], y0: a[p + 4], y1: a[p + 5] };
      const ge = a[p + 6];
      const uri = indexUri(index, a[p + 7]);
      const nk = a[p + 8];
      p += 9;
      const abs = uri ? new URL(uri, index.base).href : null;
      const isJson = !!abs && /\.json($|\?)/.test(abs);
      const node = this.makeNode(box, ge, isJson ? null : abs, isJson ? abs : null);
      for (let k = 0; k < nk; k++) node.children.push(read());
      return node;
    };
    this.root = read();
  }

  /** Greffe un sous-tileset sur le nœud qui le référence. */
  private async graft(n: PNode) {
    const url = n.extUrl!;
    n.extState = 'loading';
    this.extLoading++;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { root: RawTile };
      const conv = (t: RawTile): PNode => {
        const uri = t.content?.uri ?? t.content?.url;
        const abs = uri ? new URL(uri, url).href : null;
        const isJson = !!abs && /\.json($|\?)/.test(abs);
        const node = this.makeNode(regionToBox(t.boundingVolume.region ?? [0, 0, 0, 0, 0, 0]), t.geometricError, isJson ? null : abs, isJson ? abs : null);
        node.children = (t.children ?? []).map(conv);
        return node;
      };
      const sub = conv(json.root);
      n.url = sub.url;
      n.extUrl = sub.extUrl;
      n.children = sub.children;
      n.ge = sub.ge;
      n.extState = 'none';
    } catch (err) {
      console.warn('[photomaillage] sous-tileset', url, err);
      n.extState = 'failed';
    } finally {
      this.extLoading--;
    }
  }

  setTint(c: THREE.Color) {
    if (c.equals(this.tint)) return;
    this.tint.copy(c);
    for (const m of this.materials) m.color.copy(c);
  }

  /** Sélectionne et charge les tuiles visibles. À appeler à chaque image. */
  update(camera: THREE.PerspectiveCamera, viewportH: number) {
    this.group.visible = this.enabled && !this.failed;
    if (!this.root || !this.group.visible) return;
    const S = SETTINGS[this.quality];
    this.frame++;
    this.group.position.y = -this.offset;
    this.group.updateMatrixWorld();
    camera.updateMatrixWorld();
    this.frustum.setFromProjectionMatrix(tmpMat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    this.K = viewportH / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    this.cam.copy(camera.position);
    this.cam.y += this.offset;

    this.sel.length = 0;
    this.wants.length = 0;
    this.extWants.length = 0;
    const covered = this.visit(this.root, true, S.sse, S.minGE);

    for (const n of this.shown) if (n.obj) for (const m of n.obj) m.visible = false;
    for (const n of this.sel) if (n.obj) for (const m of n.obj) m.visible = true;
    this.shown = this.sel.slice();

    // Sous-tilesets (petits JSON) puis contenus, par priorité.
    this.extWants.sort((x, y) => x.pri - y.pri);
    for (const w of this.extWants) {
      if (this.extLoading >= 4) break;
      if (w.n.extState === 'none') void this.graft(w.n);
    }
    this.wants.sort((x, y) => x.pri - y.pri);
    for (const w of this.wants) {
      if (this.loading >= S.inFlight) break;
      this.request(w.n, w.n.ge >= COARSE_GE ? Math.min(512, S.maxTex) : S.maxTex);
    }
    this.settled = covered && this.wants.length === 0 && this.extWants.length === 0 && this.loading === 0;
    if (this.frame % 30 === 0) this.evict(S.budget);
  }

  private dist(b: Box): number {
    const c = this.cam;
    const dx = Math.max(b.x0 - c.x, 0, c.x - b.x1);
    const dy = Math.max(b.y0 - c.y, 0, c.y - b.y1);
    const dz = Math.max(b.z0 - c.z, 0, c.z - b.z1);
    return Math.hypot(dx, dy, dz);
  }

  private inFrustum(b: Box): boolean {
    tmpBox.min.set(b.x0, b.y0 - this.offset, b.z0);
    tmpBox.max.set(b.x1, b.y1 - this.offset, b.z1);
    return this.frustum.intersectsBox(tmpBox);
  }

  /** Renvoie vrai si la zone du nœud est entièrement couverte par la sélection. */
  private visit(n: PNode, inF: boolean, maxSSE: number, minGE: number): boolean {
    n.lastUsed = this.frame;
    const d = this.dist(n.box);
    if (n.extUrl) {
      if (n.extState === 'failed') return true;
      this.extWants.push({ n, pri: d * (inF ? 1 : 4) });
      return false;
    }
    const sse = (n.ge * this.K) / Math.max(d, 0.5);
    // Seuil plus tolérant au loin (horizon dans le brouillard) : beaucoup moins de tuiles pour une différence invisible.
    const refine = inF && n.children.length > 0 && sse > maxSSE * (1 + d / HORIZON) && n.ge > minGE && d < MAX_REFINE_DIST;
    if (!refine) return this.take(n, d, inF, true);

    const mark = this.sel.length;
    let covered = true;
    for (const c of n.children) {
      const cIn = this.inFrustum(c.box);
      const ok = cIn ? this.visit(c, true, maxSSE, minGE) : this.visitOut(c);
      covered = ok && covered;
    }
    if (covered) return true;
    // Enfants incomplets : on affiche ce niveau s'il est prêt (et on continue de charger les enfants).
    if (this.take(n, d, inF, false)) {
      this.sel.length = mark;
      if (n.obj) this.sel.push(n);
      return true;
    }
    return false;
  }

  private visitOut(n: PNode): boolean {
    n.lastUsed = this.frame;
    const d = this.dist(n.box);
    if (n.extUrl) {
      if (n.extState === 'failed') return true;
      this.extWants.push({ n, pri: d * 4 + 1e4 });
      return false;
    }
    return this.take(n, d, false, true);
  }

  /** Demande le contenu du nœud si besoin ; l'ajoute à la sélection s'il est prêt (`push`). */
  private take(n: PNode, d: number, inF: boolean, push: boolean): boolean {
    if (!n.url || n.state === 'failed') return true;
    if (n.state === 'ready') {
      if (push) this.sel.push(n);
      return true;
    }
    if (n.state === 'none') this.wants.push({ n, pri: ((d + 10) / Math.max(n.ge, 0.1)) * (inF ? 1 : 6) });
    return false;
  }

  private request(n: PNode, maxTex: number) {
    if (n.state !== 'none' || !n.url) return;
    n.state = 'loading';
    this.loading++;
    const w = this.workers[this.nextWorker++ % this.workers.length];
    w.postMessage({ type: 'tile', id: n.id, url: n.url, maxTex } satisfies PhotoRequest);
  }

  private onMessage(msg: PhotoResponse) {
    if (msg.type === 'index') return;
    const n = this.nodes[msg.id];
    this.loading--;
    if (msg.type === 'error') {
      console.warn('[photomaillage] tuile', n?.url, msg.message);
      if (n) n.state = 'failed';
      return;
    }
    this.bytes += msg.bytes;
    const meshes: THREE.Mesh[] = [];
    for (const p of msg.parts) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(p.position, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(p.uv, 2));
      geo.setIndex(new THREE.BufferAttribute(p.index, 1));
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      let map: THREE.Texture | null = null;
      if (p.image) {
        map = new THREE.Texture(p.image as unknown as HTMLImageElement);
        map.flipY = false;
        map.colorSpace = THREE.SRGBColorSpace;
        map.anisotropy = this.anisotropy;
        map.generateMipmaps = true;
        map.minFilter = THREE.LinearMipmapLinearFilter;
        map.wrapS = map.wrapT = THREE.ClampToEdgeWrapping;
        map.needsUpdate = true;
      }
      const mat = new THREE.MeshBasicNodeMaterial({ map, color: this.tint, side: THREE.DoubleSide });
      // Sortie émissive explicite (MRT du bloom) : sinon la variable n'est pas initialisée en WebGL.
      (mat as unknown as { emissiveNode: unknown }).emissiveNode = ZERO;
      // Grain de détail près de la caméra (graphe de nœuds partagé : un seul shader pour toutes les tuiles).
      mat.outputNode = DETAIL;
      this.materials.add(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(msg.center[0], msg.center[1], msg.center[2]);
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      mesh.userData.ge = n.ge;
      this.group.add(mesh);
      meshes.push(mesh);
    }
    n.obj = meshes;
    n.state = 'ready';
    // Bornes verticales réelles (celles de la pyramide sont approximatives).
    if (Number.isFinite(msg.minY)) { n.box.y0 = msg.minY; n.box.y1 = Math.max(msg.maxY, msg.minY + 1); }
    this.loaded.add(n);
  }

  private dispose(n: PNode) {
    for (const m of n.obj ?? []) {
      this.group.remove(m);
      m.geometry.dispose();
      const mat = m.material as THREE.MeshBasicNodeMaterial;
      (mat.map?.image as ImageBitmap | undefined)?.close?.();
      mat.map?.dispose();
      mat.dispose();
      this.materials.delete(mat);
    }
    n.obj = null;
    n.state = 'none';
    this.loaded.delete(n);
  }

  private evict(budget: number) {
    if (this.loaded.size <= budget) return;
    const old = [...this.loaded].filter((n) => n.lastUsed < this.frame).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const n of old) {
      if (this.loaded.size <= budget) break;
      this.dispose(n);
    }
  }

  /**
   * Recale la hauteur du maillage sur des points de chaussée connus (altitude NGF du jeu).
   * Renvoie l'écart médian corrigé, ou null si pas assez de mesures.
   */
  calibrate(points: number[][], gain = 1): number | null {
    const fine = this.shown.filter((n) => n.ge <= 2.6).flatMap((n) => n.obj ?? []);
    if (!fine.length) return null;
    this.group.updateMatrixWorld();
    const ray = new THREE.Raycaster();
    const down = new THREE.Vector3(0, -1, 0);
    const diffs: number[] = [];
    for (const [x, y, z] of points) {
      ray.set(new THREE.Vector3(x, y + 30, z), down);
      ray.far = 60;
      const hits = ray.intersectObjects(fine, false);
      if (!hits.length) continue;
      // Le point le plus bas sous ±6 m : ignore auvents, arbres et véhicules garés.
      const cands = hits.map((h) => h.point.y - y).filter((v) => Math.abs(v) < 6);
      if (cands.length) diffs.push(Math.min(...cands));
    }
    if (diffs.length < 3) return null;
    diffs.sort((a, b) => a - b);
    const med = diffs[Math.floor(diffs.length / 2)];
    this.offset += med * gain;
    return med;
  }

  /** Distance du premier impact du rayon avec le maillage fin affiché (anti-traversée de la caméra). */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, far: number): number | null {
    if (!this.group.visible) return null;
    const fine = this.shown.filter((n) => n.ge <= 2.6).flatMap((n) => n.obj ?? []);
    if (!fine.length) return null;
    rayc.set(origin, dir);
    rayc.near = 0.5;
    rayc.far = far;
    const hit = rayc.intersectObjects(fine, false)[0];
    return hit ? hit.distance : null;
  }

  stats() {
    return { loaded: this.loaded.size, shown: this.shown.length, loading: this.loading, mb: this.bytes / 1e6 };
  }
}
