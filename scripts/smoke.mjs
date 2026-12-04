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
page.on('console', (m) => log.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => log.push(`[pageerror] ${e.message}`));

const info = () => page.evaluate(() => document.getElementById('info')?.textContent + ' | ' + document.getElementById('loading-text')?.textContent);
const shot = async (name) => {
  const jpg = await page.screenshot({ path: `shots/${name}.jpg`, type: 'jpeg', quality: 72, timeout: 120_000 });
  log.push(`[shot] ${name} :: ${(await info()).replace(/\n/g, ' / ')}`);
  // Copie dans le journal (les artefacts ne sont pas toujours téléchargeables).
  if (process.env.SHOTS_IN_LOG) console.log(`@@SHOT ${name} ${jpg.toString('base64')}`);
};
/** Attend que le photomaillage soit stable (ou délai écoulé). */
const settle = async (max = 90) => {
  for (let t = 0; t < max; t += 3) {
    await page.waitForTimeout(3000);
    if (await page.evaluate(() => window.__game?.photo?.settled)) return true;
  }
  return false;
};

try {
  await page.goto(`${url}?h=14`);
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
    ['19-bellecour-rue', 60, 40, 7, 0.15],
  ];
  for (const [name, x, z, dist, pitch] of views) {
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
  }
  // Comparaison avec le rendu procédural, puis soirée.
  await page.keyboard.press('KeyP');
  await page.waitForTimeout(4000);
  await shot('06-procedural');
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
