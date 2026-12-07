/** Données vectorielles d'une tuile, en coordonnées locales (mètres). */
export interface RoadData {
  /** Polyligne aplatie [x0, z0, x1, z1, ...]. */
  pts: number[];
  /** Largeur de chaussée (m). */
  w: number;
  /** Classe de voie (voir ROAD_CLASS). */
  c: number;
  /** 1 si pont. */
  b?: 1;
  /** 1 si sens unique. */
  o?: 1;
  /** Ponts : extrémités de la voie complète (avant découpe) pour caler le tablier. */
  e?: [number, number, number, number];
  /**
   * Ponts : culées de l'ouvrage complet (points où il rejoint le sol), par groupes de 4 :
   * [x, z, distance au début de la voie, distance à la fin de la voie] le long de l'ouvrage.
   * Le tablier interpole leur altitude : une voie de pont découpée au milieu du fleuve ou d'un échangeur
   * ne retombe plus au niveau de l'eau ou de la route qu'elle enjambe.
   */
  a?: number[];
  /** Ponts : longueur de la voie complète (m). */
  l?: number;
}

export interface BuildingData {
  /** Anneau extérieur aplati, sens antihoraire vu du dessus, non fermé. */
  pts: number[];
  /** Hauteur totale (m) au-dessus du sol. */
  h: number;
  /** Hauteur du bas du volume (m), pour les parties surélevées. */
  m?: number;
  /** Style : 0 immeuble, 1 maison, 2 édifice religieux, 3 moderne/bureaux, 4 industriel. */
  s: number;
  /** Graine pseudo-aléatoire stable (dérivée de l'id OSM). */
  r: number;
}

export interface TileData {
  v: 1;
  i: number;
  j: number;
  roads: RoadData[];
  buildings: BuildingData[];
  /** Polygones d'eau (anneaux extérieurs). */
  water: number[][];
  /** Îles dans les plans d'eau (anneaux « inner » des multipolygones). */
  islands?: number[][];
  /** Polylignes de tramway. */
  trams: number[][];
  /** Arbres isolés [x0, z0, ...]. */
  trees: number[];
  /** Espaces verts (anneaux extérieurs découpés à la tuile) : k = GREEN.* */
  green?: GreenArea[];
  /** Clôtures (polylignes découpées à la tuile) : k = BARRIER.* */
  barriers?: BarrierData[];
  /** Portails (barrier=gate) [x0, z0, ...]. */
  gates?: number[];
}

/** Nature d'une clôture OSM : grille en fer, mur, haie. */
export const BARRIER = { railings: 0, wall: 1, hedge: 2 } as const;
export interface BarrierData { k: number; pts: number[]; h?: number }

/** Nature d'un espace vert OSM. */
/** Types d'espaces (champ `green`) ; plaza = place piétonne en surface (sol minéral, pas un espace vert). */
export const GREEN = { park: 0, wood: 1, scrub: 2, grass: 3, rose: 4, flowers: 5, plaza: 6 } as const;
export interface GreenArea { k: number; pts: number[] }

export const ROAD_CLASS = {
  motorway: 0,
  trunk: 1,
  primary: 2,
  secondary: 3,
  tertiary: 4,
  residential: 5,
  service: 6,
  pedestrian: 7,
} as const;

/** Classes sur lesquelles on peut faire apparaître un véhicule. */
export const isDrivable = (c: number) => c <= ROAD_CLASS.service;
