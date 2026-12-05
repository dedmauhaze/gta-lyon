"""Voitures PNJ depuis Sketchfab (licences CC BY / CC0 uniquement, vérifiées via l'API).

  python scripts/sketchfab.py search <dossier>          liste des candidats + vignettes (sans jeton)
  python scripts/sketchfab.py fetch <dossier> scripts/sketchfab-cars.txt
      télécharge (SKETCHFAB_TOKEN requis), convertit (bpy) vers public/models/traffic/ + models.json (crédits)
"""
import json, os, subprocess, sys, urllib.request, urllib.parse, zipfile, io

API = 'https://api.sketchfab.com/v3'
OK_LICENSES = {'by', 'cc0'}

def get(url, token=None):
    req = urllib.request.Request(url, headers={'Authorization': f'Token {token}'} if token else {})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()

def search(out):
    os.makedirs(out, exist_ok=True)
    seen, rows = set(), []
    queries = ['city car', 'hatchback', 'sedan', 'suv', 'van', 'station wagon', 'compact car', 'taxi', 'delivery van', 'car game ready']
    for q in queries:
        for lic in OK_LICENSES:
            p = urllib.parse.urlencode({'type': 'models', 'q': q, 'license': lic, 'downloadable': 'true', 'archives_flavours': 'false',
                                        'categories': 'cars-vehicles', 'max_face_count': 150000, 'count': 24, 'sort_by': '-likeCount'})
            for m in json.loads(get(f'{API}/search?{p}'))['results']:
                if m['uid'] in seen: continue
                seen.add(m['uid'])
                thumbs = sorted(m['thumbnails']['images'], key=lambda t: abs(t['width'] - 256))
                rows.append({'uid': m['uid'], 'name': m['name'], 'user': m['user']['username'], 'faces': m['faceCount'],
                             'likes': m['likeCount'], 'license': lic,
                             'url': m['viewerUrl'], 'thumb': thumbs[0]['url'] if thumbs else None, 'q': q})
    rows.sort(key=lambda r: -r['likes'])
    for i, r in enumerate(rows):
        print(f"{i:3d} {r['uid']} {r['faces']:7d}f {r['likes']:5d}♥ {r['license']:3s} {r['name'][:50]} | {r['user']}")
        if r['thumb']:
            try:
                with open(os.path.join(out, f"{i:03d}_{r['uid']}.jpg"), 'wb') as f: f.write(get(r['thumb']))
            except Exception as e: print('  vignette:', e)
    json.dump(rows, open(os.path.join(out, 'candidates.json'), 'w'), indent=1, ensure_ascii=False)
    sheets(out, len(rows))

def sheets(out, n, per=48, cols=8, w=240, h=135):
    # Planches contact numérotées (vignettes 240×135) : les seules images versionnées, légères.
    from PIL import Image, ImageDraw
    for s in range(0, n, per):
        sheet = Image.new('RGB', (cols * w, ((min(per, n - s) + cols - 1) // cols) * h), 'black')
        for i in range(s, min(n, s + per)):
            f = [x for x in os.listdir(out) if x.startswith(f'{i:03d}_')]
            if f:
                im = Image.open(os.path.join(out, f[0])).convert('RGB'); im.thumbnail((w, h))
                sheet.paste(im, (((i - s) % cols) * w, ((i - s) // cols) * h))
            d = ImageDraw.Draw(sheet); x, y = ((i - s) % cols) * w, ((i - s) // cols) * h
            d.rectangle((x, y, x + 34, y + 16), fill='black'); d.text((x + 3, y + 2), str(i), fill='yellow')
        sheet.save(os.path.join(out, f'sheet{s // per}.jpg'), quality=80)

def fetch(raw, listfile, dst='public/models/traffic'):
    """Télécharge et convertit chaque modèle de la liste ; écrit le manifeste <dst>/models.json (crédits)."""
    token = os.environ.get('SKETCHFAB_TOKEN')
    if not token:
        print('::warning::secret SKETCHFAB_TOKEN absent : ajoutez-le dans Settings → Secrets and variables → Actions'); return
    os.makedirs(dst, exist_ok=True)
    meta, failed = [], []
    for line in open(listfile):
        line = line.split('#')[0].split()
        if not line: continue
        uid, length, rot, name = line[0], float(line[1]), float(line[2]), line[3]
        try:
            m = json.loads(get(f'{API}/models/{uid}'))
            L = m.get('license') or {}
            lic = L.get('slug') or L.get('label')
            if lic not in OK_LICENSES or not m.get('isDownloadable'):
                print(f'::warning::{uid} ignoré : licence {lic}, téléchargeable {m.get("isDownloadable")}'); continue
            d = json.loads(get(f'{API}/models/{uid}/download', token))
            zipfile.ZipFile(io.BytesIO(get(d['gltf']['url']))).extractall(os.path.join(raw, uid))
            print(f'::group::{name} — {m["name"]}')
            r = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), 'sketchfab_car.py'),
                                os.path.join(raw, uid), os.path.join(dst, name + '.glb'), str(length), str(rot)])
            print('::endgroup::')
            if r.returncode: raise RuntimeError('conversion')
            meta.append({'file': name + '.glb', 'name': m['name'], 'author': m['user']['displayName'] or m['user']['username'],
                         'profile': m['user']['profileUrl'], 'url': m['viewerUrl'], 'license': lic,
                         'licenseLabel': L.get('label'), 'length': length})
        except Exception as e:
            failed.append(name); print(f'::error::{name} ({uid}) : {e}')
    json.dump(meta, open(os.path.join(dst, 'models.json'), 'w'), indent=1, ensure_ascii=False)
    with open(os.path.join(dst, 'CREDITS.txt'), 'w') as f:
        f.write('Véhicules PNJ de GTA Lyon : modèles Sketchfab, modifiés (réorientés, mis à l\'échelle, maillage allégé, textures réduites).\n\n')
        for m in meta:
            f.write(f"« {m['name']} » par {m['author']} ({m['profile']}) : {m['url']}\n  Licence : {m['licenseLabel'] or m['license']} (https://creativecommons.org/licenses/by/4.0/)\n\n")
    if failed: print('Échecs :', failed)

if __name__ == '__main__':
    cmd, out, *rest = sys.argv[1:]
    search(out) if cmd == 'search' else fetch(out, rest[0])
