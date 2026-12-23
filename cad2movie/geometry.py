"""二维 CAD 图元 -> 三维白模场景描述 (scene.json)。

核心思路（无需脆弱的三维布尔运算 CSG）：
  1. 在 5cm 栅格上对墙线做形态学闭运算，弥合制图小断点，同时保留真实门窗洞口；
  2. 从墙体掩膜中扣除窗洞与门洞，追踪剩余墙体的二维外轮廓与内孔洞，直接拉伸到层高；
  3. 在每个窗洞位置补回「窗台墙 (0..sill)」与「过梁 (top..H)」，门洞补回「门头梁 (top..H)」，
     从而得到边界干净、带真实洞口的三维白模；
  4. 通过边界洪水填充区分室内外地坪，提取家具 OBB 与房间标注。
"""
from __future__ import annotations

import json
import math
from collections import deque
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from .extract import extract_cad

G = 0.05  # 5 cm 栅格

ROLE_KEYWORDS = {
    "wall": ["WALL", "A-WALL", "COLUMN", "SHEARWALL", "墙体", "墙", "壁柱", "柱"],
    "window": ["WINDOW", "A-WIND", "A-GLAZ", "窗户", "窗"],
    "door": ["DOOR", "A-DOOR", "门"],
    "furniture": ["FURNITURE", "FURN", "A-FURN", "FIXTURE", "SANITARY", "家具", "洁具"],
    "rail": ["RAIL", "A-RAIL", "栏杆", "护栏"],
    "slab": ["SLAB", "BALCONY", "阳台"],
    "label": ["ROOM_LABEL", "LABEL", "A-ANNO", "TEXT", "标注", "房间"],
}

FURNITURE_HEIGHTS = {
    "sofa": 0.72, "sofa_back": 0.82, "coffee_table": 0.42, "tv_unit": 0.45,
    "lounge_chair": 0.75, "dining_table": 0.75, "chair": 0.85,
    "kitchen_counter": 0.88, "fridge": 1.90, "bed": 0.55, "pillow": 0.18,
    "nightstand": 0.50, "wardrobe": 2.10, "vanity": 0.85, "bathtub": 0.58,
    "toilet": 0.42, "desk": 0.75, "box": 0.75,
}


# ---------------------------------------------------------------------------
# 栅格与形态学（numpy 可分离盒式膨胀/腐蚀）
# ---------------------------------------------------------------------------
def _box_dilate(m: np.ndarray, r: int) -> np.ndarray:
    if r <= 0:
        return m.copy()
    out = m.astype(np.int16)
    for axis in (1, 0):
        pad = [(0, 0), (0, 0)]
        pad[axis] = (r, r)
        p = np.pad(out, pad, mode="constant")
        c = np.cumsum(p, axis=axis, dtype=np.int32)
        if axis == 1:
            head = np.zeros((out.shape[0], 1), dtype=np.int32)
            prev = np.hstack([head, c[:, : -(2 * r + 1)]]) if out.shape[1] > 0 else head
            out = (c[:, 2 * r :] - prev) > 0
        else:
            head = np.zeros((1, out.shape[1]), dtype=np.int32)
            prev = np.vstack([head, c[: -(2 * r + 1), :]])
            out = (c[2 * r :, :] - prev) > 0
    return out.astype(bool)


def _dilate(m: np.ndarray, r: int) -> np.ndarray:
    return _box_dilate(m, r)


def _erode(m: np.ndarray, r: int) -> np.ndarray:
    if r <= 0:
        return m.copy()
    # 网格外视为空（0）：对 ~m 的网格外补 1 后膨胀，再取反裁回原尺寸。
    # 若直接 ~_box_dilate(~m, r)，np.pad 的 0 会把网格外当实体，导致闭运算沿网格四边生成封闭边框。
    inv = np.pad(~m, r, mode="constant", constant_values=True)
    return ~_box_dilate(inv, r)[r:-r, r:-r]


def _close(m: np.ndarray, r: int) -> np.ndarray:
    return _erode(_dilate(m, r), r)


