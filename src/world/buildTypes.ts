/** Géométrie prête à envoyer au thread principal (ArrayBuffers transférables). */
export interface GeomArrays {
  position: Float32Array;
  normal?: Float32Array;
  uv?: Float32Array;
  color?: Float32Array;
  /** Attribut libre vec4 propre à chaque matériau. */
  info?: Float32Array;
  index: Uint32Array;
}

export interface BuiltTile {
  key: string;
  i: number;
  j: number;
  lod: 'near' | 'far';
  terrain: GeomArrays;
  buildings: GeomArrays | null;
  roads: GeomArrays | null;
  water: GeomArrays | null;
  rails: GeomArrays | null;
  /** Arbres : [x, y, z, échelle] × n. */
  trees: Float32Array;
  /** Proche : plantes basses [x, y, z, cap, échelle, modèle] × n (modèles : SHRUB). */
  shrubs: Float32Array;
  /** Proche : grilles (barreaux découpés au shader, hauteur dans color.r), murs, haies. */
  barriers: { iron: GeomArrays | null; wall: GeomArrays | null; hedge: GeomArrays | null; gold: GeomArrays | null; glass: GeomArrays | null } | null;
  /** Proche : monuments à poser côté rendu [id, x, y, z, cap] × n (LANDMARK_ID). */
  landmarks: Float32Array;
  /** Mobilier urbain (proche uniquement) : [x, y, z, cap, type] × n. */
  props: Float32Array;
  /** Collisions (proche uniquement) : un seul maillage statique fusionné. */
  collider: { position: Float32Array; index: Uint32Array } | null;
  ortho: ImageBitmap | null;
  /** Proche : masque du fleuve 512×512 (255 = eau), pour découper le sol au contour exact des quais. */
  waterMask: Uint8Array | null;
  /** Espaces verts OSM (256×256, 2 canaux) : R 255 herbe forcée / 150 parc ; G places piétonnes (255 parc, 128 ville). */
  greenMask: Uint8Array | null;
  /** Minicarte : polylignes de routes et polygones (coordonnées locales). */
  map: { roads: { pts: Float32Array; w: number; c: number }[]; water: Float32Array[]; islands: Float32Array[]; buildings: Float32Array[] };
  /** Points de route carrossables pour (ré)apparaître : [x, y, z, cap] × n. */
  spawns: Float32Array;
  /** Proche : réseau de circulation (axes des voies) et passages piétons [x, z, ux, uz, demi-largeur] × n. */
  traffic: { roads: { pts: Float32Array; ys: Float32Array; w: number; c: number; o: number; b: number }[]; zebras: Float32Array } | null;
}
