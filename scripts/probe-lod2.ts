/** Sonde ponctuelle (CI) : textures des maquettes LOD2 texturées Grand Lyon 2018 (tilesets LIRIS), pour juger leur netteté. */
const BASE = 'https://dataset-dl.liris.cnrs.fr/three-d-tiles-lyon-metropolis/2018/Lyon-5_2018_Textured/';
const ts = await (await fetch(BASE + 'tileset.json')).json();
const uris: string[] = [];
const walk = (t: any, d: number) => { if (t.content?.uri) uris.push(`${d}:${t.geometricError}:${t.content.uri}`); (t.children ?? []).forEach((c: any) => walk(c, d + 1)); };
walk(ts.root, 0);
console.log('contenus', uris.length, uris.slice(0, 5), uris.slice(-5));
// Feuilles : erreur géométrique la plus faible.
const leaves = uris.map((u) => u.split(':')).sort((a, b) => Number(a[1]) - Number(b[1]));
for (const [, ge, uri] of [leaves[0], leaves[Math.floor(leaves.length / 2)]]) {
  const buf = Buffer.from(await (await fetch(BASE + uri)).arrayBuffer());
  const ftJ = buf.readUInt32LE(12), ftB = buf.readUInt32LE(16), btJ = buf.readUInt32LE(20), btB = buf.readUInt32LE(24);
  const g = 28 + ftJ + ftB + btJ + btB;
  const ver = buf.readUInt32LE(g + 4), jl = buf.readUInt32LE(g + 12);
  const gltf = JSON.parse(buf.subarray(g + 20, g + 20 + jl).toString());
  const binStart = g + 20 + jl + 8;
  console.log(uri, 'ge', ge, 'octets', buf.length, 'glTF', ver, 'images', gltf.images?.length, 'meshes', gltf.meshes?.length, 'accessors', gltf.accessors?.length, 'ft', buf.subarray(28, 28 + ftJ).toString());
  console.log('  ext', gltf.extensionsUsed, 'img0', JSON.stringify(gltf.images?.[0]), 'samplers', JSON.stringify(gltf.samplers));
  for (const [k, img] of (gltf.images ?? []).slice(0, 3).entries() as IterableIterator<[number, any]>) {
    let bytes: Buffer | null = null;
    if (img.bufferView !== undefined) { const v = gltf.bufferViews[img.bufferView]; bytes = buf.subarray(binStart + (v.byteOffset ?? 0), binStart + (v.byteOffset ?? 0) + v.byteLength); }
    if (bytes) {
      const w = bytes[0] === 0xff ? 'jpeg' : 'png';
      console.log(`  image ${k} ${w} ${bytes.length} o`);
      if (bytes.length < 400_000) console.log(`@@SHOT lod2-${uri.replace(/\W/g, '_')}-${k} ${bytes.toString('base64')}`);
    } else {
      const url = new URL(img.uri, BASE + uri).href;
      const r = await fetch(url);
      const b = Buffer.from(await r.arrayBuffer());
      const dims = b[0] === 0xff ? jpegSize(b) : null;
      console.log('  image uri', url, r.status, b.length, 'o', dims);
      if (b.length < 1_500_000) console.log(`@@SHOT lod2-${img.uri.replace(/\W/g, '_')} ${b.toString('base64')}`);
    }
  }
}

function jpegSize(b: Buffer): [number, number] | null {
  let o = 2;
  while (o < b.length) {
    if (b[o] !== 0xff) return null;
    const m = b[o + 1];
    if (m >= 0xc0 && m <= 0xc3) return [b.readUInt16BE(o + 7), b.readUInt16BE(o + 5)];
    o += 2 + b.readUInt16BE(o + 2);
  }
  return null;
}
export {};
