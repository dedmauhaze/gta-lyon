import * as THREE from 'three/webgpu';
import { pass, mrt, output, emissive, normalView, vec2, vec3, vec4, mix, min, max, exp, pow, dot, normalize, uniform, positionWorld, cameraPosition, fog as fogNodeFn, float, convertToTexture, screenUV, screenSize } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { nightFactor, sunDirU } from './materials.ts';

export type Quality = 'low' | 'medium' | 'high';

const SHADOW_RANGE = 70;
/** Reflets en espace écran : qualité haute uniquement (forçables avec ?ssr=1, désactivables avec ?ssr=0). */
const SSR_PARAM = new URLSearchParams(location.search).get('ssr');
/** Ombres en cascades (qualité haute), désactivables avec ?csm=0. */
const CSM_ON = new URLSearchParams(location.search).get('csm') !== '0';

/** Masque flou : c + k·(4c − voisins), borné pour éviter les halos. */
function sharpen(node: any, k: number) {
  const tex = convertToTexture(node);
  const px = vec2(1, 1).div(screenSize);
  const c = tex.sample(screenUV);
  const n = tex.sample(screenUV.add(vec2(0, px.y)));
  const s = tex.sample(screenUV.sub(vec2(0, px.y)));
  const e = tex.sample(screenUV.add(vec2(px.x, 0)));
  const w = tex.sample(screenUV.sub(vec2(px.x, 0)));
  const edge = c.rgb.mul(4).sub(n.rgb).sub(s.rgb).sub(e.rgb).sub(w.rgb).clamp(-0.12, 0.12);
  return vec4(c.rgb.add(edge.mul(k)).clamp(0, 1), 1);
}

