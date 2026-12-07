"""Piétons : conversion d'avatars Microsoft Rocketbox (licence MIT) en GLB légers pour le jeu.

Usage : python scripts/pedestrians.py <dossier microsoft-rocketbox>   (module « bpy » requis : pip install bpy)
        python scripts/pedestrians.py --player <dossier microsoft-rocketbox>   (avatar du joueur à pied : walk, run, idle)
Source : https://github.com/microsoft/Microsoft-Rocketbox (MIT, © 2020 Microsoft).
Sortie : public/models/peds/<avatar>.glb, chacun avec deux animations sur place : « walk » et « idle ».

Traitements : squelette réduit (os du visage et des doigts fusionnés dans la tête et la main), maillage décimé
(≈ 4 k triangles), trois matériaux réunis en un atlas WebP 1024² (couleur + transparence des cheveux),
animations reciblées en rotations (déplacement racine retiré : le jeu déplace le piéton lui-même).
"""
import bpy, os, sys
import numpy as np

SRC = sys.argv[-1]
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
OUT = os.path.join(ROOT, 'public/models/peds')
os.makedirs(OUT, exist_ok=True)
AV = ['Female_Adult_01', 'Female_Adult_02', 'Female_Adult_04', 'Female_Adult_09', 'Female_Adult_12', 'Female_Adult_17',
      'Male_Adult_01', 'Male_Adult_03', 'Male_Adult_04', 'Male_Adult_06', 'Male_Adult_12', 'Male_Adult_16']
ANIM = {
    'm': {'walk': 'all_animations_max_motextr_xy/m_walk_neutral_01.max.fbx', 'idle': 'all_animations_max_motextr_static/m_idle_neutral_01.max.fbx'},
    'f': {'walk': 'all_animations_max_motextr_xy/f_walk_neutral_01.max.fbx', 'idle': 'all_animations_max_motextr_static/f_idle_neutral_01.max.fbx'},
}
# Joueur à pied : un avatar absent de la foule, avec une course en plus.
PLAYER = ('Male_Adult_08', {**ANIM['m'], 'run': 'all_animations_max_motextr_xy/m_run_neutral_01.max.fbx'})
CORE = {'Bip01', 'Bip01 Pelvis', 'Bip01 Spine', 'Bip01 Spine1', 'Bip01 Spine2', 'Bip01 Neck', 'Bip01 Head'}
for s in ('L', 'R'):
    CORE |= {f'Bip01 {s} {b}' for b in ('Clavicle', 'UpperArm', 'Forearm', 'Hand', 'Thigh', 'Calf', 'Foot', 'Toe0')}
TEX = 512  # côté d'une case de l'atlas (atlas 2×2)


def fcurves(act):
    try:
        return list(act.fcurves)
    except Exception:
        return [fc for l in act.layers for st in l.strips for cb in st.channelbags for fc in cb.fcurves]


def load_rgba(img, size):
    im = img.copy()
    im.scale(size, size)
    px = np.array(im.pixels[:], dtype=np.float32).reshape(size, size, 4)
    bpy.data.images.remove(im)
    return px


