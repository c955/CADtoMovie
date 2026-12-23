"""CAD (.dxf / .dwg) -> 归一化二维图元（单位：米，CAD Y 向上坐标系）。

设计要点：
  * DWG 优先通过 LibreDWG (`dwgread -O minJSON`) 读取原生对象结构，避免 `dwg2dxf`
    在复杂图纸（重复句柄、缺失块名/属主、断裂 POLYLINE）上的序列化缺陷；
    无 `dwgread` 时回退 `dwg2dxf --as r2000` + `ezdxf.recover` 容错清洗；
  * 显式递归展开 INSERT 图块（matrix44 级联父块变换，含镜像/非均匀缩放/动态块）；
  * 0 层实体按有效颜色拆成 `0@ACI<n>` 图层，便于真实室内图按颜色映射构件；
  * 同时支持 LINE / LWPOLYLINE / POLYLINE / ARC / CIRCLE / SPLINE / ELLIPSE / HATCH / SOLID / TEXT。
"""
from __future__ import annotations

import json
import logging
import math
import re
import shutil
import subprocess
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any

import ezdxf
from ezdxf.lldxf.types import DXFTag
from ezdxf.math import Matrix44, Vec3


def _clean_mtext(s: str) -> str:
    s = re.sub(r"\\P", " ", s or "")
    s = re.sub(r"\\[A-Za-z][^;]*;", "", s)
    return s.replace("{", "").replace("}", "").strip()


def _sanitize_recovered_sections(section_dict: dict) -> dict[str, int]:
    """清洗 LibreDWG 导出的 DXF 中常见的结构性损坏（在 ezdxf 绑定实体前执行）。"""
    from ezdxf.entities.dimstyle import DimStyle

    stats: Counter[str] = Counter()
    table_types = {"BLOCK_RECORD", "LAYER", "LTYPE", "STYLE", "APPID", "DIMSTYLE", "VPORT", "VIEW", "UCS"}

    # 1. 句柄去重：首次出现保留，后续重复项分配全新句柄（TABLES/BLOCK_RECORD 优先于实体）
    max_h = 0
    for ents in section_dict.values():
        for e in ents:
            for t in e:
                if t.code == 5 and t.value:
                    try:
                        max_h = max(max_h, int(str(t.value), 16))
                    except ValueError:
                        pass
    next_h = max_h + 1
    seen: set[str] = set()
    for ents in section_dict.values():
        for ei, e in enumerate(ents):
            e2 = []
            for t in e:
                if t.code == 5:
                    hv = str(t.value or "").strip().upper()
                    if hv in seen:
                        while f"{next_h:X}" in seen:
                            next_h += 1
                        t = DXFTag(5, f"{next_h:X}")
                        next_h += 1
                        stats["reassigned_handles"] += 1
                    if t.value:
                        seen.add(str(t.value).strip().upper())
                e2.append(t)
            ents[ei] = e2

    # 2. 删除空句柄/无名表项，修复 POLYLINE 与带属性 INSERT 链
    for sec, ents in list(section_dict.items()):
        out = []
        i = 0
        while i < len(ents):
            e = ents[i]
            etype = e[0].value if e and e[0].code == 0 else None
            handles = [str(t.value) for t in e if t.code == 5]
            if handles and handles[0] in ("0", "None", ""):
                stats[f"drop_null_{etype}"] += 1
                i += 1
                continue
            if sec == "TABLES" and etype in table_types:
                names = [t.value for t in e if t.code == 2]
                if not names or not str(names[0] or "").strip():
                    stats[f"drop_unnamed_{etype}"] += 1
                    i += 1
                    continue
            if sec in ("BLOCKS", "ENTITIES") and etype in ("POLYLINE", "INSERT"):
                child_type = "VERTEX" if etype == "POLYLINE" else "ATTRIB"
                needs_chain = True
                if etype == "INSERT":
                    att = [t for t in e if t.code == 66]
                    if not att or int(att[0].value or 0) == 0:
                        needs_chain = False
                if needs_chain:
                    chain = [e]
                    j = i + 1
                    nchild = 0
                    ok = False
                    while j < len(ents):
                        sub = ents[j]
                        st = sub[0].value if sub and sub[0].code == 0 else None
                        if st == child_type:
                            chain.append(sub)
                            nchild += 1
                            j += 1
                        elif st == "SEQEND":
                            chain.append(sub)
                            j += 1
                            ok = True
                            break
                        else:
                            break
                    if ok:
                        out.extend(chain)
                    elif etype == "INSERT" and nchild == 0:
                        out.append([DXFTag(t.code, 0 if t.code == 66 else t.value) for t in e])
                        stats["fix_insert_no_attrib"] += 1
                    else:
                        stats[f"drop_broken_{etype}"] += 1
                    i = j
                    continue
            if sec in ("BLOCKS", "ENTITIES") and etype in ("VERTEX", "SEQEND", "ATTRIB"):
                stats[f"drop_orphan_{etype}"] += 1
                i += 1
                continue
            out.append(e)
            i += 1
        section_dict[sec] = out

    # 3. 修复 BLOCK 属主指针（按块名指回 BLOCK_RECORD）
    block_rec_by_name = {}
    for e in section_dict.get("TABLES", []):
        if e and e[0].code == 0 and e[0].value == "BLOCK_RECORD":
            nm = [str(t.value).upper() for t in e if t.code == 2]
            hs = [str(t.value) for t in e if t.code == 5]
            if nm and hs:
                block_rec_by_name[nm[0]] = hs[0]
    cur_owner = None
    new_blocks = []
    for e in section_dict.get("BLOCKS", []):
        et = e[0].value if e and e[0].code == 0 else None
        if et == "BLOCK":
            nm = [str(t.value).upper() for t in e if t.code == 2]
            cur_owner = block_rec_by_name.get(nm[0]) if nm else None
        if cur_owner:
            e2 = []
            for t in e:
                if t.code == 330 and str(t.value) != cur_owner:
                    t = DXFTag(330, cur_owner)
                    stats["fix_block_owner"] += 1
                e2.append(t)
            e = e2
        new_blocks.append(e)
    if "BLOCKS" in section_dict:
        section_dict["BLOCKS"] = new_blocks

    # 标注箭头句柄损坏不应阻断几何提取
    if not getattr(DimStyle, "_c2m_safe_post", False):
        orig_post = DimStyle.post_load_hook

        def safe_dim_post(self, doc):
            try:
                orig_post(self, doc)
            except Exception:
                for a in ("dimblk_handle", "dimblk1_handle", "dimblk2_handle", "dimldrblk_handle", "dimtxsty_handle"):
                    if self.dxf.hasattr(a):
                        self.dxf.discard(a)

        DimStyle.post_load_hook = safe_dim_post
        DimStyle._c2m_safe_post = True
    return dict(stats)


