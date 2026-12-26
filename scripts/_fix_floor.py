# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "shapely", "scipy", "matplotlib"]
# ///
"""从手工房间矩形（依据 _dbg_plan.png 量取）∩ 自由格 重建室内地坪环。

背景：装修图门扇缺失，墙环在门洞/落地窗处是真实空洞，拓扑分割不可靠；
房间矩形只要大致覆盖，与墙栅格求交后边缘自动贴墙。
庭院/室外不在任何矩形内 → 天然排除。
"""
import json
import numpy as np
from shapely.geometry import box
from shapely.ops import unary_union

CELL = 0.15

# 场景坐标系下的房间种子矩形（x0,z0,x1,z1），依据 _dbg_plan.png 量取
RECTS = [
    ('儿童房',   [-11.15, -8.40,  -8.50, -5.60]),
    ('客厅S',    [ -8.50, -8.40,  -2.65, -3.30]),
    ('茶室',     [ -2.65, -8.40,   0.85, -3.30]),
    ('西过道',   [-11.15, -5.60,  -8.50, -1.65]),
    ('酒吧',     [ -8.50, -1.65,  -4.15,  1.35]),
    ('神龛水吧', [ -4.15, -1.65,   0.85,  1.35]),
    ('主卧',     [ -8.50,  1.35,  -0.85,  8.40]),
    ('书房',     [-11.15, -1.65,  -8.50,  8.40]),
    ('餐厅',     [  1.55, -1.20,  10.40,  1.35]),
    ('东翼北',   [  0.85,  1.35,  10.40,  8.40]),
    ('hall',     [ -8.50, -3.30,   1.55, -1.20]),
    # 神龛 U 墙北侧龛位
    ('神龛龛',   [ -3.50,  1.35,  -2.65,  2.90]),
]

s = json.load(open('output/farmer_house/scene.json', encoding='utf-8'))
st = s['stories'][0]
walls = st['walls']

xs = [p[0] for L in walls for p in L]
zs = [p[1] for L in walls for p in L]
x0, x1 = min(xs) - 1.0, max(xs) + 1.0
z0, z1 = min(zs) - 1.0, max(zs) + 1.0
nx = int((x1 - x0) / CELL) + 1
nz = int((z1 - z0) / CELL) + 1
px = np.linspace(x0, x1, nx)
pz = np.linspace(z0, z1, nz)

def pip_grid(poly):
    inside = np.zeros((nz, nx), dtype=bool)
    P = np.array(poly)
    j = len(P) - 1
    for i in range(len(P)):
        xi, zi = P[i]
        xj, zj = P[j]
        cond = ((zi > pz[:, None]) != (zj > pz[:, None])) & \
               (px[None, :] < (xj - xi) * (pz[:, None] - zi) / (zj - zi + 1e-12) + xi)
        inside ^= cond
        j = i
    return inside

blocked = np.zeros((nz, nx), bool)
for L in walls:
    blocked |= pip_grid(L)

seed_mask = np.zeros((nz, nx), bool)
for name, (xa, za, xb, zb) in RECTS:
    i0, i1 = np.searchsorted(px, xa), np.searchsorted(px, xb)
    j0, j1 = np.searchsorted(pz, za), np.searchsorted(pz, zb)
    seed_mask[j0:j1 + 1, i0:i1 + 1] = True
floor_mask = seed_mask & ~blocked
print(f'floor cells={floor_mask.sum()} area={floor_mask.sum() * CELL * CELL:.1f}m2', flush=True)

polys = []
dx = px[1] - px[0]
dz = pz[1] - pz[0]
iz_idx, ix_idx = np.nonzero(floor_mask)
for iz, ix in zip(iz_idx, ix_idx):
    cx = px[ix]
    cz = pz[iz]
    polys.append(box(cx - dx / 2, cz - dz / 2, cx + dx / 2, cz + dz / 2))
u = unary_union(polys).buffer(0.001).buffer(-0.001)  # 吸收浮点毛刺

def signed_area(loop):
    a = 0.0
    for i in range(len(loop)):
        x_a, z_a = loop[i - 1]
        x_b, z_b = loop[i]
        a += (x_a + x_b) * (z_a - z_b)
    return a / 2

loops = []
geoms = [u] if u.geom_type == 'Polygon' else list(u.geoms)
for g in sorted(geoms, key=lambda g: -g.area):
    if g.area < 1.0:
        continue
    g = g.simplify(0.06)
    ext = list(g.exterior.coords)[:-1]
    if signed_area(ext) > 0:
        ext = ext[::-1]
    loops.append([[round(x, 3), round(z, 3)] for x, z in ext])
    for ring in g.interiors:
        hole = list(ring.coords)[:-1]
        if signed_area(hole) < 0:
            hole = hole[::-1]
        loops.append([[round(x, 3), round(z, 3)] for x, z in hole])
    print(f'  poly {g.area:.1f}m2 ext={len(ext)} holes={len(g.interiors)}', flush=True)

total = sum(abs(signed_area(L)) for L in loops)
print(f'{len(loops)} loops total {total:.1f}m2', flush=True)

st['floor'] = loops
st['ceilings'] = loops
st['roofLoops'] = loops
st['slabLoops'] = loops
s['floor'] = loops
if s.get('slabs'):
    s['slabs'] = loops
json.dump(s, open('output/farmer_house/scene.json', 'w', encoding='utf-8'))
print('scene.json updated', flush=True)

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.patches import Polygon as MplPoly
fig, ax = plt.subplots(figsize=(13, 10))
for L in walls:
    ax.add_patch(MplPoly(L, closed=True, facecolor='black', edgecolor='black', alpha=0.5))
for L in loops:
    ax.add_patch(MplPoly(L, closed=True, facecolor='red', edgecolor='yellow', alpha=0.4))
for name, (xa, za, xb, zb) in RECTS:
    ax.text((xa + xb) / 2, (za + zb) / 2, name, color='blue', fontsize=8, ha='center')
ax.set_aspect('equal'); ax.invert_yaxis(); ax.grid(True, alpha=0.3)
plt.savefig('output/farmer_house/_dbg_floorfix.png', dpi=110, bbox_inches='tight')
print('saved _dbg_floorfix.png', flush=True)
