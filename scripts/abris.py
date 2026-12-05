"""Positions des abris voyageurs/taxi (Métropole de Lyon, Licence Ouverte 2.0) → public/data/abris.json.
Usage : python3 scripts/abris.py  (lit scripts/data/mobilier-lyon.geojson, téléchargé par .github/workflows/furniture.yml)."""
import json, math
R, DEG = 6378137, math.pi / 180
LAT0, LON0 = 45.7578, 4.8320  # ORIGIN de src/config.ts
cos = math.cos(LAT0 * DEG)
out = []
for f in json.load(open('scripts/data/mobilier-lyon.geojson'))['features']:
    if 'Abri' not in (f['properties'].get('famillemobilier') or ''):
        continue
    lon, lat = f['geometry']['coordinates'][:2]
    out += [round((lon - LON0) * DEG * R * cos, 1), round(-(lat - LAT0) * DEG * R, 1)]
json.dump(out, open('public/data/abris.json', 'w'), separators=(',', ':'))
print(len(out) // 2, 'abris')