def _recover_dxf(path: Path):
    from ezdxf.recover import Recover, _load_and_audit_document

    with open(path, "rb") as fp:
        rt = Recover.run(fp, errors="ignore")
    _sanitize_recovered_sections(rt.section_dict)
    logging.disable(logging.CRITICAL)
    try:
        return _load_and_audit_document(rt)
    finally:
        logging.disable(logging.NOTSET)


def _load_dxf(path: Path):
    """读取 DXF：先严格模式；失败则recover容错清洗；再失败则剔除损坏实体类型后重试。"""
    dropped: list[str] = []
    src = path
    for _ in range(6):
        try:
            doc = ezdxf.readfile(src)
            return doc, dropped
        except Exception as strict_ex:
            try:
                doc, auditor = _recover_dxf(src)
                if auditor.errors or auditor.fixes:
                    dropped.append(f"recover({len(auditor.errors)}err/{len(auditor.fixes)}fix)")
                return doc, dropped
            except Exception:
                m = re.match(r"\W*([A-Z_0-9]+) \(#", str(strict_ex))
                if not m or m.group(1) in dropped:
                    raise strict_ex
                bad = m.group(1)
                dropped.append(bad)
                lines = src.read_text(encoding="utf-8", errors="replace").split("\n")
                out, i, n = [], 0, len(lines)
                while i + 1 < n:
                    if lines[i].strip() == "0" and lines[i + 1].strip() == bad:
                        i += 2
                        while i + 1 < n and lines[i].strip() != "0":
                            i += 2
                        continue
                    out.extend(lines[i : i + 2])
                    i += 2
                tmp = Path(tempfile.mkstemp(suffix=".dxf")[1])
                tmp.write_text("\n".join(out) + "\n", encoding="utf-8")
                src = tmp
    raise RuntimeError(f"无法读取 DXF: {path}")


def _to_dxf(input_path: Path) -> tuple[Path, tempfile.TemporaryDirectory | None]:
    if input_path.suffix.lower() == ".dxf":
        return input_path, None
    if input_path.suffix.lower() == ".dwg":
        exe = shutil.which("dwg2dxf")
        if not exe:
            raise RuntimeError("导入 .dwg 需要 LibreDWG (brew install libredwg)，或请先另存为 .dxf")
        tmpdir = tempfile.TemporaryDirectory(prefix="c2m_dwg_")
        out = Path(tmpdir.name) / (input_path.stem + ".dxf")
        subprocess.run([exe, "--as=r2000", "-y", "-o", str(out), str(input_path)], check=True, capture_output=True)
        return out, tmpdir
    raise ValueError(f"不支持的 CAD 格式: {input_path.suffix}（仅支持 .dxf / .dwg）")


