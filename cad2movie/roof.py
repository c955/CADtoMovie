"""从 CAD 屋面线框图层（如 chan-roof）重建等坡四坡屋顶与平屋面网格。

设计院屋顶平面图通常绘制完整的檐口线、45° 斜脊线与屋脊线，但不提供三维模型。
在等坡四坡屋顶中，单个坡面上任意一点的高度等于「该点到本坡面檐口的垂直距离 × 坡率」
（45° 斜脊由相邻坡面在角部分界自然形成）。本模块：
  1. 用 4 连通粗线光栅化屋面线框与建筑轮廓/墙体，泛洪提取室外区域；
  2. 挖除屏障像素，将每个坡面 / 平屋面拆分为独立连通面（避免 ~ext 把屏障本身并入而串通）；
  3. 依据「四坡屋顶外檐凸角必被 45° 斜脊切角」判别平屋面（中央露台、设备平台保持平整）；
  4. 对每个坡面，仅取邻接室外或平屋面的直边作为檐口（高度 0），内部脊线/靠墙收头按
     min(dist_to_eave × slope, max_rise) 抬升，生成带檐口封边的连续三角网格。
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from .geometry import Grid, _close, _dilate, _signed_area, trace_contours


def _rasterize_loops(grid: Grid, loops: list[list[list[float]]]) -> np.ndarray:
    """将闭合环（世界 XZ）填充到栅格：外环 255 / 内孔 0。"""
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


def _exact_distance_to_segments(xs: np.ndarray, zs: np.ndarray,
                                segs: list[list[float]], chunk: int = 24) -> np.ndarray:
    """计算点集 (xs, zs) 到线段集合的精确最短距离（分块向量化，控制内存峰值）。"""
    best = np.full(xs.shape, np.inf, dtype=np.float64)
    px = xs[:, None]
    pz = zs[:, None]
    for k in range(0, len(segs), chunk):
        sub = np.asarray(segs[k:k + chunk], dtype=np.float64)
        x0, z0, x1, z1 = sub[:, 0][None, :], sub[:, 1][None, :], sub[:, 2][None, :], sub[:, 3][None, :]
        dx = x1 - x0
        dz = z1 - z0
        l2 = dx * dx + dz * dz
        l2 = np.where(l2 < 1e-12, 1e-12, l2)
        t = np.clip(((px - x0) * dx + (pz - z0) * dz) / l2, 0.0, 1.0)
        d2 = (px - (x0 + t * dx)) ** 2 + (pz - (z0 + t * dz)) ** 2
        best = np.minimum(best, d2.min(axis=1))
    return np.sqrt(best)


def _pt_seg_dist(px: float, pz: float, s: list[float]) -> float:
    dx, dz = s[2] - s[0], s[3] - s[1]
    l2 = dx * dx + dz * dz
    if l2 < 1e-12:
        return math.hypot(px - s[0], pz - s[1])
    t = max(0.0, min(1.0, ((px - s[0]) * dx + (pz - s[1]) * dz) / l2))
    return math.hypot(px - (s[0] + t * dx), pz - (s[1] + t * dz))


def _seg_angle_mod90(s: list[float]) -> float:
    return abs(math.degrees(math.atan2(s[3] - s[1], s[2] - s[0]))) % 90.0


def _bbox_in_clip(s: list[float], clip: list[float] | None) -> bool:
    """按包围盒相交保留线段，避免按中点裁剪把跨界长线整条丢弃而撕裂屋面屏障。"""
    if not clip:
        return True
    x0, y0, x1, y1 = clip
    return min(s[0], s[2]) <= x1 and max(s[0], s[2]) >= x0 and min(s[1], s[3]) <= y1 and max(s[1], s[3]) >= y0


def _raster_barrier(grid: Grid, segs: list[list[float]]) -> np.ndarray:
    """Pillow width=2 光栅化：2×2 笔刷消除 45° 斜线的 4 连通对角泄漏。"""
    img = Image.new("L", (grid.nx, grid.nz), 0)
    dr = ImageDraw.Draw(img)
    for x0, z0, x1, z1 in segs:
        dr.line([((x0 - grid.x0) / grid.g, (z0 - grid.z0) / grid.g),
                 ((x1 - grid.x0) / grid.g, (z1 - grid.z0) / grid.g)], fill=255, width=2)
    return _close(np.array(img) > 127, 1)


def build_hip_roofs(cad: dict[str, Any], clip: list[float] | None,
                    origin: tuple[float, float], base_z: float,
                    roof_layers: tuple[str, ...] = ("chan-roof",),
                    barrier_layers: tuple[str, ...] = ("chan-roof", "A-建筑轮廓", "chan-wall", "WALL", "chan"),
                    eave_z: float = 13.77, ridge_z: float = 16.45, half_span: float = 8.5,
                    slope: float | None = None, flat_z: float | None = None,
                    footprint_loops: list[list[list[float]]] | None = None,
                    footprint_margin: float = 0.60,
                    grid_g: float = 0.10, mesh_step: float = 0.25,
                    min_area: float = 1.0) -> dict[str, Any] | None:
    """从屋面图层提取闭合坡面/平面并生成三角网格（世界 XZ + 相对 base_z 的 Y 高度）。

    - slope: 显式坡度（如 0.50 表示 1:2），缺省按 (ridge_z - eave_z) / half_span 计算；
    - flat_z: 平屋面/采光顶平台的世界标高（缺省等于 eave_z）；
    - footprint_loops / footprint_margin: 上层建筑外包络及挑檐宽度，用于约束屋面范围，
      避免把屋顶总图中的低层裙房屋面、图签、散水或室外草坪误重建为高区屋面。
    """
    layers = cad["layers"]
    if not any(name in layers for name in roof_layers):
        return None
    max_rise = max(0.1, ridge_z - eave_z)
    pitch = float(slope) if slope is not None else max_rise / max(0.5, half_span)
    flat_h = (float(flat_z) - eave_z) if flat_z is not None else 0.0

    def collect(names: tuple[str, ...]) -> list[list[float]]:
        out = []
        for name in names:
            if name not in layers:
                continue
            for s in layers[name]["s"]:
                if _bbox_in_clip(s, clip):
                    seg = [s[0] - origin[0], -(s[1] - origin[1]), s[2] - origin[0], -(s[3] - origin[1])]
                    if 0.05 < math.hypot(seg[2] - seg[0], seg[3] - seg[1]) < 80.0:
                        out.append(seg)
        return out

    roof_segs = collect(roof_layers)
    if not roof_segs:
        return None
    all_segs = collect(barrier_layers)

    if clip:
        pad = 0.6
        x0 = clip[0] - origin[0] - pad
        x1 = clip[2] - origin[0] + pad
        z0 = -(clip[3] - origin[1]) - pad
        z1 = -(clip[1] - origin[1]) + pad
        grid = Grid(x0, z0, x1, z1, g=grid_g)
    else:
        xs_all = [v for s in all_segs for v in (s[0], s[2])]
        zs_all = [v for s in all_segs for v in (s[1], s[3])]
        grid = Grid(min(xs_all) - 0.8, min(zs_all) - 0.8, max(xs_all) + 0.8, max(zs_all) + 0.8, g=grid_g)
    if grid.nx * grid.nz > 8_000_000:
        return None

    m = _raster_barrier(grid, all_segs)
    ext = grid.exterior_mask(m)
    if footprint_loops:
        fp = _rasterize_loops(grid, footprint_loops)
        if fp.any():
            allowed = _dilate(fp, max(1, int(round(footprint_margin / grid_g))))
            # 将外包络+挑檐以外的区域并入室外，防止低层裙房/图签/散水线围成虚假高区屋面
            ext = ext | ~allowed
    min_cells = max(1, int(round(min_area / (grid_g * grid_g))))
    # ~ext 包含屏障本身；先过滤掉孤立散线，再挖除膨胀 1 格的屏障以拆分独立屋面
    roof_body = grid.filter_components(~ext, min_cells=min_cells)
    faces_mask = grid.filter_components(roof_body & ~_dilate(m, 1), min_cells=min_cells)
    if not faces_mask.any():
        return None

    comps = grid.components(faces_mask, min_cells=min_cells)
    ext_near = _dilate(ext, 5)
    diag_segs = [s for s in roof_segs if 15.0 < _seg_angle_mod90(s) < 75.0]
    straight_segs = [s for s in roof_segs if not (15.0 < _seg_angle_mod90(s) < 75.0)]

    def has_hip_at(x: float, z: float) -> bool:
        return any(_pt_seg_dist(x, z, d) < 0.35 for d in diag_segs)

    face_infos: list[dict[str, Any]] = []
    for cells in comps:
        cm = np.zeros_like(faces_mask)
        jj = [c[1] for c in cells]
        ii = [c[0] for c in cells]
        cm[jj, ii] = True
        cm_d = _dilate(cm, 4)
        cand: list[list[float]] = []
        for s in straight_segs:
            mx, mz = (s[0] + s[2]) / 2, (s[1] + s[3]) / 2
            i, j = grid.idx(mx, mz)
            if 0 <= i < grid.nx and 0 <= j < grid.nz and cm_d[j, i]:
                cand.append(s)

        # 平屋面判别：无外轮廓直边，或存在长度 ≥2m 的外檐直边且两端未接 45° 斜脊
        flat = len(cand) == 0
        if not flat:
            for s in cand:
                if math.hypot(s[2] - s[0], s[3] - s[1]) < 2.0:
                    continue
                i, j = grid.idx((s[0] + s[2]) / 2, (s[1] + s[3]) / 2)
                if 0 <= i < grid.nx and 0 <= j < grid.nz and ext_near[j, i]:
                    if not (has_hip_at(s[0], s[1]) and has_hip_at(s[2], s[3])):
                        flat = True
                        break
        face_infos.append({"cm": cm, "cand": cand, "flat": flat})

    flat_mask = np.zeros_like(faces_mask)
    for f in face_infos:
        if f["flat"]:
            flat_mask |= f["cm"]
    flat_near = _dilate(flat_mask, 5)

    H = np.full((grid.nz, grid.nx), np.nan, dtype=np.float64)
    n_sloped = 0
    for f in face_infos:
        jj, ii = np.nonzero(f["cm"])
        if f["flat"]:
            H[jj, ii] = flat_h
            continue
        n_sloped += 1
        eaves = []
        for s in f["cand"]:
            i, j = grid.idx((s[0] + s[2]) / 2, (s[1] + s[3]) / 2)
            if 0 <= i < grid.nx and 0 <= j < grid.nz and (ext_near[j, i] or flat_near[j, i]):
                eaves.append(s)
        if not eaves:
            eaves = f["cand"] or straight_segs
        if not eaves:
            H[jj, ii] = flat_h
            continue
        pts_x = grid.x0 + (ii + 0.5) * grid_g
        pts_z = grid.z0 + (jj + 0.5) * grid_g
        dists = _exact_distance_to_segments(pts_x, pts_z, eaves)
        H[jj, ii] = np.minimum(dists * pitch, max_rise)

    if n_sloped == 0 and not faces_mask.any():
        return None

    # 顶点 Y 统一相对 base_z（当 eave_z != base_z 时，如低层配楼屋面挂在 RF 层下，也能落到正确世界标高）
    y_base_off = eave_z - base_z

    # 按 mesh_step 抽样生成连续三角网格；屏障像素取 3×3 邻域最大高度，保证屋脊/斜脊挺拔不塌陷
    stride = max(1, int(round(mesh_step / grid_g)))
    positions: list[list[float]] = []
    indices: list[int] = []
    vert_map: dict[tuple[int, int], int] = {}

    def height_at(i: int, j: int) -> float:
        if 0 <= i < grid.nx and 0 <= j < grid.nz and not math.isnan(H[j, i]):
            return float(H[j, i]) + y_base_off
        vals = [H[jj2, ii2] for jj2 in range(max(0, j - 1), min(grid.nz, j + 2))
                for ii2 in range(max(0, i - 1), min(grid.nx, i + 2)) if not math.isnan(H[jj2, ii2])]
        if vals:
            return float(max(vals)) + y_base_off
        vals = [H[jj2, ii2] for jj2 in range(max(0, j - 3), min(grid.nz, j + 4))
                for ii2 in range(max(0, i - 3), min(grid.nx, i + 4)) if not math.isnan(H[jj2, ii2])]
        return (float(max(vals)) + y_base_off) if vals else y_base_off

    def get_vert(i: int, j: int) -> int:
        key = (i, j)
        if key in vert_map:
            return vert_map[key]
        h = height_at(i, j)
        x = grid.x0 + i * grid_g
        z = grid.z0 + j * grid_g
        vert_map[key] = len(positions)
        positions.append([round(x, 3), round(h, 3), round(z, 3)])
        return vert_map[key]

    for j in range(0, grid.nz - stride, stride):
        for i in range(0, grid.nx - stride, stride):
            ci, cj = i + stride // 2, j + stride // 2
            if not (0 <= ci < grid.nx and 0 <= cj < grid.nz and roof_body[cj, ci]):
                continue
            v00 = get_vert(i, j)
            v10 = get_vert(i + stride, j)
            v11 = get_vert(i + stride, j + stride)
            v01 = get_vert(i, j + stride)
            d02 = (positions[v00][1] - positions[v11][1]) ** 2
            d13 = (positions[v10][1] - positions[v01][1]) ** 2
            # Three.js 右手坐标系 (X, Y, Z) 中 X × Z = -Y，顶面需按 +Y 朝上绕序
            if d02 <= d13:
                indices.extend([v00, v11, v10, v00, v01, v11])
            else:
                indices.extend([v00, v01, v10, v10, v01, v11])

    # 沿屋面外轮廓添加垂直封边（厚度 0.18m），并导出屋面外轮廓供结构底板/女儿墙使用
    roof_loops = trace_contours(roof_body, grid, eps=0.08, min_area=min_area)
    for L in roof_loops:
        for k in range(len(L)):
            ax, az = L[k]
            bx, bz = L[(k + 1) % len(L)]
            n = max(1, int(math.ceil(math.hypot(bx - ax, bz - az) / mesh_step)))
            for s in range(n):
                t0, t1 = s / n, (s + 1) / n
                x0, z0 = ax + (bx - ax) * t0, az + (bz - az) * t0
                x1, z1 = ax + (bx - ax) * t1, az + (bz - az) * t1
                gi0, gj0 = grid.idx(x0, z0)
                gi1, gj1 = grid.idx(x1, z1)
                h0, h1 = height_at(gi0, gj0), height_at(gi1, gj1)
                base_idx = len(positions)
                positions.extend([
                    [round(x0, 3), round(h0, 3), round(z0, 3)],
                    [round(x1, 3), round(h1, 3), round(z1, 3)],
                    [round(x1, 3), round(h1 - 0.18, 3), round(z1, 3)],
                    [round(x0, 3), round(h0 - 0.18, 3), round(z0, 3)],
                ])
                indices.extend([base_idx, base_idx + 1, base_idx + 2, base_idx, base_idx + 2, base_idx + 3])

    if not indices:
        return None
    return {
        "baseZ": round(base_z, 3),
        "eaveZ": round(eave_z, 3),
        "ridgeZ": round(ridge_z, 3),
        "flatZ": round(eave_z + flat_h, 3),
        "slope": round(pitch, 5),
        "maxRise": round(max_rise, 3),
        "positions": positions,
        "indices": indices,
        "triangles": len(indices) // 3,
        "roofLoops": [[[round(x, 4), round(z, 4)] for x, z in L] for L in roof_loops],
    }