class Grid:
    def __init__(self, x0: float, z0: float, x1: float, z1: float, g: float = G):
        self.x0, self.z0, self.g = x0, z0, g
        self.nx = max(1, int(math.ceil((x1 - x0) / g)))
        self.nz = max(1, int(math.ceil((z1 - z0) / g)))

    def idx(self, x: float, z: float) -> tuple[int, int]:
        return int(math.floor((x - self.x0) / self.g)), int(math.floor((z - self.z0) / self.g))

    def cell_center(self, i: int, j: int) -> tuple[float, float]:
        return self.x0 + (i + 0.5) * self.g, self.z0 + (j + 0.5) * self.g

    def raster(self, segs: list[list[float]]) -> np.ndarray:
        m = np.zeros((self.nz, self.nx), dtype=bool)
        for x0, z0, x1, z1 in segs:
            n = max(1, int(math.ceil(math.hypot(x1 - x0, z1 - z0) / (self.g * 0.4))))
            xs = np.round((np.linspace(x0, x1, n + 1) - self.x0) / self.g).astype(int)
            zs = np.round((np.linspace(z0, z1, n + 1) - self.z0) / self.g).astype(int)
            ok = (xs >= 0) & (xs < self.nx) & (zs >= 0) & (zs < self.nz)
            m[zs[ok], xs[ok]] = True
        return m

    def fill_oriented_rect(self, m: np.ndarray, cx: float, cz: float, ux: float, uz: float,
                           half_len: float, half_wid: float, value: bool = False):
        vx, vz = -uz, ux
        rad = half_len + half_wid
        i0, j0 = self.idx(cx - rad, cz - rad)
        i1, j1 = self.idx(cx + rad, cz + rad)
        for j in range(max(0, j0), min(self.nz, j1 + 1)):
            for i in range(max(0, i0), min(self.nx, i1 + 1)):
                px, pz = self.cell_center(i, j)
                dx, dz = px - cx, pz - cz
                if abs(dx * ux + dz * uz) <= half_len and abs(dx * vx + dz * vz) <= half_wid:
                    m[j, i] = value

    def _runs_and_links(self, m: np.ndarray):
        """行程编码：提取每行连续 True 段（半开区间 [i0, i1)），并连接相邻行重叠段。

        相比逐像素 Python BFS / Pillow floodfill（Pillow 13 对 fromarray 图像 floodfill 失效），
        在数百万像素的 CAD 网格上可将连通域与泛洪速度提升 1~2 个数量级。
        """
        nz, nx = m.shape
        if nz == 0 or nx == 0 or not m.any():
            return [], [], []
        padded = np.zeros((nz, nx + 2), dtype=np.int8)
        padded[:, 1:-1] = m
        d = np.diff(padded, axis=1)
        r_start, c_start = np.nonzero(d == 1)
        _, c_end = np.nonzero(d == -1)
        counts = np.bincount(r_start, minlength=nz)
        row_ids = np.repeat(np.arange(nz), counts)
        offsets = np.concatenate([[0], np.cumsum(counts)])
        n_runs = len(r_start)

        # 每个 run 只在 starting cell 记录所属连通分量 id
        links_a: list[int] = []
        links_b: list[int] = []
        for j in range(nz - 1):
            a0, a1 = offsets[j], offsets[j + 1]
            b0, b1 = offsets[j + 1], offsets[j + 2]
            ia, ib = a0, b0
            while ia < a1 and ib < b1:
                s1, e1 = int(c_start[ia]), int(c_end[ia])
                s2, e2 = int(c_start[ib]), int(c_end[ib])
                if s1 < e2 and s2 < e1:
                    links_a.append(ia)
                    links_b.append(ib)
                if e1 < e2:
                    ia += 1
                else:
                    ib += 1
        return list(zip(row_ids.tolist(), c_start.tolist(), c_end.tolist())), links_a, links_b

    def filter_components(self, m: np.ndarray, min_cells: int = 1) -> np.ndarray:
        """直接返回面积 >= min_cells 的连通域布尔掩码（无逐像素 Python 循环）。"""
        out = np.zeros_like(m, dtype=bool)
        runs, la, lb = self._runs_and_links(m)
        if not runs:
            return out
        parent = list(range(len(runs)))

        def find(x: int) -> int:
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        for a, b in zip(la, lb):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra
        roots = np.fromiter((find(k) for k in range(len(runs))), dtype=np.int64, count=len(runs))
        areas = np.bincount(roots, weights=np.fromiter((r[2] - r[1] for r in runs), dtype=np.float64, count=len(runs)),
                            minlength=len(runs))
        rows = np.fromiter((r[0] for r in runs), dtype=np.int64, count=len(runs))
        keep = areas[roots] >= min_cells
        for k in np.nonzero(keep)[0].tolist():
            out[rows[k], runs[k][1]:runs[k][2]] = True
        return out

    def components(self, m: np.ndarray, min_cells: int = 1) -> list[list[tuple[int, int]]]:
        runs, la, lb = self._runs_and_links(m)
        if not runs:
            return []
        parent = list(range(len(runs)))

        def find(x: int) -> int:
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        for a, b in zip(la, lb):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        groups: dict[int, list[int]] = {}
        for idx in range(len(runs)):
            groups.setdefault(find(idx), []).append(idx)

        out: list[list[tuple[int, int]]] = []
        for members in groups.values():
            area = sum(runs[k][2] - runs[k][1] for k in members)
            if area >= min_cells:
                out.append([(i, runs[k][0]) for k in members for i in range(runs[k][1], runs[k][2])])
        return out

    def exterior_mask(self, barrier: np.ndarray) -> np.ndarray:
        """扫描线行程编码 BFS 从四边标记室外区域（精确 4 连通，纯 numpy + Python）。"""
        open_m = ~barrier
        runs, la, lb = self._runs_and_links(open_m)
        ext = np.zeros_like(open_m)
        if not runs:
            return ext
        nz, nx = open_m.shape
        adj: dict[int, list[int]] = {}
        for a, b in zip(la, lb):
            adj.setdefault(a, []).append(b)
            adj.setdefault(b, []).append(a)

        visited = bytearray(len(runs))
        queue: list[int] = []
        for idx, (j, i0, i1) in enumerate(runs):
            if j == 0 or j == nz - 1 or i0 == 0 or i1 == nx:
                visited[idx] = 1
                queue.append(idx)
        head = 0
        while head < len(queue):
            u = queue[head]
            head += 1
            j, i0, i1 = runs[u]
            ext[j, i0:i1] = True
            for v in adj.get(u, ()):
                if not visited[v]:
                    visited[v] = 1
                    queue.append(v)
        return ext


# ---------------------------------------------------------------------------
# 轮廓追踪与多边形简化
# ---------------------------------------------------------------------------
def _signed_area(loop: list[list[float]]) -> float:
    s = 0.0
    for i in range(len(loop)):
        x1, z1 = loop[i]
        x2, z2 = loop[(i + 1) % len(loop)]
        s += x1 * z2 - x2 * z1
    return 0.5 * s


def _rdp(pts: list[list[float]], eps: float) -> list[list[float]]:
    if len(pts) < 3:
        return pts
    ax, az = pts[0]
    bx, bz = pts[-1]
    dx, dz = bx - ax, bz - az
    ln = math.hypot(dx, dz)
    best, bi = -1.0, 0
    for i in range(1, len(pts) - 1):
        px, pz = pts[i]
        d = abs((px - ax) * dz - (pz - az) * dx) / ln if ln > 1e-9 else math.hypot(px - ax, pz - az)
        if d > best:
            best, bi = d, i
    if best <= eps:
        return [pts[0], pts[-1]]
    return _rdp(pts[: bi + 1], eps)[:-1] + _rdp(pts[bi:], eps)


def _simplify_closed(loop: list[list[float]], eps: float = 0.02) -> list[list[float]]:
    if len(loop) < 4:
        return loop
    # 以最远点为界分两段做 RDP，避免首尾闭合点重合导致退化
    p0 = loop[0]
    far = max(range(1, len(loop)), key=lambda k: (loop[k][0] - p0[0]) ** 2 + (loop[k][1] - p0[1]) ** 2)
    a = _rdp(loop[: far + 1], eps)[:-1]
    b = _rdp(loop[far:] + [p0], eps)[:-1]
    out = a + b
    # 去除近共线点
    cleaned = []
    n = len(out)
    for i, p in enumerate(out):
        prev, nxt = out[(i - 1) % n], out[(i + 1) % n]
        cross = (p[0] - prev[0]) * (nxt[1] - p[1]) - (p[1] - prev[1]) * (nxt[0] - p[0])
        if abs(cross) > 1e-4:
            cleaned.append([round(p[0], 3), round(p[1], 3)])
    return cleaned if len(cleaned) >= 3 else [[round(p[0], 3), round(p[1], 3)] for p in out]


