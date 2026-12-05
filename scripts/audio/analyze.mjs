// Télécharge des enregistrements candidats et les réduit (mono 16 kHz, FLAC) pour analyse hors ligne.
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const UA = 'lyon-open-world-audio-bake/1.0 (GitHub Actions)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = JSON.parse(await readFile('scripts/audio/analyze.json', 'utf8'));
await mkdir('scripts/audio/analysis', { recursive: true });
for (const [i, c] of list.entries()) {
  const out = `scripts/audio/analysis/${String(i).padStart(2, '0')}.flac`;
  try {
    let res;
    for (let k = 0; k < 6; k++) {
      await sleep(2000);
      res = await fetch(c.url, { headers: { 'User-Agent': UA } });
      if (res.ok) break;
      await sleep((Number(res.headers.get('retry-after')) || 15) * 1000);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await writeFile('/tmp/src', Buffer.from(await res.arrayBuffer()));
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(c.start ?? 0), '-t', String(c.max ?? 150), '-i', '/tmp/src',
      '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-c:a', 'flac', out]);
    console.log('✔', out, c.title);
  } catch (e) { console.log('✘', c.title, e.message); }
}
