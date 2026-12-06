"""Conversion d'un scan Sketchfab (glTF) en monument allégé.

Usage : python scripts/monument_convert.py <dossier glTF> <sortie.glb> <hauteur m> <rotation °> <coupe>
<coupe> : fraction de la hauteur d'origine retirée en bas (socle du scan), 0 = rien.
Sortie (repère glTF, mètres) : base posée à y = 0, centrée en x/z, hauteur totale = <hauteur>.
Un seul maillage (≤ MAX_TRIS triangles), textures ≤ 1024 px (JPEG).
"""
import bpy, math, os, sys
from mathutils import Vector, Matrix

src, dst = sys.argv[-5], sys.argv[-4]
height, rot, cut = float(sys.argv[-3]), float(sys.argv[-2]), float(sys.argv[-1])
MAX_TRIS = 60000

bpy.ops.wm.read_factory_settings(use_empty=True)
f = next((os.path.join(r, n) for r, _, ns in os.walk(src) for n in ns if n.endswith(('.gltf', '.glb'))), None)
bpy.ops.import_scene.gltf(filepath=f)
sc = bpy.context.scene

def meshes(): return [o for o in sc.objects if o.type == 'MESH']
def tris(o): return sum(len(p.vertices) - 2 for p in o.data.polygons)
def bbox(objs):
    pts = [o.matrix_world @ v.co for o in objs for v in o.data.vertices]
    return Vector([min(p[i] for p in pts) for i in range(3)]), Vector([max(p[i] for p in pts) for i in range(3)])
def select(objs):
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs: o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]

for o in meshes():
    if o.data.users > 1: o.data = o.data.copy()
select(meshes())
bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
for o in list(sc.objects):
    if o.type != 'MESH': bpy.data.objects.remove(o, do_unlink=True)
print('Objets :', ', '.join(f'{o.name}[{tris(o)}]' for o in meshes()))

# Une seule carte UV et pas de couleurs par sommet : sinon la fusion cumule les attributs (fichier ×5).
for o in meshes():
    uv = o.data.uv_layers.active
    for l in [l for l in o.data.uv_layers if l != uv]: o.data.uv_layers.remove(l)
    if uv: uv.name = 'UVMap'
    for a in list(o.data.color_attributes): o.data.color_attributes.remove(a)

select(meshes()); bpy.ops.object.join() if len(meshes()) > 1 else None
obj = bpy.context.view_layer.objects.active
obj.name = 'Monument'
obj.data.transform(Matrix.Rotation(math.radians(rot), 4, 'Z'))
lo, hi = bbox([obj])
if cut > 0:
    import bmesh
    zc = lo.z + cut * (hi.z - lo.z)
    bm = bmesh.new(); bm.from_mesh(obj.data)
    bmesh.ops.delete(bm, geom=[f for f in bm.faces if max(v.co.z for v in f.verts) < zc], context='FACES')
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context='VERTS')
    bm.to_mesh(obj.data); bm.free()
    lo, hi = bbox([obj])
s = height / (hi.z - lo.z)
c = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))
obj.data.transform(Matrix.Scale(s, 4) @ Matrix.Translation(-c))
lo, hi = bbox([obj])
print(f'Dimensions : {hi.x - lo.x:.2f} × {hi.y - lo.y:.2f} × {hi.z - lo.z:.2f} m')

select([obj]); bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.mesh.remove_doubles(threshold=0.0005); bpy.ops.object.mode_set(mode='OBJECT')
t = tris(obj)
if t > MAX_TRIS:
    d = obj.modifiers.new('dec', 'DECIMATE'); d.ratio = MAX_TRIS / t; d.use_collapse_triangulate = True
    bpy.ops.object.modifier_apply(modifier='dec')
print(f'Triangles : {t} → {tris(obj)}')

for img in bpy.data.images:
    if img.size[0] > 1024 or img.size[1] > 1024:
        k = 1024 / max(img.size); img.scale(max(1, int(img.size[0] * k)), max(1, int(img.size[1] * k)))

bpy.ops.export_scene.gltf(filepath=dst, export_format='GLB', export_image_format='JPEG', export_jpeg_quality=85,
                          export_apply=True, export_yup=True, export_animations=False, export_cameras=False, export_lights=False)
print('Écrit', dst, os.path.getsize(dst) // 1024, 'Ko')
