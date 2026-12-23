"""多层 / 退台建筑白模堆叠。

真实设计院常把地下室、1F、2F、3F、夹层、屋顶平面图纵向平铺在同一模型空间。
本模块对所有楼层只解析一次 CAD，并使用**共享平面原点**逐层提取，再补齐：
  - 层间楼板与室内地坪
  - 各层屋面 / 退台露台盖板
  - 未被上一层覆盖的露台外沿女儿墙（parapet）
  - 顶层机房 / 出屋面楼梯间盖帽
输出兼容单层的 scene.json（新增 stories 数组），供 Three.js 与 Blender Cycles 直接渲染。
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from .extract import extract_cad
from .roof import build_hip_roofs
from .geometry import (
    Grid,
    _close,
    _dilate,
    _erode,
    _signed_area,
    _wpt,
    extract_floor_plan,
    guess_roles,
    trace_contours,
    _render_overlay,
)


def _rasterize_loops(grid: Grid, loops: list[list[list[float]]]) -> np.ndarray:
    """将世界坐标闭合环填充到指定栅格（Pillow C 层多边形光栅化，外环 255 / 内孔 0）。"""
    m = np.zeros((grid.nz, grid.nx), dtype=bool)
    if not loops:
        return m
    img = Image.new("L", (grid.nx, grid.nz), 0)
    dr = ImageDraw.Draw(img)
    ordered = sorted(loops, key=lambda L: abs(_signed_area(L)), reverse=True)
    for L in ordered:
        if len(L) < 3:
            continue
        pts = [(round((x - grid.x0) / grid.g), round((z - grid.z0) / grid.g)) for x, z in L]
        dr.polygon(pts, fill=255 if _signed_area(L) > 0 else 0)
    return np.array(img) > 127


def _loop_near_mask(loop: list[list[float]], grid: Grid, mask: np.ndarray) -> bool:
    """判断闭合环是否落在掩码附近（顶点或形心命中掩码即保留，用于剔除地下室总图中的独立坡道/风井）。"""
    if not loop:
        return False
    pts = list(loop) + [[sum(p[0] for p in loop) / len(loop), sum(p[1] for p in loop) / len(loop)]]
    for x, z in pts:
        i, j = grid.idx(x, z)
        if 0 <= i < grid.nx and 0 <= j < grid.nz and mask[j, i]:
            return True
    return False


def _fill_mask_holes(mask: np.ndarray, grid: Grid) -> np.ndarray:
    """填补被建筑外轮廓完全包围的内部孔洞（中庭/上空在屋面层仍需覆盖屋面板）。"""
    if not mask.any():
        return mask
    return mask | (~grid.exterior_mask(mask) & ~mask)


def _zone_footprint_loops(zone: dict[str, Any], plans: list[dict[str, Any]],
                          zone_origin: tuple[float, float], clip: list[float] | None,
                          clip_scale: float) -> list[list[list[float]]] | None:
    """按分区指定的楼层外包络，在屋顶分区坐标系下生成屋面范围掩码轮廓。

    屋顶平面图常同时画出高区屋面与低层裙房屋面：用实际到达该标高的楼层外包络
    （填平内庭孔洞、扣除更高区分区、外扩挑檐）约束重建范围，避免屋面悬浮或溢出到场地。
    """
    keys = zone.get("stories")
    if not keys:
        return None
    pad = 1.2
    if clip:
        x0, x1 = clip[0] - zone_origin[0] - pad, clip[2] - zone_origin[0] + pad
        z0, z1 = -(clip[3] - zone_origin[1]) - pad, -(clip[1] - zone_origin[1]) + pad
    else:
        x0, z0, x1, z1 = -120.0, -120.0, 120.0, 120.0
    g = 0.10
    grid = Grid(x0, z0, x1, z1, g=g)
    if grid.nx * grid.nz > 8_000_000:
        return None

    def raster_story_env(p: dict[str, Any]) -> np.ndarray:
        # 各层平面在 CAD 中按 dy 平铺排版，提取时 st_origin = origin + (dx, dy) 已扣除该平移，
        # 因此同一物理点在任意楼层局部坐标系与屋顶分区局部坐标系下的 (x, z) 完全一致。
        # 若误将 CAD 绝对 Y 直接代入 zone_origin 而不补回 dy 差值，掩码会偏出栅格导致约束失效。
        dx = p["origin"][0] - zone_origin[0]
        dy_cad = zone_origin[1] - p["origin"][1]
        loops = []
        for L in p["envelope"]:
            loops.append([
                [x + dx, zone_origin[1] - ((p["origin"][1] - z) + dy_cad)]
                for x, z in L
            ])
        return _rasterize_loops(grid, loops)

    mask = np.zeros((grid.nz, grid.nx), dtype=bool)
    for k in keys:
        for p in plans:
            if p["name"] == k or p["name"].startswith(k):
                mask |= raster_story_env(p)
    if not mask.any():
        return None
    if zone.get("fillHoles", True):
        mask = _fill_mask_holes(mask, grid)
    for k in zone.get("subtractStories", []):
        for p in plans:
            if p["name"] == k or p["name"].startswith(k):
                sub = raster_story_env(p)
                if zone.get("fillHoles", True):
                    sub = _fill_mask_holes(sub, grid)
                margin = float(zone.get("subtractMargin", 0.25))
                mask &= ~_dilate(sub, max(1, int(round(margin / g))))
    if clip:
        cm = np.zeros_like(mask)
        i0, j0 = grid.idx(clip[0] - zone_origin[0], -(clip[3] - zone_origin[1]))
        i1, j1 = grid.idx(clip[2] - zone_origin[0], -(clip[1] - zone_origin[1]))
        cm[max(0, j0):min(grid.nz, j1 + 1), max(0, i0):min(grid.nx, i1 + 1)] = True
        mask &= cm
    return trace_contours(mask, grid, eps=0.08, min_area=1.0)


def _filter_walls_by_cad_clip(walls: list[list[list[float]]], wall_clip: list[float],
                              origin: tuple[float, float], clip_scale: float) -> list[list[list[float]]]:
    """按 CAD 范围过滤屋顶层墙体环（保留出屋面机房，剔除屋面找坡箭头/剖切符号）。"""
    x0, y0, x1, y1 = [v * clip_scale for v in wall_clip]
    wx0, wx1 = x0 - origin[0], x1 - origin[0]
    wz0, wz1 = -(y1 - origin[1]), -(y0 - origin[1])
    kept = []
    for L in walls:
        if not L:
            continue
        cx = sum(p[0] for p in L) / len(L)
        cz = sum(p[1] for p in L) / len(L)
        if wx0 <= cx <= wx1 and wz0 <= cz <= wz1:
            kept.append(L)
    return kept


def _parapet_loops(plan: dict[str, Any], upper_plan: dict[str, Any] | None) -> list[list[list[float]]]:
    """计算本层屋面外沿未被上一层覆盖的女儿墙闭合环（厚约 0.20m）。"""
    grid: Grid = plan["_grid"]
    env = plan["_env_mask"]
    if not env.any():
        return []
    ring = _dilate(env, 2) & ~_erode(env, 3)
    if upper_plan is not None and upper_plan.get("envelope"):
        # 上一层 footprint 栅格化到本层 grid（若上一层超出本层 grid，则只扣除交集部分）
        up = _rasterize_loops(grid, upper_plan["envelope"])
        ring = ring & ~_dilate(up, 3)
    return trace_contours(ring, grid, eps=0.03, min_area=0.04)


def build_multistory(input_path: str | Path, out_dir: str | Path,
                     stories_config: dict[str, Any],
                     roles_override: dict[str, list[str]] | None = None) -> dict[str, Any]:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "debug").mkdir(exist_ok=True)
    (out_dir / "floors").mkdir(exist_ok=True)

    cad = extract_cad(input_path)
    roles = guess_roles(list(cad["layers"].keys()), roles_override or stories_config.get("roles"))
    # extract_cad 已将图元归一化为米：clip / dx / dy 默认均为米；
    # 若用户按原始图纸毫米提供 clip，可显式设置 "clipUnits": "mm"
    clip_scale = 0.001 if stories_config.get("clipUnits") == "mm" else 1.0

    story_cfgs = stories_config["stories"]
    origin = stories_config.get("origin")
    if origin is None:
        # 以首个地上主层（或指定 anchor）的墙体范围确定全楼共享原点
        anchor_idx = stories_config.get("anchor", 0)
        for idx, st in enumerate(story_cfgs):
            if st.get("anchor"):
                anchor_idx = idx
                break
        st0 = story_cfgs[anchor_idx]
        clip0 = [v * clip_scale for v in st0["clip"]] if st0.get("clip") else None
        probe = extract_floor_plan(cad, roles, clip=clip0)
        origin = probe["center"]
    origin = (float(origin[0]), float(origin[1]))

    slab_t = float(stories_config.get("slabThickness", 0.15))
    parapet_h = float(stories_config.get("parapetHeight", 1.05))
    default_h = float(stories_config.get("wallHeight", 3.0))

    plans: list[dict[str, Any]] = []
    for st in story_cfgs:
        clip = [v * clip_scale for v in st["clip"]] if st.get("clip") else None
        # 各层平面图在 CAD 中常沿 Y 向平铺排版：dy 为该层相对锚定层的 CAD Y 平移量（米）
        st_origin = (origin[0] + float(st.get("dx", 0.0)), origin[1] + float(st.get("dy", 0.0)))
        st_roles = roles
        if st.get("roles"):
            st_roles = dict(roles)
            st_roles.update(st["roles"])
        st_z = float(st["z"])
        st_h = float(st.get("height", default_h))
        # 入口所在锚定层：注入显式门洞（图纸门弧缺失时保证入口可通行）
        force_doors = None
        entry_cfg = stories_config.get("entry")
        if entry_cfg and entry_cfg.get("cad") and st.get("anchor") and not st.get("roofOnly"):
            force_doors = [{
                "center": [float(entry_cfg["cad"][0]) * clip_scale - st_origin[0],
                           -(float(entry_cfg["cad"][1]) * clip_scale - st_origin[1])],
                "width": float(entry_cfg.get("width", 2.4)),
                "normalDeg": float(entry_cfg.get("normalDeg", 90)),
            }]
        plan = extract_floor_plan(
            cad, st_roles, clip=clip, origin=st_origin,
            envelope_close=int(st.get("envelopeClose", stories_config.get("envelopeClose", 44))),
            envelope_min_area=float(st.get("envelopeMinArea", stories_config.get("envelopeMinArea", 15.0))),
            # 酒店/多层建筑：仅首层通高玻璃幕墙（默认 ≥5.5m）按推拉门处理，楼上客房窗均为带窗台实窗
            sliding_min_len=st.get("slidingMinLen", 5.5 if st_z < 1.0 else None),
            window_sill=float(st.get("windowSill", 0.9)),
            window_top=float(st.get("windowTop", min(2.5, st_h - 0.55))),
            envelope_wall_layers=st.get("envelopeWallLayers", stories_config.get("envelopeWallLayers", ["A-防火分区"])),
            force_doors=force_doors,
        )
        plan["origin"] = st_origin
        plan["name"] = st["name"]
        plan["z"] = st_z
        plan["height"] = st_h
        plan["underground"] = bool(st.get("underground", False))
        plan["roofOnly"] = bool(st.get("roofOnly", False))
        plan["_cfg"] = st
        plans.append(plan)

    # 地下层（车库/人防）平面常包含室外坡道、独立楼梯与风井：
    # 将其轮廓与墙体裁剪到地上建筑外扩 basementMargin（默认 8m）范围内，避免总图杂散体量穿透草坪
    above_env_loops = [L for q in plans if not q["underground"] for L in q["envelope"]]
    for p in plans:
        if p["underground"] and above_env_loops:
            grid: Grid = p["_grid"]
            margin = float(p["_cfg"].get("basementMargin", stories_config.get("basementMargin", 8.0)))
            up_mask = _rasterize_loops(grid, above_env_loops)
            keep = _dilate(up_mask, max(1, int(round(margin / grid.g))))
            p["_env_mask"] = p["_env_mask"] & keep
            p["envelope"] = trace_contours(p["_env_mask"], grid, eps=0.06, min_area=1.0)
            p["floor"] = [L for L in p["floor"] if _loop_near_mask(L, grid, keep)]
            p["walls"] = [L for L in p["walls"] if _loop_near_mask(L, grid, keep)]

    # 按标高找出每个地上楼层的上一层的上一层，用于计算退台女儿墙
    above = sorted([p for p in plans if not p["underground"]], key=lambda p: p["z"])
    stories_out = []
    all_x: list[float] = []
    all_z: list[float] = []

    for p in plans:
        upper = None
        if not p["underground"]:
            for q in above:
                if q["z"] > p["z"] + 0.2:
                    upper = q
                    break

        parapets = _parapet_loops(p, upper) if not p["underground"] else []
        slab_loops = [] if (p["roofOnly"] or p["underground"]) else p["envelope"]
        roof_loops = [] if p["underground"] else p["envelope"]
        show_walls = bool(p["_cfg"].get("showWalls", not p["roofOnly"]))
        story_walls = p["walls"]
        if p["_cfg"].get("wallClip"):
            story_walls = _filter_walls_by_cad_clip(story_walls, p["_cfg"]["wallClip"], p["origin"], clip_scale)

        # 四坡屋顶重建：支持单配置 hipRoof 或多标高分区 roofZones（屋顶总图含高/低区屋面时按真实楼层外包络分区重建）
        hip_meshes: list[dict[str, Any]] = []
        roof_decks: list[dict[str, Any]] = []
        roof_zones = p["_cfg"].get("roofZones", stories_config.get("roofZones"))
        hip_cfg = p["_cfg"].get("hipRoof", stories_config.get("hipRoof"))
        if not p["underground"] and roof_zones:
            for zone in roof_zones:
                z_clip = [v * clip_scale for v in zone["clip"]] if zone.get("clip") else (
                    [v * clip_scale for v in p["_cfg"]["clip"]] if p["_cfg"].get("clip") else None)
                z_origin = (p["origin"][0] + float(zone.get("dx", 0.0)),
                            p["origin"][1] + float(zone.get("dy", 0.0)))
                eave_z = float(zone["eaveZ"])
                ridge_z = float(zone["ridgeZ"])
                fp_loops = _zone_footprint_loops(zone, plans, z_origin, z_clip, clip_scale)
                hm = build_hip_roofs(
                    cad, z_clip, z_origin, base_z=eave_z,
                    roof_layers=tuple(zone.get("roofLayers", ["chan-roof"])),
                    barrier_layers=tuple(zone.get("barrierLayers", ["chan-roof", "A-建筑轮廓", "chan-wall", "WALL", "chan"])),
                    eave_z=eave_z, ridge_z=ridge_z,
                    half_span=float(zone.get("halfSpan", 8.5)),
                    slope=zone.get("slope"),
                    flat_z=zone.get("flatZ"),
                    footprint_loops=fp_loops,
                    footprint_margin=float(zone.get("margin", 0.60)),
                )
                if hm:
                    hm["zone"] = zone.get("name", "")
                    hip_meshes.append(hm)
                    roof_decks.append({"z": round(eave_z - p["z"], 3), "loops": hm["roofLoops"], "zone": hm["zone"]})
        elif hip_cfg and not p["underground"] and (p["roofOnly"] or hip_cfg.get("allStories")):
            hip_clip = [v * clip_scale for v in p["_cfg"]["clip"]] if p["_cfg"].get("clip") else None
            eave_z = float(hip_cfg.get("eaveZ", p["z"]))
            hm = build_hip_roofs(
                cad, hip_clip, p["origin"], base_z=eave_z,
                eave_z=eave_z,
                ridge_z=float(hip_cfg.get("ridgeZ", p["z"] + p["height"] + 1.05)),
                half_span=float(hip_cfg.get("halfSpan", 8.5)),
                slope=hip_cfg.get("slope"),
                flat_z=hip_cfg.get("flatZ"),
            )
            if hm:
                hip_meshes.append(hm)
                roof_decks.append({"z": round(eave_z - p["z"], 3), "loops": hm["roofLoops"], "zone": ""})

        deck_z = None
        if roof_decks:
            # 兼容单屋顶字段：取首个分区底板标高与合并轮廓
            deck_z = roof_decks[0]["z"]
            roof_loops = [L for d in roof_decks for L in d["loops"]]
        elif hip_meshes:
            roof_loops = [L for hm in hip_meshes for L in hm["roofLoops"]]

        story_obj = {
            "name": p["name"],
            "z": round(p["z"], 3),
            "height": round(p["height"], 3),
            "underground": p["underground"],
            "roofOnly": p["roofOnly"],
            "slabThickness": slab_t,
            "parapetHeight": float(p["_cfg"].get("parapetHeight", parapet_h)),
            "deckZ": deck_z,
            "roofDecks": roof_decks,
            "hipRoofs": hip_meshes,
            "walls": story_walls if show_walls else [],
            "floor": p["floor"] if not p["underground"] else [],
            "slabs": p["slabs"] if not p["underground"] else [],
            "slabLoops": slab_loops,
            "roofLoops": roof_loops,
            "ceilings": [] if (p["roofOnly"] or p["underground"]) else p["envelope"],
            "parapets": parapets,
            "windows": [] if p["roofOnly"] else p["windows"],
            "doors": [] if p["roofOnly"] else p["doors"],
            "rails": p["rails"],
            "furniture": [] if (p["roofOnly"] or p["underground"]) else p["furniture"],
            "labels": [] if p["underground"] else p["labels"],
            "stats": {
                "wallLoops": len(story_walls) if show_walls else 0,
                "windows": len(p["windows"]) if show_walls else 0,
                "doors": len(p["doors"]) if show_walls else 0,
                "furniture": len(p["furniture"]) if not (p["roofOnly"] or p["underground"]) else 0,
                "parapets": len(parapets),
            },
        }
        stories_out.append(story_obj)
        if not p["underground"]:
            for L in p["envelope"]:
                for x, z in L:
                    all_x.append(x)
                    all_z.append(z)

        # 单层叠图（临时加上 z 无关的字段供 _render_overlay 使用）
        single_view = {
            "meta": {"span": p["span"]},
            "floor": p["floor"],
            "walls": p["walls"],
            "windows": story_obj["windows"],
            "doors": story_obj["doors"],
            "furniture": story_obj["furniture"],
        }
        safe_name = "".join(c if c.isalnum() or c in "-_" else "_" for c in p["name"])
        _render_overlay(single_view, cad, p["origin"][0], p["origin"][1], out_dir / "floors" / f"{safe_name}.png")

    min_x, max_x = min(all_x), max(all_x)
    min_z, max_z = min(all_z), max(all_z)
    cx_mid, cz_mid = (min_x + max_x) / 2.0, (min_z + max_z) / 2.0
    # 让所有楼层围绕全楼平面中心对称（保持共享原点比例不变，仅平移世界原点）
    dx, dz = -cx_mid, -cz_mid

    def shift_pts(pts):
        return [[round(x + dx, 4), round(z + dz, 4)] for x, z in pts]

    def shift_segs(segs):
        return [[round(a + dx, 4), round(b + dz, 4), round(c + dx, 4), round(d + dz, 4)] for a, b, c, d in segs]

    for st in stories_out:
        for key in ("walls", "floor", "slabLoops", "roofLoops", "ceilings", "parapets"):
            st[key] = [shift_pts(L) for L in st[key]]
        for d in st.get("roofDecks", []):
            d["loops"] = [shift_pts(L) for L in d["loops"]]
        for hr in st.get("hipRoofs", []):
            hr["positions"] = [[round(x + dx, 4), y, round(z + dz, 4)] for x, y, z in hr["positions"]]
            hr["roofLoops"] = [shift_pts(L) for L in hr["roofLoops"]]
        st["slabs"] = [shift_pts(L) for L in st["slabs"]]
        st["rails"] = [[[round(a[0] + dx, 4), round(a[1] + dz, 4)], [round(b[0] + dx, 4), round(b[1] + dz, 4)]] for a, b in st["rails"]]
        for w in st["windows"]:
            w["a"] = [round(w["a"][0] + dx, 4), round(w["a"][1] + dz, 4)]
            w["b"] = [round(w["b"][0] + dx, 4), round(w["b"][1] + dz, 4)]
            w["center"] = [round(w["center"][0] + dx, 4), round(w["center"][1] + dz, 4)]
            w["z"] = st["z"]
        for d in st["doors"]:
            d["hinge"] = [round(d["hinge"][0] + dx, 4), round(d["hinge"][1] + dz, 4)]
            d["z"] = st["z"]
        for f in st["furniture"]:
            f["pos"] = [round(f["pos"][0] + dx, 4), round(f["pos"][1] + dz, 4)]
            f["z"] = st["z"]
        for lb in st["labels"]:
            lb["pos"] = [round(lb["pos"][0] + dx, 4), round(lb["pos"][1] + dz, 4)]
            lb["z"] = st["z"]

    ground = next((s for s in stories_out if not s["underground"] and not s["roofOnly"]), stories_out[0])
    roof_peaks = [
        max([hr["ridgeZ"], hr.get("flatZ", hr["eaveZ"])] + [hr["eaveZ"]])
        for s in stories_out for hr in s.get("hipRoofs", [])
    ]
    total_height = max(
        [s["z"] + s["height"] + s["slabThickness"] + (s["parapetHeight"] if s["parapets"] else 0.0)
         for s in stories_out if not s["underground"]] + roof_peaks
    )

    # 入口覆盖：图纸门弧缺失/不可靠时，由配置显式指定主入口（CAD 毫米坐标 + 世界坐标系外法向角度）
    entry_override = None
    entry_cfg = stories_config.get("entry")
    if entry_cfg and entry_cfg.get("cad"):
        ex = float(entry_cfg["cad"][0]) * clip_scale - origin[0] + dx
        ez = -(float(entry_cfg["cad"][1]) * clip_scale - origin[1]) + dz
        nd = float(entry_cfg.get("normalDeg", -90))
        entry_override = {
            "x": round(ex, 3), "z": round(ez, 3),
            "nx": round(math.cos(math.radians(nd)), 4),
            "nz": round(math.sin(math.radians(nd)), 4),
            "width": float(entry_cfg.get("width", 2.4)),
            "outside": float(entry_cfg.get("outside", 2.3)),
        }

    # 兼容字段：默认指向首层（地上主层），供旧版工具读取
    scene = {
        "meta": {
            "project": Path(input_path).stem,
            "source": cad["source"],
            "sourceUnits": cad["units"],
            "center": [round(origin[0] - dx, 4), round(origin[1] - dz, 4)],
            "span": [round(max_x - min_x, 3), round(max_z - min_z, 3)],
            "height": round(total_height, 3),
            "wallHeight": ground["height"],
            "storyCount": len(stories_out),
            "generatedBy": "cad2movie/0.1.0",
            **({"entryOverride": entry_override} if entry_override else {}),
        },
        "roles": roles,
        "stats": {
            "stories": len(stories_out),
            "wallLoops": sum(s["stats"]["wallLoops"] for s in stories_out),
            "windows": sum(s["stats"]["windows"] for s in stories_out),
            "doors": sum(s["stats"]["doors"] for s in stories_out),
            "furniture": sum(s["stats"]["furniture"] for s in stories_out),
            "parapets": sum(s["stats"]["parapets"] for s in stories_out),
        },
        "warnings": cad["warnings"],
        "stories": stories_out,
        "walls": ground["walls"],
        "floor": ground["slabLoops"] or ground["floor"],
        "slabs": ground["slabs"] if "slabs" in ground else [],
        "windows": [w for s in stories_out for w in s["windows"]],
        "doors": [d for s in stories_out for d in s["doors"]],
        "rails": [r for s in stories_out for r in s["rails"]],
        "furniture": [f for s in stories_out for f in s["furniture"]],
        "labels": [lb for s in stories_out for lb in s["labels"]],
    }

    from .stairs import add_stairs
    add_stairs(scene)

    with open(out_dir / "scene.json", "w", encoding="utf-8") as f:
        json.dump(scene, f, ensure_ascii=False, indent=2)
    with open(out_dir / "debug" / "cad_extract.json", "w", encoding="utf-8") as f:
        json.dump({"stats": cad["stats"], "roles": roles, "warnings": cad["warnings"]}, f, ensure_ascii=False, indent=2)

    _render_stack_overlay(scene, cad, out_dir / "overlay.png")
    return scene


def _render_stack_overlay(scene: dict[str, Any], cad: dict[str, Any], out_path: Path):
    """全楼各层平面对齐校验图：不同颜色叠加显示各层墙体与外包络。"""
    span_x, span_z = scene["meta"]["span"]
    scale = 1200.0 / max(span_x, span_z * 1.6)
    W = int(span_x * scale + 160)
    H = int(span_z * scale + 160)
    img = Image.new("RGB", (W, H), (250, 250, 248))
    dr = ImageDraw.Draw(img, "RGBA")
    cx, cy = scene["meta"]["center"]

    def px(p):
        return (W / 2 + p[0] * scale, H / 2 + p[1] * scale)

    palette = [
        (47, 111, 235),    # 1F 蓝
        (22, 163, 74),     # 2F 绿
        (234, 88, 12),     # 3F 橙
        (147, 51, 234),    # 夹层 紫
        (220, 38, 38),     # 屋顶 红
        (100, 116, 139),   # 地下 灰
    ]
    above_idx = 0
    for st in scene["stories"]:
        col = palette[5] if st["underground"] else palette[above_idx % 5]
        if not st["underground"]:
            above_idx += 1
        for L in st["roofLoops"]:
            dr.polygon([px(p) for p in L], outline=col + (220,), width=2)
        for L in st["walls"]:
            if _signed_area(L) > 0:
                dr.polygon([px(p) for p in L], fill=col + (110,))
        for w in st["windows"]:
            dr.line([px(w["a"]), px(w["b"])], fill=(0, 170, 200, 255), width=3)

    # 图例
    ly = 16
    legend_idx = 0
    for st in scene["stories"]:
        col = palette[5] if st["underground"] else palette[legend_idx % 5]
        if not st["underground"]:
            legend_idx += 1
        dr.rectangle([14, ly + 3, 28, ly + 13], fill=col + (220,))
        dr.text((34, ly), f"{st['name']}  z={st['z']}m  h={st['height']}m", fill=(30, 30, 30, 255))
        ly += 18
    img.save(out_path)
