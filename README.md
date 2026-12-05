# Lyon, monde ouvert

Jeu de conduite 3D en monde ouvert dans le navigateur, dont la ville est générée à partir de données ouvertes :
rues, bâtiments, arbres et cours d'eau d'OpenStreetMap, relief RGE ALTI et orthophotos de l'IGN.

> Nom de travail : « GTA » est une marque déposée de Rockstar Games ; un nom public original sera à choisir.

## Lancer

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # vérification TypeScript + build de production dans dist/
```

Commandes : **ZQSD / WASD / flèches** conduire, **Espace** frein à main, **R** replacer le véhicule,
**C** caméra, **T** avancer l'heure, **G** qualité graphique, **M** son, **H** aide. Manette prise en charge.
Paramètre d'URL `?h=14` pour choisir l'heure de départ.

## Architecture

| Dossier | Rôle |
| --- | --- |
| `src/data` | Requêtes Overpass, conversion OSM → données de tuile, relief et orthophoto IGN (WMS) |
| `src/world` | Génération des maillages dans un Web Worker, streaming des tuiles et LOD |
| `src/render` | Renderer WebGPU (repli WebGL 2 automatique), ciel physique, ombres, matériaux procéduraux (TSL) |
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
- Bibliothèques : Three.js (MIT), Rapier (Apache-2.0).
- Aucun asset propriétaire : véhicule, arbres et matériaux sont générés procéduralement.
- Sons : enregistrements libres de Wikimedia Commons, détail et licences dans `public/audio/CREDITS.md`.
  Les boucles moteur (en charge / hors charge, plusieurs régimes) sont produites par
  `python3 scripts/audio/engine.py <enregistrement Seat Ibiza>` à partir du fichier Commons crédité.
  L'ambiance de ville vient de `scripts/audio/sources.json` (workflow « Sons (licences libres) »).
