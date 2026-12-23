"""临时诊断：1F 墙环俯视渲染 + 入口/门/文字标注。"""
import json
import math
from pathlib import Path
from PIL import Image, ImageDraw

sc = json.load(open('output/office_full/scene.json', encoding='utf-8'))
eo = sc['meta']['entryOverride']
st1 = [s for s in sc['stories'] if s['name'].startswith('1F')][0]
floor = st1['floor']

xs = [p[0] for L in floor for p in L] + [eo['x']]
zs = [p[1] for L in floor for p in L] + [eo['z']]
x0, x1, z0, z1 = min(xs) - 8, max(xs) + 8, min(zs) - 8, max(zs) + 8
W = 1600
H = int(W * (z1 - z0) / (x1 - x0))
img = Image.new('RGB', (W, H), 'white')
dr = ImageDraw.Draw(img)
sx = W / (x1 - x0)
sz = H / (z1 - z0)


def XY(x, z):
    return ((x - x0) * sx, (z - z0) * sz)


# 地板
for L in floor:
    dr.polygon([XY(*p) for p in L], fill=(235, 240, 235), outline=(180, 200, 180))
# 墙环：红=有门洞缺口区域的墙，黑=其它
for L in st1['walls']:
    dr.polygon([XY(*p) for p in L], fill=(30, 30, 30))
# 门
for d in st1['doors']:
    hx, hz = d['hinge']
    dr.ellipse([XY(hx - 0.5, hz - 0.5), XY(hx + 0.5, hz + 0.5)], fill=(0, 200, 0))
# 入口覆盖
dr.ellipse([XY(eo['x'] - 1, eo['z'] - 1), XY(eo['x'] + 1, eo['z'] + 1)], outline=(255, 0, 0), width=3)
dr.line([XY(eo['x'], eo['z']), XY(eo['x'] + eo['nx'] * 6, eo['z'] + eo['nz'] * 6)], fill=(255, 0, 0), width=3)
# 文字
for lb in st1['labels']:
    px, pz = lb['pos']
    dr.ellipse([XY(px - 0.3, pz - 0.3), XY(px + 0.3, pz + 0.3)], fill=(0, 0, 255))
    dr.text((XY(px, pz)[0] + 4, XY(px, pz)[1]), lb.get('text', '')[:12], fill=(0, 0, 200))
img.save('output/office_full/diag/plan_1f.png')
print('saved', img.size, 'entry at', eo['x'], eo['z'])

# 入口区域放大
zx0, zx1, zz0, zz1 = eo['x'] - 18, eo['x'] + 30, eo['z'] - 14, eo['z'] + 26
ZW = 1600
ZH = int(ZW * (zz1 - zz0) / (zx1 - zx0))
zimg = Image.new('RGB', (ZW, ZH), 'white')
zdr = ImageDraw.Draw(zimg)
zsx = ZW / (zx1 - zx0)
zsz = ZH / (zz1 - zz0)


def ZXY(x, z):
    return ((x - zx0) * zsx, (z - zz0) * zsz)


for L in floor:
    zdr.polygon([ZXY(*p) for p in L], fill=(235, 240, 235), outline=(150, 190, 150))
for L in st1['walls']:
    zdr.polygon([ZXY(*p) for p in L], fill=(30, 30, 30))
for w in st1.get('windows', []):
    zdr.line([ZXY(*w['a']), ZXY(*w['b'])], fill=(0, 160, 255), width=4)
for d in st1['doors']:
    hx, hz = d['hinge']
    zdr.ellipse([ZXY(hx - 0.4, hz - 0.4), ZXY(hx + 0.4, hz + 0.4)], fill=(0, 200, 0))
    ang = math.radians(d.get('closedAngle', 0) + d.get('open', 0))
    zdr.line([ZXY(hx, hz), ZXY(hx + math.cos(ang) * d['width'], hz + math.sin(ang) * d['width'])], fill=(0, 200, 0), width=3)
zdr.ellipse([ZXY(eo['x'] - 1, eo['z'] - 1), ZXY(eo['x'] + 1, eo['z'] + 1)], outline=(255, 0, 0), width=4)
zdr.line([ZXY(eo['x'], eo['z']), ZXY(eo['x'] + eo['nx'] * 6, eo['z'] + eo['nz'] * 6)], fill=(255, 0, 0), width=4)
# 镜头3路径：outside→threshold→dolly(0.26 inside 9.36m)
step = min(14.5, max(6.0, eo.get('width', 2.4) * 3.6))
din = step * 0.26
p0 = (eo['x'] + eo['nx'] * eo.get('outside', 2.3), eo['z'] + eo['nz'] * eo.get('outside', 2.3))
p1 = (eo['x'], eo['z'])
p2 = (eo['x'] - eo['nx'] * din, eo['z'] - eo['nz'] * din)
look = (eo['x'] - eo['nx'] * (step + 15.0), eo['z'] - eo['nz'] * (step + 15.0))
zdr.line([ZXY(*p0), ZXY(*p1), ZXY(*p2)], fill=(255, 0, 255), width=3)
zdr.line([ZXY(*p2), ZXY(*look)], fill=(255, 128, 0), width=2)
for lb in st1['labels']:
    px, pz = lb['pos']
    if zx0 <= px <= zx1 and zz0 <= pz <= zz1:
        zdr.ellipse([ZXY(px - 0.3, pz - 0.3), ZXY(px + 0.3, pz + 0.3)], fill=(0, 0, 255))
        zdr.text((ZXY(px, pz)[0] + 4, ZXY(px, pz)[1]), lb.get('text', '')[:14], fill=(0, 0, 200))
zimg.save('output/office_full/diag/plan_entry_zoom.png')
print('saved zoom', zimg.size)
