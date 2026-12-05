"""Conversion d'une voiture Sketchfab (glTF) en modèle PNJ allégé.

Usage : python scripts/sketchfab_car.py <dossier glTF> <sortie.glb> [longueur m] [rotation °]
Sortie (repère glTF, mètres) : avant vers +Z, gauche vers +X, roues au sol (y = 0), centrée.
Nœuds : « Body » (caisse, fusionnée) et « Wheel_FL/FR/RL/RR » (pivot au centre de la roue).
Les roues sont détectées par nom (wheel, tire, rim…) ou, à défaut, parmi les pièces détachées
rondes posées au sol aux quatre coins. Les textures sont réduites à 512 px (WebP).
"""
import bpy, bmesh, math, os, sys
from mathutils import Vector, Matrix

src, dst = sys.argv[-4], sys.argv[-3]
length, rot = float(sys.argv[-2]), float(sys.argv[-1])
MAX_TRIS = 14000

bpy.ops.wm.read_factory_settings(use_empty=True)
f = next((os.path.join(r, n) for r, _, ns in os.walk(src) for n in ns if n.endswith(('.gltf', '.glb'))), None)
bpy.ops.import_scene.gltf(filepath=f)
sc = bpy.context.scene

def meshes(): return [o for o in sc.objects if o.type == 'MESH']
def tris(o): return sum(len(p.vertices) - 2 for p in o.data.polygons)
def bbox(objs):
    pts = [o.matrix_world @ Vector(c) for o in objs for c in o.bound_box]
    return Vector([min(p[i] for p in pts) for i in range(3)]), Vector([max(p[i] for p in pts) for i in range(3)])
def select(objs, active=None):
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs: o.select_set(True)
    bpy.context.view_layer.objects.active = active or (objs[0] if objs else None)

# Aplatit la hiérarchie et applique les transformations.
for o in meshes():
    if o.data.users > 1: o.data = o.data.copy()
select(meshes())
bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
for o in list(sc.objects):
    if o.type != 'MESH': bpy.data.objects.remove(o, do_unlink=True)

print('Objets :', ', '.join(f'{o.name}[{tris(o)}]' for o in meshes()))
print('Matériaux :', ', '.join(m.name for m in bpy.data.materials))

# Sols, ombres et plans de présentation.
lo, hi = bbox(meshes())
for o in meshes():
    a, b = bbox([o])
    flat = (b.z - a.z) < 0.01 * (hi.z - lo.z) + 1e-4
    if flat and ((b.x - a.x) > 0.8 * (hi.x - lo.x) or 'shadow' in o.name.lower() or 'plane' in o.name.lower() or 'ground' in o.name.lower()):
        print('Supprimé (sol/ombre) :', o.name); bpy.data.objects.remove(o, do_unlink=True)

# Orientation : longueur sur Y (Blender), avant vers -Y, puis rotation manuelle éventuelle.
lo, hi = bbox(meshes())
R = Matrix.Identity(4)
if (hi.x - lo.x) > (hi.y - lo.y): R = Matrix.Rotation(math.pi / 2, 4, 'Z')
R = Matrix.Rotation(math.radians(rot), 4, 'Z') @ R
for o in meshes(): o.matrix_world = R @ o.matrix_world
select(meshes()); bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
lo, hi = bbox(meshes())
s = length / (hi.y - lo.y)
c = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))
for o in meshes(): o.matrix_world = Matrix.Scale(s, 4) @ Matrix.Translation(-c) @ o.matrix_world
select(meshes()); bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
lo, hi = bbox(meshes())
W, L, H = hi.x - lo.x, hi.y - lo.y, hi.z - lo.z
print(f'Dimensions : {W:.2f} × {L:.2f} × {H:.2f} m')

# Roues.
WHEEL = ('wheel', 'tire', 'tyre', 'rim', 'roue', 'disc', 'disk', 'brake', 'hub', 'koleso', 'shina', 'disk')
def is_round_part(a, b):
    dy, dz = b.y - a.y, b.z - a.z
    return a.z < 0.06 * H + 0.03 and 0.35 < dz < 1.3 and abs(dy - dz) < 0.3 * dz and (b.x - a.x) < 0.42 * W \
        and (abs(a.x) > 0.2 * W or abs(b.x) > 0.2 * W)

