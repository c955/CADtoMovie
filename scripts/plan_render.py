"""按 sheet 裁剪框把 DWG 渲染成"干净平面图"PNG，供 AI 质疑者（floorplan-to-3d UNet）消费。

用法：
  uv run python scripts/plan_render.py <input.dwg|.dxf> --sheets stories.json --roles roles.json \
      --out output/aiq/plan

每张 sheet 输出（同一像素坐标系，可逐像素对比）：
  <name>_input.png     白底分类色线图（墙 8px / 门 5px / 窗 4px / 家具 2px 灰）
  <name>_v_wall.png    矢量墙二值 mask（白=墙）
  <name>_v_door.png    矢量门二值 mask
  <name>_v_window.png  矢量窗二值 mask
  meta.json            像素→CAD 坐标映射（scale/cad_box/canvas）

设计要点：
- 复用 cad2movie.extract_cad 的块展开与变换（INSERT 递归 + Matrix44），
  与白模构建同一口径，不做第二套解析；
- 只画 roles 指定图层，AXIS/DIM/HATCH/文字一律不画——让 UNet 看到的
  接近 CubiCasa 风格的干净平面，缩小域差；
- 墙线不按真实墙厚（0.2m 在整层视口下不足 1px），统一粗笔画，
  保证 1024 输入下墙可辨。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cad2movie.extract import extract_cad  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

PX = 1024  # 每边基础分辨率（questioner 端再 letterbox 到 512）


def load_roles(path: str) -> dict[str, set[str]]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    roles = data.get("roles", data)
    return {k: set(roles.get(k, [])) for k in ("wall", "window", "door", "furniture")}


def clip_seg(s, box):
    x0, y0, x1, y1 = box
    return not (max(s[0], s[2]) < x0 or min(s[0], s[2]) > x1
                or max(s[1], s[3]) < y0 or min(s[1], s[3]) > y1)


def arc_pts(c, r, a0=0.0, a1=2 * math.pi, n=48):
    return [(c[0] + r * math.cos(a0 + (a1 - a0) * i / n),
             c[1] + r * math.sin(a0 + (a1 - a0) * i / n)) for i in range(n + 1)]


def render_sheet(cad, clip, roles, out_dir: Path, name: str, px: int):
    x0, y0, x1, y1 = clip
    w_m, h_m = x1 - x0, y1 - y0
    scale = px / max(w_m, h_m)
    W, H = max(1, int(w_m * scale)), max(1, int(h_m * scale))

    def to_px(p):
        return ((p[0] - x0) * scale, (y1 - p[1]) * scale)

    img = Image.new("RGB", (W, H), (255, 255, 255))
    masks = {k: Image.new("L", (W, H), 0) for k in ("wall", "door", "window")}
    d_in = ImageDraw.Draw(img)
    d_mk = {k: ImageDraw.Draw(masks[k]) for k in masks}

    style = {"wall": (8, (30, 30, 30)), "door": (5, (200, 90, 40)),
             "window": (4, (40, 110, 190)), "furniture": (2, (150, 150, 150))}
    stats = {k: 0 for k in style}

    layers = cad["layers"]
    for cls in style:
        w_px, color = style[cls]
        for lname in roles.get(cls, ()):
            L = layers.get(lname)
            if not L:
                continue
            strokes = []
            for s in L.get("s", []):
                if clip_seg(s, clip):
                    strokes.append([s[:2], s[2:4]])
            for loop in L.get("loops", []):
                pts = loop["pts"]
                if pts and clip_seg([pts[0][0], pts[0][1], pts[-1][0], pts[-1][1]], clip):
                    strokes.append(pts)
            for a in L.get("arcs", []):
                if clip_seg([a["c"][0] - a["r"], a["c"][1] - a["r"],
                             a["c"][0] + a["r"], a["c"][1] + a["r"]], clip):
                    strokes.append(arc_pts(a["c"], a["r"]))
            for c in L.get("circles", []):
                if clip_seg([c["c"][0] - c["r"], c["c"][1] - c["r"],
                             c["c"][0] + c["r"], c["c"][1] + c["r"]], clip):
                    strokes.append(arc_pts(c["c"], c["r"]))
            for st in strokes:
                pseg = [to_px(p) for p in st]
                if len(pseg) < 2:
                    continue
                d_in.line(pseg, fill=color, width=w_px)
                if cls in masks:
                    d_mk[cls].line(pseg, fill=255, width=w_px)
            stats[cls] += len(strokes)

    img.save(out_dir / f"{name}_input.png")
    for k, m in masks.items():
        m.save(out_dir / f"{name}_v_{k}.png")
    return {"name": name, "canvas": [W, H], "scale": scale,
            "cad_box": [x0, y0, x1, y1], "stats": stats}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("drawing", help="DWG 或 DXF；DWG 走 LibreDWG dwgread")
    ap.add_argument("--sheets", required=True, help="stories.json（用其中的 clip 框）")
    ap.add_argument("--roles", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--px", type=int, default=PX)
    args = ap.parse_args()

    roles = load_roles(args.roles)
    stories = json.loads(Path(args.sheets).read_text(encoding="utf-8"))
    print("extract_cad ...")
    cad = extract_cad(args.drawing)
    print(f"  units={cad['units']} bounds={[round(v,1) for v in cad['bounds']]}")

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    meta = []
    for st in stories["stories"]:
        nm = st["name"].split()[0]
        m = render_sheet(cad, st["clip"], roles, out_dir, nm, args.px)
        m["story"] = st["name"]
        meta.append(m)
        print(f"  [OK] {m['story']}: canvas {m['canvas']}, wall={m['stats']['wall']}, "
              f"door={m['stats']['door']}, win={m['stats']['window']}")
    (out_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1),
                                       encoding="utf-8")
    print(f"[OK] {len(meta)} sheets -> {out_dir}")


if __name__ == "__main__":
    main()