/** Rendu : renderer WebGPU (repli WebGL2 automatique), ciel physique, soleil, ombres, post-traitement. */
export class Renderer {
  readonly renderer: THREE.WebGPURenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(62, 1, 0.3, 4000);
  readonly sun = new THREE.DirectionalLight(0xffffff, 3);
  readonly hemi = new THREE.HemisphereLight(0xbfd6ff, 0x6b5a48, 0.6);
  readonly sky = new SkyMesh();
  private pipeline!: THREE.RenderPipeline;
  private csm: CSMShadowNode | null = null;
  private csmActive: boolean | null = null;
  private pmrem!: THREE.PMREMGenerator;
  private envScene = new THREE.Scene();
  private envSky = new SkyMesh();
  private envTarget: THREE.RenderTarget | null = null;
  private lastEnvHour = -99;
  readonly sunDir = new THREE.Vector3();
  private readonly fogColor = uniform(new THREE.Color(0xc8d4de));
  private readonly fogSunColor = uniform(new THREE.Color(0xf0c890));
  private readonly fogSunDir = uniform(new THREE.Vector3(0, 1, 0));
  private readonly fogNear = uniform(380);
  private readonly fogFar = uniform(1700);
  hour = 15;
  quality: Quality = 'medium';
  backendName = '';
  /** Rendu photoréaliste (photomaillage) : tone mapping neutre, brouillard plus lointain. */
  photo = false;
  /** Teinte appliquée au photomaillage (éclairage déjà « cuit » dans les photos) selon l'heure. */
  readonly photoTint = new THREE.Color(1, 1, 1);

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGPURenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
  }

  async init() {
    await this.renderer.init();
    const backend = (this.renderer as unknown as { backend: { isWebGPUBackend?: boolean } }).backend;
    this.backendName = backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2';

    this.sky.scale.setScalar(3500);
    this.sky.turbidity.value = 3.5;
    this.sky.rayleigh.value = 1.6;
    this.sky.mieCoefficient.value = 0.004;
    this.sky.mieDirectionalG.value = 0.8;
    this.sky.cloudCoverage.value = 0.35;
    this.sky.cloudDensity.value = 0.45;
    this.scene.add(this.sky);

    this.envSky.scale.setScalar(100);
    this.envSky.turbidity.value = 3.5;
    this.envSky.rayleigh.value = 1.6;
    this.envSky.cloudCoverage.value = 0.35;
    this.envScene.add(this.envSky);
    this.buildEnvCity();
    this.pmrem = new THREE.PMREMGenerator(this.renderer);

    this.sun.castShadow = true;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.05;
    this.scene.add(this.sun, this.sun.target, this.hemi);

    this.scene.fog = new THREE.Fog(0xc8d4de, 300, 1150);
    // Perspective aérienne : brume exponentielle (plus de « mur » linéaire), plus légère en hauteur (les sommets des
    // tours en sortent), teintée par le soleil dans sa direction (halo chaud au couchant, bleu à l'opposé).
    const toFrag = positionWorld.sub(cameraPosition);
    const dist = toFrag.length();
    const k = float(2.3).div(this.fogFar.sub(this.fogNear));
    const heightAtt = exp(max(positionWorld.y.sub(cameraPosition.y).sub(15), 0).mul(-0.006));
    const factor = float(1).sub(exp(max(dist.sub(this.fogNear.mul(0.35)), 0).mul(k).negate())).mul(heightAtt).clamp(0, 0.97);
    const sunAmt = pow(max(dot(normalize(toFrag), this.fogSunDir), 0), 6);
    const col = mix(this.fogColor, this.fogSunColor, sunAmt.mul(0.85));
    (this.scene as unknown as { fogNode: unknown }).fogNode = fogNodeFn(col, factor);

    this.setQuality(this.quality);
    this.resize();
    addEventListener('resize', () => this.resize());
  }

  setQuality(q: Quality) {
    this.quality = q;
    const dpr = Math.min(devicePixelRatio, q === 'high' ? 2 : q === 'medium' ? 1.5 : 1);
    this.renderer.setPixelRatio(dpr);
    // Qualité haute : ombres en cascades (3 × 2048) jusqu'à 450 m — les immeubles lointains projettent aussi
    // leurs ombres sur les rues ; sinon une seule carte centrée sur la voiture (70 m).
    const csm = q === 'high' && CSM_ON;
    const size = csm ? 2048 : q === 'medium' ? 2048 : 1024;
    this.sun.shadow.mapSize.set(size, size);
    this.sun.shadow.map?.setSize(size, size);
    if (this.csmActive !== null && this.csmActive !== csm) {
      // Changement de type d'ombre en cours de partie : Three.js garde le nœud d'ombre déjà construit tant que la
      // lumière n'est pas « libérée » ; on le force à le reconstruire (le CSM libéré sera recréé si besoin).
      this.sun.dispatchEvent({ type: 'dispose' });
      if (!csm) this.csm = null;
    }
    this.csmActive = csm;
    if (csm && !this.csm) {
      this.csm = new CSMShadowNode(this.sun, { cascades: 3, maxFar: 450, mode: 'practical', lightMargin: 160 });
      this.csm.fade = true;
    }
    // `undefined` (pas `null`) : Three.js n'utilise l'ombre standard que si la propriété est absente.
    (this.sun.shadow as unknown as { shadowNode?: unknown }).shadowNode = csm ? this.csm! : undefined;
    const cam = this.sun.shadow.camera;
    cam.left = cam.bottom = -SHADOW_RANGE;
    cam.right = cam.top = SHADOW_RANGE;
    cam.near = 1;
    cam.far = 600;
    cam.updateProjectionMatrix();
    this.buildPipeline();
    this.resize();
  }

  setPhotoMode(on: boolean) {
    this.photo = on;
    // Tone mapping neutre : les couleurs des photos restent quasi identiques (ACES les assombrit et les désature).
    this.renderer.toneMapping = on ? THREE.NeutralToneMapping : THREE.ACESFilmicToneMapping;
    this.buildPipeline();
    this.setHour(this.hour);
  }

  private buildPipeline() {
    const scenePass = pass(this.scene, this.camera);
    const withAO = this.quality !== 'low';
    // `refl` : poids de réflexion en espace écran (Fresnel de l'eau, écrit par son mrtNode ; 0 ailleurs).
    scenePass.setMRT(withAO ? mrt({ output, emissive, normal: normalView, refl: float(0) }) : mrt({ output, emissive }));
    let color: any = scenePass.getTextureNode('output');
    if (withAO && SSR_PARAM !== '0' && (this.quality === 'high' || SSR_PARAM === '1')) {
      // Reflets en espace écran sur le Rhône et la Saône : quais, ponts et façades se reflètent dans l'eau.
      const reflW = scenePass.getTextureNode('refl').r;
      const ssrPass = ssr(color, scenePass.getTextureNode('depth'), scenePass.getTextureNode('normal') as any,
        { metalnessNode: reflW, roughnessNode: float(0.06), camera: this.camera });
      ssrPass.resolutionScale = this.quality === 'high' ? 0.75 : 0.5;
      ssrPass.maxDistance.value = 400;
      ssrPass.thickness.value = 1.5;
      ssrPass.quality.value = this.quality === 'high' ? 0.6 : 0.4;
      const r = ssrPass.getTextureNode().sample(screenUV);
      const hit = r.a.greaterThan(0.0001).select(float(1), float(0));
      color = vec4(color.rgb.mul(float(1).sub(reflW.mul(hit).mul(0.85))).add(r.rgb), color.a);
    }
    const glow = scenePass.getTextureNode('emissive');
    if (withAO) {
      // Occlusion ambiante (GTAO, demi-résolution) : pieds de façades, coins de rues, dessous des arbres et voitures.
      const aoPass = ao(scenePass.getTextureNode('depth'), scenePass.getTextureNode('normal'), this.camera);
      aoPass.resolutionScale = 0.5;
      aoPass.radius.value = 2.5;
      aoPass.scale.value = 1.1;
      // Débruitage (respectueux des arêtes) : sans lui, le GTAO à 16 échantillons laisse un grain visible sur les
      // surfaces lisses et claires (carrosseries, enduits).
      const aoClean = denoise(aoPass.getTextureNode(), scenePass.getTextureNode('depth'), scenePass.getTextureNode('normal'), this.camera);
      const occ = (aoClean as any).r;
      color = vec4(color.rgb.mul(mix(float(1), occ, 0.85)), color.a);
    }
    // Bloom sur la composante émissive (phares, vitrines) + un peu sur la scène (reflets du soleil).
    const bloomStrength = this.quality === 'low' ? 0 : 1;
    let out: any = color;
    if (bloomStrength) {
      out = color.add(bloom(glow, 0.9, 0.5, 0));
      // Halo des hautes lumières (ciel près du soleil, reflets sur les vitres et la carrosserie).
      if (this.quality === 'high' || this.quality === 'medium') {
        // Entrée bornée : le disque solaire (valeurs HDR énormes) délavait sinon la moitié de l'image face au soleil.
        out = out.add(bloom(vec4(min(color.rgb, vec3(2.5)), 1), 0.1, 0.5, 0.95));
      }
    }
    this.pipeline = new THREE.RenderPipeline(this.renderer);
    // Anti-crénelage FXAA appliqué après tone mapping (sortie sRGB).
    this.pipeline.outputColorTransform = false;
    // Étalonnage : saturation légèrement relevée, tons chauds (rendu « carte postale »).
    const mapped = THREE.TSL.renderOutput(out);
    const lum = THREE.TSL.luminance(mapped.rgb);
    const graded = vec4(mix(vec4(lum, lum, lum, 1).rgb, mapped.rgb, 1.18).mul(THREE.TSL.vec3(1.03, 1.0, 0.96)).clamp(0, 1), 1);
    const aa = this.quality === 'low' ? graded : fxaa(vec4(graded));
    // Accentuation de netteté (masque flou sur 4 voisins) : rend les textures du photomaillage plus nettes.
    this.pipeline.outputNode = this.photo && this.quality !== 'low' ? sharpen(aa, this.quality === 'high' ? 0.45 : 0.35) : aa;
  }

  resize() {
    const w = this.canvas.clientWidth || innerWidth, h = this.canvas.clientHeight || innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Heure (0–24) → position du soleil, couleurs, brouillard, environnement. */
  setHour(hour: number) {
    this.hour = ((hour % 24) + 24) % 24;
    const dayT = (this.hour - 6) / 12; // 0 au lever, 1 au coucher
    const elev = Math.sin(dayT * Math.PI) * 62 * (Math.PI / 180); // négatif la nuit
    const azim = (90 + dayT * 180) * (Math.PI / 180); // est → sud → ouest
    this.sunDir.set(Math.sin(azim) * Math.cos(elev), Math.sin(elev), -Math.cos(azim) * Math.cos(elev)).normalize();
    this.sky.sunPosition.value.copy(this.sunDir);
    this.envSky.sunPosition.value.copy(this.sunDir);

    const day = THREE.MathUtils.smoothstep(this.sunDir.y, -0.08, 0.12);
    const golden = 1 - THREE.MathUtils.smoothstep(this.sunDir.y, 0.08, 0.45);
    const sunColor = new THREE.Color(1, 0.97, 0.92).lerp(new THREE.Color(1, 0.66, 0.38), golden);
    this.sun.color.copy(sunColor);
    // Soleil franc et ombres marquées, ciel plus discret : contraste lumière/ombre « carte postale ».
    this.sun.intensity = (3.4 + 0.8 * golden) * day;
    this.hemi.intensity = 0.1 + 0.24 * day;
    this.hemi.color.set(0x8fa6cc).lerp(new THREE.Color(0xd4dcf0), day);
    nightFactor.value = 1 - THREE.MathUtils.smoothstep(this.sunDir.y, -0.1, 0.06);
    sunDirU.value.copy(this.sunDir);

    const fog = this.scene.fog as THREE.Fog;
    // Brume atmosphérique : les lointains se fondent dans le ciel (perspective aérienne).
    fog.near = this.photo ? 600 : 380;
    fog.far = this.photo ? 3200 : 1700;
    const dayFog = new THREE.Color(0xc5d2dc).lerp(new THREE.Color(0xe0b79a), golden * 0.7);
    fog.color.copy(new THREE.Color(0x0d1320).lerp(dayFog, day));
    this.fogColor.value.copy(fog.color).lerp(new THREE.Color(0xb4c6d8), 0.35 * day * (1 - golden));
    this.fogSunColor.value.copy(new THREE.Color(0x0d1320).lerp(new THREE.Color(0xf2d2a8).lerp(new THREE.Color(0xf5b878), golden), day));
    this.fogSunDir.value.copy(this.sunDir);
    this.fogNear.value = fog.near;
    this.fogFar.value = fog.far;
    // Même exposition dans les deux modes : les bâtiments éclairés (hybride) restent cohérents ; le photomaillage est compensé par sa teinte.
    this.renderer.toneMappingExposure = 0.6 + 0.35 * day;
    // Photos prises en plein jour d'été : on les ramène à leur luminosité d'origine le jour,
    // on les réchauffe au couchant et on les assombrit (teinte bleutée) la nuit.
    const photoDay = new THREE.Color(1, 1, 1).lerp(new THREE.Color(1, 0.78, 0.6), golden * 0.55).multiplyScalar(1 - 0.25 * golden);
    this.photoTint.setRGB(0.07, 0.08, 0.13).lerp(photoDay, day).multiplyScalar(1 / this.renderer.toneMappingExposure);

    if (Math.abs(this.hour - this.lastEnvHour) > 0.25) this.updateEnvironment();
  }

  /** Matériaux très réfléchissants (carrosserie, vitres) : environnement à pleine intensité. */
  readonly envListeners: ((t: THREE.Texture) => void)[] = [];
  private envCity: { ground: THREE.MeshBasicMaterial; walls: THREE.MeshBasicMaterial; lit: THREE.MeshBasicMaterial } | null = null;

  /**
   * Horizon urbain simplifié pour les reflets : sol, rangées d'immeubles et façades éclairées par le soleil.
   * Sans lui, carrosseries et vitres ne reflètent que le ciel (rendu « plastique »).
   */
  private buildEnvCity() {
    const ground = new THREE.MeshBasicMaterial({ color: 0x3a3835, side: THREE.DoubleSide, fog: false });
    const walls = new THREE.MeshBasicMaterial({ color: 0x8a7a68, fog: false });
    const lit = new THREE.MeshBasicMaterial({ color: 0xd8b890, fog: false });
    const disc = new THREE.Mesh(new THREE.CircleGeometry(90, 32), ground);
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = -2;
    this.envScene.add(disc);
    const box = new THREE.BoxGeometry(1, 1, 1);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let k = 0; k < 64; k++) {
      const a = (k / 64) * Math.PI * 2 + rnd() * 0.05;
      const r = 30 + rnd() * 25;
      const h = 8 + rnd() * 18;
      // Façades tournées vers le soleil couchant (ouest) plus claires.
      const m = new THREE.Mesh(box, Math.cos(a) < -0.2 ? lit : walls);
      m.scale.set(14 + rnd() * 10, h, 10);
      m.position.set(Math.cos(a) * r, h / 2 - 2, Math.sin(a) * r);
      m.rotation.y = -a;
      this.envScene.add(m);
    }
    this.envCity = { ground, walls, lit };
  }

  private updateEnvironment() {
    this.lastEnvHour = this.hour;
    if (this.envCity) {
      const day = THREE.MathUtils.smoothstep(this.sunDir.y, -0.08, 0.12);
      const golden = 1 - THREE.MathUtils.smoothstep(this.sunDir.y, 0.08, 0.45);
      const k = 0.06 + 0.94 * day;
      this.envCity.ground.color.setRGB(0.22, 0.21, 0.2).multiplyScalar(k);
      this.envCity.walls.color.setRGB(0.42, 0.38, 0.34).multiplyScalar(k);
      this.envCity.lit.color.setRGB(0.95, 0.78, 0.58).lerp(new THREE.Color(1.3, 0.8, 0.5), golden).multiplyScalar(k * 1.3);
    }
    const target = this.pmrem.fromScene(this.envScene, 0.02);
    this.envTarget?.dispose();
    this.envTarget = target;
    this.scene.environment = target.texture;
    for (const f of this.envListeners) f(target.texture);
    this.scene.environmentIntensity = 0.05 + 0.3 * Math.max(0, Math.min(1, this.sunDir.y * 4 + 0.3));
  }

  /** Cadre la caméra d'ombre du soleil autour de la cible, calée sur la grille de texels (pas de scintillement). */
  updateSun(focus: THREE.Vector3) {
    const texel = (SHADOW_RANGE * 2) / this.sun.shadow.mapSize.x;
    const sx = Math.round(focus.x / texel) * texel, sz = Math.round(focus.z / texel) * texel;
    this.sun.target.position.set(sx, focus.y, sz);
    const dir = this.sunDir.y > 0.02 ? this.sunDir : new THREE.Vector3(0.3, 1, 0.2).normalize();
    this.sun.position.set(sx + dir.x * 300, focus.y + dir.y * 300, sz + dir.z * 300);
    this.sun.target.updateMatrixWorld();
    this.sky.position.copy(this.camera.position);
  }

  render() {
    this.pipeline.render();
  }
}