def trace_contours(m: np.ndarray, grid: Grid, eps: float = 0.02, min_area: float = 0.02):
    """追踪栅格边界有向边 -> 世界坐标多边形环（外环面积>0，内孔面积<0）。"""
    nz, nx = m.shape
    edges: dict[tuple[int, int], list[tuple[int, int]]] = {}

    def add(a: tuple[int, int], b: tuple[int, int]):
        edges.setdefault(a, []).append(b)

    js, is_ = np.nonzero(m)
    edge_list: list[tuple[tuple[int, int], tuple[int, int]]] = []

    top = m.copy()
    top[1:, :] &= ~m[:-1, :]
    jj, ii = np.nonzero(top)
    edge_list.extend(zip(zip(ii.tolist(), jj.tolist()), zip((ii + 1).tolist(), jj.tolist())))

    right = m.copy()
    right[:, :-1] &= ~m[:, 1:]
    jj, ii = np.nonzero(right)
    edge_list.extend(zip(zip((ii + 1).tolist(), jj.tolist()), zip((ii + 1).tolist(), (jj + 1).tolist())))

    bot = m.copy()
    bot[:-1, :] &= ~m[1:, :]
    jj, ii = np.nonzero(bot)
    edge_list.extend(zip(zip((ii + 1).tolist(), (jj + 1).tolist()), zip(ii.tolist(), (jj + 1).tolist())))

    left = m.copy()
    left[:, 1:] &= ~m[:, :-1]
    jj, ii = np.nonzero(left)
    edge_list.extend(zip(zip(ii.tolist(), (jj + 1).tolist()), zip(ii.tolist(), jj.tolist())))

    for a, b in edge_list:
        edges.setdefault(a, []).append(b)

    loops = []
    for start, targets in list(edges.items()):
        while targets:
            cur = targets.pop()
            prev = start
            raw = [start]
            ok = False
            for _ in range(2_000_000):
                if cur == start:
                    ok = True
                    break
                raw.append(cur)
                nxts = edges.get(cur)
                if not nxts:
                    break
                dx, dz = cur[0] - prev[0], cur[1] - prev[1]
                best_k, best_s = 0, -99
                for k, cand in enumerate(nxts):
                    ex, ez = cand[0] - cur[0], cand[1] - cur[1]
                    cross = dx * ez - dz * ex
                    dot = dx * ex + dz * ez
                    score = 2 if cross > 0 else (1 if dot > 0 else 0)
                    if score > best_s:
                        best_s, best_k = score, k
                nxt = nxts.pop(best_k)
                prev, cur = cur, nxt
            if ok and len(raw) >= 4:
                pts = [[round(grid.x0 + i * grid.g, 4), round(grid.z0 + j * grid.g, 4)] for i, j in raw]
                simp = _simplify_closed(pts, eps)
                if len(simp) >= 3 and abs(_signed_area(simp)) >= min_area:
                    loops.append(simp)
    return loops


# ---------------------------------------------------------------------------
# 构件提取
# ---------------------------------------------------------------------------
def _pca_obb(pts: list[list[float]]):
    arr = np.array(pts, dtype=float)
    mean = arr.mean(axis=0)
    cov = np.cov((arr - mean).T) if len(arr) > 2 else np.eye(2)
    vals, vecs = np.linalg.eigh(cov)
    u = vecs[:, int(np.argmax(vals))]
    v = np.array([-u[1], u[0]])
    tu = (arr - mean) @ u
    tv = (arr - mean) @ v
    cu, cv = (tu.min() + tu.max()) / 2, (tv.min() + tv.max()) / 2
    center = mean + cu * u + cv * v
    return center, u, v, float(tu.max() - tu.min()), float(tv.max() - tv.min())


def _wpt(p, cx, cy):
    return [p[0] - cx, -(p[1] - cy)]


def _dir_from_cad_angle(deg: float):
    r = math.radians(deg)
    return [math.cos(r), -math.sin(r)]


def _measure_wall_thickness(wall_raw: np.ndarray, grid: Grid, mid: list[float], normal: list[float]) -> float:
    mx, mz = mid
    nx, nz = normal
    span = math.hypot(nx, nz) or 1.0
    nx, nz = nx / span, nz / span
    steps = int(0.6 / grid.g)
    max_hollow = int(0.35 / grid.g)  # 允许穿过双线墙内部空腔

    def probe(sign: int) -> int:
        last_hit = 0
        gap = 0
        for k in range(1, steps + 1):
            ii, jj = grid.idx(mx + sign * nx * k * grid.g, mz + sign * nz * k * grid.g)
            if not (0 <= ii < grid.nx and 0 <= jj < grid.nz):
                break
            if wall_raw[jj, ii]:
                last_hit = k
                gap = 0
            else:
                if last_hit == 0:
                    if k > 3:  # 起点 0.15m 内无墙，该方向不计
                        break
                else:
                    gap += 1
                    if gap > max_hollow:
                        break
        return last_hit

    dp = probe(1)
    dm = probe(-1)
    t = (dp + dm + 1) * grid.g
    return round(min(max(t, 0.12), 0.6), 3)


def _merge_collinear_windows(windows: list[dict[str, Any]], max_gap: float = 1.4) -> list[dict[str, Any]]:
    """合并同一开间内外两排平行的窗线（如深壁柱凹槽、双层幕墙），避免生成两排平行玻璃与重复开洞。"""
    if len(windows) < 2:
        return windows
    used = [False] * len(windows)
    merged: list[dict[str, Any]] = []
    for i, a in enumerate(windows):
        if used[i]:
            continue
        group = [a]
        used[i] = True
        ux, uz = a["dir"]
        nx, nz = a["normal"]
        ax = a["center"][0] * ux + a["center"][1] * uz
        for j in range(i + 1, len(windows)):
            b = windows[j]
            if used[j]:
                continue
            dot = ux * b["dir"][0] + uz * b["dir"][1]
            if abs(dot) < 0.94:  # 夹角需小于约 20°
                continue
            bx_dir = (b["dir"][0] * (1 if dot >= 0 else -1), b["dir"][1] * (1 if dot >= 0 else -1))
            if abs(nx * b["center"][0] + nz * b["center"][1] - (nx * a["center"][0] + nz * a["center"][1])) > max_gap:
                continue
            bx = b["center"][0] * ux + b["center"][1] * uz
            lo = max(ax - a["length"] / 2, bx - b["length"] / 2)
            hi = min(ax + a["length"] / 2, bx + b["length"] / 2)
            overlap = hi - lo
            if overlap > 0.5 * min(a["length"], b["length"]):
                group.append(b)
                used[j] = True
        if len(group) == 1:
            merged.append(a)
            continue
        # 以开间重叠区为准，窗厚覆盖内外两排窗线间距 + 单侧墙厚
        lo = max((g["center"][0] * ux + g["center"][1] * uz) - g["length"] / 2 for g in group)
        hi = min((g["center"][0] * ux + g["center"][1] * uz) + g["length"] / 2 for g in group)
        n_min = min(nx * g["center"][0] + nz * g["center"][1] for g in group)
        n_max = max(nx * g["center"][0] + nz * g["center"][1] for g in group)
        n_mid = (n_min + n_max) / 2.0
        mid_t = (lo + hi) / 2.0
        length = hi - lo
        cx, cz = mid_t * ux + n_mid * nx, mid_t * uz + n_mid * nz
        base = dict(group[0])
        base.update({
            "a": [round(cx - ux * length / 2, 3), round(cz - uz * length / 2, 3)],
            "b": [round(cx + ux * length / 2, 3), round(cz + uz * length / 2, 3)],
            "center": [round(cx, 3), round(cz, 3)],
            "length": round(length, 3),
            "t": round(max(g["t"] for g in group) + (n_max - n_min), 3),
        })
        merged.append(base)
    return merged


