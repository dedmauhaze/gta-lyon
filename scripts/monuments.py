"""Vrais monuments et statues de Lyon (hors parc de la Tête d'Or, traité à part).

  python scripts/monuments.py inventory scripts/data/monuments-osm.json
      liste OSM (statues, bustes, monuments, fontaines nommées) dans l'emprise de jeu
  python scripts/monuments.py search scripts/data/monuments-osm.json <dossier>
      candidats Sketchfab (scans réels, licences Creative Commons, téléchargeables) + planches contact
  python scripts/monuments.py fetch <dossier> scripts/monuments.txt
      télécharge (SKETCHFAB_TOKEN), convertit (bpy) vers public/models/monuments/ + monuments.json (crédits)
"""
import json, os, subprocess, sys, time, urllib.request, urllib.parse, zipfile, io

API = 'https://api.sketchfab.com/v3'
# Licences acceptées (Opie, 2026-12-06 : jeu non commercial, NC accepté). Toujours créditées.
OK_LICENSES = {'cc0', 'by', 'by-sa', 'by-nc', 'by-nc-sa'}
LICENSE_URL = {
    'cc0': 'https://creativecommons.org/publicdomain/zero/1.0/',
    'by': 'https://creativecommons.org/licenses/by/4.0/',
    'by-sa': 'https://creativecommons.org/licenses/by-sa/4.0/',
    'by-nc': 'https://creativecommons.org/licenses/by-nc/4.0/',
    'by-nc-sa': 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
}
OVERPASS = ['https://overpass.kumi.systems/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
            'https://overpass.private.coffee/api/interpreter']
BBOX = (45.69, 4.76, 45.83, 4.96)  # WORLD_BOUNDS (src/config.ts)
UA = {'User-Agent': 'gta-lyon-monuments/1.0 (open-source game)'}


def get(url, token=None, data=None):
    h = dict(UA)
    if token: h['Authorization'] = f'Token {token}'
    req = urllib.request.Request(url, headers=h, data=data)
    with urllib.request.urlopen(req, timeout=180) as r:
        return r.read()


def inventory(out):
    s, w, n, e = BBOX
    q = f"""[out:json][timeout:180];
(
  nwr["tourism"="artwork"]["artwork_type"~"statue|sculpture|bust|relief|installation"]({s},{w},{n},{e});
  nwr["historic"~"memorial|monument"]["memorial"~"statue|bust|war_memorial|obelisk|column|sculpture|stele"]({s},{w},{n},{e});
  nwr["historic"="monument"]({s},{w},{n},{e});
  nwr["amenity"="fountain"]["name"]({s},{w},{n},{e});
  nwr["man_made"="obelisk"]({s},{w},{n},{e});
);
out center tags;"""
    data = None
    for i in range(12):
        try:
            data = json.loads(get(OVERPASS[i % len(OVERPASS)], data=urllib.parse.urlencode({'data': q}).encode())); break
        except Exception as ex:
            print('overpass', OVERPASS[i % len(OVERPASS)], ex); time.sleep(20)
    rows = []
    for el in data['elements']:
        t = el.get('tags', {})
        lat = el.get('lat') or el.get('center', {}).get('lat')
        lon = el.get('lon') or el.get('center', {}).get('lon')
        if lat is None: continue
        if 45.7700 < lat < 45.7860 and 4.8420 < lon < 4.8600: continue  # parc de la Tête d'Or (fil dédié)
        rows.append({'osm': f"{el['type']}/{el['id']}", 'lat': lat, 'lon': lon, 'name': t.get('name') or t.get('description') or '',
                     'kind': t.get('artwork_type') or t.get('memorial') or t.get('historic') or t.get('amenity') or t.get('man_made'),
                     'artist': t.get('artist_name') or t.get('artist:name') or '', 'material': t.get('material', ''),
                     'height': t.get('height', ''), 'wikidata': t.get('wikidata') or t.get('subject:wikidata') or '',
                     'wikipedia': t.get('wikipedia', ''), 'image': t.get('wikimedia_commons') or t.get('image') or '',
                     'start': t.get('start_date', '')})
    rows.sort(key=lambda r: (not r['wikidata'], not r['name'], r['name']))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    json.dump(rows, open(out, 'w'), indent=1, ensure_ascii=False)
    print(len(rows), 'éléments ;', sum(1 for r in rows if r['name']), 'nommés ;', sum(1 for r in rows if r['wikidata']), 'avec wikidata')
    for r in rows[:400]:
        print(f"{r['osm']:>18} {r['kind'] or '':14.14} {r['lat']:.5f},{r['lon']:.5f} {r['wikidata']:10} {r['name'][:60]} | {r['artist'][:30]}")


