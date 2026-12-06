# Lyon, monde ouvert

Jeu de conduite 3D en monde ouvert dans le navigateur, dont la ville est générée à partir de données ouvertes :
rues, bâtiments, arbres et cours d'eau d'OpenStreetMap, relief RGE ALTI et orthophotos de l'IGN,
et, pour le rendu photoréaliste, le photomaillage 3D 2023 de la Métropole de Lyon.

> Nom de travail : « GTA » est une marque déposée de Rockstar Games ; un nom public original sera à choisir.

## Lancer

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # vérification TypeScript + build de production dans dist/
```

Commandes : **ZQSD / WASD / flèches** conduire, **Espace** frein à main, **R** replacer le véhicule,
**C** caméra, **T** avancer l'heure, **G** qualité graphique, **P** ville photoréaliste / procédurale, **M** son, **H** aide. Manette prise en charge.
Paramètres d'URL : `?h=14` pour choisir l'heure de départ, `?photo=0` pour démarrer en rendu procédural.

## Architecture

| Dossier | Rôle |
| --- | --- |
| `src/data` | Requêtes Overpass, conversion OSM → données de tuile, relief et orthophoto IGN (WMS) |
| `src/world` | Génération des maillages dans un Web Worker, streaming des tuiles et LOD |
| `src/render` | Renderer WebGPU (repli WebGL 2 automatique), ciel physique, ombres, matériaux procéduraux (TSL) |
| `src/photomesh` | Streaming du photomaillage 3D Grand Lyon (3D Tiles) : index, décodage b3dm, niveaux de détail |
| `src/game` | Véhicule (Rapier, raycast vehicle), caméra, entrées, son (boucles moteur enregistrées, ambiance) |
| `src/ui` | Minicarte |
| `scripts/bake.ts` | Précalcul des tuiles OSM dans `public/tiles/osm/` |
| `scripts/audio/` | Téléchargement (Wikimedia Commons), vérification de licence et découpe des sons dans `public/audio/` |

- La ville est découpée en tuiles de 500 m. Autour du joueur : 3×3 tuiles en détail complet
  (routes, collisions, orthophoto 2048 px), puis un anneau lointain (relief, bâtiments, orthophoto 512 px).
- Toute la géométrie est construite hors du thread principal et fusionnée par tuile (quelques draw calls par tuile).
- Les façades (fenêtres, volets, vitrines, éclairage de nuit), chaussées (marquages, trottoirs, pavés) et l'eau
  sont des shaders procéduraux : aucune texture à télécharger.
- La physique tourne en WebAssembly (Rapier) ; les collisions ne sont créées que pour les tuiles proches.

## Ville photoréaliste

Par défaut, la ville affichée est le [photomaillage 3D de la Métropole de Lyon](https://www.data.gouv.fr/datasets/photomaillage-3d-de-la-metropole-de-lyon)
(prises de vues aériennes de l'été 2023, pixel de 5,5 cm, toute la Métropole), streamé en direct au format 3D Tiles depuis
data.grandlyon.com : vrais bâtiments, ponts, quais, toits, marquages au sol et végétation.

- `src/photomesh/photomesh.ts` choisit les tuiles par erreur écran (grossier au loin, fin près de la caméra), garde le parent
  affiché tant que ses enfants ne sont pas tous prêts (aucun trou) et borne la mémoire avec un cache LRU.
- Les tuiles (glTF 1.0 dans des b3dm, que le chargeur glTF de Three.js ne lit pas) sont décodées dans un Web Worker et
  reprojetées dans le repère du jeu ; la hauteur (ellipsoïdale, ≈ NGF + 50 m) est recalée en continu sur les routes.
- Physique et minicarte restent alimentées par OSM et l'IGN (collisions invisibles sous le maillage).
- L'index compact de la pyramide (`public/photomesh/index.json`) est régénéré par le workflow « Photomaillage »
  (`npm run photomesh-index`), qui produit aussi des captures d'écran de contrôle.
- Limites : les façades vues de très près restent un peu « fondues » (photogrammétrie aérienne) et l'éclairage est
  celui des photos (après-midi d'été) ; il est teinté selon l'heure. **P** rebascule sur le rendu procédural.

## Données

Par défaut, les données OSM sont téléchargées en direct depuis Overpass puis mises en cache dans le navigateur.
Pour des chargements rapides en production, précalculez les tuiles :

```bash
npm run bake                 # Presqu'île + Vieux-Lyon
npm run bake -- --area=lyon  # toute la Métropole (long, plusieurs centaines de Mo)
```

ou lancez le workflow GitHub « Précalcul des tuiles OSM ». Les tuiles présentes dans `public/tiles/osm/`
sont servies en priorité par le site.

## Licences et attributions

- © contributeurs OpenStreetMap, sous licence ODbL — https://www.openstreetmap.org/copyright
- Relief (RGE ALTI) et orthophotos (BD ORTHO) © IGN, Licence Ouverte Etalab 2.0 — https://geoservices.ign.fr/
- Photomaillage 3D 2023 © Métropole de Lyon, Licence Ouverte 2.0 — https://data.grandlyon.com
- Bibliothèques : Three.js (MIT), Rapier (Apache-2.0).
- Aucun asset propriétaire : véhicule, arbres et matériaux du rendu procédural sont générés procéduralement.
- Sons : enregistrements libres de Wikimedia Commons, détail et licences dans `public/audio/CREDITS.md`.
  Les boucles moteur (en charge / hors charge, 14 régimes) sont produites par
  `python3 scripts/audio/sweep.py <enregistrement Hyundai i30>` et le roulement par
  `python3 scripts/audio/roll.py <Car on cobblestone.ogg>`, à partir des fichiers Commons crédités.
  L'ambiance de ville vient de `scripts/audio/sources.json` (workflow « Sons (licences libres) »).

## Crédits des assets

- Voiture : « Car Concept », Eric Chadwick / Darmstadt Graphics Group GmbH (2024), CC BY 4.0 — d'après un modèle du domaine public de Unity Fan ; source : KhronosGroup/glTF-Sample-Assets. Logos retirés, textures recompressées (`public/models/car.glb`).
- Voitures de la circulation : même modèle, version allégée générée par `scripts/npc_car.py` (`public/models/npc-car.glb`), CC BY 4.0.
- Véhicules PNJ : modèles Sketchfab sous licence CC BY 4.0 (marques fictives), téléchargés et vérifiés par `.github/workflows/cars.yml` (`scripts/sketchfab.py`, liste dans `scripts/sketchfab-cars.txt`, secret `SKETCHFAB_TOKEN`) puis réorientés, mis à l'échelle et allégés par `scripts/sketchfab_car.py` ; titres, auteurs et liens dans `public/models/traffic/CREDITS.txt`.
- Piétons : 12 avatars de la Microsoft Rocketbox Avatar Library, © 2020 Microsoft, licence MIT (texte complet dans `public/models/peds/LICENSE.txt`) ; source : microsoft/Microsoft-Rocketbox. Squelette réduit, maillage allégé, atlas de textures et animations de marche/attente reciblées par `scripts/pedestrians.py`.
- Textures de matériaux : ambientCG (CC0).
- Données : © contributeurs OpenStreetMap (ODbL), IGN (Licence Ouverte Etalab), Métropole de Lyon (Licence Ouverte).
