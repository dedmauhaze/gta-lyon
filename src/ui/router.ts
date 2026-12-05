import { isDrivable, type TileData } from '../data/types.ts';

/** Graphe routier (voies carrossables) et recherche d'itinéraire A*. */
export class Router {
  private xs: number[] = [];
  private zs: number[] = [];
  private adj: number[][] = [];
  /** Arêtes inverses (sens interdits), pour un repli si aucun itinéraire légal n'existe. */
  private radj: number[][] = [];
  /** Appartenance à la composante principale du réseau (recalculée après ajout de tuiles). */
  private main: Uint8Array | null = null;
  private ids = new Map<string, number>();
  /** Grille de recherche du nœud le plus proche (cellules de 50 m). */
  private grid = new Map<string, number[]>();

  get ready() { return this.xs.length > 0; }

  /** Les tuiles sont découpées aux bords : on fusionne les sommets à moins d'un mètre. */
  private node(x: number, z: number): number {
    const kx = Math.round(x), kz = Math.round(z);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const id = this.ids.get(`${kx + dx},${kz + dz}`);
      if (id !== undefined && Math.hypot(this.xs[id] - x, this.zs[id] - z) < 1.2) return id;
    }
    const id = this.xs.length;
    this.xs.push(x); this.zs.push(z); this.adj.push([]); this.radj.push([]);
    this.ids.set(`${kx},${kz}`, id);
    const gk = `${Math.floor(x / 50)},${Math.floor(z / 50)}`;
    (this.grid.get(gk) ?? this.grid.set(gk, []).get(gk)!).push(id);
    return id;
  }

  addTile(t: TileData) {
    this.main = null;
    for (const r of t.roads) {
      if (!isDrivable(r.c)) continue;
      let prev = -1;
      for (let k = 0; k < r.pts.length; k += 2) {
        const id = this.node(r.pts[k], r.pts[k + 1]);
        if (prev >= 0 && prev !== id) {
          this.adj[prev].push(id);
          if (!r.o) this.adj[id].push(prev); else this.radj[id].push(prev);
        }
        prev = id;
      }
    }
  }

  /** Plus grande composante connexe (en ignorant les sens) : évite de s'accrocher à une impasse isolée. */
  private mainComponent(): Uint8Array {
    if (this.main) return this.main;
    const n = this.xs.length, comp = new Int32Array(n).fill(-1);
    const und: number[][] = this.adj.map((a, i) => [...a, ...this.radj[i]]);
    this.adj.forEach((a, i) => a.forEach((j) => und[j].push(i)));
    let best = -1, bestSize = 0;
    for (let i = 0, c = 0; i < n; i++, c++) {
      if (comp[i] >= 0) { c--; continue; }
      let size = 0;
      const st = [i];
      comp[i] = c;
      while (st.length) { const v = st.pop()!; size++; for (const w of und[v]) if (comp[w] < 0) { comp[w] = c; st.push(w); } }
      if (size > bestSize) { bestSize = size; best = c; }
    }
    this.main = new Uint8Array(n);
    for (let i = 0; i < n; i++) this.main[i] = comp[i] === best ? 1 : 0;
    return this.main;
  }

  nearest(x: number, z: number): number {
    const main = this.mainComponent();
    let best = -1, bd = Infinity;
    const cx = Math.floor(x / 50), cz = Math.floor(z / 50);
    for (let ring = 0; ring < 20 && best < 0; ring++) {
      for (let dx = -ring; dx <= ring; dx++) for (let dz = -ring; dz <= ring; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
        for (const id of this.grid.get(`${cx + dx},${cz + dz}`) ?? []) {
          if (!main[id]) continue;
          const d = Math.hypot(this.xs[id] - x, this.zs[id] - z);
          if (d < bd) { bd = d; best = id; }
        }
      }
    }
    return best;
  }

  /** Itinéraire [x0, z0, x1, z1, ...] du point (ax, az) au point (bx, bz), ou null. */
  route(ax: number, az: number, bx: number, bz: number): number[] | null {
    const s = this.nearest(ax, az), g = this.nearest(bx, bz);
    if (s < 0 || g < 0) return null;
    return this.search(s, g, false) ?? this.search(s, g, true);
  }

  private search(s: number, g: number, ignoreOneWay: boolean): number[] | null {
    const n = this.xs.length;
    const gs = new Float64Array(n).fill(Infinity), from = new Int32Array(n).fill(-1);
    const closed = new Uint8Array(n);
    const h = (i: number) => Math.hypot(this.xs[i] - this.xs[g], this.zs[i] - this.zs[g]);
    // Tas binaire minimal sur f = g + h.
    const heap: [number, number][] = [];
    const push = (f: number, i: number) => {
      heap.push([f, i]);
      for (let k = heap.length - 1; k > 0;) { const p = (k - 1) >> 1; if (heap[p][0] <= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        for (let k = 0; ;) {
          const l = 2 * k + 1, r = l + 1;
          let m = k;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === k) break;
          [heap[m], heap[k]] = [heap[k], heap[m]]; k = m;
        }
      }
      return top[1];
    };
    gs[s] = 0;
    push(h(s), s);
    while (heap.length) {
      const i = pop();
      if (closed[i]) continue;
      if (i === g) break;
      closed[i] = 1;
      for (const j of ignoreOneWay ? [...this.adj[i], ...this.radj[i]] : this.adj[i]) {
        const c = gs[i] + Math.hypot(this.xs[j] - this.xs[i], this.zs[j] - this.zs[i]);
        if (c < gs[j]) { gs[j] = c; from[j] = i; push(c + h(j), j); }
      }
    }
    if (s !== g && from[g] < 0) return null;
    const out: number[] = [];
    for (let i = g; i >= 0; i = from[i]) { out.push(this.zs[i], this.xs[i]); if (i === s) break; }
    out.reverse();
    return out;
  }
}
