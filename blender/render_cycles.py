#!/usr/bin/env python3
"""在 Blender 无头模式中导入 CADtoMovie 导出的 GLB/JSON，并用 Cycles 渲染指定关键帧。

用法（由 scripts/render_cycles.mjs 调用，也可手动执行）：
  blender -b --factory-startup -P blender/render_cycles.py -- \
    --glb output/blender/scene.glb \
    --frame output/blender/frame.json \
    --out output/blender/cycles_keyframe.png \
    --samples 64
"""
import argparse
import json
import math
import sys
import time
from pathlib import Path

import bpy
from mathutils import Vector


def parse_args():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument('--glb', required=True)
    p.add_argument('--frame', required=True)
    p.add_argument('--out', required=True)
    p.add_argument('--blend-out', default='')
    p.add_argument('--samples', type=int, default=64)
    p.add_argument('--width', type=int, default=0)
    p.add_argument('--height', type=int, default=0)
    p.add_argument('--cpu', action='store_true')
    p.add_argument('--debug-sun-only', action='store_true')
    return p.parse_args(argv)


def srgb_channel_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear_rgba(hex_color, alpha=1.0):
    h = hex_color.lstrip('#')
    r, g, b = (int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    return (
        srgb_channel_to_linear(r),
        srgb_channel_to_linear(g),
        srgb_channel_to_linear(b),
        alpha,
    )


def three_to_blender(v):
    """Three.js/glTF 的 Y-up 坐标转换为 Blender 的 Z-up 坐标。"""
    return Vector((float(v[0]), -float(v[2]), float(v[1])))


def set_principled_input(bsdf, names, value):
    for name in names:
        socket = bsdf.inputs.get(name)
        if socket is not None:
            socket.default_value = value
            return True
    return False


def tune_materials():
    for mat in bpy.data.materials:
        if not mat.use_nodes:
            continue
        name = mat.name.lower()
        bsdf = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
        if bsdf is None:
            continue
        if 'glass' in name:
            # 将 glTF 的透明混合玻璃改为 Cycles 真实透射玻璃
            for inp_name in ('Base Color', 'Alpha', 'Roughness', 'Metallic', 'Transmission Weight', 'Transmission'):
                sock = bsdf.inputs.get(inp_name)
                if sock is not None:
                    for link in list(sock.links):
                        mat.node_tree.links.remove(link)
            set_principled_input(bsdf, ['Base Color'], (0.92, 0.97, 1.0, 1.0))
            set_principled_input(bsdf, ['Metallic'], 0.0)
            set_principled_input(bsdf, ['Roughness'], 0.04)
            set_principled_input(bsdf, ['IOR'], 1.45)
            set_principled_input(bsdf, ['Transmission Weight', 'Transmission'], 1.0)
            set_principled_input(bsdf, ['Alpha'], 1.0)

            # 建筑渲染常用技巧：阴影射线直接透过玻璃，避免关闭焦散时室内死黑
            nodes = mat.node_tree.nodes
            links = mat.node_tree.links
            out_node = next((n for n in nodes if n.type == 'OUTPUT_MATERIAL'), None)
            if out_node is not None:
                lp = nodes.new('ShaderNodeLightPath')
                transparent = nodes.new('ShaderNodeBsdfTransparent')
                mix = nodes.new('ShaderNodeMixShader')
                links.new(lp.outputs['Is Shadow Ray'], mix.inputs[0])
                links.new(bsdf.outputs['BSDF'], mix.inputs[1])
                links.new(transparent.outputs['BSDF'], mix.inputs[2])
                for l in list(out_node.inputs['Surface'].links):
                    links.remove(l)
                links.new(mix.outputs['Shader'], out_node.inputs['Surface'])
        elif 'curtain' in name:
            set_principled_input(bsdf, ['Roughness'], 0.95)
            set_principled_input(bsdf, ['Transmission Weight', 'Transmission'], 0.25)
        elif 'floor' in name:
            set_principled_input(bsdf, ['Roughness'], 0.62)
        elif 'frame' in name or 'dark' in name:
            set_principled_input(bsdf, ['Roughness'], 0.32)


def is_interior_scene(data):
    # 优先按 GLB 中是否存在吊顶网格判断；Shot 1 鸟瞰会隐藏吊顶，属于露天场景
    for obj in bpy.data.objects:
        if obj.type == 'MESH':
            for mat in obj.data.materials:
                if mat and mat.name.lower().startswith('ceiling'):
                    return True
    return float(data.get('time', 6.1)) >= 4.2


def setup_world(data, interior=True):
    world = bpy.data.worlds.new('CADtoMovieWorld')
    world.use_nodes = True
    bpy.context.scene.world = world
    nodes = world.node_tree.nodes
    links = world.node_tree.links
    bg = nodes.get('Background')
    lights = data.get('lights', {})

    # 天空渐变：地平线暖色 → 天顶蓝色
    tex = nodes.new('ShaderNodeTexCoord')
    sep = nodes.new('ShaderNodeSeparateXYZ')
    ramp = nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].position = 0.35
    ramp.color_ramp.elements[0].color = hex_to_linear_rgba(lights.get('skyBottom', '#f4e8d6'))
    ramp.color_ramp.elements[1].position = 0.72
    ramp.color_ramp.elements[1].color = hex_to_linear_rgba(lights.get('skyTop', '#7ea5cb'))
    links.new(tex.outputs['Normal'], sep.inputs[0])
    links.new(sep.outputs['Z'], ramp.inputs[0])
    links.new(ramp.outputs['Color'], bg.inputs['Color'])

    # 物理天空亮度：Three.js 的半球光强映射为 Cycles 天空辐射亮度
    hemi = float(lights.get('hemiIntensity', 0.8))
    amb = float(lights.get('ambientIntensity', 0.2))
    day_factor = max(0.12, min(1.0, float(lights.get('sunIntensity', 3.0)) / 3.4))
    sky_mult = (3.6, 1.2) if interior else (2.0, 0.8)
    bg.inputs['Strength'].default_value = (hemi * sky_mult[0] + amb * sky_mult[1]) * (0.12 + 0.88 * day_factor)