def search(osm_file, out):
    os.makedirs(out, exist_ok=True)
    named = [r['name'] for r in json.load(open(osm_file)) if r['name'] and (r['wikidata'] or r['kind'] in ('statue', 'bust', 'fountain'))]
    queries = ['lyon statue', 'lyon sculpture', 'lyon monument', 'lyon fontaine', 'lyon fountain', 'lyon photogrammetry',
               'lyon bronze', 'lyon memorial', 'statue lyon france', 'bellecour', 'terreaux', 'fourvière', 'scan the world lyon']
    queries += [f'{nm} lyon' for nm in dict.fromkeys(named)][:150]
    seen, rows = set(), []
    for q in queries:
        p = urllib.parse.urlencode({'type': 'models', 'q': q, 'downloadable': 'true', 'count': 24})
        try:
            res = json.loads(get(f'{API}/search?{p}'))['results']
        except Exception as ex:
            print('search', q, ex); time.sleep(5); continue
        for m in res:
            if m['uid'] in seen: continue
            seen.add(m['uid'])
            lic = (m.get('license') or {}).get('slug') if isinstance(m.get('license'), dict) else m.get('license')
            text = (m['name'] + ' ' + (m.get('description') or '') + ' ' + ' '.join(t['name'] for t in m.get('tags', []))).lower()
            if 'lyon' not in text: continue
            if not lic:
                try: lic = (json.loads(get(f"{API}/models/{m['uid']}")).get('license') or {}).get('slug')
                except Exception: pass
            thumbs = sorted(m['thumbnails']['images'], key=lambda t: abs(t['width'] - 256))
            rows.append({'uid': m['uid'], 'name': m['name'], 'user': m['user']['username'], 'faces': m['faceCount'],
                         'likes': m['likeCount'], 'license': lic, 'url': m['viewerUrl'], 'q': q,
                         'desc': (m.get('description') or '')[:300], 'thumb': thumbs[0]['url'] if thumbs else None})
        time.sleep(0.5)
    rows.sort(key=lambda r: (r['license'] not in OK_LICENSES, -r['likes']))
    for i, r in enumerate(rows):
        print(f"{i:3d} {r['uid']} {r['faces']:8d}f {r['likes']:4d}♥ {str(r['license']):9s} {r['name'][:60]} | {r['user']} | q={r['q']}")
        if r['thumb']:
            try:
                with open(os.path.join(out, f"{i:03d}_{r['uid']}.jpg"), 'wb') as f: f.write(get(r['thumb']))
            except Exception as ex: print('  vignette:', ex)
    json.dump(rows, open(os.path.join(out, 'candidates.json'), 'w'), indent=1, ensure_ascii=False)
    sys.path.insert(0, os.path.dirname(__file__))
    from sketchfab import sheets
    sheets(out, len(rows))


def parts(qfile, out):
    """Pièces libres (personnages, chevaux, lions…) pour assembler les monuments sans scan : une requête par ligne."""
    os.makedirs(out, exist_ok=True)
    seen, rows = set(), []
    for q in [l.strip() for l in open(qfile) if l.strip() and not l.startswith('#')]:
        for lic in ('cc0', 'by', 'by-sa', 'by-nc', 'by-nc-sa'):
            p = urllib.parse.urlencode({'type': 'models', 'q': q, 'downloadable': 'true', 'license': lic, 'count': 24, 'sort_by': '-likeCount'})
            try: res = json.loads(get(f'{API}/search?{p}'))['results']
            except Exception as ex: print('search', q, ex); continue
            for m in res[:8]:
                if m['uid'] in seen: continue
                seen.add(m['uid'])
                thumbs = sorted(m['thumbnails']['images'], key=lambda t: abs(t['width'] - 256))
                rows.append({'uid': m['uid'], 'name': m['name'], 'user': m['user']['username'], 'faces': m['faceCount'],
                             'likes': m['likeCount'], 'license': lic, 'url': m['viewerUrl'], 'q': q,
                             'desc': (m.get('description') or '')[:200], 'thumb': thumbs[0]['url'] if thumbs else None})
            time.sleep(0.3)
    for i, r in enumerate(rows):
        print(f"{i:3d} {r['uid']} {r['faces']:8d}f {r['likes']:5d}♥ {r['license']:9s} {r['name'][:60]} | {r['user']} | q={r['q']}")
        if r['thumb']:
            try:
                with open(os.path.join(out, f"{i:03d}_{r['uid']}.jpg"), 'wb') as f: f.write(get(r['thumb']))
            except Exception as ex: print('  vignette:', ex)
    json.dump(rows, open(os.path.join(out, 'candidates.json'), 'w'), indent=1, ensure_ascii=False)
    sys.path.insert(0, os.path.dirname(__file__))
    from sketchfab import sheets
    sheets(out, len(rows))


