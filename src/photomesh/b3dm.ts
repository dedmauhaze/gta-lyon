import { lonLatToLocal } from '../geo.ts';

/** Primitive décodée d'un b3dm : sommets en repère local du jeu, relatifs à `center`. */
export interface PhotoPart {
  position: Float32Array;
  uv: Float32Array;
  index: Uint16Array | Uint32Array;
  /** Image encodée (JPEG/PNG). */
  image: Blob | null;
}

export interface PhotoContent {
  /** Centre local [x, y, z] (y = hauteur ellipsoïdale). */
  center: [number, number, number];
  parts: PhotoPart[];
  /** Hauteurs min/max réelles (ellipsoïdales). */
  minY: number;
  maxY: number;
}

const TYPE_SIZE: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const COMP_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

type Json = Record<string, any>;

/** Lit un accessor glTF (1.0 ou 2.0) en tableau typé compact. */
function readAccessor(gltf: Json, bin: DataView, id: string | number): Float32Array | Uint16Array | Uint32Array {
  const acc = gltf.accessors[id];
  const view = gltf.bufferViews[acc.bufferView];
  const n = TYPE_SIZE[acc.type];
  const cs = COMP_SIZE[acc.componentType];
  const stride = acc.byteStride || view.byteStride || n * cs;
  const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out = acc.componentType === 5126 ? new Float32Array(acc.count * n)
    : acc.componentType === 5125 ? new Uint32Array(acc.count * n) : new Uint16Array(acc.count * n);
  for (let i = 0; i < acc.count; i++) {
    const o = start + i * stride;
    for (let k = 0; k < n; k++) {
      const p = o + k * cs;
      switch (acc.componentType) {
        case 5126: out[i * n + k] = bin.getFloat32(p, true); break;
        case 5125: out[i * n + k] = bin.getUint32(p, true); break;
        case 5123: out[i * n + k] = bin.getUint16(p, true); break;
        case 5121: out[i * n + k] = bin.getUint8(p); break;
        default: throw new Error(`componentType ${acc.componentType} non pris en charge`);
      }
    }
  }
  return out;
}

/** Image d'un matériau (glTF 1.0 : values.* → textures → images ; glTF 2.0 : pbrMetallicRoughness.baseColorTexture). */
function materialImage(gltf: Json, bin: DataView, matId: string | number | undefined): Blob | null {
  if (matId === undefined || !gltf.materials) return null;
  const mat = gltf.materials[matId];
  let texId: string | number | undefined = mat?.pbrMetallicRoughness?.baseColorTexture?.index;
  if (texId === undefined && mat?.values) {
    for (const v of Object.values(mat.values)) if (typeof v === 'string' && gltf.textures?.[v]) { texId = v; break; }
  }
  if (texId === undefined) return null;
  const img = gltf.images?.[gltf.textures[texId].source];
  const ext = img?.extensions?.KHR_binary_glTF;
  const bvId = ext?.bufferView ?? img?.bufferView;
  if (bvId === undefined) return null;
  const view = gltf.bufferViews[bvId];
  const bytes = new Uint8Array(bin.buffer, bin.byteOffset + (view.byteOffset ?? 0), view.byteLength);
  return new Blob([bytes.slice()], { type: ext?.mimeType ?? img.mimeType ?? 'image/jpeg' });
}

// Ellipsoïde WGS84.
const A = 6378137;
const F = 1 / 298.257223563;
const B = A * (1 - F);
const E2 = F * (2 - F);
const EP2 = (A * A - B * B) / (B * B);
const DEG = 180 / Math.PI;

/** ECEF → [lon°, lat°, h] (Bowring, précision millimétrique à ces altitudes). */
function ecefToGeodetic(x: number, y: number, z: number): [number, number, number] {
  const p = Math.hypot(x, y);
  const th = Math.atan2(z * A, p * B);
  const st = Math.sin(th), ct = Math.cos(th);
  const lat = Math.atan2(z + EP2 * B * st * st * st, p - E2 * A * ct * ct * ct);
  const sl = Math.sin(lat);
  const N = A / Math.sqrt(1 - E2 * sl * sl);
  return [Math.atan2(y, x) * DEG, lat * DEG, p / Math.cos(lat) - N];
}

/** Décode un b3dm (3D Tiles 1.0) contenant du glTF binaire 1.0 ou 2.0. */
export function parseB3dm(buf: ArrayBuffer): PhotoContent {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'b3dm') throw new Error(`format inattendu : ${magic}`);
  const ftJ = dv.getUint32(12, true), ftB = dv.getUint32(16, true), btJ = dv.getUint32(20, true), btB = dv.getUint32(24, true);
  const ft = ftJ ? JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 28, ftJ))) : {};
  const g = 28 + ftJ + ftB + btJ + btB;
  const version = dv.getUint32(g + 4, true);

  let gltf: Json;
  let bin: DataView;
  if (version === 1) {
    const jsonLen = dv.getUint32(g + 12, true);
    gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, g + 20, jsonLen)));
    bin = new DataView(buf, g + 20 + jsonLen);
  } else {
    const jsonLen = dv.getUint32(g + 12, true);
    gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, g + 20, jsonLen)));
    const binStart = g + 20 + jsonLen + 8;
    bin = new DataView(buf, binStart, dv.getUint32(g + 20 + jsonLen, true));
  }

  // Centre RTC : extension glTF (1.0) ou table de propriétés b3dm.
  const rtc: number[] = gltf.extensions?.CESIUM_RTC?.center ?? ft.RTC_CENTER ?? [0, 0, 0];
  const [clon, clat, ch] = ecefToGeodetic(rtc[0], rtc[1], rtc[2]);
  const [cx, cz] = lonLatToLocal(clon, clat);
  const center: [number, number, number] = [cx, ch, cz];

  const parts: PhotoPart[] = [];
  let minY = Infinity, maxY = -Infinity;
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : Object.values(gltf.meshes ?? {});
  for (const mesh of meshes as Json[]) {
    for (const prim of mesh.primitives as Json[]) {
      if (prim.mode !== undefined && prim.mode !== 4) continue;
      const src = readAccessor(gltf, bin, prim.attributes.POSITION) as Float32Array;
      const uvSrc = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(gltf, bin, prim.attributes.TEXCOORD_0) as Float32Array : null;
      const index = prim.indices !== undefined ? readAccessor(gltf, bin, prim.indices) as Uint16Array | Uint32Array : null;
      const count = src.length / 3;
      // Les positions sont déjà en ECEF (axe Z), relatives au centre RTC : on les reprojette dans le repère du jeu.
      const position = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        const [lon, lat, h] = ecefToGeodetic(rtc[0] + src[i * 3], rtc[1] + src[i * 3 + 1], rtc[2] + src[i * 3 + 2]);
        const [x, z] = lonLatToLocal(lon, lat);
        position[i * 3] = x - cx;
        position[i * 3 + 1] = h - ch;
        position[i * 3 + 2] = z - cz;
        if (h < minY) minY = h;
        if (h > maxY) maxY = h;
      }
      const idx: Uint16Array | Uint32Array = index ?? (count < 65536 ? new Uint16Array(count) : new Uint32Array(count));
      if (!index) for (let i = 0; i < count; i++) idx[i] = i;
      parts.push({ position, uv: uvSrc ?? new Float32Array(count * 2), index: idx, image: materialImage(gltf, bin, prim.material) });
    }
  }
  return { center, parts, minY, maxY };
}
