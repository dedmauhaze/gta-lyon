// Recherche de sons sous licence libre sur Wikimedia Commons (exécuté par GitHub Actions).
// Écrit scripts/audio/candidates.json : titre, URL, licence, auteur, durée.
import { writeFile } from 'node:fs/promises';

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'lyon-open-world-audio-bake/1.0 (GitHub Actions)';
const OK = /^(cc0|public domain|pd|cc by(-sa)? [1-4]\.0)/i;

const queries = {
  engine: ['engine and exhaust sound', 'car engine', 'engine revving', 'engine idle'],
  tyres: ['tire squeal', 'tyre screech', 'skid', 'screech', 'burnout', 'drift', 'brake squeal'],
  wind: ['wind noise', 'road noise', 'highway driving', 'car interior', 'driving car'],
  city: ['street ambience', 'city traffic', 'street noise', 'traffic'],
};

async function api(params) {
  const url = `${API}?${new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...params })}`;
  for (let i = 0; i < 8; i++) {
    await sleep(1500);
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Api-User-Agent': UA } });
    if (res.ok) return res.json();
    const wait = Number(res.headers.get('retry-after')) || 10 * (i + 1);
    console.warn('HTTP', res.status, '→ nouvel essai dans', wait, 's');
    await sleep(wait * 1000);
  }
  throw new Error(`Commons API: ${url}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s = '') => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
const out = {};
for (const [group, list] of Object.entries(queries)) {
  const titles = new Set();
  for (const q of list) {
    const r = await api({ action: 'query', list: 'search', srnamespace: '6', srlimit: '40', srsearch: `${q} filetype:audio` });
    for (const s of r.query.search) titles.add(s.title);
  }
  const files = [];
  const arr = [...titles];
  for (let i = 0; i < arr.length; i += 20) {
    const r = await api({
      action: 'query', prop: 'imageinfo', titles: arr.slice(i, i + 20).join('|'),
      iiprop: 'url|size|mime|extmetadata|metadata', iiextmetadatafilter: 'LicenseShortName|Artist|ImageDescription',
    });
    for (const p of r.query.pages) {
      const ii = p.imageinfo?.[0];
      if (!ii) continue;
      const m = ii.extmetadata ?? {};
      const lic = strip(m.LicenseShortName?.value);
      const len = (ii.metadata ?? []).find((x) => x.name === 'length' || x.name === 'playtime_seconds')?.value;
      files.push({ title: p.title, url: ii.url, mime: ii.mime, size: ii.size, duration: len ? Number(len) : null,
        license: lic, ok: OK.test(lic), artist: strip(m.Artist?.value), desc: strip(m.ImageDescription?.value) });
    }
  }
  out[group] = files.filter((f) => f.ok).sort((a, b) => a.title.localeCompare(b.title));
  console.log(group, titles.size, 'résultats,', out[group].length, 'sous licence libre');
}
await writeFile('scripts/audio/candidates.json', JSON.stringify(out, null, 1));
