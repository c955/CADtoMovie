"""生成一套符合真实制图习惯的示例住宅 CAD 图纸（单位：mm）。

图层规范：
  WALL        双线墙（200mm 外墙 / 100mm 内隔墙，门窗处留真实洞口）
  WINDOW      窗线（墙厚内的玻璃与窗框线）
  DOOR        平开门（门扇直线 + 90° 开启弧线，圆心即铰链）
  FURNITURE   家具轮廓（闭合多段线 / 嵌套图块）
  RAIL        阳台玻璃栏杆
  SLAB        阳台楼板
  ROOM_LABEL  房间名称标注
"""
from __future__ import annotations

import math
from pathlib import Path

import ezdxf


def _add_wall(msp, p0, p1, thickness, gaps=(), cap_ends=True):
    """沿 p0->p1 绘制双线墙，gaps 为沿墙中心线距离区间 [(g0, g1), ...]。"""
    x0, y0 = p0
    x1, y1 = p1
    dx, dy = x1 - x0, y1 - y0
    L = math.hypot(dx, dy)
    ux, uy = dx / L, dy / L
    nx, ny = -uy, ux
    half = thickness / 2.0

    intervals = [(0.0, L)]
    for g0, g1 in sorted(gaps):
        nxt = []
        for a, b in intervals:
            if g1 <= a or g0 >= b:
                nxt.append((a, b))
            else:
                if a < g0:
                    nxt.append((a, g0))
                if g1 < b:
                    nxt.append((g1, b))
        intervals = nxt

    def pt(s, off):
        return (x0 + ux * s + nx * off, y0 + uy * s + ny * off)

    for a, b in intervals:
        msp.add_line(pt(a, -half), pt(b, -half), dxfattribs={"layer": "WALL"})
        msp.add_line(pt(a, +half), pt(b, +half), dxfattribs={"layer": "WALL"})
        if cap_ends or a > 0:
            msp.add_line(pt(a, -half), pt(a, +half), dxfattribs={"layer": "WALL"})
        if cap_ends or b < L:
            msp.add_line(pt(b, -half), pt(b, +half), dxfattribs={"layer": "WALL"})


def _add_window(msp, p0, p1, thickness):
    """在墙洞内画双线窗 + 两端窗框封口线。"""
    x0, y0 = p0
    x1, y1 = p1
    dx, dy = x1 - x0, y1 - y0
    L = math.hypot(dx, dy)
    ux, uy = dx / L, dy / L
    nx, ny = -uy, ux
    for off in (-thickness * 0.22, thickness * 0.22):
        msp.add_line(
            (x0 + nx * off, y0 + ny * off),
            (x1 + nx * off, y1 + ny * off),
            dxfattribs={"layer": "WINDOW"},
        )
    for s in (0.0, L):
        msp.add_line(
            (x0 + ux * s - nx * thickness * 0.5, y0 + uy * s - ny * thickness * 0.5),
            (x0 + ux * s + nx * thickness * 0.5, y0 + uy * s + ny * thickness * 0.5),
            dxfattribs={"layer": "WINDOW"},
        )


def _add_door(msp, hinge, closed_deg, open_deg, width):
    """绘制平开门：门扇画在开启位置，弧线从关闭位扫到开启位。"""
    hx, hy = hinge
    ox = hx + width * math.cos(math.radians(open_deg))
    oy = hy + width * math.sin(math.radians(open_deg))
    msp.add_line((hx, hy), (ox, oy), dxfattribs={"layer": "DOOR"})
    msp.add_arc(
        (hx, hy),
        width,
        min(closed_deg, open_deg),
        max(closed_deg, open_deg),
        dxfattribs={"layer": "DOOR"},
    )


def _rect(msp, x0, y0, x1, y1, layer="FURNITURE", angle=0.0, kind=None):
    cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    hw, hh = (x1 - x0) / 2.0, (y1 - y0) / 2.0
    pts = []
    for px, py in ((-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)):
        rx = px * math.cos(math.radians(angle)) - py * math.sin(math.radians(angle))
        ry = px * math.sin(math.radians(angle)) + py * math.cos(math.radians(angle))
        pts.append((cx + rx, cy + ry))
    attrs = {"layer": layer}
    if kind:
        attrs["xdata"] = None
    pl = msp.add_lwpolyline(pts, close=True, dxfattribs={"layer": layer})
    if kind:
        pl.set_xdata("CAD2MOVIE", [(1000, kind)])
    return pl


