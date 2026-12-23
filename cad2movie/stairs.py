"""楼梯井检测（planTo3D 启发式：房间标注定位 + 所在房间轮廓定井道）。

在 scene.json 构建完成后对每个 story 运行：
- 用「楼梯/STAIR」类文字标注（排除电梯/扶梯/货梯/客梯）定位楼梯间；
- 取包含该标注点的最小面积房间地坪环（2–60 m²）作为井道平面；
- 输出 st['stairShafts'] = [{cx, cz, w, d}]，供 viewer 按踏步剖面拉伸成梯段。
"""
from __future__ import annotations

import math
import re
from typing import Any

STAIR_RE = re.compile(r"楼梯|梯间|stair", re.IGNORECASE)
EXCLUDE_RE = re.compile(r"电梯|扶梯|货梯|客梯|升降|lift|escalator", re.IGNORECASE)


def _signed_area(loop: list[list[float]]) -> float:
    s = 0.0
    for i in range(len(loop)):
        x1, z1 = loop[i]
        x2, z2 = loop[(i + 1) % len(loop)]
        s += x1 * z2 - x2 * z1
    return s * 0.5


def _point_in_loop(px: float, pz: float, loop: list[list[float]]) -> bool:
    inside = False
    j = len(loop) - 1
    for i in range(len(loop)):
        xi, zi = loop[i]
        xj, zj = loop[j]
        if (zi > pz) != (zj > pz) and px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def _detect_story_shafts(st: dict[str, Any]) -> list[dict[str, float]]:
    labels = st.get("labels") or []
    floors = st.get("floor") or []
    walls = st.get("walls") or []
    if not labels:
        return []
    shafts: list[dict[str, float]] = []
    for lab in labels:
        text = str(lab.get("text", ""))
        if not STAIR_RE.search(text) or EXCLUDE_RE.search(text):
            continue
        px, pz = lab["pos"]
        # CAD 里楼梯文字常带引出标注、落在井道墙外：优先取包含点的房间环，
        # 否则取标注附近（≤4m）面积像楼梯间（3–40 m²）的最近地坪环；无地坪环时用墙环兜底。
        candidates: list[tuple[float, float, list]] = []  # (distance, area, loop)
        for kind_loops in (floors, walls):
            for loop in kind_loops:
                if len(loop) < 3:
                    continue
                area = abs(_signed_area(loop))
                if area < 3.0 or area > 40.0:
                    continue
                cx = sum(p[0] for p in loop) / len(loop)
                cz = sum(p[1] for p in loop) / len(loop)
                dist = math.hypot(cx - px, cz - pz)
                if _point_in_loop(px, pz, loop):
                    dist = 0.0
                if dist <= 4.0:
                    candidates.append((dist, area, loop))
            if candidates and kind_loops is floors:
                break  # 有地坪环候选就不退而求墙环
        if not candidates:
            continue
        # 距离优先，同距取面积更大者（楼梯间通常比相邻卫生间大）
        candidates.sort(key=lambda c: (c[0], -c[1]))
        loop = candidates[0][2]
        xs = [p[0] for p in loop]
        zs = [p[1] for p in loop]
        x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
        w, d = x1 - x0, z1 - z0
        if w < 1.4 or d < 1.4:
            continue
        cx, cz = (x0 + x1) / 2, (z0 + z1) / 2
        # 同一井道多个标注（楼梯1/楼梯2 指向同一间）去重
        if any(abs(s["cx"] - cx) < 0.6 and abs(s["cz"] - cz) < 0.6 for s in shafts):
            continue
        shafts.append({"cx": round(cx, 3), "cz": round(cz, 3), "w": round(w, 3), "d": round(d, 3)})
    return shafts


def add_stairs(scene: dict[str, Any]) -> dict[str, Any]:
    stories = scene.get("stories") or []
    for st in stories:
        if st.get("underground") or st.get("roofOnly"):
            continue
        shafts = _detect_story_shafts(st)
        if shafts:
            st["stairShafts"] = shafts
    return scene
