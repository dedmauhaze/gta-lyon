// Ne garde que les animations dont le nom correspond à l'expression donnée : node keep-anims.mjs in.glb out.glb 'walk|idle'
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { prune } from '@gltf-transform/functions';

const [src, dst, pattern] = process.argv.slice(2);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const doc = await io.read(src);
const re = new RegExp(pattern, 'i');
for (const a of doc.getRoot().listAnimations()) if (!re.test(a.getName())) a.dispose();
await doc.transform(prune());
console.log('animations gardées :', doc.getRoot().listAnimations().map((a) => a.getName()).join(', '));
await io.write(dst, doc);
