import * as THREE from 'three/webgpu';
import RAPIER from '@dimforge/rapier3d-compat';
import { Renderer, type Quality } from './render/renderer.ts';
import { TileManager } from './world/tileManager.ts';
import { Car } from './game/car.ts';
import { Input } from './game/input.ts';
import { ChaseCamera } from './game/camera.ts';
import { EngineAudio } from './game/engineAudio.ts';
import { Minimap } from './ui/minimap.ts';
import { nightFactor } from './render/materials.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Point de départ : quai de Saône, côté Presqu'île (le point de route le plus proche est utilisé). */
const START = { x: -350, z: -120 };
const FIXED_DT = 1 / 60;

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
  r.setHour(Number(new URLSearchParams(location.search).get("h")) || 15);

  const tiles = new TileManager(world, RAPIER, r.renderer.getMaxAnisotropy?.() ?? 8);
  r.scene.add(tiles.root);

  const input = new Input();
  const car = new Car(world, RAPIER, r.scene);
  car.place(START.x, 200, START.z, 0);
  car.setFrozen(true);
  const cam = new ChaseCamera(r.camera, canvas, world, RAPIER);
  const audio = new EngineAudio();
  const minimap = new Minimap($<HTMLCanvasElement>('minimap'));
  tiles.onTileChange = () => minimap.sync([...tiles.tiles.values()]);

  // ----- Chargement initial -------------------------------------------------
  let spawned = false;
  let started = false;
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

  startBtn.addEventListener('click', () => {
    started = true;
    loading.classList.add('done');
    hud.hidden = false;
    car.setFrozen(false);
    audio.start();
    canvas.focus();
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

  r.renderer.setAnimationLoop(() => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    fpsAcc += dt; fpsFrames++;
    if (fpsAcc > 0.5) { fps = fpsFrames / fpsAcc; fpsAcc = 0; fpsFrames = 0; }

    const pos = car.position;
    tiles.update(spawned ? pos.x : START.x, spawned ? pos.z : START.z);

    if (!spawned) {
      const { ready, total } = tiles.readiness();
      setLoading(`Chargement du quartier… ${ready}/${total}`, 0.15 + 0.85 * (ready / total));
      // On attend la tuile de départ et ses voisines immédiates.
      if (ready >= Math.min(total, 5) && tiles.isNearReady(START.x, START.z) && spawn(START)) {
        spawned = true;
        setLoading('Prêt', 1);
        startBtn.hidden = false;
        startBtn.focus();
      }
    }

    // Commandes.
    input.update(dt);
    if (input.hit('KeyR') && spawned) { spawn(pos); toast('Véhicule replacé'); }
    if (input.hit('KeyC')) { cam.mode = cam.mode === 'chase' ? 'hood' : 'chase'; }
    if (input.hit('KeyT')) { r.setHour(r.hour + 3); toast(`Heure : ${Math.floor(r.hour)} h`); }
    if (input.hit('KeyG')) {
      const q = qualities[(qualities.indexOf(r.quality) + 1) % qualities.length];
      r.setQuality(q);
      try { localStorage.setItem('quality', q); } catch { /* stockage indisponible */ }
      toast(`Qualité ${qualityLabel[q]}`);
    }
    if (input.hit('KeyM')) { audio.toggleMute(); toast(audio.muted ? 'Son coupé' : 'Son activé'); }
    if (input.hit('KeyH')) { const h = $('help'); h.hidden = !h.hidden; }
    input.endFrame();

    // Physique à pas fixe ; on gèle tant que le sol n'est pas chargé sous la voiture.
    const groundReady = tiles.isNearReady(pos.x, pos.z);
    if (started && groundReady) {
      acc += dt;
      let steps = 0;
      while (acc >= FIXED_DT && steps < 4) {
        car.drive(input, FIXED_DT);
        car.updatePhysics(FIXED_DT);
        world.step();
        acc -= FIXED_DT;
        steps++;
      }
      if (steps === 4) acc = 0;
      // Chute hors du monde ou voiture retournée : on replace.
      if (pos.y < -50) spawn(pos);
      flippedFor = car.isFlipped() && Math.abs(car.speed) < 2 ? flippedFor + dt : 0;
      if (flippedFor > 2.5) { spawn(pos); flippedFor = 0; toast('Véhicule replacé'); }
    }

    car.sync(nightFactor.value);
    const p = car.position;
    const q = car.quaternion;
    cam.update(dt, p, q, car.speed, car.body);
    r.updateSun(p);
    audio.update({ rpm: car.rpm, throttle: input.throttle, speed: car.speed, slip: car.slip, velocity: car.body.linvel(), position: p });

    r.render();

    // HUD.
    if (started) {
      speedEl.textContent = String(Math.round(Math.abs(car.speed) * 3.6));
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
      minimap.draw(p.x, p.z, Math.atan2(fwd.x, fwd.z));
      const st = tiles.stats();
      infoEl.textContent = `${Math.round(fps)} i/s · ${r.backendName}\n` +
        `tuiles ${st.tiles} (+${st.pending + st.queued}) · ${(st.tris / 1e6).toFixed(2)} M tri\n` +
        `qualité ${qualityLabel[r.quality]} · ${Math.floor(r.hour)} h`;
    }
  });

  // Accès debug depuis la console.
  (window as unknown as Record<string, unknown>).__game = { r, tiles, car, world, cam };
}

main().catch((err) => {
  console.error(err);
  const t = document.getElementById('loading-text');
  if (t) t.textContent = `Erreur : ${err?.message ?? err}`;
});