def extract_windows(win_segs: list[list[float]], wall_raw: np.ndarray, grid: Grid,
                    default_sill: float = 0.9, top: float = 2.4,
                    sliding_min_len: float | None = 3.0) -> list[dict[str, Any]]:
    if not win_segs:
        return []
    m = _close(grid.raster(win_segs), 3)
    windows = []
    for comp in grid.components(m, min_cells=8):
        pts = [grid.cell_center(i, j) for i, j in comp]
        center, u, v, length, width = _pca_obb(pts)
        if length < 0.45 or length < width * 1.4:
            continue
        a = [round(center[0] - u[0] * length / 2, 3), round(center[1] - u[1] * length / 2, 3)]
        b = [round(center[0] + u[0] * length / 2, 3), round(center[1] + u[1] * length / 2, 3)]
        # 真实 CAD 常在窗洞处断开墙线：在窗洞两侧的窗间墙上测厚
        ts = []
        for sgn in (-1, 1):
            pier = [center[0] + sgn * u[0] * (length / 2 + 0.14),
                    center[1] + sgn * u[1] * (length / 2 + 0.14)]
            ts.append(_measure_wall_thickness(wall_raw, grid, pier, list(v)))
        t = round(max(ts), 3)
        is_sliding = sliding_min_len is not None and length >= sliding_min_len and default_sill == 0.9
        sill = 0.0 if is_sliding else default_sill
        windows.append({
            "kind": "sliding" if is_sliding else "window",
            "a": a, "b": b, "t": t, "sill": sill, "top": top,
            "center": [round(center[0], 3), round(center[1], 3)],
            "dir": [round(float(u[0]), 5), round(float(u[1]), 5)],
            "normal": [round(float(v[0]), 5), round(float(v[1]), 5)],
            "length": round(length, 3),
        })
    windows = _merge_collinear_windows(windows)
    for w in windows:
        is_sliding = sliding_min_len is not None and w["length"] >= sliding_min_len and default_sill == 0.9
        w["kind"] = "sliding" if is_sliding else "window"
        w["sill"] = 0.0 if is_sliding else default_sill
    windows.sort(key=lambda w: (round(w["center"][1], 1), round(w["center"][0], 1)))
    return windows


def extract_doors(door_arcs: list[dict[str, Any]], door_segs: list[list[float]],
                  wall_raw: np.ndarray, grid: Grid, top: float = 2.1) -> list[dict[str, Any]]:
    doors = []
    for arc in door_arcs:
        r = arc["r"]
        if not (0.45 <= r <= 1.6):
            continue  # 排除柜门、洁具等小弧
        c = arc["c"]
        p0 = [c[0] + r * math.cos(math.radians(arc["a0"])), c[1] + math.sin(math.radians(arc["a0"]))]
        p1 = [c[0] + r * math.cos(math.radians(arc["a1"])), c[1] + math.sin(math.radians(arc["a1"]))]

        # 优先匹配开启位置的门扇直线（门扇绕门轴转动，起点须紧贴门轴且指向弧端点，排除偏置门框线）
        open_tip = None
        for x0, z0, x1, z1 in door_segs:
            seg_len = math.hypot(x1 - x0, z1 - z0)
            if seg_len < r * 0.65 or seg_len > r * 1.35:
                continue
            if math.hypot(x0 - c[0], z0 - c[1]) < 0.06:
                tx, tz = x1 - x0, z1 - z0
            elif math.hypot(x1 - c[0], z1 - c[1]) < 0.06:
                tx, tz = x0 - x1, z0 - z1
            else:
                continue
            for tip_cand, other in ((p0, p1), (p1, p0)):
                rx, rz = tip_cand[0] - c[0], tip_cand[1] - c[1]
                dot = (tx * rx + tz * rz) / (seg_len * r)
                if dot > 0.92 and math.hypot(tip_cand[0] - (c[0] + tx), tip_cand[1] - (c[1] + tz)) < 0.22:
                    open_tip = tip_cand
                    closed_tip = other
                    break
            if open_tip is not None:
                break

        if open_tip is None:
            # 回退：沿半径延长线探测门垛墙线，打到墙的一侧即关闭位
            def hits_wall(tip):
                vx, vz = (tip[0] - c[0]) / r, (tip[1] - c[1]) / r
                for d in (0.08, 0.16, 0.24):
                    ii, jj = grid.idx(tip[0] + vx * d, tip[1] + vz * d)
                    if 0 <= ii < grid.nx and 0 <= jj < grid.nz and wall_raw[jj, ii]:
                        return True
                return False
            if hits_wall(p0) and not hits_wall(p1):
                closed_tip, open_tip = p0, p1
            else:
                closed_tip, open_tip = p1, p0

        cv = [closed_tip[0] - c[0], closed_tip[1] - c[1]]
        ov = [open_tip[0] - c[0], open_tip[1] - c[1]]
        cross = cv[0] * ov[1] - cv[1] * ov[0]
        dot = cv[0] * ov[0] + cv[1] * ov[1]
        open_deg = math.degrees(math.atan2(cross, dot))
        if abs(abs(open_deg) - 90) > 25:
            continue
        closed_angle = math.degrees(math.atan2(cv[1], cv[0]))
        ux_c, uz_c = cv[0] / r, cv[1] / r
        mid = [(c[0] + closed_tip[0]) / 2, (c[1] + closed_tip[1]) / 2]
        norm = [-cv[1] / r, cv[0] / r]
        # 在门洞两侧门垛上测厚（门洞处墙线通常断开）
        ts = []
        for sgn in (-1, 1):
            jamb = [mid[0] + sgn * ux_c * (r / 2 + 0.12), mid[1] + sgn * uz_c * (r / 2 + 0.12)]
            ts.append(_measure_wall_thickness(wall_raw, grid, jamb, norm))
        t = round(max(ts), 3)
        doors.append({
            "hinge": [round(c[0], 3), round(c[1], 3)],
            "width": round(r, 3),
            "closedAngle": round(closed_angle, 2),
            "open": round(open_deg, 2),
            "sill": 0.0,
            "top": top,
            "thickness": t,
        })
    return doors


