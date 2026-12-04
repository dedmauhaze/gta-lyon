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
    # Premier résultat de la recherche (tous types d'assets : les feuillages sont parfois classés à part).
    q=${id#q:}
    id=$(curl -sSf "https://ambientcg.com/api/v2/full_json?sort=Popular&limit=5&q=${q}" \
      | python3 -c 'import sys,json;a=json.load(sys.stdin).get("foundAssets",[]);print(a[0]["assetId"] if a else "")' || true)
    [ -n "$id" ] || { echo "introuvable : $q (repli neutre)"; continue; }
  fi
  curl -sSfL -o "$TMP/$id.zip" "https://ambientcg.com/get?file=${id}_1K-JPG.zip" && unzip -oq "$TMP/$id.zip" -d "$TMP/$id" \
    || { echo "échec du téléchargement : $id (repli neutre)"; continue; }
  for map in Color NormalGL Roughness Opacity; do
    src=$(ls "$TMP/$id"/*_"$map".jpg "$TMP/$id"/*/*_"$map".jpg 2>/dev/null | head -1 || true)
    [ -n "$src" ] || { [ "$map" = Opacity ] || echo "manquant : $id $map"; continue; }
    dst="$OUT/${name}_$(echo "$map" | tr 'A-Z' 'a-z' | sed 's/normalgl/normal/').jpg"
    convert "$src" -resize 1024x1024\> -strip -quality 84 "$dst"
  done
  echo "$name ← $id"
done
ls -la "$OUT"
du -sh "$OUT"