def _to_json(input_path: Path) -> tuple[Path | None, tempfile.TemporaryDirectory | None]:
    """优先用 dwgread 导出原生 minJSON（无 DXF 句柄/块表序列化损耗）。"""
    if input_path.suffix.lower() != ".dwg":
        return None, None
    exe = shutil.which("dwgread")
    if not exe:
        return None, None
    tmpdir = tempfile.TemporaryDirectory(prefix="c2m_dwgjson_")
    out = Path(tmpdir.name) / (input_path.stem + ".json")
    try:
        subprocess.run([exe, "-O", "minJSON", "-o", str(out), str(input_path)], check=True, capture_output=True)
        if out.exists() and out.stat().st_size > 0:
            return out, tmpdir
    except Exception:
        tmpdir.cleanup()
    return None, None


def _flatten_virtual(entity, m: Matrix44) -> list[tuple[Vec3, Vec3]]:
    segs: list[tuple[Vec3, Vec3]] = []
    try:
        if entity.dxftype() in ("SPLINE", "ELLIPSE"):
            pts = [m.transform(v) for v in entity.flattening(0.01)]
            for a, b in zip(pts, pts[1:]):
                segs.append((a, b))
        elif entity.dxftype() == "HATCH":
            for path in entity.paths:
                pts = []
                if hasattr(path, "vertices"):
                    pts = [m.transform(Vec3(v[0], v[1], 0)) for v in path.vertices]
                    if path.is_closed and pts:
                        pts.append(pts[0])
                elif hasattr(path, "edges"):
                    for e in path.edges:
                        if e.EDGE_TYPE == "LineEdge":
                            pts.extend([m.transform(Vec3(*e.start)), m.transform(Vec3(*e.end))])
                        elif hasattr(e, "flattening"):
                            pts.extend([m.transform(v) for v in e.flattening(0.01)])
                for a, b in zip(pts, pts[1:]):
                    segs.append((a, b))
    except Exception:
        pass
    return segs