def extract_furniture_from_segments(segs: list[list[float]]) -> list[dict[str, Any]]:
    """真实 CAD 家具多由散 LINE/ARC 组成：按端点邻近聚类后求 PCA 包围盒。"""
    n = len(segs)
    if n == 0:
        return []
    valid = [i for i, s in enumerate(segs) if math.hypot(s[2] - s[0], s[3] - s[1]) <= 4.5]
    parent = {i: i for i in valid}

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    cell = 0.18
    buckets: dict[tuple[int, int], list[tuple[int, float, float]]] = {}
    for i in valid:
        s = segs[i]
        for x, y in ((s[0], s[1]), (s[2], s[3])):
            gx, gy = int(math.floor(x / cell)), int(math.floor(y / cell))
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for j, px, py in buckets.get((gx + dx, gy + dy), ()):
                        if math.hypot(x - px, y - py) <= 0.15:
                            union(i, j)
            buckets.setdefault((gx, gy), []).append((i, x, y))

    groups: dict[int, list[list[float]]] = {}
    for i in valid:
        groups.setdefault(find(i), []).append(segs[i])

    raw_items: list[dict[str, Any]] = []
    for comp in groups.values():
        if len(comp) < 3:
            continue
        pts = [[s[0], s[1]] for s in comp] + [[s[2], s[3]] for s in comp]
        cx0 = min(p[0] for p in pts)
        cx1 = max(p[0] for p in pts)
        cy0 = min(p[1] for p in pts)
        cy1 = max(p[1] for p in pts)
        if (cx1 - cx0) > 4.5 or (cy1 - cy0) > 4.5 or (cx1 - cx0) < 0.22 or (cy1 - cy0) < 0.22:
            continue
        center, u, v, lu, lv = _pca_obb(pts)
        L, W = max(lu, lv), min(lu, lv)
        if not (0.28 <= L <= 4.2 and 0.18 <= W <= 3.2 and 0.05 <= L * W <= 13.0):
            continue
        # 排除过细的线条簇（如单根踢脚线/引线）
        if W < 0.14 or len(comp) < 4 and L * W < 0.12:
            continue
        if 1.15 <= W <= 2.2 and 1.8 <= L <= 2.45:
            kind = "bed"
        elif 0.55 <= W <= 1.25 and 1.4 <= L <= 3.2:
            kind = "sofa"
        elif L <= 0.65 and W <= 0.65:
            kind = "chair"
        elif 0.35 <= W <= 0.75 and 0.35 <= L <= 0.75:
            kind = "nightstand"
        elif 0.55 <= W <= 1.3 and 0.85 <= L <= 2.4:
            kind = "desk"
        elif W >= 1.3 and L >= 1.5:
            kind = "dining_table"
        else:
            kind = "box"
        angle = math.degrees(math.atan2(u[1], u[0]))
        raw_items.append({
            "type": kind,
            "pos": [center[0], center[1]],
            "size": [L, W],
            "angle": angle,
            "h": FURNITURE_HEIGHTS.get(kind, 0.75),
            "_area": L * W,
        })

    # 剔除包含 >=3 个小件的大容器（如整套客房/卫浴母块外框）
    kept = []
    for i, a in enumerate(raw_items):
        containers = 0
        for j, b in enumerate(raw_items):
            if i == j or b["_area"] > 1.2:
                continue
            dx, dz = b["pos"][0] - a["pos"][0], b["pos"][1] - a["pos"][1]
            ang = -math.radians(a["angle"])
            lx = dx * math.cos(ang) - dz * math.sin(ang)
            lz = dx * math.sin(ang) + dz * math.cos(ang)
            if abs(lx) < a["size"][0] * 0.45 and abs(lz) < a["size"][1] * 0.45:
                containers += 1
        if containers >= 3:
            continue
        kept.append({k: (round(v, 3) if isinstance(v, float) else v) for k, v in a.items() if not k.startswith("_")})
    return kept


def extract_furniture(loops: list[dict[str, Any]]) -> list[dict[str, Any]]:
    items = []
    for entry in loops:
        pts = entry["pts"]
        if len(pts) < 3:
            continue
        area = abs(_signed_area(pts))
        if not (0.04 <= area <= 12.0):
            continue
        center, u, v, lu, lv = _pca_obb(pts)
        # 去除重复闭合点
        uniq = pts[:-1] if len(pts) > 3 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 1e-3 else pts
        if len(uniq) == 4:
            e1 = [uniq[1][0] - uniq[0][0], uniq[1][1] - uniq[0][1]]
            e2 = [uniq[3][0] - uniq[0][0], uniq[3][1] - uniq[0][1]]
            l1, l2 = math.hypot(*e1), math.hypot(*e2)
            if l1 >= l2:
                lu, lv = l1, l2
                u = [e1[0] / l1, e1[1] / l1]
            else:
                lu, lv = l2, l1
                u = [e2[0] / l2, e2[1] / l2]
            center = [(uniq[0][0] + uniq[2][0]) / 2, (uniq[0][1] + uniq[2][1]) / 2]
        L, W = max(lu, lv), min(lu, lv)
        if L < 0.25:
            continue
        kind = entry.get("kind")
        if not kind:
            if 1.25 <= W <= 2.2 and 1.8 <= L <= 2.4:
                kind = "bed"
            elif 0.65 <= W <= 1.15 and 1.4 <= L <= 2.8:
                kind = "sofa"
            elif W <= 0.6 and L <= 0.6:
                kind = "chair"
            elif 0.45 <= W <= 0.75 and 0.45 <= L <= 0.75:
                kind = "nightstand"
            else:
                kind = "box"
        angle = math.degrees(math.atan2(u[1], u[0]))
        items.append({
            "type": kind,
            "pos": [round(float(center[0]), 3), round(float(center[1]), 3)],
            "size": [round(L, 3), round(W, 3)],
            "angle": round(angle, 2),
            "h": FURNITURE_HEIGHTS.get(kind, 0.75),
        })
    return items


