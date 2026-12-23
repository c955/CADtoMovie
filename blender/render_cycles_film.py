#!/usr/bin/env python3
"""在 Blender 无头模式中导入 GLB + 整片时间线 JSON，逐帧用 Cycles 渲染影片 PNG 序列。

用法（由 scripts/render_cycles_film.mjs 调用，也可手动执行）：
  blender -b --factory-startup -P blender/render_cycles_film.py -- \
    --glb output/blender_film/scene.glb \
    --timeline output/blender_film/timeline.json \
    --out-dir output/blender_film/frames \
    --samples 64 --start 0 --end 323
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
    p.add_argument('--timeline', required=True)
    p.add_argument('--out-dir', required=True)
    p.add_argument('--samples', type=int, default=64)
    p.add_argument('--width', type=int, default=0)
    p.add_argument('--height', type=int, default=0)
    p.add_argument('--start', type=int, default=0)
    p.add_argument('--end', type=int, default=-1)
    p.add_argument('--frames', default='')  # 逗号分隔帧号，覆盖 start/end
    p.add_argument('--cpu', action='store_true')
    p.add_argument('--blend-out', default='')
    p.add_argument('--debug-sun-only', action='store_true')
    p.add_argument('--exposure', type=float, default=None)  # 覆盖逐帧曝光
    p.add_argument('--env-scale', type=float, default=6.0)  # 环境光照强度倍率（仅影响间接光，不影响可见天空）
    p.add_argument('--light-strength', type=float, default=None)  # 直接覆盖间接光强度（标定用）
    return p.parse_args(argv)


def srgb_channel_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear_rgba(hex_color, alpha=1.0):
    h = hex_color.lstrip('#')
    r, g, b = (int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    return (srgb_channel_to_linear(r), srgb_channel_to_linear(g), srgb_channel_to_linear(b), alpha)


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
            for inp_name in ('Base Color', 'Alpha', 'Roughness', 'Metallic', 'Transmission Weight', 'Transmission'):
                sock = bsdf.inputs.get(inp_name)
                if sock is not None:
                    for link in list(sock.links):
                        mat.node_tree.links.remove(link)
            set_principled_input(bsdf, ['Base Color'], (0.92, 0.97, 1.0, 1.0))
            set_principled_input(bsdf, ['Metallic'], 0.0)
            set_principled_input(bsdf, ['Roughness'], 0.025)
            set_principled_input(bsdf, ['IOR'], 1.45)
            set_principled_input(bsdf, ['Transmission Weight', 'Transmission'], 1.0)
            set_principled_input(bsdf, ['Alpha'], 1.0)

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
        elif 'facadeaccent' in name:
            # 女儿墙压顶 / 深色金属收边：金属 + 中粗糙度
            set_principled_input(bsdf, ['Metallic'], 0.66)
            set_principled_input(bsdf, ['Roughness'], 0.32)
        elif 'facadecap' in name:
            set_principled_input(bsdf, ['Roughness'], 0.9)
        elif 'facade' in name:
            # 暖白石灰石外立面：哑光、非金属；纹理已由 GLB 贴图提供
            set_principled_input(bsdf, ['Metallic'], 0.0)
            set_principled_input(bsdf, ['Roughness'], 0.55)
        elif 'floor' in name:
            set_principled_input(bsdf, ['Roughness'], 0.62)
        elif 'frame' in name or 'dark' in name:
            set_principled_input(bsdf, ['Roughness'], 0.32)


class FilmScene:
    """一次性构建场景，逐帧更新相机/灯光/天空后渲染。"""

    def __init__(self, data, args):
        self.data = data
        self.args = args
        self.timeline = data['timeline']
        self.lights_static = data.get('lightsStatic', {})
        src = data.get('source', {})
        self.width = args.width or int(src.get('width', 1280))
        self.height = args.height or int(src.get('height', 720))

        bpy.ops.wm.read_factory_settings(use_empty=True)
        print(f'[cycles] 导入 GLB: {args.glb}')
        bpy.ops.import_scene.gltf(filepath=str(Path(args.glb).resolve()))
        tune_materials()

        self.scene = bpy.context.scene
        self._build_world()
        self._build_lights()
        self._build_camera()
        self._setup_cycles()

    # ---- 构建 ----
    def _build_world(self):
        world = bpy.data.worlds.new('CADtoMovieWorld')
        world.use_nodes = True
        self.scene.world = world
        nodes = world.node_tree.nodes
        links = world.node_tree.links

        # HDRI 天空（Poly Haven CC0）：白天/黄昏两张，替代程序化渐变；缺文件时回退 ramp。
        meta = self.data.get('meta', {})
        self.hdr_images = {}
        for key, rel in (('day', meta.get('hdrDay')), ('dusk', meta.get('hdrDusk'))):
            if not rel:
                continue
            p = Path(rel)
            if not p.is_absolute():
                p = Path.cwd() / p
            if p.exists():
                self.hdr_images[key] = bpy.data.images.load(str(p.resolve()))
                print(f'[cycles] HDRI 已加载: {p.name}')
            else:
                print(f'[cycles] 警告: HDRI 不存在，跳过: {p}')
        # 有 HDRI 时环境光自带能量，间接光不再需要大幅补光
        self.env_scale = 1.5 if self.hdr_images else self.args.env_scale
        self.env_tex = None
        self.ramp_bottom = None
        self.ramp_top = None

        bg_light = nodes.new('ShaderNodeBackground')
        bg_sky = nodes.new('ShaderNodeBackground')
        self.bg_light_strength = bg_light.inputs['Strength']
        self.bg_sky_strength = bg_sky.inputs['Strength']

        if self.hdr_images:
            env_tex = nodes.new('ShaderNodeTexEnvironment')
            env_tex.image = self.hdr_images.get('day', next(iter(self.hdr_images.values())))
            self.env_tex = env_tex
            links.new(env_tex.outputs['Color'], bg_light.inputs['Color'])
            links.new(env_tex.outputs['Color'], bg_sky.inputs['Color'])
            self.bg_sky_strength.default_value = 1.0
        else:
            tex = nodes.new('ShaderNodeTexCoord')
            sep = nodes.new('ShaderNodeSeparateXYZ')
            ramp = nodes.new('ShaderNodeValToRGB')
            ramp.color_ramp.elements[0].position = 0.35
            ramp.color_ramp.elements[1].position = 0.72
            links.new(tex.outputs['Normal'], sep.inputs[0])
            links.new(sep.outputs['Z'], ramp.inputs[0])
            links.new(ramp.outputs['Color'], bg_light.inputs['Color'])
            links.new(ramp.outputs['Color'], bg_sky.inputs['Color'])
            self.ramp_bottom = ramp.color_ramp.elements[0]
            self.ramp_top = ramp.color_ramp.elements[1]

        # 解耦「可见天空」与「环境光照」：间接光（非相机/非镜面/非透射射线）用强背景照亮阴影区，
        # 相机直接看到的天空用弱背景，避免门廊下被遮光时既想补光、又怕天空过曝的两难。

        lp = nodes.new('ShaderNodeLightPath')
        # visible = 相机射线 ∪ 镜面反射射线 ∪ 透射射线（透过玻璃看到的天空也算“可见”）
        add1 = nodes.new('ShaderNodeMath'); add1.operation = 'ADD'
        add2 = nodes.new('ShaderNodeMath'); add2.operation = 'ADD'
        clamp = nodes.new('ShaderNodeClamp')
        clamp.inputs['Min'].default_value = 0.0
        clamp.inputs['Max'].default_value = 1.0
        links.new(lp.outputs['Is Camera Ray'], add1.inputs[0])
        links.new(lp.outputs['Is Glossy Ray'], add1.inputs[1])
        links.new(add1.outputs['Value'], add2.inputs[0])
        links.new(lp.outputs['Is Transmission Ray'], add2.inputs[1])
        links.new(add2.outputs['Value'], clamp.inputs['Value'])

        mix = nodes.new('ShaderNodeMixShader')
        links.new(clamp.outputs['Result'], mix.inputs['Fac'])
        links.new(bg_sky.outputs['Background'], mix.inputs[1])
        links.new(bg_light.outputs['Background'], mix.inputs[2])

        out = nodes.get('World Output') or nodes.new('ShaderNodeOutputWorld')
        for l in list(out.inputs['Surface'].links):
            links.remove(l)
        links.new(mix.outputs['Shader'], out.inputs['Surface'])

        old_bg = nodes.get('Background')
        if old_bg is not None:
            nodes.remove(old_bg)

    def _build_lights(self):
        # 移除 GLB 携带的灯，按时间线统一重建
        for obj in list(bpy.data.objects):
            if obj.type == 'LIGHT':
                bpy.data.objects.remove(obj, do_unlink=True)

        sun_data = bpy.data.lights.new('Sun', type='SUN')
        sun_data.angle = math.radians(1.8)
        self.sun_data = sun_data
        self.sun = bpy.data.objects.new('Sun', sun_data)
        self.scene.collection.objects.link(self.sun)

        self.interior = []
        for i, item in enumerate(self.lights_static.get('interiorLights', [])):
            ld = bpy.data.lights.new(f'Interior_{i}', type='POINT')
            ld.color = hex_to_linear_rgba(item.get('color', '#ffc98a'))[:3]
            ld.shadow_soft_size = 0.12
            lo = bpy.data.objects.new(f'Interior_{i}', ld)
            self.scene.collection.objects.link(lo)
            lo.location = three_to_blender(item['position'])
            self.interior.append(ld)

    def _build_camera(self):
        cam_data = bpy.data.cameras.new('DirectorCamera')
        cam_data.sensor_fit = 'VERTICAL'
        cam_data.sensor_height = 24.0
        cam_data.clip_start = 0.06
        cam_data.clip_end = 400.0
        cam_data.dof.use_dof = False
        self.cam = bpy.data.objects.new('DirectorCamera', cam_data)
        self.scene.collection.objects.link(self.cam)
        self.scene.camera = self.cam

    def _setup_cycles(self):
        scene = self.scene
        scene.render.engine = 'CYCLES'
        scene.cycles.samples = self.args.samples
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
        # 逐帧渲染复用 BVH 与降噪缓存，大幅降低单帧开销
        try:
            scene.cycles.use_persistent_data = True
        except Exception:
            pass

        if not self.args.cpu:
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

        scene.render.resolution_x = self.width
        scene.render.resolution_y = self.height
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

    # ---- 逐帧更新 ----
    def apply_frame(self, entry):
        cfg = entry['camera']
        self.cam.location = three_to_blender(cfg['position'])
        target = three_to_blender(cfg['target'])
        self.cam.rotation_euler = (target - self.cam.location).to_track_quat('-Z', 'Y').to_euler()
        fov_y = math.radians(float(cfg.get('fov', 40.0)))
        self.cam.data.lens = (self.cam.data.sensor_height * 0.5) / math.tan(fov_y * 0.5)

        sun_cfg = entry['sun']
        self.sun_data.energy = max(0.2, float(sun_cfg.get('intensity', 2.5)) * 4.2)
        self.sun_data.color = hex_to_linear_rgba(sun_cfg.get('color', '#fff3e2'))[:3]
        self.sun.location = three_to_blender(sun_cfg.get('position', [20, 30, 20]))
        starget = three_to_blender(sun_cfg.get('target', [0, 0, 0]))
        self.sun.rotation_euler = (starget - self.sun.location).to_track_quat('-Z', 'Y').to_euler()

        hemi = float(entry['hemi'].get('intensity', 0.5))
        amb = float(entry['ambient'].get('intensity', 0.1))
        sun_i = float(sun_cfg.get('intensity', 2.5))
        interior = bool(entry.get('interior', True))
        day_factor = max(0.12, min(1.0, sun_i / 3.4))
        sky_mult = (3.6, 1.2) if interior else (2.0, 0.8)
        base = (hemi * sky_mult[0] + amb * sky_mult[1]) * (0.12 + 0.88 * day_factor)

        # HDRI 天空：可见天空固定 1.0（HDR 自带太阳能量），间接光小倍率补阴影区；
        # 程序化天穹：可见天空保持原强度，间接光按 env_scale 放大匹配 Three.js 补光。
        dusk = float(entry.get('dusk', 0.0))
        if self.env_tex is not None and self.hdr_images:
            want = 'dusk' if dusk > 0.5 else 'day'
            if self.hdr_images.get(want) is not None and self.env_tex.image is not self.hdr_images[want]:
                self.env_tex.image = self.hdr_images[want]
            self.bg_sky_strength.default_value = 1.0
            self.bg_light_strength.default_value = (
                self.args.light_strength if self.args.light_strength is not None else self.env_scale
            )
        else:
            self.bg_sky_strength.default_value = base
            self.bg_light_strength.default_value = (
                self.args.light_strength if self.args.light_strength is not None else base * self.env_scale
            )

        if self.ramp_bottom is not None:
            self.ramp_bottom.color = hex_to_linear_rgba(entry['sky'].get('bottom', '#f4e8d6'))
            self.ramp_top.color = hex_to_linear_rgba(entry['sky'].get('top', '#7ea5cb'))

        for ld, intensity in zip(self.interior, entry.get('interiorIntensity', [])):
            ld.energy = intensity * 16.0

        if self.args.debug_sun_only:
            self.bg_sky_strength.default_value = 0.0
            self.bg_light_strength.default_value = 0.0
            for ld in self.interior:
                ld.energy = 0.0

        if self.args.exposure is not None:
            self.scene.view_settings.exposure = self.args.exposure
        else:
            # 分镜头曝光：六镜头时间线（0-6 航拍 / 6-12 外立面 / 12-23 入口+大堂 / 23-32 黄昏）
            # 露天压曝光防过曝；深遮挡室内大幅提亮；黄昏中档
            t = float(entry.get('t', 0.0))
            if t < 6:
                self.scene.view_settings.exposure = -0.5
            elif t < 12:
                self.scene.view_settings.exposure = -0.3
            elif t < 23:
                self.scene.view_settings.exposure = 1.2
            else:
                self.scene.view_settings.exposure = 0.5


def main():
    args = parse_args()
    data = json.loads(Path(args.timeline).resolve().read_text(encoding='utf-8'))
    meta = data['meta']
    total = int(meta.get('frames', len(data['timeline'])))

    if args.frames:
        frame_indices = [int(x) for x in args.frames.split(',') if x.strip() != '']
    else:
        end = total - 1 if args.end < 0 else min(args.end, total - 1)
        frame_indices = list(range(max(0, args.start), end + 1))

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    film = FilmScene(data, args)
    scene = bpy.context.scene

    if args.blend_out:
        blend_path = Path(args.blend_out).resolve()
        blend_path.parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))
        print(f'[cycles] 已保存 Blender 工程: {blend_path}')

    n_done = 0
    t_all = time.time()
    for idx in frame_indices:
        out_png = out_dir / f'frame_{idx:04d}.png'
        if out_png.exists():
            continue
        entry = data['timeline'][idx]
        film.apply_frame(entry)
        scene.render.filepath = str(out_png)
        t0 = time.time()
        bpy.ops.render.render(write_still=True)
        dt = time.time() - t0
        n_done += 1
        if n_done == 1 or n_done % 10 == 0 or idx == frame_indices[-1]:
            total_to_do = sum(
                1 for j in frame_indices if not (out_dir / f'frame_{j:04d}.png').exists()
            )
            print(f'[cycles] 帧 {idx}/{total - 1} (t={data["timeline"][idx]["t"]:.2f}s) 渲染 {dt:.1f}s · 本轮已渲 {n_done} · 剩余 {max(0, total_to_do - 1)}')

    elapsed = time.time() - t_all
    print(f'[cycles] 完成 {n_done} 帧，用时 {elapsed:.1f}s（均 {elapsed / max(1, n_done):.1f}s/帧）')


if __name__ == '__main__':
    main()