named = [o for o in meshes() if any(k in (o.name + ' ' + ' '.join(m.name for m in o.data.materials if m)).lower() for k in WHEEL)]
parts = []
if named:
    # Un objet nommé roue peut contenir les quatre : on le découpe en pièces.
    select(named); bpy.ops.object.join() if len(named) > 1 else None
    w = bpy.context.view_layer.objects.active
    select([w]); bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.separate(type='LOOSE'); bpy.ops.object.mode_set(mode='OBJECT')
    parts = [o for o in bpy.context.selected_objects]
    print('Roues par nom :', len(parts), 'pièces')
else:
    body_all = meshes()
    select(body_all); bpy.ops.object.join()
    b = bpy.context.view_layer.objects.active
    bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.separate(type='LOOSE'); bpy.ops.object.mode_set(mode='OBJECT')
    loose = list(bpy.context.selected_objects)
    # Une roue = pièces dans la boîte d'une grande pièce ronde au sol.
    rounds = [o for o in loose if is_round_part(*bbox([o]))]
    for r in rounds:
        a, bb = bbox([r])
        for o in loose:
            if o in parts: continue
            p, q = bbox([o])
            if p.x >= a.x - 0.02 and q.x <= bb.x + 0.02 and p.y >= a.y - 0.02 and q.y <= bb.y + 0.02 and p.z >= a.z - 0.02 and q.z <= bb.z + 0.02:
                parts.append(o)
    print('Roues par forme :', len(rounds), 'pièces rondes,', len(parts), 'pièces au total')

# Pièces trop hautes pour une roue (ailes, garde-boue nommés « wheel… ») : rendues à la caisse.
hs = sorted(bbox([o])[1].z - bbox([o])[0].z for o in parts)
big = [h for h in hs if h > 0.3]
med = big[len(big) // 2] if big else 1
parts = [o for o in parts if bbox([o])[1].z - bbox([o])[0].z <= 1.3 * med]
wheels = {}
for o in parts:
    a, b = bbox([o]); m = (a + b) / 2
    if m.z > 0.5 * H: continue
    k = ('F' if m.y < 0 else 'R') + ('L' if m.x > 0 else 'R')
    wheels.setdefault(k, []).append(o)
if len(wheels) != 4:
    print('::warning::roues non séparées (' + ','.join(wheels) + ') : roues fixes')
    wheels = {}
body = [o for o in meshes() if not any(o in v for v in wheels.values())]
select(body); bpy.ops.object.join() if len(body) > 1 else None
body = bpy.context.view_layer.objects.active
body.name = 'Body'
for k, objs in wheels.items():
    select(objs); bpy.ops.object.join() if len(objs) > 1 else None
    w = bpy.context.view_layer.objects.active
    a, b = bbox([w]); ctr = (a + b) / 2
    w.data.transform(Matrix.Translation(-ctr)); w.location = ctr
    w.name = 'Wheel_' + k
    if tris(w) > 3000:
        select([w]); d = w.modifiers.new('dec', 'DECIMATE'); d.ratio = 3000 / tris(w); bpy.ops.object.modifier_apply(modifier='dec')
    print(f'Wheel_{k} : centre ({ctr.x:.2f}, {ctr.y:.2f}, {ctr.z:.2f}), rayon {(b.z - a.z) / 2:.2f}, {tris(w)} tri')

# Allègement : soudure, puis décimation de la caisse seulement (roues rondes).
select([body]); bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.mesh.remove_doubles(threshold=0.0005); bpy.ops.object.mode_set(mode='OBJECT')
t = tris(body)
if t > MAX_TRIS:
    d = body.modifiers.new('dec', 'DECIMATE'); d.ratio = MAX_TRIS / t; d.use_collapse_triangulate = True
    bpy.ops.object.modifier_apply(modifier='dec')
print(f'Caisse : {t} → {tris(body)} tri ; total {sum(tris(o) for o in meshes())} tri')

for img in bpy.data.images:
    if img.size[0] > 512 or img.size[1] > 512:
        k = 512 / max(img.size); img.scale(max(1, int(img.size[0] * k)), max(1, int(img.size[1] * k)))

bpy.ops.export_scene.gltf(filepath=dst, export_format='GLB', export_image_format='JPEG', export_jpeg_quality=85,
                          export_apply=True, export_yup=True, export_animations=False, export_cameras=False, export_lights=False)
print('Écrit', dst, os.path.getsize(dst) // 1024, 'Ko')