# ---------------------------------------------------------------------------
# 主构建流程
# ---------------------------------------------------------------------------
def guess_roles(layer_names: list[str], overrides: dict[str, list[str]] | None = None) -> dict[str, list[str]]:
    roles = {k: [] for k in ROLE_KEYWORDS}
    roles["ignore"] = []
    if overrides:
        for k, v in overrides.items():
            roles[k] = list(v)
        return roles
    for name in layer_names:
        up = name.upper()
        if name.startswith("0@ACI"):
            if name == "0@ACI7":
                roles["wall"].append(name)
            continue
        matched = False
        # 非几何辅助层（投影、填充、尺寸、轴网）不参与墙/门/窗/家具匹配，防止伪墙体与伪家具
        is_aux = any(x in up for x in ("SHADOW", "HATCH", "DIM", "AXIS", "DEFPOINTS"))
        for role, keys in ROLE_KEYWORDS.items():
            if role == "label":
                if any(x in up for x in ("DIM", "AXIS")):
                    continue
            elif is_aux:
                continue
            # TEXT 图层优先归为标注（如 A_DOORTEXT 门编号文字，而非门洞几何）
            if role != "label" and "TEXT" in up:
                continue
            if any(k in up or k in name for k in keys) or (role == "furniture" and up == "FUR"):
                roles[role].append(name)
                matched = True
                break
        if not matched:
            roles["ignore"].append(name)
    return roles


def score_role_assignment(name: str, role: str) -> tuple[float, str]:
    """对已分配的图层角色给出置信度（检查点 1 的 确定/推断/没把握 分档依据）。

    纯事后打分、不改变 guess_roles 的分类结果：
    - ≥0.85 确定：辅助层必忽略、强关键字（≥4 字符/FUR/0@ACI7）命中；
    - 0.5–0.85 推断：短关键字或标注类命中；
    - <0.5 没把握：无关键字命中被暂归 ignore，需人工确认。
    """
    up = name.upper()
    aux = any(x in up for x in ("SHADOW", "HATCH", "DIM", "AXIS", "DEFPOINTS"))
    if role == "ignore":
        if aux:
            return 0.95, "辅助层（投影/填充/尺寸/轴网），确定忽略"
        return 0.2, "无关键字命中被暂归 ignore，需人工确认是否墙/门窗/家具"
    if role == "label":
        return 0.6, "TEXT/标注类关键字，推断为标注"
    keys = ROLE_KEYWORDS.get(role, [])
    hit = [k for k in keys if k in up or k in name]
    strong = any(len(k) >= 4 for k in hit) or up == "FUR" or name == "0@ACI7"
    if strong:
        return 0.9, f"强关键字命中 {hit}"
    return 0.55, f"短关键字命中 {hit}，推断"


