#!/usr/bin/env bash
# Télécharge les matériaux CC0 d'ambientCG (https://ambientcg.com, licence CC0 1.0) utilisés pour les détails de près,
# et les recompresse (1024 px, JPEG) dans public/textures/. Idempotent : ne retélécharge pas un matériau déjà présent.
set -euo pipefail
OUT=public/textures
mkdir -p "$OUT"
TMP=$(mktemp -d)
# nom local : identifiant ambientCG
declare -A MATS=(
  [plaster]=Plaster003
  [stone]=Bricks100
  [glass]=Facade001
  [asphalt]=Asphalt031
  [paving]=PavingStones136
  [cobble]=PavingStones142
  [leaves]=q:LeafSet
  [bark]=q:Bark
  [grass]=q:Grass
)
for name in "${!MATS[@]}"; do
  id=${MATS[$name]}
  [ -f "$OUT/${name}_color.jpg" ] && continue
  if [[ $id == q:* ]]; then
    # Premier résultat de la recherche ambientCG (matériaux CC0 uniquement).
    id=$(curl -sSf "https://ambientcg.com/api/v2/full_json?type=Material&sort=Popular&limit=1&q=${id#q:}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["foundAssets"][0]["assetId"])')
  fi
  curl -sSfL -o "$TMP/$id.zip" "https://ambientcg.com/get?file=${id}_1K-JPG.zip"
  unzip -oq "$TMP/$id.zip" -d "$TMP/$id"
  for map in Color NormalGL Roughness Opacity; do
    src=$(ls "$TMP/$id"/*_"$map".jpg 2>/dev/null | head -1 || true)
    [ -n "$src" ] || { [ "$map" = Opacity ] || echo "manquant : $id $map"; continue; }
    dst="$OUT/${name}_$(echo "$map" | tr 'A-Z' 'a-z' | sed 's/normalgl/normal/').jpg"
    convert "$src" -resize 1024x1024\> -strip -quality 84 "$dst"
  done
  echo "$name ← $id"
done
ls -la "$OUT"
du -sh "$OUT"
