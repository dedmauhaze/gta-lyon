/** Données partagées entre voitures et piétons à chaque image. */
export interface Agents {
  /** Voiture du joueur (cap 0 = +z, vitesse en m/s). */
  player: { x: number; z: number; yaw: number; v: number; vx: number; vz: number } | null;
  peds: { x: number; z: number }[];
  /** Altitude du sol statique sous (x, z), en partant d'un peu au-dessus de yHint ; null si rien. */
  ground(x: number, z: number, yHint: number): number | null;
}
