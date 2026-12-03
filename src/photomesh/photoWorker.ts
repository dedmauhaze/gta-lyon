import { parseB3dm } from './b3dm.ts';
import { compactTileset, PHOTOMESH_PYRAMID, type PhotoIndex, type RawTile } from './tileset.ts';

export type PhotoRequest =
  | { type: 'tile'; id: number; url: string; maxTex: number }
  | { type: 'index'; bounds: { x0: number; z0: number; x1: number; z1: number } };

export interface PhotoTilePart {
  position: Float32Array;
  uv: Float32Array;
  index: Uint16Array | Uint32Array;
  image: ImageBitmap | null;
}

export type PhotoResponse =
  | { type: 'tile'; id: number; center: [number, number, number]; minY: number; maxY: number; parts: PhotoTilePart[]; bytes: number }
  | { type: 'error'; id: number; message: string }
  | { type: 'index'; index: PhotoIndex | null; message?: string };

const scope = self as unknown as {
  postMessage(msg: PhotoResponse, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<PhotoRequest>) => void) | null;
};

async function decodeImage(blob: Blob, maxTex: number): Promise<ImageBitmap> {
  const opts: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const bmp = await createImageBitmap(blob, opts);
  if (bmp.width <= maxTex && bmp.height <= maxTex) return bmp;
  const k = maxTex / Math.max(bmp.width, bmp.height);
  const small = await createImageBitmap(bmp, { ...opts, resizeWidth: Math.round(bmp.width * k), resizeHeight: Math.round(bmp.height * k), resizeQuality: 'high' });
  bmp.close();
  return small;
}

async function loadTile(id: number, url: string, maxTex: number) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const c = parseB3dm(buf);
  const parts: PhotoTilePart[] = [];
  const transfer: Transferable[] = [];
  for (const p of c.parts) {
    const image = p.image ? await decodeImage(p.image, maxTex) : null;
    parts.push({ position: p.position, uv: p.uv, index: p.index, image });
    transfer.push(p.position.buffer, p.uv.buffer, p.index.buffer);
    if (image) transfer.push(image);
  }
  scope.postMessage({ type: 'tile', id, center: c.center, minY: c.minY, maxY: c.maxY, parts, bytes: buf.byteLength }, transfer);
}

/** Repli si l'index précalculé est absent : télécharge la pyramide complète (~21 Mo) et la compacte ici. */
async function buildIndex(bounds: { x0: number; z0: number; x1: number; z1: number }) {
  const res = await fetch(PHOTOMESH_PYRAMID);
  if (!res.ok) throw new Error(`pyramide HTTP ${res.status}`);
  const json = (await res.json()) as { root: RawTile };
  return compactTileset(json.root, PHOTOMESH_PYRAMID.replace(/tileset\.json$/, ''), bounds);
}

scope.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === 'tile') {
    loadTile(msg.id, msg.url, msg.maxTex).catch((err) => scope.postMessage({ type: 'error', id: msg.id, message: String(err?.message ?? err) }));
  } else if (msg.type === 'index') {
    buildIndex(msg.bounds)
      .then((index) => scope.postMessage({ type: 'index', index }))
      .catch((err) => scope.postMessage({ type: 'index', index: null, message: String(err?.message ?? err) }));
  }
};
