/**
 * Test de fumée visuel (CI) : lance le build servi par `vite preview`, démarre une partie
 * et capture quelques points de vue de la ville photoréaliste dans shots/.
 * Usage : node scripts/smoke.mjs [url] (nécessite playwright-core et Chrome).
 */
import { chromium } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';

const url = process.argv[2] ?? 'http://localhost:4173/';
const exe = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
await mkdir('shots', { recursive: true });
const log = [];
const browser = await chromium.launch({
  executablePath: exe,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.setDefaultTimeout(300_000); // rendu logiciel (SwiftShader) : une image peut prendre plusieurs secondes
page.on('console', (m) => log.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => log.push(`[pageerror] ${e.message}`));

const info = () => page.evaluate(() => document.getElementById('info')?.textContent + ' | ' + document.getElementById('loading-text')?.textContent);
const shot = async (name) => {
  let jpg;
  // Boucle de rendu gelée le temps de la capture : en rendu logiciel, le compositeur n'arrive sinon pas toujours
  // à produire l'image dans le délai (captures manquantes).
  await page.evaluate(() => {
    const w = window;
    w.__raf = w.__raf || w.requestAnimationFrame;
    w.requestAnimationFrame = (cb) => { w.__pendingRaf = cb; return 0; };
  });
  await page.waitForTimeout(400);
  try {
    jpg = await page.screenshot({ path: `shots/${name}.jpg`, type: 'jpeg', quality: 72, timeout: 120_000 });
  } catch (err) {
    log.push(`[shot-echec] ${name} : ${err.message.split('\n')[0]}`);
  } finally {
    await page.evaluate(() => {
      const w = window;
      w.requestAnimationFrame = w.__raf;
      const cb = w.__pendingRaf; w.__pendingRaf = null;
      if (cb) w.requestAnimationFrame(cb);
    });
  }
  if (!jpg) return;
  log.push(`[shot] ${name} :: ${(await info()).replace(/\n/g, ' / ')}`);
  // Copie dans le journal (les artefacts ne sont pas toujours téléchargeables).
  if (process.env.SHOTS_IN_LOG) console.log(`@@SHOT ${name} ${jpg.toString('base64')}`);
};
/** Attend que le photomaillage soit stable (ou délai écoulé). */
const settle = async (max = 90) => {
  for (let t = 0; t < max; t += 3) {
    await page.waitForTimeout(3000);
    if (await page.evaluate(() => !window.__game?.r?.photo || window.__game?.photo?.settled)) return true;
  }
  return false;
};

try {
  await page.goto(`${url}?h=17.5`);
  await page.waitForSelector('#start:not([hidden])', { timeout: 300_000 });
  await shot('00-loading-done');
  await page.click('#start');
  await settle(30);
  await shot('01-depart');

  const views = [
    // [nom, x, z, distance caméra, inclinaison]
    ['02-bellecour-drone', 0, 0, 25, 0.7],
    ['03-saint-jean', -330, -330, 9, 0.25],
    ['04-terreaux', 290, -1040, 9, 0.25],
    ['05-quai-saone', -350, -120, 14, 0.4],
    // Tournée de la carte, caméra à hauteur de rue.
    ['10-hotel-dieu', 465, -130, 8, 0.18],
    ['11-part-dieu', 1910, -300, 9, 0.22],
    ['12-croix-rousse', 0, -1860, 8, 0.18],
    ['13-fourviere', -730, -500, 10, 0.25],
    ['14-guillotiere', 855, 480, 8, 0.18],
    ['15-perrache', -440, 980, 9, 0.2],
    ['16-confluence', -1280, 1920, 9, 0.2],
    ['17-brotteaux', 1240, -1130, 8, 0.18],
    ['18-tete-d-or', 1630, -2020, 10, 0.25],
    ['18b-parc-tete-d-or', 1700, -2350, 40, 0.55],
    ['19-bellecour-rue', 60, 40, 7, 0.15],
    // Ponts (raccords tablier / quais).
    ['20-pont-bonaparte', -404, -67, 9, 0.22],
    ['21-pont-lafayette', 459, -656, 9, 0.22],
    ['22-pont-guillotiere', 560, 256, 9, 0.22],
    ['24-pont-de-lattre-echangeur', 470, -1645, 30, 0.5],
    ['24b-pont-de-lattre-rue', 445, -1648, 9, 0.2],
    ['24c-pont-de-lattre-tete', 490, -1655, 10, 0.3],
    ['25-pont-churchill-milieu', 800, -2335, 25, 0.45],
    ['25b-pont-churchill-rampe', 945, -2255, 12, 0.3],
    // Monuments (scans réels).
    ['23-fontaine-jacobins', 119, -301, 12, 0.3],
  ];
  // SMOKE_ONLY=regex : ne capturer que certains points de vue (vérification ciblée).
  const only = process.env.SMOKE_ONLY ? new RegExp(process.env.SMOKE_ONLY) : null;
  for (const [name, x, z, dist, pitch] of views) {
    if (only && !only.test(name)) continue;
    await page.evaluate(([x, z, dist, pitch]) => {
      const g = window.__game;
      g.car.place(x, 400, z, 0);
      g.cam.dist = dist; g.cam.pitch = pitch;
    }, [x, z, dist, pitch]);
    // Attend la tuile procédurale (physique), puis repose la voiture sur une route.
    for (let t = 0; t < 60; t++) {
      await page.waitForTimeout(1000);
      if (await page.evaluate(([x, z]) => window.__game.tiles.isNearReady(x, z), [x, z])) break;
    }
    await page.evaluate(([x, z]) => {
      const g = window.__game;
      const s = g.tiles.nearestSpawn(x, z);
      if (s) g.car.place(s[0], s[1], s[2], s[3]);
      g.cam.snap();
    }, [x, z]);
    await settle(90);
    await shot(name);
    // Essai de conduite : 5 s d'accélération. Bloqué (< 15 m) ou chute (> 3 m sous le départ) = défaut à corriger.
    const p0 = await page.evaluate(() => { const t = window.__game.car.body.translation(); return [t.x, t.y, t.z]; });
    await page.keyboard.down('KeyW');
    let minY = p0[1];
    for (let t = 0; t < 10; t++) {
      await page.waitForTimeout(500);
      const y = await page.evaluate(() => window.__game.car.body.translation().y);
      minY = Math.min(minY, y);
    }
    const diag = await page.evaluate(() => {
      const g = window.__game, t = g.car.body.translation();
      return { thr: g.input.throttle, v: g.car.speed, started: g.started, ready: g.tiles.isNearReady(t.x, t.z), type: g.car.body.bodyType(), focus: document.activeElement?.id };
    });
    log.push(`[conduite-diag] ${name} ${JSON.stringify(diag)}`);
    await page.keyboard.up('KeyW');
    const p1 = await page.evaluate(() => { const t = window.__game.car.body.translation(); return [t.x, t.y, t.z]; });
    const moved = Math.hypot(p1[0] - p0[0], p1[2] - p0[2]);
    const fell = p0[1] - minY;
    log.push(`[conduite] ${name} : ${moved.toFixed(1)} m, dénivelé min ${(-fell).toFixed(2)} m${moved < 15 || fell > 3 ? '  ⚠ DÉFAUT' : ''}`);
    if (moved < 3 || fell > 3) await shot(`${name}-defaut`);
  }
  // Comparaison avec le rendu procédural, puis soirée.
  await page.keyboard.press('KeyP');
  await page.waitForTimeout(4000);
  await shot('06-photomaillage');
  await page.keyboard.press('KeyP');
  await page.keyboard.press('KeyT');
  await page.keyboard.press('KeyT');
  await settle(20);
  await shot('07-soir');
  log.push(`[stats] ${JSON.stringify(await page.evaluate(() => ({ photo: window.__game.photo.stats(), offset: window.__game.photo.offset })))}`);
} catch (err) {
  log.push(`[erreur] ${err?.stack ?? err}`);
  await page.screenshot({ path: 'shots/zz-erreur.png' }).catch(() => {});
} finally {
  await writeFile('shots/log.txt', log.join('\n'));
  console.log(log.join('\n'));
  await browser.close();
}
