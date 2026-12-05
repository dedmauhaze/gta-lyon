"""Variante allégée de public/models/car.glb pour la circulation (PNJ).

Usage : python scripts/npc_car.py  (module « bpy » de Blender requis : pip install bpy)
Entrée : public/models/car.glb (« Car Concept », Eric Chadwick, CC BY 4.0).
Sortie : public/models/npc-car.glb : habitacle simplifié, essuie-glaces/freins supprimés, maillages décimés et
fusionnés par matériau (carrosserie + 4 roues), textures réduites à 256 px. ≈ 15 k triangles.
"""
import bpy, os
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
SRC = os.path.join(ROOT, 'public/models/car.glb')
DST = os.path.join(ROOT, 'public/models/npc-car.glb')

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC)
objs = bpy.data.objects
DROP = ('BodyWindshieldWipers', 'Engine', 'License', 'BodyHoodInterior', 'BodyHoodUnder', 'Interior')
KEEP_INTERIOR = ('InteriorSeatsColor1', 'InteriorSeatsColor2', 'InteriorDashSides', 'InteriorDashMid', 'InteriorMid', 'InteriorFloor')
for o in list(objs):
    if o.type != 'MESH': continue
    n = o.name
    if ('BrakePad' in n or 'BrakeDisc' in n) or (n.startswith(DROP) and not n.startswith(KEEP_INTERIOR)) or n.startswith('BodyWindshieldWipers'):
        bpy.data.objects.remove(o, do_unlink=True)

def tris(o): return sum(len(p.vertices) - 2 for p in o.data.polygons)
def decimate(o, ratio):
    if ratio >= 1: return
    m = o.modifiers.new('dec', 'DECIMATE'); m.ratio = ratio
    bpy.context.view_layer.objects.active = o
    bpy.ops.object.modifier_apply(modifier='dec')

bpy.context.view_layer.update()
for o in list(objs):
    if o.type != 'MESH': continue
    t = tris(o)
    w = o
    while w.parent and not w.name.startswith('Wheel'): w = w.parent
    if w.name.startswith('Wheel'):
        # Roues : pneus intacts (bien ronds), jantes allégées sans perdre leur contour.
        if 'Rim' in o.name: decimate(o, 0.15)
        continue
    if 'Rim' in o.name: decimate(o, 0.05)
    elif o.name.startswith('Interior'): decimate(o, 0.15)
    elif t > 4000: decimate(o, 0.22)
    elif t > 1000: decimate(o, 0.35)
    elif t > 300: decimate(o, 0.6)

# Fusion : chaque roue (jante + pneu) dans son repère, le reste dans le repère de la caisse.
wheels = [o for o in objs if o.type == 'EMPTY' and o.name.startswith('Wheel') and o.name in ('WheelFrontL', 'WheelFrontR', 'WheelRearL', 'WheelRearR')]
def descendants(o):
    out = []
    for c in o.children: out += [c] + descendants(c)
    return out
def join(meshes, name):
    bpy.ops.object.select_all(action='DESELECT')
    for m in meshes: m.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.join()
    j = bpy.context.view_layer.objects.active
    j.name = name
    return j
wheel_meshes = set()
for w in wheels:
    ms = [d for d in descendants(w) if d.type == 'MESH']
    wheel_meshes.update(ms)
body = [o for o in objs if o.type == 'MESH' and o not in wheel_meshes]
# Tout aplatir en coordonnées monde (on conserve les empties de roues comme pivots).
for o in list(objs):
    if o.type == 'MESH':
        mw = o.matrix_world.copy(); o.parent = None; o.matrix_world = mw
bpy.ops.object.select_all(action='DESELECT')
for o in objs:
    if o.type == 'MESH': o.select_set(True)
bpy.context.view_layer.objects.active = body[0]
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
b = join(body, 'Body')
# Regroupe les maillages de roue par proximité du pivot.
groups = {w.name: [] for w in wheels}
for m in wheel_meshes:
    c = sum((m.matrix_world @ v.co for v in m.data.vertices), m.matrix_world.translation * 0) / max(1, len(m.data.vertices))
    best = min(wheels, key=lambda w: (w.matrix_world.translation - c).length)
    groups[best.name].append(m)
for w in wheels:
    j = join(groups[w.name], w.name + 'Mesh')
    # Origine au centre géométrique du pneu (axe de rotation exact : pas de voile quand la roue tourne).
    xs = [ (j.matrix_world @ v.co) for v in j.data.vertices ]
    import mathutils
    lo = mathutils.Vector((min(p.x for p in xs), min(p.y for p in xs), min(p.z for p in xs)))
    hi = mathutils.Vector((max(p.x for p in xs), max(p.y for p in xs), max(p.z for p in xs)))
    piv = (lo + hi) / 2
    print(w.name, 'pivot', tuple(round(c, 4) for c in piv), 'empty', tuple(round(c, 4) for c in w.matrix_world.translation), 'radius', round((hi.z - lo.z) / 2, 4))
    for v in j.data.vertices: v.co -= piv
    j.location = piv
for o in list(objs):
    if o.type == 'EMPTY': bpy.data.objects.remove(o, do_unlink=True)
for img in bpy.data.images:
    if img.size[0] > 256: img.scale(256, max(1, int(256 * img.size[1] / img.size[0])))
total = sum(tris(o) for o in objs if o.type == 'MESH')
print('NPC car triangles:', total)
bpy.ops.export_scene.gltf(filepath=DST, export_format='GLB', export_image_format='JPEG', export_jpeg_quality=85,
                          export_apply=True, export_animations=False, export_extras=False)
print('written', DST, os.path.getsize(DST))