def setup_lights(data):
    # 移除 GLB 中携带的灯，按 JSON 中的导演时间线统一重建
    for obj in list(bpy.data.objects):
        if obj.type == 'LIGHT':
            bpy.data.objects.remove(obj, do_unlink=True)

    cfg = data.get('lights', {})
    sun_data = bpy.data.lights.new('Sun', type='SUN')
    sun_data.energy = max(0.2, float(cfg.get('sunIntensity', 2.5)) * 4.2)
    sun_data.angle = math.radians(1.8)
    sun_data.color = hex_to_linear_rgba(cfg.get('sunColor', '#fff3e2'))[:3]
    sun = bpy.data.objects.new('Sun', sun_data)
    bpy.context.scene.collection.objects.link(sun)
    sun.location = three_to_blender(cfg.get('sunPosition', [20, 30, 20]))
    target = three_to_blender(cfg.get('sunTarget', [0, 0, 0]))
    sun.rotation_euler = (target - sun.location).to_track_quat('-Z', 'Y').to_euler()

    for i, item in enumerate(data.get('interiorLights', [])):
        intensity = float(item.get('intensity', 0.0))
        if intensity <= 0.02:
            continue
        ld = bpy.data.lights.new(f'Interior_{i}', type='POINT')
        # Three.js 坎德拉强度到 Blender 点光源瓦特的近似映射
        ld.energy = intensity * 16.0
        ld.color = hex_to_linear_rgba(item.get('color', '#ffc98a'))[:3]
        ld.shadow_soft_size = 0.12
        lo = bpy.data.objects.new(f'Interior_{i}', ld)
        bpy.context.scene.collection.objects.link(lo)
        lo.location = three_to_blender(item['position'])


def setup_camera(data, width, height):
    cfg = data['camera']
    cam_data = bpy.data.cameras.new('DirectorCamera')
    cam = bpy.data.objects.new('DirectorCamera', cam_data)
    bpy.context.scene.collection.objects.link(cam)
    bpy.context.scene.camera = cam

    cam.location = three_to_blender(cfg['position'])
    target = three_to_blender(cfg['target'])
    cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()

    fov_y = math.radians(float(cfg.get('fov', 40.0)))
    cam_data.sensor_fit = 'VERTICAL'
    cam_data.sensor_height = 24.0
    cam_data.lens = (cam_data.sensor_height * 0.5) / math.tan(fov_y * 0.5)
    cam_data.clip_start = 0.06
    cam_data.clip_end = 300.0
    cam_data.dof.use_dof = False


def setup_cycles(args, width, height, interior=True):
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = args.samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.025
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 10
    scene.cycles.diffuse_bounces = 6
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 6
    scene.cycles.transparent_max_bounces = 8

    try:
        scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    except Exception:
        pass

    if not args.cpu:
        try:
            prefs = bpy.context.preferences.addons['cycles'].preferences
            prefs.compute_device_type = 'METAL'
            prefs.get_devices()
            for dev in prefs.devices:
                dev.use = True
            scene.cycles.device = 'GPU'
            used = [d.name for d in prefs.devices if d.use]
            print(f'[cycles] GPU (Metal) devices: {used}')
        except Exception as exc:
            print(f'[cycles] Metal GPU 初始化失败，回退 CPU: {exc}')
            scene.cycles.device = 'CPU'
    else:
        scene.cycles.device = 'CPU'

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.image_settings.color_depth = '8'

    try:
        scene.view_settings.view_transform = 'AgX'
    except Exception:
        pass
    for look in ('AgX - Medium High Contrast', 'Medium High Contrast', 'None'):
        try:
            scene.view_settings.look = look
            break
        except Exception:
            continue
    # 室内需提高曝光补偿挑檐遮挡；露天鸟瞰降低曝光避免白墙过曝
    scene.view_settings.exposure = 0.5 if interior else -0.7


def main():
    args = parse_args()
    glb_path = Path(args.glb).resolve()
    frame_path = Path(args.frame).resolve()
    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    data = json.loads(frame_path.read_text(encoding='utf-8'))
    src = data.get('source', {})
    width = args.width or int(src.get('width', 1280))
    height = args.height or int(src.get('height', 720))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    print(f'[cycles] 导入 GLB: {glb_path}')
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    tune_materials()
    interior = is_interior_scene(data)
    setup_world(data, interior)
    setup_lights(data)
    if args.debug_sun_only:
        bpy.context.scene.world.node_tree.nodes['Background'].inputs['Strength'].default_value = 0.0
        for obj in bpy.data.objects:
            if obj.type == 'LIGHT' and obj.data.type == 'POINT':
                obj.data.energy = 0.0
    setup_camera(data, width, height)
    setup_cycles(args, width, height, interior)

    scene = bpy.context.scene
    scene.render.filepath = str(out_path)
    if args.blend_out:
        blend_path = Path(args.blend_out).resolve()
        blend_path.parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))
        print(f'[cycles] 已保存 Blender 工程: {blend_path}')

    print(f'[cycles] 开始渲染 {width}x{height} @ {args.samples} samples (denoise=on)…')
    t0 = time.time()
    bpy.ops.render.render(write_still=True)
    elapsed = time.time() - t0
    print(f'[cycles] 完成: {out_path} ({elapsed:.1f}s)')


if __name__ == '__main__':
    main()