def build_sample_dxf(out_path: str | Path) -> Path:
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    doc = ezdxf.new("R2010", setup=True)
    doc.header["$INSUNITS"] = 4  # 4 = millimetres
    doc.header["$MEASUREMENT"] = 1
    for name, color in [
        ("WALL", 7), ("WINDOW", 4), ("DOOR", 3), ("FURNITURE", 8),
        ("RAIL", 5), ("SLAB", 9), ("ROOM_LABEL", 2),
    ]:
        doc.layers.add(name, color=color)
    doc.appids.add("CAD2MOVIE")

    msp = doc.modelspace()

    # ---- 外墙（200mm，中心线落在轮廓轴线上，统一左->右 / 下->上）----
    _add_wall(msp, (0, 0), (11800, 0), 200, gaps=[(1200, 5000), (7600, 10200)], cap_ends=False)
    _add_wall(msp, (11800, 0), (11800, 9000), 200, cap_ends=False)
    _add_wall(msp, (0, 9000), (11800, 9000), 200, gaps=[(2000, 3200), (7300, 8300), (10200, 11300)], cap_ends=False)
    _add_wall(msp, (0, 9000), (0, 0), 200, cap_ends=False)

    # ---- 内隔墙（100mm）----
    # 中央竖向隔墙 X=6400..6500，餐厅通往过道留 1400mm 宽门洞
    _add_wall(msp, (6450, 200), (6450, 8800), 100, gaps=[(5100, 6500)])
    # 主卧与过道横墙 Y=4600..4700，主卧门 X=7000..7900
    _add_wall(msp, (6500, 4650), (11600, 4650), 100, gaps=[(500, 1400)])
    # 过道与北侧厨卫/次卧横墙 Y=6100..6200
    _add_wall(msp, (6500, 6150), (11600, 6150), 100, gaps=[(300, 1100), (3600, 4500)])
    # 卫生间与次卧竖墙 X=9400..9500
    _add_wall(msp, (9450, 6200), (9450, 8800), 100)

    # ---- 窗（绘制在墙厚中心线上）----
    _add_window(msp, (1200, 0), (5000, 0), 200)          # 客厅南窗
    _add_window(msp, (7600, 0), (10200, 0), 200)         # 主卧南窗
    _add_window(msp, (2000, 9000), (3200, 9000), 200)    # 厨房北窗
    _add_window(msp, (7300, 9000), (8300, 9000), 200)    # 卫生间北窗
    _add_window(msp, (10200, 9000), (11300, 9000), 200)  # 次卧北窗

    # ---- 平开门 ----
    _add_door(msp, hinge=(7900, 4650), closed_deg=180, open_deg=270, width=900)   # 主卧门（向南开）
    _add_door(msp, hinge=(6800, 6150), closed_deg=0, open_deg=90, width=800)      # 卫生间门（向北开）
    _add_door(msp, hinge=(11000, 6150), closed_deg=180, open_deg=90, width=900)   # 次卧门（向北开）

    # ---- 阳台 ----
    msp.add_lwpolyline(
        [(0, -1600), (5400, -1600), (5400, 0), (0, 0)], close=True, dxfattribs={"layer": "SLAB"}
    )
    for a, b in [((0, -1550), (5400, -1550)), ((0, -1550), (0, 0)), ((5400, -1550), (5400, 0))]:
        msp.add_line(a, b, dxfattribs={"layer": "RAIL"})

    # ---- 家具（客厅 / 餐厅 / 厨房 / 主卧 / 次卧 / 卫生间）----
    _rect(msp, 400, 1500, 1350, 3900, kind="sofa")
    _rect(msp, 400, 1500, 600, 3900, kind="sofa_back")
    _rect(msp, 2300, 2000, 3300, 3000, kind="coffee_table")
    _rect(msp, 5950, 1400, 6350, 3400, kind="tv_unit")
    _rect(msp, 3400, 1500, 4200, 2300, angle=25, kind="lounge_chair")

    _rect(msp, 2200, 5600, 3600, 6600, kind="dining_table")
    # 餐椅做成嵌套图块，验证 INSERT 递归展开
    chair_blk = doc.blocks.new(name="DINING_CHAIR")
    _rect(chair_blk, -210, -210, 210, 210, kind="chair")
    for cx, cy, rot in [(2550, 5250, 0), (3250, 5250, 0), (2550, 6950, 180), (3250, 6950, 180)]:
        msp.add_blockref("DINING_CHAIR", (cx, cy), dxfattribs={"layer": "FURNITURE", "rotation": rot})

    _rect(msp, 200, 8100, 4400, 8800, kind="kitchen_counter")
    _rect(msp, 200, 6000, 800, 8100, kind="kitchen_counter")
    _rect(msp, 4500, 8100, 5200, 8800, kind="fridge")

    _rect(msp, 9600, 1300, 11600, 3100, kind="bed")
    _rect(msp, 10800, 1500, 11450, 2100, kind="pillow")
    _rect(msp, 10800, 2300, 11450, 2900, kind="pillow")
    _rect(msp, 10900, 750, 11400, 1250, kind="nightstand")
    _rect(msp, 10900, 3150, 11400, 3650, kind="nightstand")
    _rect(msp, 8600, 4000, 11400, 4600, kind="wardrobe")

    _rect(msp, 6550, 6300, 7150, 7300, kind="vanity")
    _rect(msp, 7800, 7900, 9300, 8700, kind="bathtub")
    _rect(msp, 8600, 6350, 9200, 6950, kind="toilet")

    _rect(msp, 10000, 6800, 11500, 8800, kind="bed")
    _rect(msp, 9600, 7400, 10200, 8600, kind="desk")

    # ---- 房间标注 ----
    for text, x, y in [
        ("客厅", 2800, 2200), ("餐厅", 2900, 7300), ("厨房", 2600, 8400),
        ("主卧", 8800, 2200), ("次卧", 10600, 7800), ("卫生间", 8000, 7600),
        ("过道", 8800, 5400), ("阳台", 2700, -800),
    ]:
        msp.add_text(text, height=350, dxfattribs={"layer": "ROOM_LABEL"}).set_placement((x, y))

    doc.saveas(out_path)
    return out_path


if __name__ == "__main__":
    p = build_sample_dxf(Path(__file__).resolve().parent.parent / "examples" / "sample_apartment.dxf")
    print(f"Sample DXF written: {p}")