def _bulge_arc_points(p0: tuple[float, float], p1: tuple[float, float], bulge: float) -> list[tuple[float, float]]:
    """将 DXF bulge（tan(θ/4)）离散为圆弧折线点（不含起点 p0）。"""
    if abs(bulge) < 1e-9:
        return [p1]
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    chord = math.hypot(dx, dy)
    if chord < 1e-9:
        return [p1]
    theta = 4.0 * math.atan(bulge)
    radius = chord / (2.0 * math.sin(theta / 2.0))
    # 弦中点到圆心的有向距离
    apothem = (chord / 2.0) / math.tan(theta / 2.0)
    mx, my = (p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5
    nx, ny = -dy / chord, dx / chord
    cx, cy = mx + nx * apothem, my + ny * apothem
    a0 = math.atan2(p0[1] - cy, p0[0] - cx)
    steps = max(3, min(24, int(abs(theta) / math.radians(12)) + 1))
    return [
        (cx + radius * math.cos(a0 + theta * k / steps), cy + radius * math.sin(a0 + theta * k / steps))
        for k in range(1, steps + 1)
    ]


def _walk_dwg_json(json_path: Path) -> tuple[dict[str, dict[str, Any]], Counter[str], list[str]]:
    """从 LibreDWG `dwgread -O minJSON` 结果中提取模型空间图元（含递归图块展开）。"""
    raw = json.loads(json_path.read_text(encoding="utf-8", errors="replace"))
    objs = raw.get("OBJECTS", [])
    by_h: dict[int, list[dict]] = {}
    for o in objs:
        hs = o.get("handle")
        if hs and len(hs) >= 3:
            by_h.setdefault(hs[2], []).append(o)

    def pick(cands: list[dict] | None, kind: str | None = None, entity: bool = False) -> dict | None:
        if not cands:
            return None
        if kind is not None:
            typed = [o for o in cands if o.get("object") == kind]
            if typed:
                return typed[-1]
        if entity:
            ents = [o for o in cands if o.get("entity") and o.get("entity") not in ("BLOCK", "ENDBLK", "SEQEND")]
            if ents:
                # 真实图纸可能存在重复句柄，块内实体通常位于对象表后段
                return ents[-1]
        return cands[-1]

    layer_names: dict[int, str] = {}
    for o in objs:
        if o.get("object") == "LAYER" and o.get("handle"):
            layer_names[o["handle"][2]] = o.get("name") or ""

    # LibreDWG 0.15 输出 "*Model_Space"（混合大小写），旧版为 "*MODEL_SPACE"——统一按大写匹配
    ms = next(
        (o for o in objs if o.get("object") == "BLOCK_HEADER" and str(o.get("name") or "").upper() == "*MODEL_SPACE"),
        None,
    )
    if ms is None:
        raise RuntimeError("DWG JSON 中未找到 *MODEL_SPACE")

    layers: dict[str, dict[str, Any]] = {}
    layer_counts: Counter[str] = Counter()
    warnings: list[str] = []

    def bucket(layer: str) -> dict[str, Any]:
        if layer not in layers:
            layers[layer] = {"s": [], "arcs": [], "circles": [], "loops": [], "texts": []}
        return layers[layer]

    def ref_id(ref) -> int | None:
        if isinstance(ref, list) and len(ref) >= 3:
            # [code, size, rel_offset, abs_handle]；size=0 表示空引用
            if len(ref) >= 2 and ref[1] == 0:
                return None
            return ref[2]
        return None

    def eff_layer(e: dict, parent_layer: str | None) -> str:
        lid = ref_id(e.get("layer"))
        lyr = layer_names.get(lid, parent_layer or "0")
        if lyr in ("0", "ByBlock"):
            if lyr == "0":
                col = e.get("color")
                aci = int(col.get("index", 256)) if isinstance(col, dict) else 256
                if aci not in (0, 256):
                    return f"0@ACI{aci}"
            # 块内 0 层 / ByBlock 实体继承 INSERT 所在图层（CAD 标准规则）
            if parent_layer:
                return parent_layer
            return "0" if lyr == "0" else (parent_layer or "0")
        return lyr

    def insert_matrix(e: dict, blk: dict) -> Matrix44:
        pt = e.get("ins_pt") or [0.0, 0.0, 0.0]
        sc = e.get("scale") or [1.0, 1.0, 1.0]
        rot = float(e.get("rotation") or 0.0)
        ext = e.get("extrusion") or [0.0, 0.0, 1.0]
        bp = blk.get("base_pt") or [0.0, 0.0, 0.0]
        m = (
            Matrix44.translate(float(pt[0]), float(pt[1]), float(pt[2] if len(pt) > 2 else 0.0))
            @ Matrix44.z_rotate(rot)
            @ Matrix44.scale(float(sc[0]), float(sc[1]), float(sc[2] if len(sc) > 2 else 1.0))
        )
        if len(ext) >= 3 and float(ext[2]) < 0:
            m = m @ Matrix44.x_rotate(math.pi)
        return m @ Matrix44.translate(-float(bp[0]), -float(bp[1]), -float(bp[2] if len(bp) > 2 else 0.0))

    def emit_poly(pts_raw: list[tuple[float, float]], bulges: list[float], closed: bool, m: Matrix44, b: dict):
        if len(pts_raw) < 2:
            return
        flat: list[tuple[float, float]] = [pts_raw[0]]
        n = len(pts_raw)
        seg_count = n if closed else n - 1
        for i in range(seg_count):
            p0 = pts_raw[i]
            p1 = pts_raw[(i + 1) % n]
            bul = bulges[i] if i < len(bulges) else 0.0
            flat.extend(_bulge_arc_points(p0, p1, bul))
        pts = [m.transform(Vec3(x, y, 0.0)) for x, y in flat]
        for p, q in zip(pts, pts[1:]):
            b["s"].append([p.x, p.y, q.x, q.y])
        if closed and len(pts) > 2:
            b["loops"].append({"pts": [[p.x, p.y] for p in pts[:-1]], "kind": None})

    def resolve_child(h, owner_bid: int, is_ms: bool = False) -> dict | None:
        hid = ref_id(h) if isinstance(h, list) else h
        cands = [
            o for o in by_h.get(hid, [])
            if o.get("entity") and o.get("entity") not in ("BLOCK", "ENDBLK", "SEQEND")
        ]
        if not cands:
            return None
        # 优先按属主 BLOCK_HEADER 精确匹配（解决真实图纸中的重复句柄）
        owned = [
            o for o in cands
            if isinstance(o.get("ownerhandle"), list) and len(o["ownerhandle"]) >= 4 and o["ownerhandle"][3] == owner_bid
        ]
        if owned:
            return owned[-1]
        if is_ms:
            ms_cands = [o for o in cands if o.get("entmode") == 1 or not o.get("ownerhandle")]
            if ms_cands:
                return ms_cands[-1]
        free = [o for o in cands if not o.get("ownerhandle") and o.get("entmode") != 2]
        return (free or cands)[-1]

    def walk_entities(handles: list, matrix: Matrix44, depth: int, parent_layer: str | None,
                      visiting: frozenset[int], owner_bid: int, is_ms: bool = False):
        if depth > 10:
            return
        for h in handles:
            e = resolve_child(h, owner_bid, is_ms)
            if not e:
                continue
            et = e.get("entity")
            if not et or et in ("BLOCK", "ENDBLK", "SEQEND", "VIEWPORT"):
                continue
            lyr = eff_layer(e, parent_layer)
            b = bucket(lyr)
            layer_counts[lyr] += 1

            if et == "INSERT":
                bid = ref_id(e.get("block_header"))
                blk = pick(by_h.get(bid), kind="BLOCK_HEADER") if bid is not None else None
                if not blk or bid in visiting:
                    continue
                sub_handles = blk.get("entities") or []
                if not sub_handles:
                    continue
                walk_entities(sub_handles, matrix @ insert_matrix(e, blk), depth + 1, lyr, visiting | {bid}, bid)
            elif et == "LINE":
                p0 = matrix.transform(Vec3(*(e.get("start") or [0, 0, 0])))
                p1 = matrix.transform(Vec3(*(e.get("end") or [0, 0, 0])))
                b["s"].append([p0.x, p0.y, p1.x, p1.y])
            elif et == "LWPOLYLINE":
                pts_raw = [(float(p[0]), float(p[1])) for p in (e.get("points") or []) if len(p) >= 2]
                bulges = [float(x or 0.0) for x in (e.get("bulges") or [])]
                closed = bool(int(e.get("flag", 0)) & 1)
                emit_poly(pts_raw, bulges, closed, matrix, b)
            elif et in ("POLYLINE_2D", "POLYLINE_3D", "POLYLINE"):
                verts = []
                for vh in e.get("vertex") or []:
                    v = pick(by_h.get(ref_id(vh)), entity=True)
                    if v and v.get("point"):
                        pt = v["point"]
                        verts.append(((float(pt[0]), float(pt[1])), float(v.get("bulge") or 0.0)))
                if verts:
                    emit_poly([v[0] for v in verts], [v[1] for v in verts], bool(int(e.get("flag", 0)) & 1), matrix, b)
            elif et == "ARC":
                c0 = e.get("center") or [0, 0, 0]
                c = matrix.transform(Vec3(float(c0[0]), float(c0[1]), float(c0[2] if len(c0) > 2 else 0.0)))
                sx = Vec3(*matrix.get_col(0)[:3]).magnitude
                sy = Vec3(*matrix.get_col(1)[:3]).magnitude
                r = float(e.get("radius") or 0.0) * (sx + sy) * 0.5
                a0 = float(e.get("start_angle") or 0.0)
                a1 = float(e.get("end_angle") or 0.0)
                if matrix.determinant() < 0:
                    a0, a1 = -a1, -a0
                # 按父变换旋转角偏移
                col0 = matrix.get_col(0)
                rot_off = math.atan2(col0[1], col0[0])
                a0 += rot_off
                a1 += rot_off
                d0, d1 = math.degrees(a0), math.degrees(a1)
                b["arcs"].append({"c": [c.x, c.y], "r": r, "a0": d0, "a1": d1})
                if a1 <= a0:
                    a1 += 2 * math.pi
                steps = max(4, int(math.degrees(a1 - a0) / 10))
                pts = [
                    Vec3(c.x + r * math.cos(a0 + (a1 - a0) * k / steps), c.y + r * math.sin(a0 + (a1 - a0) * k / steps), 0)
                    for k in range(steps + 1)
                ]
                for p, q in zip(pts, pts[1:]):
                    b["s"].append([p.x, p.y, q.x, q.y])
            elif et == "CIRCLE":
                c0 = e.get("center") or [0, 0, 0]
                c = matrix.transform(Vec3(float(c0[0]), float(c0[1]), float(c0[2] if len(c0) > 2 else 0.0)))
                r = float(e.get("radius") or 0.0) * Vec3(*matrix.get_col(0)[:3]).magnitude
                b["circles"].append({"c": [c.x, c.y], "r": r})
                pts = [Vec3(c.x + r * math.cos(2 * math.pi * k / 24), c.y + r * math.sin(2 * math.pi * k / 24), 0) for k in range(25)]
                for p, q in zip(pts, pts[1:]):
                    b["s"].append([p.x, p.y, q.x, q.y])
            elif et == "ELLIPSE":
                c0 = e.get("center") or [0, 0, 0]
                sm = e.get("sm_axis") or [1, 0, 0]
                ratio = float(e.get("axis_ratio") or 1.0)
                a0 = float(e.get("start_angle") or 0.0)
                a1 = float(e.get("end_angle") or 0.0)
                if a1 <= a0:
                    a1 += 2 * math.pi
                major = math.hypot(float(sm[0]), float(sm[1]))
                ang = math.atan2(float(sm[1]), float(sm[0]))
                ca, sa = math.cos(ang), math.sin(ang)
                steps = max(8, int(math.degrees(a1 - a0) / 12))
                pts = []
                for k in range(steps + 1):
                    t = a0 + (a1 - a0) * k / steps
                    lx, ly = major * math.cos(t), major * ratio * math.sin(t)
                    wx = float(c0[0]) + lx * ca - ly * sa
                    wy = float(c0[1]) + lx * sa + ly * ca
                    pts.append(matrix.transform(Vec3(wx, wy, 0)))
                for p, q in zip(pts, pts[1:]):
                    b["s"].append([p.x, p.y, q.x, q.y])
            elif et == "SPLINE":
                raw_pts = e.get("fit_pts") or e.get("ctrl_pts") or []
                xy = [(float(p["x"]), float(p["y"])) if isinstance(p, dict) else (float(p[0]), float(p[1])) for p in raw_pts]
                knots = [float(k) for k in (e.get("knots") or [])]
                deg = int(e.get("degree") or 3)
                weights = [float(w) for w in (e.get("weights") or [])]
                if e.get("fit_pts") or len(xy) < 2:
                    sample = xy
                elif len(knots) >= len(xy) + deg + 1:
                    # de Boor 算法精确求值有理/非有理 B 样条
                    t0, t1 = knots[deg], knots[len(xy)]
                    n_s = max(8, min(48, len(xy) * 3))
                    sample = []
                    for si in range(n_s + 1):
                        t = t0 + (t1 - t0) * si / n_s
                        if si == n_s:
                            t = math.nextafter(t1, t0)
                        span = deg
                        while span < len(xy) - 1 and t >= knots[span + 1]:
                            span += 1
                        d = []
                        for j in range(deg + 1):
                            idx = span - deg + j
                            w = weights[idx] if idx < len(weights) else 1.0
                            d.append([xy[idx][0] * w, xy[idx][1] * w, w])
                        for r in range(1, deg + 1):
                            for j in range(deg, r - 1, -1):
                                idx = span - deg + j
                                den = knots[idx + deg - r + 1] - knots[idx]
                                alpha = (t - knots[idx]) / den if abs(den) > 1e-12 else 0.0
                                d[j] = [(1 - alpha) * d[j - 1][c] + alpha * d[j][c] for c in range(3)]
                        w_end = d[deg][2] or 1.0
                        sample.append((d[deg][0] / w_end, d[deg][1] / w_end))
                else:
                    sample = xy
                pts = [matrix.transform(Vec3(x, y, 0)) for x, y in sample]
                for p, q in zip(pts, pts[1:]):
                    b["s"].append([p.x, p.y, q.x, q.y])
            elif et == "HATCH":
                for path in e.get("paths") or []:
                    pp = path.get("polyline_paths")
                    if pp:
                        pts_raw = [(float(p["point"][0]), float(p["point"][1])) for p in pp if p.get("point")]
                        emit_poly(pts_raw, [], bool(path.get("closed", 1)), matrix, b)
                    elif path.get("edges"):
                        pts: list[Vec3] = []
                        for ed in path["edges"]:
                            if "start" in ed and "end" in ed:
                                pts.append(matrix.transform(Vec3(float(ed["start"][0]), float(ed["start"][1]), 0)))
                                pts.append(matrix.transform(Vec3(float(ed["end"][0]), float(ed["end"][1]), 0)))
                        for p, q in zip(pts, pts[1:]):
                            b["s"].append([p.x, p.y, q.x, q.y])
            elif et in ("SOLID", "3DFACE", "TRACE"):
                corners = [e.get(k) for k in ("corner1", "corner2", "corner3", "corner4") if e.get(k)]
                if len(corners) >= 3:
                    pts = [matrix.transform(Vec3(float(p[0]), float(p[1]), 0)) for p in corners]
                    # SOLID/TRACE 的 3、4 角点顺序为 Z 字形，3DFACE 为顺序四边形
                    order = [0, 1, 3, 2, 0] if et in ("SOLID", "TRACE") and len(pts) == 4 else list(range(len(pts))) + [0]
                    for i0, i1 in zip(order, order[1:]):
                        b["s"].append([pts[i0].x, pts[i0].y, pts[i1].x, pts[i1].y])
            elif et in ("TEXT", "MTEXT", "ATTRIB"):
                txt = _clean_mtext(e.get("text_value") or e.get("text") or e.get("default_value") or "")
                if not txt:
                    continue
                pos0 = e.get("ins_pt") or e.get("alignment_pt") or [0, 0, 0]
                pos = matrix.transform(Vec3(float(pos0[0]), float(pos0[1]), 0))
                h = float(e.get("height") or e.get("text_height") or 300.0)
                b["texts"].append({"text": txt, "pos": [pos.x, pos.y], "h": h})

    ms_bid = ms["handle"][2]
    walk_entities(ms.get("entities") or [], Matrix44(), 0, None, frozenset(), ms_bid, is_ms=True)
    return layers, layer_counts, warnings


def _walk_dxf(doc, layers: dict, layer_counts: Counter, warnings: list[str]):
    msp = doc.modelspace()

    def bucket(layer: str) -> dict[str, Any]:
        if layer not in layers:
            layers[layer] = {"s": [], "arcs": [], "circles": [], "loops": [], "texts": []}
        return layers[layer]

    def eff_layer(e, parent_layer: str | None = None) -> str:
        lyr = e.dxf.layer
        if lyr == "0" or (lyr == "ByBlock" and parent_layer):
            if lyr == "0":
                aci = int(e.dxf.get("color", 256))
                if aci not in (0, 256):
                    return f"0@ACI{aci}"
            if parent_layer:
                return parent_layer
        return parent_layer if lyr == "ByBlock" and parent_layer else lyr

    def walk(layout, matrix: Matrix44 | None = None, depth: int = 0, parent_layer: str | None = None):
        if matrix is None:
            matrix = Matrix44()
        for e in layout:
            et = e.dxftype()
            lyr = eff_layer(e, parent_layer)
            b = bucket(lyr)
            layer_counts[lyr] += 1

            if et == "INSERT":
                if depth > 8:
                    warnings.append(f"图块嵌套超过 8 层，已停止展开: {e.dxf.name}")
                    continue
                m = matrix @ e.matrix44()
                blk = doc.blocks.get(e.dxf.name)
                if blk is not None:
                    walk(blk, m, depth + 1, lyr)
                continue

            if et == "LINE":
                p0 = matrix.transform(e.dxf.start)
                p1 = matrix.transform(e.dxf.end)
                b["s"].append([p0.x, p0.y, p1.x, p1.y])
            elif et in ("LWPOLYLINE", "POLYLINE"):
                try:
                    if et == "LWPOLYLINE":
                        raw = [(v[0], v[1], v[4] if len(v) > 4 else 0.0) for v in e.get_points()]
                        closed = e.closed
                    else:
                        raw = [(v.dxf.location.x, v.dxf.location.y, v.dxf.get("bulge", 0.0)) for v in e.vertices]
                        closed = bool(e.is_closed)
                    emit_poly_dxf(raw, closed, matrix, b, e)
                except Exception:
                    pass
            elif et == "ARC":
                c = matrix.transform(e.dxf.center)
                sx = Vec3(*matrix.get_col(0)[:3]).magnitude
                sy = Vec3(*matrix.get_col(1)[:3]).magnitude
                r = float(e.dxf.radius) * (sx + sy) * 0.5
                a0, a1 = float(e.dxf.start_angle), float(e.dxf.end_angle)
                b["arcs"].append({"c": [c.x, c.y], "r": r, "a0": a0, "a1": a1})
                if a1 < a0:
                    a1 += 360.0
                steps = max(4, int((a1 - a0) / 10))
                pts = [
                    Vec3(c.x + r * math.cos(math.radians(a0 + (a1 - a0) * k / steps)),
                         c.y + r * math.sin(math.radians(a0 + (a1 - a0) * k / steps)), 0)
                    for k in range(steps + 1)
                ]
                for p, q in zip(pts, pts[1:]):
                    b["s"].append([p.x, p.y, q.x, q.y])
            elif et == "CIRCLE":
                c = matrix.transform(e.dxf.center)
                sx = Vec3(*matrix.get_col(0)[:3]).magnitude
                r = float(e.dxf.radius) * sx
                b["circles"].append({"c": [c.x, c.y], "r": r})
                pts = [
                    Vec3(c.x + r * math.cos(2 * math.pi * k / 24), c.y + r * math.sin(2 * math.pi * k / 24), 0)
                    for k in range(25)
                ]
                for p, q in zip(pts, pts[1:]):
                    b["s"].append([p.x, p.y, q.x, q.y])
            elif et in ("SPLINE", "ELLIPSE", "HATCH"):
                for p, q in _flatten_virtual(e, matrix):
                    b["s"].append([p.x, p.y, q.x, q.y])
            elif et in ("TEXT", "MTEXT"):
                txt = e.dxf.text if et == "TEXT" else _clean_mtext(e.text)
                pos = matrix.transform(e.dxf.insert)
                if et == "TEXT":
                    h = float(e.dxf.get("height", 300))
                else:  # MTEXT 用 char_height
                    h = float(e.dxf.get("char_height", 300))
                b["texts"].append({"text": txt, "pos": [pos.x, pos.y], "h": h})

    def emit_poly_dxf(raw, closed, matrix, b, e):
        pts2d: list[tuple[float, float]] = [(p[0], p[1]) for p in raw]
        if len(pts2d) < 2:
            return
        flat = [pts2d[0]]
        n = len(pts2d)
        for i in range(n if closed else n - 1):
            bul = raw[i][2] if i < len(raw) else 0.0
            flat.extend(_bulge_arc_points(pts2d[i], pts2d[(i + 1) % n], bul))
        pts = [matrix.transform(Vec3(x, y, 0)) for x, y in flat]
        for p, q in zip(pts, pts[1:]):
            b["s"].append([p.x, p.y, q.x, q.y])
        if closed and len(pts) > 2:
            kind = None
            if e.has_xdata("CAD2MOVIE"):
                for tag in e.get_xdata("CAD2MOVIE"):
                    if tag.code == 1000:
                        kind = tag.value
            b["loops"].append({"pts": [[p.x, p.y] for p in pts[:-1]], "kind": kind})

    walk(msp)


def _finalize_layers(
    layers: dict[str, dict[str, Any]],
    unit_scale: float | None,
    source_name: str,
    warnings: list[str],
) -> dict[str, Any]:
    # 剔除个别损坏代理实体产生的极端离群点（>10,000 km 或单段 >1,000 km）
    dropped_outliers = 0
    for name, L in list(layers.items()):
        clean = []
        for s in L["s"]:
            if max(abs(s[0]), abs(s[1]), abs(s[2]), abs(s[3])) > 1e7 or math.hypot(s[2] - s[0], s[3] - s[1]) > 1e6:
                dropped_outliers += 1
            else:
                clean.append(s)
        L["s"] = clean
    if dropped_outliers:
        warnings.append(f"已剔除 {dropped_outliers} 条损坏的极端离群线段")

    all_x = [s[0] for L in layers.values() for s in L["s"]] + [s[2] for L in layers.values() for s in L["s"]]
    all_y = [s[1] for L in layers.values() for s in L["s"]] + [s[3] for L in layers.values() for s in L["s"]]
    if not all_x:
        raise RuntimeError("图纸中没有可提取的二维图元")
    span = max(max(all_x) - min(all_x), max(all_y) - min(all_y))
    if unit_scale is None:
        unit_scale = 0.001 if span > 300 else 1.0
        warnings.append(f"图纸未声明 $INSUNITS，按跨度 {span:.1f} 推断单位: {'mm' if unit_scale == 0.001 else 'm'}")

    for L in layers.values():
        L["s"] = [[round(v * unit_scale, 5) for v in s] for s in L["s"] if math.hypot(s[2] - s[0], s[3] - s[1]) > 1e-4]
        for a in L["arcs"]:
            a["c"] = [round(a["c"][0] * unit_scale, 5), round(a["c"][1] * unit_scale, 5)]
            a["r"] = round(a["r"] * unit_scale, 5)
        for c in L["circles"]:
            c["c"] = [round(c["c"][0] * unit_scale, 5), round(c["c"][1] * unit_scale, 5)]
            c["r"] = round(c["r"] * unit_scale, 5)
        L["loops"] = [
            {"pts": [[round(p[0] * unit_scale, 5), round(p[1] * unit_scale, 5)] for p in loop["pts"]], "kind": loop.get("kind")}
            for loop in L["loops"]
        ]
        for t in L["texts"]:
            t["pos"] = [round(t["pos"][0] * unit_scale, 5), round(t["pos"][1] * unit_scale, 5)]
            t["h"] = round(t["h"] * unit_scale, 4)

    stats = {
        name: {"segments": len(L["s"]), "arcs": len(L["arcs"]), "loops": len(L["loops"]), "texts": len(L["texts"])}
        for name, L in sorted(layers.items())
    }
    return {
        "source": source_name,
        "units": "mm" if unit_scale == 0.001 else ("cm" if unit_scale == 0.01 else "m"),
        "bounds": [min(all_x) * unit_scale, min(all_y) * unit_scale, max(all_x) * unit_scale, max(all_y) * unit_scale],
        "layers": layers,
        "stats": stats,
        "warnings": warnings,
    }


def extract_cad(input_path: str | Path) -> dict[str, Any]:
    input_path = Path(input_path)
    json_path, json_tmp = _to_json(input_path)
    if json_path is not None:
        try:
            raw_header = json.loads(json_path.read_text(encoding="utf-8", errors="replace")).get("HEADER", {})
            insunits = int(raw_header.get("INSUNITS", 0) or 0)
            unit_scale = {4: 0.001, 5: 0.01, 6: 1.0}.get(insunits)
            layers, _, warnings = _walk_dwg_json(json_path)
            warnings.insert(0, "通过 LibreDWG dwgread 原生 JSON 读取（保留完整图块/图层结构）")
            return _finalize_layers(layers, unit_scale, input_path.name, warnings)
        finally:
            if json_tmp is not None:
                json_tmp.cleanup()

    dxf_path, tmpdir = _to_dxf(input_path)
    try:
        doc, dropped = _load_dxf(dxf_path)
        insunits = int(doc.header.get("$INSUNITS", 0) or 0)
        unit_scale = {4: 0.001, 5: 0.01, 6: 1.0}.get(insunits)
        layers: dict[str, dict[str, Any]] = {}
        warnings: list[str] = []
        if dropped:
            warnings.append(f"读取时修复/剔除了损坏结构: {', '.join(dropped)}")
        _walk_dxf(doc, layers, Counter(), warnings)
        return _finalize_layers(layers, unit_scale, input_path.name, warnings)
    finally:
        if tmpdir is not None:
            tmpdir.cleanup()


if __name__ == "__main__":
    import sys
    data = extract_cad(sys.argv[1])
    print(json.dumps(data["stats"], ensure_ascii=False, indent=2))
    for w in data["warnings"]:
        print("WARNING:", w)
