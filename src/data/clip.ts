import type { TileBounds } from '../geo.ts';

/** Découpe une polyligne [x,z,...] par un rectangle ; renvoie les morceaux intérieurs. */
export function clipPolyline(pts: number[], b: TileBounds): number[][] {
  const out: number[][] = [];
  let cur: number[] | null = null;
  for (let k = 0; k + 3 < pts.length; k += 2) {
    const seg = clipSegment(pts[k], pts[k + 1], pts[k + 2], pts[k + 3], b);
    if (!seg) { cur = null; continue; }
    const [ax, az, bx, bz] = seg;
    if (cur && Math.abs(cur[cur.length - 2] - ax) < 1e-6 && Math.abs(cur[cur.length - 1] - az) < 1e-6) {
      cur.push(bx, bz);
    } else {
      cur = [ax, az, bx, bz];
      out.push(cur);
    }
    // Le segment sort du rectangle : on coupe la polyligne.
    if (bx !== pts[k + 2] || bz !== pts[k + 3]) cur = null;
  }
  return out.filter((p) => p.length >= 4);
}

/** Liang–Barsky. */
function clipSegment(x0: number, z0: number, x1: number, z1: number, b: TileBounds): [number, number, number, number] | null {
  const dx = x1 - x0, dz = z1 - z0;
  let t0 = 0, t1 = 1;
  const p = [-dx, dx, -dz, dz];
  const q = [x0 - b.minX, b.maxX - x0, z0 - b.minZ, b.maxZ - z0];
  for (let k = 0; k < 4; k++) {
    if (p[k] === 0) {
      if (q[k] < 0) return null;
    } else {
      const t = q[k] / p[k];
      if (p[k] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
      else { if (t < t0) return null; if (t < t1) t1 = t; }
    }
  }
  return [x0 + t0 * dx, z0 + t0 * dz, x0 + t1 * dx, z0 + t1 * dz];
}

/** Sutherland–Hodgman : découpe un polygone (anneau [x,z,...] non fermé) par un rectangle. */
export function clipPolygon(ring: number[], b: TileBounds): number[] {
  type Edge = (x: number, z: number) => number; // > 0 : intérieur
  const edges: Edge[] = [
    (x) => x - b.minX,
    (x) => b.maxX - x,
    (_x, z) => z - b.minZ,
    (_x, z) => b.maxZ - z,
  ];
  let poly = ring;
  for (const inside of edges) {
    const n = poly.length / 2;
    if (n < 3) return [];
    const next: number[] = [];
    for (let k = 0; k < n; k++) {
      const ax = poly[k * 2], az = poly[k * 2 + 1];
      const bx = poly[((k + 1) % n) * 2], bz = poly[((k + 1) % n) * 2 + 1];
      const da = inside(ax, az), db = inside(bx, bz);
      if (da >= 0) next.push(ax, az);
      if ((da >= 0) !== (db >= 0)) {
        const t = da / (da - db);
        next.push(ax + (bx - ax) * t, az + (bz - az) * t);
      }
    }
    poly = next;
  }
  return poly.length >= 6 ? poly : [];
}

/** Aire signée (repère x est / z sud) : > 0 si antihoraire vu du dessus (y vers le haut). */
export function signedArea(ring: number[]): number {
  let a = 0;
  const n = ring.length / 2;
  for (let k = 0; k < n; k++) {
    const x0 = ring[k * 2], z0 = ring[k * 2 + 1];
    const x1 = ring[((k + 1) % n) * 2], z1 = ring[((k + 1) % n) * 2 + 1];
    a += x0 * z1 - x1 * z0;
  }
  // z pointe vers le sud : on inverse pour raisonner vu du dessus.
  return -a / 2;
}

export function centroid(ring: number[]): [number, number] {
  let x = 0, z = 0;
  const n = ring.length / 2;
  for (let k = 0; k < n; k++) { x += ring[k * 2]; z += ring[k * 2 + 1]; }
  return [x / n, z / n];
}