def fetch(raw, listfile, dst='public/models/monuments'):
    """Ligne : uid hauteur_m rot_deg fichier osm|lat,lon [cap_deg] [Titre…]  → modèle converti + manifeste monuments.json."""
    token = os.environ.get('SKETCHFAB_TOKEN')
    if not token:
        print('::warning::secret SKETCHFAB_TOKEN absent'); return
    os.makedirs(dst, exist_ok=True)
    man = os.path.join(dst, 'monuments.json')
    meta = {m['file']: m for m in (json.load(open(man)) if os.path.exists(man) else [])}
    failed = []
    osm = {r['osm']: r for r in json.load(open('scripts/data/monuments-osm.json'))}
    for line in open(listfile):
        line = line.split('#')[0].split()
        if not line: continue
        uid, height, rot, name, where = line[0], float(line[1]), float(line[2]), line[3], line[4]
        heading = float(line[5]) if len(line) > 5 else 0.0
        cut = 0.0
        if name.startswith('part-') and len(line) > 5: cut, heading = heading, 0.0  # pièce : 6e colonne = fraction basse retirée (socle)
        title = ' '.join(line[6:])
        if where in osm: lat, lon, title = osm[where]['lat'], osm[where]['lon'], title or osm[where]['name']
        elif where == '-': lat = lon = None  # pièce d'assemblage (src/world/landmarks.ts), pas posée seule
        else: lat, lon = map(float, where.split(','))
        try:
            m = json.loads(get(f'{API}/models/{uid}'))
            L = m.get('license') or {}
            lic = L.get('slug')
            if lic not in OK_LICENSES or not m.get('isDownloadable'):
                print(f'::warning::{uid} ignoré : licence {lic}, téléchargeable {m.get("isDownloadable")}'); continue
            if not os.path.exists(os.path.join(dst, name + '.glb')):
                d = json.loads(get(f'{API}/models/{uid}/download', token))
                zipfile.ZipFile(io.BytesIO(get(d['gltf']['url']))).extractall(os.path.join(raw, uid))
                print(f'::group::{name} — {m["name"]}')
                r = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), 'monument_convert.py'),
                                    os.path.join(raw, uid), os.path.join(dst, name + '.glb'), str(height), str(rot), str(cut)])
                print('::endgroup::')
                if r.returncode: raise RuntimeError('conversion')
            meta[name + '.glb'] = {'file': name + '.glb', 'uid': uid, 'name': m['name'],
                                   'author': m['user']['displayName'] or m['user']['username'], 'profile': m['user']['profileUrl'],
                                   'url': m['viewerUrl'], 'license': lic, 'licenseLabel': L.get('label'), 'height': height,
                                   'title': title, 'lat': lat, 'lon': lon, 'heading': heading, 'osm': where if where in osm else ''}
        except Exception as ex:
            failed.append(name); print(f'::error::{name} ({uid}) : {ex}')
    json.dump(list(meta.values()), open(man, 'w'), indent=1, ensure_ascii=False)
    with open(os.path.join(dst, 'CREDITS.txt'), 'w') as f:
        f.write('Monuments et statues de GTA Lyon : scans 3D publiés sur Sketchfab, modifiés (réorientés, mis à l\'échelle, maillage allégé, textures réduites).\n'
                'Les modèles sous licence NC ne peuvent pas être utilisés à des fins commerciales ; SA : redistribués sous la même licence.\n\n')
        for m in meta.values():
            f.write(f"« {m['name']} » par {m['author']} ({m['profile']}) : {m['url']}\n  Licence : {m['licenseLabel'] or m['license']} ({LICENSE_URL.get(m['license'], '')})\n\n")
    if failed:
        print('Échecs :', failed); sys.exit(1)


if __name__ == '__main__':
    cmd, *a = sys.argv[1:]
    {'inventory': lambda: inventory(a[0]), 'search': lambda: search(a[0], a[1]), 'parts': lambda: parts(a[0], a[1]), 'fetch': lambda: fetch(a[0], a[1])}[cmd]()