def convert(name, anims=None, dst=None):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sex = 'f' if name.startswith('Female') else 'm'
    bpy.ops.import_scene.fbx(filepath=f'{SRC}/Assets/Avatars/Adults/{name}/Export/{name}.fbx')
    arm = next(o for o in bpy.data.objects if o.type == 'ARMATURE')
    mesh = next(o for o in bpy.data.objects if o.type == 'MESH')
    for o in list(bpy.data.objects):
        if o.type == 'EMPTY': bpy.data.objects.remove(o, do_unlink=True)
    # Repère propre : armature à l'origine, échelle 1 (l'avatar importé porte une prise « Take 001 » à retirer).
    for o in (arm, mesh):
        if o.animation_data: o.animation_data_clear()
    for a in list(bpy.data.actions): bpy.data.actions.remove(a)
    bpy.ops.object.select_all(action='DESELECT')
    arm.select_set(True); mesh.select_set(True)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # --- Atlas : body (0,0), head (1,0), opacity (0,1) ------------------------------------------------
    texdir = f'{SRC}/Assets/Avatars/Adults/{name}/Textures'
    def find(suffix):
        for f in sorted(os.listdir(texdir)):
            if f.lower().endswith(suffix): return os.path.join(texdir, f)
        return None
    cells = [find('body_color.tga'), find('head_color.tga'), find('opacity_color.tga')]
    atlas = np.zeros((TEX * 2, TEX * 2, 4), dtype=np.float32)
    for ci, path in enumerate(cells):
        if not path: continue
        img = bpy.data.images.load(path)
        px = load_rgba(img, TEX)
        if ci < 2: px[..., 3] = 1.0
        ox, oy = (ci % 2) * TEX, (ci // 2) * TEX
        atlas[oy:oy + TEX, ox:ox + TEX] = px
    at = bpy.data.images.new(f'{name}_atlas', TEX * 2, TEX * 2, alpha=True)
    at.pixels[:] = atlas.ravel()
    at.file_format = 'WEBP'

    mats = [m.name.lower() for m in mesh.data.materials]
    def cell_of(mi):
        n = mats[mi]
        return 2 if 'opacity' in n else 1 if 'head' in n else 0
    uv = mesh.data.uv_layers.active.data
    pad = 1.5 / (TEX * 2)
    for p in mesh.data.polygons:
        c = cell_of(p.material_index)
        ox, oy = (c % 2) * 0.5, (c // 2) * 0.5
        for li in p.loop_indices:
            u, v = uv[li].uv
            u, v = u - np.floor(u) if u != 1 else 1, v - np.floor(v) if v != 1 else 1
            uv[li].uv = (ox + pad + u * (0.5 - 2 * pad), oy + pad + v * (0.5 - 2 * pad))
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes['Principled BSDF']
    tex = nt.nodes.new('ShaderNodeTexImage'); tex.image = at
    nt.links.new(tex.outputs['Color'], bsdf.inputs['Base Color'])
    nt.links.new(tex.outputs['Alpha'], bsdf.inputs['Alpha'])
    bsdf.inputs['Roughness'].default_value = 0.8
    bsdf.inputs['Metallic'].default_value = 0.0
    intact = [p.index for p in mesh.data.polygons if cell_of(p.material_index) != 0]
    mesh.data.materials.clear()
    mesh.data.materials.append(mat)
    for p in mesh.data.polygons: p.material_index = 0

    # --- Squelette réduit : poids des os secondaires reportés sur le premier ancêtre conservé -------------
    vg = mesh.vertex_groups
    def core_of(bname):
        b = arm.data.bones.get(bname)
        while b and b.name not in CORE: b = b.parent
        return b.name if b else 'Bip01 Pelvis'
    for g in list(vg):
        if g.name in CORE: continue
        tgt = vg.get(core_of(g.name)) or vg.new(name=core_of(g.name))
        for v in mesh.data.vertices:
            for e in v.groups:
                if e.group == g.index and e.weight > 0:
                    tgt.add([v.index], e.weight, 'ADD')
        vg.remove(g)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode='EDIT')
    for eb in list(arm.data.edit_bones):
        if eb.name not in CORE: arm.data.edit_bones.remove(eb)
    bpy.ops.object.mode_set(mode='OBJECT')

    # --- Décimation du corps seulement (visage et cartes de cheveux intacts) ------------------
    keep = vg.new(name='__keep')
    opa = set(intact)
    body_verts = {v for p in mesh.data.polygons if p.index not in opa for v in p.vertices}
    keep.add(list(body_verts), 1.0, 'REPLACE')
    bpy.context.view_layer.objects.active = mesh
    dec = mesh.modifiers.new('dec', 'DECIMATE'); nb = len(mesh.data.polygons) - len(opa); dec.ratio = (0.4 * nb + len(opa)) / len(mesh.data.polygons); dec.vertex_group = '__keep'; dec.use_symmetry = True; dec.symmetry_axis = 'X'
    # Le modificateur d'armature doit rester après la décimation.
    bpy.ops.object.modifier_move_to_index(modifier='dec', index=0)
    bpy.ops.object.modifier_apply(modifier='dec')
    vg.remove(vg['__keep'])

    # --- Animations : reciblage en espace monde (le repos des squelettes d'animation diffère du T-pose) ---------
    arm.animation_data_create()
    bpy.context.scene.render.fps = 30
    for clip, rel in (anims or ANIM[sex]).items():
        before = set(bpy.data.objects)
        acts_before = set(bpy.data.actions)
        bpy.ops.import_scene.fbx(filepath=f'{SRC}/Assets/Animations/{rel}')
        new_objs = set(bpy.data.objects) - before
        src_arm = next(o for o in new_objs if o.type == 'ARMATURE')
        act = src_arm.animation_data.action
        f0, f1 = int(act.frame_range[0]), int(act.frame_range[1])
        for fc in fcurves(act):
            if fc.data_path == 'location' and fc.array_index in (0, 1):
                # Déplacement racine retiré (le piéton avance par le jeu).
                v0 = fc.keyframe_points[0].co[1]
                d = fc.keyframe_points[-1].co[1] - v0
                if abs(d) > 1e-3: print(f'  {clip}: axe {fc.array_index} {d:.3f} u en {(f1 - f0) / 30:.2f} s')
                for k in fc.keyframe_points:
                    k.co[1] = v0; k.handle_left[1] = v0; k.handle_right[1] = v0
        for pb in arm.pose.bones:
            if pb.name not in src_arm.pose.bones: continue
            c = pb.constraints.new('COPY_ROTATION'); c.target = src_arm; c.subtarget = pb.name
        bpy.ops.object.select_all(action='DESELECT')
        arm.select_set(True)
        bpy.context.view_layer.objects.active = arm
        bpy.ops.object.mode_set(mode='POSE')
        bpy.ops.pose.select_all(action='SELECT')
        arm.animation_data.action = None
        bpy.ops.nla.bake(frame_start=f0, frame_end=f1, only_selected=True, visual_keying=True, clear_constraints=True,
                         use_current_action=False, bake_types={'POSE'})
        bpy.ops.object.mode_set(mode='OBJECT')
        baked = arm.animation_data.action
        baked.name = clip
        baked.use_fake_user = True
        slot = arm.animation_data.action_slot
        arm.animation_data.action = None
        tr = arm.animation_data.nla_tracks.new()
        tr.name = clip
        st = tr.strips.new(clip, f0, baked)
        try: st.action_slot = slot
        except Exception: pass
        tr.mute = False
        for o in new_objs: bpy.data.objects.remove(o, do_unlink=True)
        for a2 in set(bpy.data.actions) - acts_before - {baked}:
            if a2.users == 0 or a2 is act: bpy.data.actions.remove(a2)
    # Les pistes NLA s'additionnent dans la scène : on les exporte une à une (mode NLA_TRACKS).
    tris = sum(len(p.vertices) - 2 for p in mesh.data.polygons)
    dst = dst or os.path.join(OUT, f'{name.replace("_Adult", "").lower()}.glb')
    bpy.ops.export_scene.gltf(filepath=dst, export_format='GLB', export_image_format='WEBP', export_image_quality=82,
                              export_animation_mode='NLA_TRACKS', export_skins=True, export_morph=False,
                              export_force_sampling=True, export_frame_step=1, export_def_bones=False,
                              export_optimize_animation_size=True, export_extras=False, export_apply=False)
    print(f'{name}: {tris} tris, {os.path.getsize(dst) // 1024} Ko')


if '--player' in sys.argv:
    convert(PLAYER[0], PLAYER[1], os.path.join(ROOT, 'public/models/player.glb'))
    sys.exit()
for n in AV if len(sys.argv) < 3 or not sys.argv[-2].startswith('--only') else [sys.argv[-2][7:]]:
    convert(n)
