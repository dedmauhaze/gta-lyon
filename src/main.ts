import * as THREE from 'three/webgpu';
import RAPIER from '@dimforge/rapier3d-compat';
import { Renderer, type Quality } from './render/renderer.ts';
import { TileManager } from './world/tileManager.ts';
import { ParkedCars } from './render/parked.ts';
import { Landmarks } from './render/landmarks.ts';
import { Car } from './game/car.ts';
import { Input } from './game/input.ts';
import { ChaseCamera } from './game/camera.ts';
import { EngineAudio } from './game/engineAudio.ts';
import { Minimap } from './ui/minimap.ts';
import { BigMap } from './ui/bigmap.ts';
import { Missions } from './missions/missions.ts';
import { nightFactor } from './render/materials.ts';
import { PhotoMesh } from './photomesh/photomesh.ts';
import { createBlobShadow } from './game/blobShadow.ts';
import { loadTextures } from './render/textures.ts';
import { Traffic } from './traffic/traffic.ts';
import { Monuments } from './world/monuments.ts';
import { Walker } from './game/walker.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/**
 * Point de départ : devant la porte des Enfants du Rhône (parc de la Tête d'Or, place du Général-Leclerc),
 * voiture tournée vers la grille. On se pose sur la chaussée la plus proche de ce point.
 */
const START = { x: 1000, z: -2148 };
const START_FACE = { x: 1025.6, z: -2164.6 };
const FIXED_DT = 1 / 60;
/** Attente maximale du photomaillage au démarrage (s) avant de laisser jouer quand même. */
const PHOTO_WAIT = 30;
/** Vitesse de marche du joueur à pied (m/s), pour le suivi de caméra. */
const WALK_SPEED = 1.45;

async function main() {
  const canvas = $<HTMLCanvasElement>('view');
  const loadingText = $('loading-text');
  const loadingFill = $('loading-fill');
  const setLoading = (txt: string, p: number) => {
    loadingText.textContent = txt;
    loadingFill.style.width = `${Math.round(p * 100)}%`;
  };

  setLoading('Démarrage du moteur physique…', 0.05);
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = FIXED_DT;

  setLoading('Initialisation du rendu…', 0.1);
  const r = new Renderer(canvas);
  try {
    await r.init();
  } catch (err) {
    setLoading("Votre navigateur ne prend en charge ni WebGPU ni WebGL 2.", 0);
    throw err;
  }
  const savedQuality = (() => { try { return localStorage.getItem('quality') as Quality | null; } catch { return null; } })();
  if (savedQuality && savedQuality !== r.quality) r.setQuality(savedQuality);
  r.setHour(Number(new URLSearchParams(location.search).get("h")) || 17.5);

  const anisotropy = r.renderer.getMaxAnisotropy?.() ?? 8;
  setLoading('Chargement des matériaux…', 0.12);
  await loadTextures(Math.min(anisotropy, 8));
  const tiles = new TileManager(world, RAPIER, anisotropy);
  r.scene.add(tiles.root);
  r.scene.add(tiles.vegetation.group);
  tiles.vegetation.quality = r.quality;
  const landmarks = new Landmarks();
  void landmarks.load().catch((err) => console.warn('[monuments] modèles indisponibles', err));
  void tiles.vegetation.load().catch((err) => console.warn('[végétation] modèles indisponibles', err));

  // Photomaillage 3D Grand Lyon : activé par défaut (désactivable avec P ou ?photo=0).
  const photo = new PhotoMesh(Math.min(anisotropy, 8));
  photo.quality = r.quality;
  r.scene.add(photo.group);
  const blob = createBlobShadow();
  r.scene.add(blob);
  const params = new URLSearchParams(location.search);
  // Ville reconstruite par défaut (style homogène) ; le photomaillage reste disponible avec P.
  const savedPhoto = (() => { try { return localStorage.getItem('photo-v2'); } catch { return null; } })();
  let photoOn = params.get('photo') === '1' || (params.get('photo') !== '0' && savedPhoto === '1');
  const setPhoto = (on: boolean) => {
    photoOn = on;
    photo.enabled = on;
    tiles.setPhotoMode(on);
    r.setPhotoMode(on);
    blob.visible = on;
    cam.restPitch = on ? 0.32 : 0.22;
  };

  const input = new Input();
  const car = new Car(world, RAPIER, r.scene);
  const carEnv = (t: THREE.Texture) => car.visual.setEnv?.(t, 0.12 + 0.9 * Math.max(0, Math.min(1, r.sunDir.y * 4 + 0.3)));
  r.envListeners.push(carEnv);
  void car.loadModel('/models/car.glb', r.scene).then(() => { if (r.scene.environment) carEnv(r.scene.environment); });
  car.place(START.x, 200, START.z, 0);
  car.setFrozen(true);
  const cam = new ChaseCamera(r.camera, canvas, world, RAPIER);
  // Joueur à pied (touche E : descendre / remonter).
  const walker = new Walker(world, RAPIER);
  r.scene.add(walker.root);
  void walker.load('/models/player.glb').catch((err) => console.warn('[piéton joueur] avatar indisponible', err));
  /** Voiture à l'arrêt quand le joueur est à pied : frein à main serré, moteur au ralenti. */
  const parkedInput = { throttle: 0, steer: 0, handbrake: true } as unknown as Input;
  cam.occluder = (o, d, len) => (photoOn ? photo.raycast(o, d, len) : null);
  setPhoto(photoOn);
  if (photoOn) {
    photo.init().then((ok) => { if (!ok) { setPhoto(false); toast('Ville photoréaliste indisponible : rendu procédural'); } });
  }
  // Population : voitures PNJ et piétons (désactivable avec ?traffic=0 ou la touche N).
  const traffic = new Traffic(world, RAPIER);
  const monuments = new Monuments(world, RAPIER);
  r.scene.add(monuments.group);
  monuments.load().catch((err) => console.warn('[monuments] indisponibles', err));
  traffic.enabled = params.get('traffic') !== '0';
  traffic.quality = r.quality;
  r.scene.add(traffic.group);
  void traffic.load();
  // Voitures garées : modèles détaillés de la circulation près de la caméra.
  const parked = new ParkedCars();
  parked.quality = r.quality;
  r.scene.add(parked.renderer.group);
  void parked.load('/models/npc-car.glb').catch((err) => console.warn('[stationnement] modèles indisponibles', err));
  const audio = new EngineAudio();
  const minimap = new Minimap($<HTMLCanvasElement>('minimap'));
  tiles.onTileChange = () => minimap.sync([...tiles.tiles.values()]);
  const bigmap = new BigMap(document.body);
  $('minimap').addEventListener('click', () => { if (started) bigmap.toggle(true); });
  // Missions : chapitres d'histoire de Lyon et lieux secrets (journal : touche J).
  const missions = new Missions($('hud'), {
    ground: (x, z) => {
      const hit = world.castRay(new RAPIER.Ray({ x, y: 600, z }, { x: 0, y: -1, z: 0 }), 1200, true, undefined, undefined, undefined, car.body);
      return hit ? 600 - hit.timeOfImpact : null;
    },
    setWaypoint: (p) => { bigmap.setWaypoint(p); if (p) void bigmap.load(); },
  });
  r.scene.add(missions.group);

  // ----- Chargement initial -------------------------------------------------
  let spawned = false;
  let started = false;
  let photoWait = 0;
  let calibrated = false;
  let calibTimer = 0;
  const startBtn = $<HTMLButtonElement>('start');
  const loading = $('loading');
  const hud = $('hud');

  function spawn(near: THREE.Vector3 | { x: number; z: number }) {
    const s = tiles.nearestSpawn(near.x, near.z);
    if (!s) return false;
    car.place(s[0], s[1], s[2], s[3]);
    cam.snap();
    return true;
  }
  /** Pose la voiture sur la chaussée au plus près de (x, z), tournée si possible vers `face`. */
  function placeOnRoad(x: number, z: number, face?: { x: number; z: number }) {
    const p = tiles.nearestRoadPoint(x, z);
    if (!p) return false;
    let h = p[3];
    if (face && Math.sin(h) * (face.x - p[0]) + Math.cos(h) * (face.z - p[2]) < 0) h += Math.PI;
    car.place(p[0], p[1], p[2], h);
    cam.snap();
    return true;
  }
  /**
   * Téléportation : pile sur le repère si le sol y est dégagé (hors bâtiment et hors de l'eau, à hauteur de la chaussée
   * voisine), sinon sur le point de chaussée le plus proche ; en dernier recours, point d'apparition classique.
   */
  function placeAtWaypoint(x: number, z: number) {
    const road = tiles.nearestRoadPoint(x, z);
    if (!road) return spawn({ x, z });
    const hit = world.castRay(new RAPIER.Ray({ x, y: 600, z }, { x: 0, y: -1, z: 0 }), 1200, true, undefined, undefined, undefined, car.body);
    const gy = hit ? 600 - hit.timeOfImpact : null;
    const dRoad = Math.hypot(road[0] - x, road[2] - z);
    if (gy !== null && dRoad > 2 && !tiles.blockedAt(x, z) && Math.abs(gy - road[1]) < Math.min(3, 1.5 + dRoad * 0.04)) {
      car.place(x, gy, z, road[3]);
    } else {
      car.place(road[0], road[1], road[2], road[3]);
    }
    cam.snap();
    return true;
  }

  // ----- À pied ------------------------------------------------------------
  const groundAt = (x: number, z: number, from = 600) => {
    const hit = world.castRay(new RAPIER.Ray({ x, y: from, z }, { x: 0, y: -1, z: 0 }), from + 600, true, undefined, undefined, undefined, walker.body);
    return hit ? from - hit.timeOfImpact : null;
  };
  /** Distance (m) à laquelle on peut remonter dans la voiture. */
  const ENTER_DIST = 3.2;
  function exitCar() {
    if (Math.abs(car.speed) > 4) { toast('Ralentissez pour descendre'); return; }
    const c = car.position;
    const f = new THREE.Vector3(0, 0, 1).applyQuaternion(car.quaternion).setY(0).normalize();
    const heading = Math.atan2(f.x, f.z);
    // Portière conducteur (gauche), sinon côté passager, sinon sur le toit.
    for (const side of [1, -1]) {
      const sx = f.z * side, sz = -f.x * side;
      const o = { x: c.x, y: c.y + 0.3, z: c.z };
      const hit = world.castRay(new RAPIER.Ray(o, { x: sx, y: 0, z: sz }), 1.9, true, undefined, undefined, undefined, car.body);
      if (hit) continue;
      const x = c.x + sx * 1.45 - f.x * 0.3, z = c.z + sz * 1.45 - f.z * 0.3;
      const y = groundAt(x, z, c.y + 2);
      if (y === null || Math.abs(y - c.y) > 2.5) continue;
      walker.setActive(true, x, y, z, heading);
      return;
    }
    walker.setActive(true, c.x, c.y + 1, c.z, heading);
  }
  function enterCar() {
    const d = walker.position.distanceTo(car.position);
    if (d > ENTER_DIST) { toast('Rapprochez-vous de votre voiture (E)'); return; }
    walker.setActive(false);
    // Voiture retournée pendant la promenade : on la remet sur ses roues.
    if (car.isFlipped()) spawn(car.position);
  }
  /** Position du joueur : la voiture, ou le personnage à pied. */
  const playerPos = () => (walker.active ? walker.position : car.position);

  // ----- Téléportation au repère (touche F ou bouton de la grande carte) ---
  /** Destination en cours de chargement : la voiture reste figée tant que la tuile n'est pas prête. */
  let teleport: { x: number; z: number; t: number } | null = null;
  const TELEPORT_TIMEOUT = 15;
  // Fondu au noir : masque l'attente du chargement (voiture figée au-dessus de la destination).
  const tpFade = $('tp-fade');
  function startTeleport() {
    const wp = bigmap.waypoint;
    if (!started || !spawned || teleport) return;
    if (!wp) { toast('Placez d’abord un repère sur la carte (Tab)'); return; }
    teleport = { x: wp.x, z: wp.z, t: 0 };
    if (walker.active) walker.setActive(false);
    bigmap.toggle(false);
    car.setFrozen(true);
    tpFade.classList.add('on');
    // Déplacement une fois l'écran noir, pour ne pas voir la voiture sauter en l'air.
    setTimeout(() => { if (teleport) car.place(teleport.x, 200, teleport.z, 0); }, 150);
  }
  function finishTeleport(): boolean {
    if (!teleport || teleport.t < 0.15 || !placeAtWaypoint(teleport.x, teleport.z)) return false;
    car.setFrozen(false);
    acc = 0;
    teleport = null;
    traffic.populate();
    // Repère libre atteint : on le retire ; ceux des missions sont gérés par les missions.
    if (!missions.active) bigmap.setWaypoint(null);
    // On laisse la voiture se poser avant de rendre l'image.
    setTimeout(() => tpFade.classList.remove('on'), 120);
    toast('Téléporté au repère');
    return true;
  }
  bigmap.onTeleport = startTeleport;

  startBtn.addEventListener('click', () => {
    started = true;
    loading.classList.add('done');
    hud.hidden = false;
    car.setFrozen(false);
    traffic.populate();
    audio.start();
    canvas.focus();
    missions.resume();
  });

  // ----- Interface ---------------------------------------------------------
  const speedEl = $('speed');
  const infoEl = $('info');
  const toastEl = $('toast');
  let toastTimer = 0;
  const toast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toastEl.hidden = true), 1800);
  };
  const qualities: Quality[] = ['low', 'medium', 'high'];
  const qualityLabel = { low: 'basse', medium: 'moyenne', high: 'haute' };

  // ----- Boucle -------------------------------------------------------------
  let last = performance.now();
  let acc = 0;
  let fps = 60, fpsAcc = 0, fpsFrames = 0;
  let flippedFor = 0;
  let prevHandbrake = false;
  const hintEl = $('prompt');
  const speedoEl = $('speedo');

  r.renderer.setAnimationLoop(() => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    fpsAcc += dt; fpsFrames++;
    if (fpsAcc > 0.5) { fps = fpsFrames / fpsAcc; fpsAcc = 0; fpsFrames = 0; }

    const pos = playerPos();
    tiles.update(teleport ? teleport.x : spawned ? pos.x : START.x, teleport ? teleport.z : spawned ? pos.z : START.z);
    if (teleport) {
      teleport.t += dt;
      // On attend la tuile visée et ses voisines (un parc peut n'avoir aucune route) ;
      // au bout du délai, on se pose sur la route chargée la plus proche.
      // Dès que la tuile visée est prête et qu'une route est proche, on part sans attendre les voisines.
      const here = tiles.isNearReady(teleport.x, teleport.z);
      const ns = here ? tiles.nearestRoadPoint(teleport.x, teleport.z, 150) : null;
      const close = ns !== null;
      const { ready, total } = tiles.readiness();
      if ((here && (close || ready === total)) || teleport.t > TELEPORT_TIMEOUT) finishTeleport();
    }
    const tileGroups = [...tiles.tiles.values()].map((t) => t.group);
    parked.update(tileGroups, r.camera.position.x, r.camera.position.z);
    tiles.vegetation.update(tileGroups, r.camera.position.x, r.camera.position.z);
    landmarks.update(tileGroups);

    if (!spawned) {
      const { ready, total } = tiles.readiness();
      setLoading(`Chargement du quartier… ${ready}/${total}`, 0.15 + 0.85 * (ready / total));
      // On attend la tuile de départ et ses voisines immédiates.
      if (ready >= Math.min(total, 5) && tiles.isNearReady(START.x, START.z) && (placeOnRoad(START.x, START.z, START_FACE) || spawn(START))) {
        spawned = true;
      }
    } else if (startBtn.hidden && !started) {
      // Ville photoréaliste : on attend que la vue de départ soit chargée au niveau de détail visé.
      photoWait += dt;
      const waiting = photoOn && !photo.failed && !photo.settled && photoWait < PHOTO_WAIT;
      if (waiting) {
        const st = photo.stats();
        setLoading(`Chargement de la ville photoréaliste… ${st.loaded} tuiles · ${st.mb.toFixed(0)} Mo`, Math.min(0.98, 0.5 + photoWait / PHOTO_WAIT / 2));
      } else {
        setLoading('Prêt', 1);
        startBtn.hidden = false;
        startBtn.focus();
      }
    }

    // Recalage vertical du photomaillage sur les chaussées (géoïde, écarts locaux).
    calibTimer -= dt;
    if (photoOn && spawned && photo.settled && calibTimer <= 0) {
      const d = photo.calibrate(tiles.roadSamples(pos.x, pos.z, 150, 24), calibrated ? 0.5 : 1);
      if (d !== null) calibrated = true;
      calibTimer = calibrated ? 4 : 0.5;
    }

    // Commandes.
    input.update(dt);
    if (input.hit('KeyF')) startTeleport();
    if (input.hit('KeyR') && spawned && !teleport) {
      if (walker.active) { const y = groundAt(pos.x, pos.z); if (y !== null) walker.setActive(true, pos.x, y, pos.z, walker.yaw); }
      else { spawn(pos); toast('Véhicule replacé'); }
    }
    if (input.hit('KeyE') && started && !teleport && !bigmap.open) {
      if (walker.active) enterCar(); else exitCar();
    }
    const jump = input.handbrake && !prevHandbrake;
    prevHandbrake = input.handbrake;
    if (input.hit('KeyC')) { cam.mode = cam.mode === 'chase' ? 'hood' : 'chase'; }
    if (input.hit('KeyT')) { r.setHour(r.hour + 3); toast(`Heure : ${Math.floor(r.hour)} h`); }
    if (input.hit('KeyG')) {
      const q = qualities[(qualities.indexOf(r.quality) + 1) % qualities.length];
      r.setQuality(q);
      photo.quality = q;
      traffic.quality = q;
      parked.quality = q;
      tiles.vegetation.quality = q;
      try { localStorage.setItem('quality', q); } catch { /* stockage indisponible */ }
      toast(`Qualité ${qualityLabel[q]}`);
    }
    if (input.hit('KeyP')) {
      if (photo.failed) toast('Ville photoréaliste indisponible');
      else {
        setPhoto(!photoOn);
        if (photoOn) void photo.init();
        try { localStorage.setItem('photo-v2', photoOn ? '1' : '0'); } catch { /* stockage indisponible */ }
        toast(photoOn ? 'Ville photoréaliste' : 'Ville procédurale');
      }
    }
    if (input.hit('KeyN')) { traffic.enabled = !traffic.enabled; toast(traffic.enabled ? 'Circulation et piétons' : 'Ville vide'); }
    if (input.hit('KeyM')) { audio.toggleMute(); toast(audio.muted ? 'Son coupé' : 'Son activé'); }
    if (input.hit('KeyH')) { const h = $('help'); h.hidden = !h.hidden; }
    if (input.hit('Tab') && started) bigmap.toggle();
    if (missions.journalOpen && !bigmap.open && input.hit('Escape')) missions.toggleJournal(false);
    if (input.hit('Escape') && bigmap.open) bigmap.toggle(false);
    if (input.hit('KeyJ') && started) missions.toggleJournal();
    if (missions.cardOpen && (input.hit('Enter') || input.hit('NumpadEnter'))) missions.closeCard();
    input.endFrame();

    // Physique à pas fixe ; on gèle tant que le sol n'est pas chargé sous la voiture.
    const groundReady = tiles.isNearReady(pos.x, pos.z);
    if (started && groundReady && !bigmap.open) {
      const lv = car.body.linvel();
      const fq = new THREE.Vector3(0, 0, 1).applyQuaternion(car.quaternion);
      const pl = walker.active
        ? { x: pos.x, z: pos.z, yaw: walker.yaw, v: walker.speed, vx: walker.vx, vz: walker.vz }
        : { x: pos.x, z: pos.z, yaw: Math.atan2(fq.x, fq.z), v: Math.hypot(lv.x, lv.z), vx: lv.x, vz: lv.z };
      traffic.update(dt, tiles.tiles.values(), pl, r.camera);
    }
    if (started && groundReady && !bigmap.open && !teleport) {
      acc += dt;
      let steps = 0;
      // Déplacement à pied relatif à la caméra (Z avance vers le fond de l'écran).
      const vh = cam.viewHeading;
      const fx = Math.sin(vh), fz = Math.cos(vh);
      const walk = { x: fx * input.forward + fz * input.left, z: fz * input.forward - fx * input.left, run: input.run, jump };
      while (acc >= FIXED_DT && steps < 4) {
        car.drive(walker.active ? parkedInput : input, FIXED_DT);
        car.updatePhysics(FIXED_DT);
        if (walker.active) { walker.step(walk, FIXED_DT); walk.jump = false; }
        world.step();
        acc -= FIXED_DT;
        steps++;
      }
      if (steps === 4) acc = 0;
      if (steps > 0 && car.recoverIfUnderground(RAPIER)) console.info('[voiture] remontée au-dessus du sol', pos.x.toFixed(1), pos.z.toFixed(1));
      // Chute hors du monde ou voiture retournée : on replace.
      if (walker.active) walker.rescue(groundAt);
      else if (pos.y < -50) spawn(pos);
      flippedFor = !walker.active && car.isFlipped() && Math.abs(car.speed) < 2 ? flippedFor + dt : 0;
      if (flippedFor > 2.5) { spawn(pos); flippedFor = 0; toast('Véhicule replacé'); }
    }

    if (started) monuments.update(pos.x, pos.z, (x, z) => tiles.isNearReady(x, z));
    car.sync(nightFactor.value);
    walker.sync(walker.active ? dt : 0);
    const p = playerPos();
    const q = walker.active ? new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), walker.yaw) : car.quaternion;
    if (walker.active) {
      // La caméra ne repasse derrière le personnage que s'il avance (pas en reculant vers l'écran).
      const follow = THREE.MathUtils.clamp(input.forward, 0, 1) * Math.min(1, walker.speed / WALK_SPEED);
      cam.update(dt, p.clone().setY(p.y + 0.45), q, walker.speed, walker.body, { follow });
    } else cam.update(dt, p, q, car.speed, car.body);
    r.updateSun(p);
    photo.setTint(r.photoTint);
    photo.update(r.camera, canvas.clientHeight || innerHeight);
    if (blob.visible) {
      const cp = car.position;
      const hit = world.castRay(new RAPIER.Ray({ x: cp.x, y: cp.y + 0.5, z: cp.z }, { x: 0, y: -1, z: 0 }), 4, true, undefined, undefined, undefined, car.body);
      blob.position.set(cp.x, hit ? cp.y + 0.5 - hit.timeOfImpact + 0.03 : cp.y - 0.6, cp.z);
      const bf = new THREE.Vector3(0, 0, 1).applyQuaternion(car.quaternion);
      blob.rotation.y = Math.atan2(bf.x, bf.z);
    }
    // À pied, le moteur tourne au ralenti et s'éloigne avec la distance.
    const carDist = walker.active ? p.distanceTo(car.position) : 0;
    audio.update({ rpm: car.rpm, load: car.load, gear: car.gear, throttle: walker.active ? 0 : input.throttle, speed: car.speed, slip: car.slip, velocity: car.body.linvel(), position: car.position, volume: walker.active ? 0.6 * Math.max(0, 1 - carDist / 25) : 1 });

    // Écran noir pendant la téléportation : on ne dessine pas, le chargement des tuiles va plus vite.
    if (!teleport || teleport.t < 0.15) r.render();

    // HUD.
    if (started) {
      speedEl.textContent = String(Math.round(Math.abs(walker.active ? walker.speed : car.speed) * 3.6));
      const near = walker.active && p.distanceTo(car.position) < ENTER_DIST;
      hintEl.hidden = !near;
      speedoEl.style.visibility = walker.active ? 'hidden' : '';
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
      minimap.draw(p.x, p.z, Math.atan2(fwd.x, fwd.z));
      bigmap.setPlayer(p.x, p.z, Math.atan2(fwd.x, fwd.z));
      missions.update(dt, p.x, p.z, walker.active ? walker.speed : car.speed);
      if (bigmap.updateRoute(dt) && !missions.active) toast('Destination atteinte');
      minimap.route = bigmap.route;
      minimap.waypoint = bigmap.waypoint;
      minimap.markers = bigmap.markers = missions.markers();
      bigmap.draw();
      const st = tiles.stats();
      infoEl.textContent = `${Math.round(fps)} i/s · ${r.backendName}\n` +
        `tuiles ${st.tiles} (+${st.pending + st.queued}) · ${(st.tris / 1e6).toFixed(2)} M tri\n` +
        `qualité ${qualityLabel[r.quality]} · ${Math.floor(r.hour)} h · ${traffic.stats().cars} voitures, ${traffic.stats().peds} piétons` +
        (photoOn ? `\nphoto ${photo.stats().shown}/${photo.stats().loaded} · ${photo.stats().mb.toFixed(0)} Mo` : '');
    }
  });

  // Accès debug depuis la console.
  (window as unknown as Record<string, unknown>).__game = { r, tiles, car, walker, traffic, monuments, bigmap, world, cam, photo, input, get started() { return started; } };
}

main().catch((err) => {
  console.error(err);
  const t = document.getElementById('loading-text');
  if (t) t.textContent = `Erreur : ${err?.message ?? err}`;
});
