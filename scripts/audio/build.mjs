// Télécharge les sons listés dans scripts/audio/sources.json depuis Wikimedia Commons,
// revérifie leur licence, les découpe en boucles sans couture (FLAC mono) et écrit
// public/audio/manifest.json + public/audio/CREDITS.md. Nécessite ffmpeg.
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'lyon-open-world-audio-bake/1.0 (GitHub Actions)';
const OK = /^(cc0|public domain|pd|cc by(-sa)? [1-4]\.0)/i;
const RATE = 44100;
const OUT = 'public/audio/';

const strip = (s = '') => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

async function info(title) {
  const q = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', titles: title, prop: 'imageinfo',
    iiprop: 'url|extmetadata', iiextmetadatafilter: 'LicenseShortName|LicenseUrl|Artist' });
  const r = await (await fetch(`${API}?${q}`, { headers: { 'User-Agent': UA } })).json();
  const p = r.query.pages[0];
  const ii = p.imageinfo[0], m = ii.extmetadata;
  const license = strip(m.LicenseShortName?.value);
  if (!OK.test(license)) throw new Error(`${title} : licence refusée (${license})`);
  return { url: ii.url, page: ii.descriptionurl, license, licenseUrl: m.LicenseUrl?.value ?? '', artist: strip(m.Artist?.value) };
}

/** Décode un extrait en PCM float mono. */
function decode(path, start, dur, rate = RATE) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(start), '-t', String(dur), '-i', path,
    '-ac', '1', '-ar', String(rate), '-af', 'highpass=f=25', '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
}

/** Boucle sans couture : la fin (xf s) est fondue sur le début, puis normalisation (crête, ou RMS si rms). */
function makeLoop(pcm, xf, peak, rate = RATE, rms = 0) {
  const n = Math.round(xf * rate);
  const len = pcm.length - n;
  const out = pcm.slice(0, len);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    out[i] = pcm[len + i] * Math.cos(t * Math.PI / 2) + pcm[i] * Math.sin(t * Math.PI / 2);
  }
  let max = 0, sq = 0;
  for (const v of out) { max = Math.max(max, Math.abs(v)); sq += v * v; }
  const g = max === 0 ? 1 : rms ? Math.min(rms / Math.sqrt(sq / out.length), 0.95 / max) : peak / max;
  for (let i = 0; i < out.length; i++) out[i] *= g;
  return out;
}

function encode(pcm, file, rate = RATE) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(rate), '-ac', '1', '-i', '-',
    '-c:a', 'flac', '-sample_fmt', 's16', '-compression_level', '8', OUT + file], { input: Buffer.from(pcm.buffer) });
}

const sources = JSON.parse(await readFile('scripts/audio/sources.json', 'utf8'));
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
await mkdir('/tmp/audio-src', { recursive: true });
const manifest = { engine: [], credits: [] };
const seen = new Map();

for (const s of sources) {
  if (!seen.has(s.title)) {
    const meta = await info(s.title);
    const path = `/tmp/audio-src/${seen.size}`;
    const res = await fetch(meta.url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`${s.title} : HTTP ${res.status}`);
    await writeFile(path, Buffer.from(await res.arrayBuffer()));
    seen.set(s.title, { ...meta, path });
    manifest.credits.push({ title: s.title.replace(/^File:/, ''), artist: meta.artist, license: meta.license, url: meta.page });
  }
  const src = seen.get(s.title);
  const xf = s.xfade ?? Math.min(0.25, s.dur * 0.15);
  const rate = s.rate ?? RATE;
  encode(makeLoop(decode(src.path, s.start, s.dur + xf, rate), xf, s.peak ?? 0.7, rate, s.rms), s.file, rate);
  if (s.kind === 'engine') manifest.engine.push({ file: s.file, rpm: s.rpm });
  else manifest[s.kind] = s.file;
  console.log('✔', s.file);
}

await writeFile(OUT + 'manifest.json', JSON.stringify(manifest, null, 1));
await writeFile(OUT + 'CREDITS.md', ['# Sons', '', 'Enregistrements issus de Wikimedia Commons, utilisés selon leur licence.', '',
  ...manifest.credits.map((c) => `- « ${c.title} » par ${c.artist || 'auteur inconnu'}, ${c.license} — ${c.url}`), ''].join('\n'));