def extract_floor_plan(cad: dict[str, Any], roles: dict[str, list[str]],
                       clip: list[float] | None = None,
                       origin: tuple[float, float] | None = None,
                       envelope_close: int = 8,
                       envelope_min_area: float = 1.0,
                       sliding_min_len: float | None = 3.0,
                       window_sill: float = 0.9,
                       window_top: float = 2.4,
                       envelope_wall_layers: list[str] | None = None,
                       force_doors: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """从已解析的 CAD 数据中提取单层平面（墙体/门窗/家具/外包络），输出世界坐标（米）。"""
    layers = cad["layers"]

    def collect(role: str, key: str = "s"):
        out = []
        for name in roles.get(role, []):
            if name in layers:
                out.extend(layers[name][key])
        return out

    def clip_segs(segs):
        if not clip:
            return segs
        x0, y0, x1, y1 = clip
        return [s for s in segs if x0 <= (s[0] + s[2]) / 2 <= x1 and y0 <= (s[1] + s[3]) / 2 <= y1]

    def clip_loops(loops):
        if not clip:
            return loops
        x0, y0, x1, y1 = clip
        out = []
        for L in loops:
            pts = L["pts"]
            if not pts:
                continue
            mx = sum(p[0] for p in pts) / len(pts)
            my = sum(p[1] for p in pts) / len(pts)
            if x0 <= mx <= x1 and y0 <= my <= y1:
                out.append(L)
        return out

    def clip_texts(texts):
        if not clip:
            return texts
        x0, y0, x1, y1 = clip
        return [t for t in texts if x0 <= t["pos"][0] <= x1 and y0 <= t["pos"][1] <= y1]

    def clip_arcs(arcs):
        if not clip:
            return arcs
        x0, y0, x1, y1 = clip
        return [a for a in arcs if x0 <= a["c"][0] <= x1 and y0 <= a["c"][1] <= y1]

    wall_segs = clip_segs(collect("wall"))
    win_segs = clip_segs(collect("window"))
    door_segs = clip_segs(collect("door"))
    slab_segs = clip_segs(collect("slab"))
    rail_segs = clip_segs(collect("rail"))
    furn_segs = clip_segs(collect("furniture"))
    furn_loops = clip_loops(collect("furniture", "loops"))
    label_texts = clip_texts(collect("label", "texts"))
    env_wall_segs = clip_segs([s for name in (envelope_wall_layers or []) if name in layers for s in layers[name]["s"]])

    ref_segs = wall_segs + win_segs + door_segs + furn_segs + slab_segs
    if not ref_segs:
        raise RuntimeError(f"未提取到墙体图元（clip={clip}）。识别到的图层角色: {roles}")

    if origin is None:
        xs = [s[0] for s in ref_segs] + [s[2] for s in ref_segs]
        ys = [s[1] for s in ref_segs] + [s[3] for s in ref_segs]
        cx, cy = (min(xs) + max(xs)) / 2.0, (min(ys) + max(ys)) / 2.0
    else:
        cx, cy = origin

    # 转到世界坐标 (+X 右, +Z 下/南, +Y 上)
    def wsegs(segs):
        return [[s[0] - cx, -(s[1] - cy), s[2] - cx, -(s[3] - cy)] for s in segs]

    wall_w = wsegs(wall_segs)
    win_w = wsegs(win_segs)
    door_w = wsegs(door_segs)
    slab_w = wsegs(slab_segs)
    rail_w = wsegs(rail_segs)
    env_wall_w = wsegs(env_wall_segs)

    door_arcs_w = [
        {"c": _wpt(a["c"], cx, cy), "r": a["r"], "a0": -a["a1"], "a1": -a["a0"]}
        for name in roles.get("door", []) if name in layers for a in clip_arcs(layers[name]["arcs"])
    ]

    wx = [v for s in wall_w + win_w + slab_w for v in (s[0], s[2])]
    wz = [v for s in wall_w + win_w + slab_w for v in (s[1], s[3])]
    pad = 1.5
    grid = Grid(min(wx) - pad, min(wz) - pad, max(wx) + pad, max(wz) + pad)

    # 1. 原始墙体栅格 + 闭运算弥合小断点
    wall_raw = grid.raster(wall_w)
    wall_closed = _close(wall_raw, 3)
    wall_clean = grid.filter_components(wall_closed, min_cells=12)

    # 2. 提取门窗（在扣洞之前量取真实墙厚）
    windows = extract_windows(win_w, wall_clean, grid, default_sill=window_sill, top=window_top,
                              sliding_min_len=sliding_min_len)
    doors = extract_doors(door_arcs_w, door_w, wall_clean, grid)

    # 显式门洞（图纸门弧缺失时由配置注入，如 multistory 的 entry）：在入口墙处强制切开
    for fd in (force_doors or []):
        theta = math.radians(float(fd.get("normalDeg", 90)))
        nx, nz = math.cos(theta), math.sin(theta)
        tx, tz = -nz, nx
        w = float(fd.get("width", 2.4))
        fcx, fcz = float(fd["center"][0]), float(fd["center"][1])
        doors.append({
            "hinge": [round(fcx - tx * w / 2, 3), round(fcz - tz * w / 2, 3)],
            "width": round(w, 3),
            "closedAngle": round(math.degrees(math.atan2(tz, tx)), 2),
            "open": -90.0,
            "sill": 0.0,
            "top": 2.4,
            "thickness": 0.3,
            "forced": True,
        })

    def _cut_openings(base_mask: np.ndarray) -> np.ndarray:
        cut = base_mask.copy()
        for w in windows:
            grid.fill_oriented_rect(cut, w["center"][0], w["center"][1],
                                    w["dir"][0], w["dir"][1], w["length"] / 2 + 0.04,
                                    max(0.55, w["t"] / 2 + 0.06), value=False)
        for d in doors:
            a = d["closedAngle"] * math.pi / 180.0
            ux, uz = math.cos(a), math.sin(a)
            cx_d = d["hinge"][0] + ux * d["width"] / 2
            cz_d = d["hinge"][1] + uz * d["width"] / 2
            grid.fill_oriented_rect(cut, cx_d, cz_d, ux, uz, d["width"] / 2 + 0.04, 0.55, value=False)
        return cut

    # 3. 从墙体中扣除窗洞与门洞（稍放大确保切透墙厚）
    wall_cut = _cut_openings(wall_clean)

    # 4. 墙体、室内地坪与楼层外包络（用于楼板/屋面/女儿墙）
    wall_loops = trace_contours(wall_cut, grid, eps=0.02, min_area=0.02)
    exterior = grid.exterior_mask(wall_cut)
    floor_mask = ~exterior
    floor_loops = trace_contours(floor_mask, grid, eps=0.02, min_area=0.25)

    # 外包络在完整墙体 + 门窗洞口封堵上做闭运算：
    # 真实立面常为大面玻璃幕墙/推拉门，仅在墙体上泛洪会从洞口灌入室内，导致楼板/屋面轮廓丢失
    env_barrier = _close(wall_clean, 4)
    # 门窗图层上的全部图元均位于墙洞处：直接栅格化并微膨胀 10cm，
    # 即使门弧缺失或异形幕墙未能配对为构件，也能封闭外围护结构，避免泛洪穿堂而过
    env_barrier |= _dilate(grid.raster(win_w + door_w), 2)
    env_barrier = _close(env_barrier, 3)
    for w in windows:
        grid.fill_oriented_rect(env_barrier, w["center"][0], w["center"][1],
                                w["dir"][0], w["dir"][1], w["length"] / 2 + 0.08,
                                max(0.12, w["t"] / 2), value=True)
    for d in doors:
        a = d["closedAngle"] * math.pi / 180.0
        ux, uz = math.cos(a), math.sin(a)
        cx_d = d["hinge"][0] + ux * d["width"] / 2
        cz_d = d["hinge"][1] + uz * d["width"] / 2
        grid.fill_oriented_rect(env_barrier, cx_d, cz_d, ux, uz, d["width"] / 2 + 0.08,
                                max(0.12, d["thickness"] / 2), value=True)
    env_mask = ~grid.exterior_mask(_close(env_barrier, envelope_close))
    env_clean = grid.filter_components(env_mask, min_cells=max(1, int(envelope_min_area / (grid.g * grid.g))))
    if envelope_close >= 20:
        # 大型图纸常有未画门弧的阳台门/敞口：闭运算桥接后，填补 <80m² 的室内漏泛洪孔洞（客房/走廊），
        # 同时保留 >=80m² 的真实露天庭院/下沉花园；并做 10cm 开运算剔除发丝状场地毛刺
        env_clean = _erode(_dilate(env_clean, 2), 2)
        holes = ~grid.exterior_mask(env_clean) & ~env_clean
        max_hole_cells = int(80.0 / (grid.g * grid.g))
        for comp in grid.components(holes, min_cells=1):
            if len(comp) < max_hole_cells:
                for i, j in comp:
                    env_clean[j, i] = True
    envelope_loops = trace_contours(env_clean, grid, eps=0.06 if envelope_close >= 20 else 0.04,
                                    min_area=max(0.8, envelope_min_area))

    if env_wall_w and env_clean.any():
        # 部分设计院图纸将外墙中心线画在防火分区图层（如 A-防火分区），普通墙体图层仅有内隔墙：
        # 仅提取贴近建筑外包络边缘（±0.8m）的中心线并加厚至 0.20m 补齐外墙；
        # 位于建筑内部的防火分区/防火卷帘分割线不纳入实体墙
        edge_zone = _dilate(env_clean, 16) & ~_erode(env_clean, 16)
        ext_wall = _dilate(grid.raster(env_wall_w) & edge_zone, 2)
        if ext_wall.any():
            wall_clean = wall_clean | ext_wall
            windows = extract_windows(win_w, wall_clean, grid, default_sill=window_sill, top=window_top,
                                      sliding_min_len=sliding_min_len)
            doors = extract_doors(door_arcs_w, door_w, wall_clean, grid)
            wall_cut = _cut_openings(wall_clean)
            wall_loops = trace_contours(wall_cut, grid, eps=0.02, min_area=0.02)
            floor_loops = trace_contours(~grid.exterior_mask(wall_cut), grid, eps=0.02, min_area=0.25)

    if envelope_close >= 20 and envelope_loops:
        # 剔除建筑主体 0.5m 以外的独立场地围墙/车道缘石，避免白模草地上出现孤立白条
        keep_zone = _dilate(env_clean, 10)

        def near_building(loop: list[list[float]]) -> bool:
            hits = 0
            for x, z in loop:
                i, j = grid.idx(x, z)
                if 0 <= i < grid.nx and 0 <= j < grid.nz and keep_zone[j, i]:
                    hits += 1
            return hits >= max(1, len(loop) // 2)

        wall_loops = [L for L in wall_loops if near_building(L)]

    slabs = []
    for name in roles.get("slab", []):
        if name not in layers:
            continue
        for entry in clip_loops(layers[name]["loops"]):
            pts = [_wpt(p, cx, cy) for p in entry["pts"]]
            if len(pts) >= 3:
                slabs.append(_simplify_closed(pts, 0.02))

    rails = []
    for x0, z0, x1, z1 in rail_w:
        rails.append([[round(x0, 3), round(z0, 3)], [round(x1, 3), round(z1, 3)]])

    furniture = extract_furniture([
        {"pts": [_wpt(p, cx, cy) for p in e["pts"]], "kind": e.get("kind")}
        for e in furn_loops
    ])
    furniture += extract_furniture_from_segments([[s[0] - cx, -(s[1] - cy), s[2] - cx, -(s[3] - cy)] for s in furn_segs])

    labels = [
        {"text": t["text"], "pos": _wpt(t["pos"], cx, cy), "h": t["h"]}
        for t in label_texts if t["text"].strip()
    ]

    return {
        "center": (cx, cy),
        "span": [round(max(wx) - min(wx), 3), round(max(wz) - min(wz), 3)],
        "walls": wall_loops,
        "floor": floor_loops,
        "envelope": envelope_loops,
        "slabs": slabs,
        "windows": windows,
        "doors": doors,
        "rails": rails,
        "furniture": furniture,
        "labels": labels,
        "_grid": grid,
        "_env_mask": env_clean,
    }


def build_scene(input_path: str | Path, out_dir: str | Path, roles_override: dict[str, list[str]] | None = None,
                wall_height: float = 2.8, clip: list[float] | None = None) -> dict[str, Any]:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "debug").mkdir(exist_ok=True)

    cad = extract_cad(input_path)
    roles = guess_roles(list(cad["layers"].keys()), roles_override)
    plan = extract_floor_plan(cad, roles, clip=clip)
    cx, cy = plan["center"]
    span_x, span_z = plan["span"]

    scene = {
        "meta": {
            "project": Path(input_path).stem,
            "source": cad["source"],
            "sourceUnits": cad["units"],
            "center": [round(cx, 4), round(cy, 4)],
            "span": [span_x, span_z],
            "wallHeight": wall_height,
            "generatedBy": "cad2movie/0.1.0",
        },
        "roles": roles,
        "stats": {
            "wallLoops": len(plan["walls"]),
            "floorLoops": len(plan["floor"]),
            "windows": len(plan["windows"]),
            "doors": len(plan["doors"]),
            "furniture": len(plan["furniture"]),
            "labels": len(plan["labels"]),
        },
        "warnings": cad["warnings"],
        "walls": plan["walls"],
        "floor": plan["floor"],
        "slabs": plan["slabs"],
        "windows": plan["windows"],
        "doors": plan["doors"],
        "rails": plan["rails"],
        "furniture": plan["furniture"],
        "labels": plan["labels"],
    }

    with open(out_dir / "scene.json", "w", encoding="utf-8") as f:
        json.dump(scene, f, ensure_ascii=False, indent=2)
    with open(out_dir / "debug" / "cad_extract.json", "w", encoding="utf-8") as f:
        json.dump({"stats": cad["stats"], "roles": roles, "warnings": cad["warnings"]}, f, ensure_ascii=False, indent=2)

    _render_overlay(scene, cad, cx, cy, out_dir / "overlay.png")
    return scene


def _render_overlay(scene: dict[str, Any], cad: dict[str, Any], cx: float, cy: float, out_path: Path):
    """1:1 CAD 叠图校验：灰线为原始 CAD，蓝块为提取墙体，青线为窗，绿弧为门，橙框为家具。"""
    span = max(scene["meta"]["span"]) + 3.0
    scale = 1100.0 / span
    W = int(scene["meta"]["span"][0] * scale + 120)
    H = int(scene["meta"]["span"][1] * scale + 120)
    img = Image.new("RGB", (W, H), (250, 250, 248))
    dr = ImageDraw.Draw(img, "RGBA")

    def px(p):
        return (W / 2 + p[0] * scale, H / 2 + p[1] * scale)

    for name, L in cad["layers"].items():
        if any(k in name.upper() for k in ("DIM", "AXIS")):
            continue
        for s in L["s"]:
            a = _wpt([s[0], s[1]], cx, cy)
            b = _wpt([s[2], s[3]], cx, cy)
            dr.line([px(a), px(b)], fill=(140, 140, 140, 160), width=1)

    for loop in scene["floor"]:
        dr.polygon([px(p) for p in loop], fill=(225, 232, 240, 120))
    for loop in scene["walls"]:
        col = (47, 111, 235, 150) if _signed_area(loop) > 0 else (250, 250, 248, 255)
        dr.polygon([px(p) for p in loop], fill=col)

    for w in scene["windows"]:
        dr.line([px(w["a"]), px(w["b"])], fill=(0, 190, 220, 255), width=5)
    for d in scene["doors"]:
        hx, hz = d["hinge"]
        r = d["width"]
        a0 = math.radians(d["closedAngle"])
        a1 = math.radians(d["closedAngle"] + d["open"])
        steps = 16
        pts = [(hx + r * math.cos(a0 + (a1 - a0) * k / steps), hz + r * math.sin(a0 + (a1 - a0) * k / steps)) for k in range(steps + 1)]
        dr.line([px(p) for p in pts], fill=(30, 170, 80, 255), width=2)
        dr.line([px((hx, hz)), px(pts[-1])], fill=(30, 170, 80, 255), width=3)

    for it in scene["furniture"]:
        cx_f, cz_f = it["pos"]
        L, Wd = it["size"][0] / 2, it["size"][1] / 2
        ar = math.radians(it["angle"])
        ux, uz = math.cos(ar), math.sin(ar)
        vx, vz = -uz, ux
        corners = [
            (cx_f - ux * L - vx * Wd, cz_f - uz * L - vz * Wd),
            (cx_f + ux * L - vx * Wd, cz_f + uz * L - vz * Wd),
            (cx_f + ux * L + vx * Wd, cz_f + uz * L + vz * Wd),
            (cx_f - ux * L + vx * Wd, cz_f - uz * L + vz * Wd),
        ]
        dr.polygon([px(p) for p in corners], outline=(230, 130, 30, 255), width=2)

    img.save(out_path)
