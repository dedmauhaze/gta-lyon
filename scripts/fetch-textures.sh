#!/usr/bin/env bash
# Télécharge les matériaux CC0 d'ambientCG (https://ambientcg.com, licence CC0 1.0) utilisés pour les détails de près,
# et les recompresse (1024 px, JPEG) dans public/textures/. Idempotent : ne retélécharge pas un matériau déjà présent.
set -euo pipefail
OUT=public/textures
mkdir -p "$OUT"
TMP=$(mktemp -d)
# Résolution : 2K pour les surfaces vues de près en permanence (chaussée, trottoirs, façades), 1K ailleurs.
# Un changement de VERSION force le retéléchargement de tout.
VERSION=2
if [ "$(cat "$OUT/.version" 2>/dev/null)" != "$VERSION" ]; then rm -f "$OUT"/*.jpg; fi
declare -A HI=([asphalt]=1 [paving]=1 [plaster]=1 [cobble]=1 [stone]=1 [roof]=1 [ashlar]=1)
# nom local : identifiant ambientCG
declare -A MATS=(
  [plaster]=Plaster003
  [stone]=Bricks100
  [asphalt]=Asphalt031
  [paving]=PavingStones136
  [cobble]=PavingStones142
  [leaves]=q:LeafSet
  [bark]=q:Bark
  [grass]=q:Grass
  [roof]='q:clay+roof q:terracotta q:roof+tiles+red RoofingTiles006'
  [ashlar]='q:stone+wall q:stone+bricks Bricks076A Bricks075A Bricks066'
)
# Plusieurs candidats possibles par matériau (séparés par des espaces) : identifiants ambientCG ou recherches « q:mots ».
fetch_one() { # name id res px
  local name=$1 id=$2 res=$3 px=$4
  curl -sSfL -o "$TMP/$id.zip" "https://ambientcg.com/get?file=${id}_${res}-JPG.zip" && unzip -oq "$TMP/$id.zip" -d "$TMP/$id" || return 1
  for map in Color NormalGL Roughness Opacity; do
    src=$(ls "$TMP/$id"/*_"$map".jpg "$TMP/$id"/*/*_"$map".jpg 2>/dev/null | head -1 || true)
    [ -n "$src" ] || { [ "$map" = Opacity ] || echo "manquant : $id $map"; continue; }
    dst="$OUT/${name}_$(echo "$map" | tr 'A-Z' 'a-z' | sed 's/normalgl/normal/').jpg"
    convert "$src" -resize ${px}x${px}\> -strip -quality 82 "$dst"
  done
}
for name in "${!MATS[@]}"; do
  [ -f "$OUT/${name}_color.jpg" ] && continue
  res=1K; px=1024; [ -n "${HI[$name]:-}" ] && { res=2K; px=2048; }
  done_ok=
  for cand in ${MATS[$name]}; do
    id=$cand
    if [[ $id == q:* ]]; then
      # Premier résultat de la recherche ambientCG (tous les assets ambientCG sont CC0).
      q=${id#q:}
      ids=$(curl -sSf "https://ambientcg.com/api/v2/full_json?sort=Popular&limit=5&type=Material&q=${q}" \
        | python3 -c 'import sys,json;a=json.load(sys.stdin).get("foundAssets",[]);print(" ".join(x["assetId"] for x in a))' || true)
      echo "recherche $q → ${ids:-rien}"
      id=${ids%% *}
      [ -n "$id" ] || continue
    fi
    if fetch_one "$name" "$id" "$res" "$px"; then echo "$name ← $id"; done_ok=1; break; fi
    echo "échec : $id"
  done
  [ -n "$done_ok" ] || echo "introuvable : $name (repli neutre)"
done

# Atlas de façades : plusieurs vrais matériaux de mur par atlas (une seule texture par carte, pour rester sous la
# limite de 16 unités de texture du shader des bâtiments). L'ordre des cases (ligne par ligne, depuis le haut à
# gauche) doit rester celui de WALL_SLOTS / FACADE_SLOTS dans src/render/materials.ts.
# Murs (4×2) : enduits ×4, pierre de taille (ashlar local), pierre dorée, brique, béton.
WALL_IDS="Plaster001 Plaster007 PaintedPlaster017 Plaster002 local:ashlar Bricks084 Bricks085 Concrete034"
# Tours de bureaux (2×2) : façades photographiées (vitrages, ossatures), 13 m de côté.
FACADE_IDS="Facade018A Facade019A Facade020A Facade006"
make_atlas() { # nom colonnes "ids"
  local name=$1 cols=$2 ids=$3
  [ -f "$OUT/${name}_color.jpg" ] && return 0
  local dir="$TMP/atlas_$name"; mkdir -p "$dir"
  local i=0
  for id in $ids; do
    if [[ $id == local:* ]]; then
      for map in color normal roughness; do cp "$OUT/${id#local:}_$map.jpg" "$dir/${i}_$map.jpg"; done
    else
      curl -sSfL -o "$TMP/$id.zip" "https://ambientcg.com/get?file=${id}_1K-JPG.zip" && unzip -oq "$TMP/$id.zip" -d "$TMP/$id" || { echo "échec atlas : $id"; return 1; }
      for map in Color NormalGL Roughness; do
        src=$(ls "$TMP/$id"/*_"$map".jpg "$TMP/$id"/*/*_"$map".jpg 2>/dev/null | head -1 || true)
        dst="$dir/${i}_$(echo "$map" | tr 'A-Z' 'a-z' | sed 's/normalgl/normal/').jpg"
        if [ -n "$src" ]; then cp "$src" "$dst"; else
          echo "manquant : $id $map (neutre)"
          case $map in NormalGL) convert -size 1024x1024 xc:'rgb(128,128,255)' "$dst";; *) convert -size 1024x1024 xc:'rgb(200,200,200)' "$dst";; esac
        fi
      done
    fi
    echo "$name[$i] ← $id"
    i=$((i + 1))
  done
  # Couleur à 1024 px par case, relief et rugosité à 512 px (poids réduit, peu visible).
  for map in color normal roughness; do
    px=1024; [ "$map" = color ] || px=512
    files=(); for ((k = 0; k < i; k++)); do files+=("$dir/${k}_$map.jpg"); done
    montage "${files[@]}" -resize ${px}x${px}! -tile ${cols}x -geometry +0+0 -strip -quality 80 "$OUT/${name}_$map.jpg"
  done
}
make_atlas wall 4 "$WALL_IDS"
make_atlas facade 2 "$FACADE_IDS"
rm -f "$OUT"/glass_*.jpg

echo "$VERSION" > "$OUT/.version"
ls -la "$OUT"
du -sh "$OUT"
