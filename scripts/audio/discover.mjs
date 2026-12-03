// Recherche de sons sous licence libre sur Wikimedia Commons (exécuté par GitHub Actions).
// Écrit scripts/audio/candidates.json : titre, URL, licence, auteur, durée.
import { writeFile } from 'node:fs/promises';

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'lyon-open-world-audio-bake/1.0 (GitHub Actions)';
const OK = /^(cc0|public domain|pd|cc by(-sa)? [1-4]\.0)/i;

const queries = {
  engine: ['car engine', 'engine idle', 'engine revving', 'car interior engine', 'exhaust sound car', 'motor revving', 'accelerating car', 'car acceleration', 'engine rpm'],
  tyres: ['tire squeal', 'tyre screech', 'skid car', 'drift car sound'],
  wind: ['wind noise', 'wind blowing', 'car driving interior'],
  city: ['street ambience', 'city traffic', 'traffic noise', 'Lyon street', 'Paris street sound', 'urban ambience'],
};

async function api(params) {
  const url = `${API}?${new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...params })}`;
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (res.ok) return res.json();
    console.warn('HTTP', res.status, (await res.text()).slice(0, 300));
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`Commons API: ${url}`);
}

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
  for (let i = 0; i < arr.length; i += 40) {
    const r = await api({
      action: 'query', prop: 'imageinfo', titles: arr.slice(i, i + 40).join('|'),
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
