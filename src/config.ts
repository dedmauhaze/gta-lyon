/** Origine du repère local : place Bellecour. x = est, z = sud (repère Three.js), y = altitude NGF. */
export const ORIGIN = { lat: 45.7578, lon: 4.8320 };

/** Taille d'une tuile de streaming, en mètres. */
export const TILE_SIZE = 500;

/** Emprise jouable (Métropole de Lyon, approximatif). */
export const WORLD_BOUNDS = { south: 45.69, west: 4.76, north: 45.83, east: 4.96 };

/** Rayon (en tuiles) chargé en détail complet (routes, collisions, arbres). */
export const NEAR_RADIUS = 1;
/** Rayon (en tuiles) chargé en LOD lointain (relief, orthophoto, bâtiments). */
export const FAR_RADIUS = 2;

/** Résolution de la grille de relief (sommets par côté). */
export const TERRAIN_RES = { near: 65, far: 33 };
/** Résolution de l'orthophoto par tuile (pixels). */
export const ORTHO_RES = { near: 2048, far: 512 };

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

export const IGN_WMS = 'https://data.geopf.fr/wms-r/wms';
