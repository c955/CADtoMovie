import * as THREE from 'three';
import { createPbrLibrary } from './materials.js';

function signedArea(loop) {
  let s = 0;
  for (let i = 0; i < loop.length; i++) {
    const [x1, z1] = loop[i];
    const [x2, z2] = loop[(i + 1) % loop.length];
    s += x1 * z2 - x2 * z1;
  }
  return s * 0.5;
}

function pointInLoop(pt, loop) {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [xi, zi] = loop[i], [xj, zj] = loop[j];
    if ((zi > pt[1]) !== (zj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - zi)) / (zj - zi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

// —— 外立面墙 / 室内隔墙分类 ——
// 外墙（外立面）的中心贴近楼板外包络轮廓，隔墙则深入室内远离轮廓。据此把墙面拆成
// 两组：外墙铺石灰石立面材质，隔墙保留室内灰泥材质，实现「外立面有材质、室内不失真」。
function outlineEdges(loops) {
  const edges = [];
  for (const L of loops) {
    for (let i = 0; i < L.length; i++) {
      const a = L[i], b = L[(i + 1) % L.length];
      edges.push([a, b]);
    }
  }
  return edges;
}

function minDistToEdges(px, pz, edges) {
  let d = Infinity;
  for (const [[x0, z0], [x1, z1]] of edges) {
    const dx = x1 - x0, dz = z1 - z0;
    const L2 = dx * dx + dz * dz;
    let t = L2 ? ((px - x0) * dx + (pz - z0) * dz) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    d = Math.min(d, Math.hypot(px - (x0 + t * dx), pz - (z0 + t * dz)));
  }
  return d;
}

function loopCentroid(loop) {
  let cx = 0, cz = 0;
  for (const [x, z] of loop) { cx += x; cz += z; }
  return [cx / loop.length, cz / loop.length];
}

function splitWalls(walls, footprint, threshold = 1.0) {
  if (!walls || !walls.length) return { perimeter: [], interior: [] };
  if (!footprint || !footprint.length) return { perimeter: walls, interior: [] };
  const edges = outlineEdges(footprint);
  const perimeter = [], interior = [];
  for (const w of walls) {
    const [cx, cz] = loopCentroid(w);
    if (minDistToEdges(cx, cz, edges) < threshold) perimeter.push(w);
    else interior.push(w);
  }
  return { perimeter, interior };
}

export function loopsToShapes(loops) {
  const outers = [];
  const holes = [];
  for (const loop of loops) {
    const pts = loop.map(([x, z]) => new THREE.Vector2(x, -z));
    if (signedArea(loop) > 0) outers.push({ loop, shape: new THREE.Shape(pts) });
    else holes.push({ loop, path: new THREE.Path(pts) });
  }
  for (const h of holes) {
    const target = outers.find(o => pointInLoop(h.loop[0], o.loop));
    if (target) target.shape.holes.push(h.path);
  }
  return outers.map(o => o.shape);
}

function extrude(loops, height, mats, y0 = 0) {
  const shapes = loopsToShapes(loops);
  if (!shapes.length) return null;
  const geo = new THREE.ExtrudeGeometry(shapes, { depth: height, bevelEnabled: false, curveSegments: 6 });
  geo.rotateX(-Math.PI / 2);
  // 部分 CAD 外环在 Shape 坐标系为顺时针，rotateX(-90°) 后顶/底盖法线朝 -Y（被背面剔除）：
  // 俯视看不见屋面/楼板盖（farmer 住宅黄昏拉远曾因此「见内不见顶」）。
  // 只翻转 |ny| 占主导的盖面三角形（侧壁不动），再重算法线。
  const pos = geo.getAttribute('position');
  const triNormalY = i => {
    const ax = pos.getX(i), ay = pos.getY(i), az = pos.getZ(i);
    const ux = pos.getX(i + 1) - ax, uy = pos.getY(i + 1) - ay, uz = pos.getZ(i + 1) - az;
    const vx = pos.getX(i + 2) - ax, vy = pos.getY(i + 2) - ay, vz = pos.getZ(i + 2) - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    return [ny / len, Math.abs(nx) / len, Math.abs(nz) / len];
  };
  for (let i = 0; i + 2 < pos.count; i += 3) {
    const [nyDom, nxAbs, nzAbs] = triNormalY(i);
    if (nyDom < -0.95 && nyDom < -nxAbs && nyDom < -nzAbs) {
      for (const j of [i + 1, i + 2]) {
        const x1 = pos.getX(j), y1 = pos.getY(j), z1 = pos.getZ(j);
        const k = j === i + 1 ? i + 2 : i + 1;
        pos.setXYZ(j, pos.getX(k), pos.getY(k), pos.getZ(k));
        pos.setXYZ(k, x1, y1, z1);
      }
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, mats);
  mesh.position.y = y0;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function flatPolygon(loops, mat, y = 0.01) {
  const shapes = loopsToShapes(loops);
  if (!shapes.length) return null;
  const geo = new THREE.ShapeGeometry(shapes, 6);
  geo.rotateX(-Math.PI / 2);
  // ShapeGeometry 按 SVG 屏幕坐标约定绕序，rotateX(-90°) 后几何法线常朝 -Y（导致地坪被背面剔除）。
  // 按首个非退化三角形法线自动翻转绕序并统一朝 +Y，保证不同 CAD 外环绕序下地坪/吊顶均正确受光与可见。
  const pos = geo.getAttribute('position');
  let ny = 0;
  for (let i = 0; i + 2 < pos.count; i += 3) {
    const ax = pos.getX(i), ay = pos.getY(i), az = pos.getZ(i);
    const bx = pos.getX(i + 1) - ax, by = pos.getY(i + 1) - ay, bz = pos.getZ(i + 1) - az;
    const cx = pos.getX(i + 2) - ax, cy = pos.getY(i + 2) - ay, cz = pos.getZ(i + 2) - az;
    ny = bz * cx - bx * cz;
    if (Math.abs(ny) > 1e-9) break;
  }
  if (ny < 0) {
    for (let i = 0; i + 2 < pos.count; i += 3) {
      const x1 = pos.getX(i + 1), y1 = pos.getY(i + 1), z1 = pos.getZ(i + 1);
      pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
      pos.setXYZ(i + 2, x1, y1, z1);
    }
    pos.needsUpdate = true;
  }
  const nrm = geo.getAttribute('normal');
  for (let i = 0; i < nrm.count; i++) nrm.setXYZ(i, 0, 1, 0);
  nrm.needsUpdate = true;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = y;
  mesh.receiveShadow = true;
  return mesh;
}

function box(w, h, d, mat, x = 0, y = 0, z = 0, shadow = true) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  m.castShadow = shadow;
  m.receiveShadow = true;
  return m;
}

export const createMaterials = createPbrLibrary;

// 圆角倒角盒体：让软包坐垫、抱枕与被褥呈现真实蓬松边缘
function roundedBox(w, h, d, r, mat, x = 0, y = 0, z = 0) {
  const b = Math.min(r, w * 0.45, h * 0.45, d * 0.45);
  const W = Math.max(0.01, w - 2 * b);
  const D = Math.max(0.01, d - 2 * b);
  const H = Math.max(0.01, h - 2 * b);
  const s = new THREE.Shape();
  const rr = Math.min(b * 0.9, W * 0.45, D * 0.45);
  const x0 = -W / 2, y0 = -D / 2;
  s.moveTo(x0 + rr, y0);
  s.lineTo(x0 + W - rr, y0);
  s.quadraticCurveTo(x0 + W, y0, x0 + W, y0 + rr);
  s.lineTo(x0 + W, y0 + D - rr);
  s.quadraticCurveTo(x0 + W, y0 + D, x0 + W - rr, y0 + D);
  s.lineTo(x0 + rr, y0 + D);
  s.quadraticCurveTo(x0, y0 + D, x0, y0 + D - rr);
  s.lineTo(x0, y0 + rr);
  s.quadraticCurveTo(x0, y0, x0 + rr, y0);
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: H, bevelEnabled: true, bevelThickness: b, bevelSize: b * 0.85, bevelSegments: 3, curveSegments: 4,
  });
  geo.translate(0, 0, -H / 2);
  geo.rotateX(-Math.PI / 2);
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

function plushPillow(w, h, d, mat) {
  return roundedBox(w, h, d, Math.min(w, h, d) * 0.42, mat);
}

function buildPlant(scale = 1) {
  const g = new THREE.Group();
  const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.15, 0.34, 20), g.userData.potMat || new THREE.MeshStandardMaterial({ color: '#a86f52', roughness: 0.85 }));
  pot.position.y = 0.17;
  pot.castShadow = pot.receiveShadow = true;
  g.add(pot);
  const trunkMat = new THREE.MeshStandardMaterial({ color: '#6e5a48', roughness: 0.9 });
  const leafMats = [
    new THREE.MeshStandardMaterial({ color: '#6f8463', roughness: 0.85 }),
    new THREE.MeshStandardMaterial({ color: '#8ba276', roughness: 0.85 }),
  ];
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.03, 1.15, 8), trunkMat);
  trunk.position.y = 0.85;
  trunk.rotation.z = 0.05;
  trunk.castShadow = true;
  g.add(trunk);
  // 橄榄树式疏朗树冠：多簇大小不一的叶片球，避免遮挡视线
  const clusters = [
    [0.0, 1.52, 0.0, 0.34], [-0.22, 1.38, 0.08, 0.24], [0.20, 1.42, -0.10, 0.26],
    [0.10, 1.68, 0.10, 0.22], [-0.12, 1.62, -0.14, 0.20],
  ];
  clusters.forEach(([x, y, z, r], i) => {
    const c = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), leafMats[i % 2]);
    c.position.set(x, y, z);
    c.scale.set(1, 0.78, 1);
    c.castShadow = true;
    g.add(c);
  });
  g.scale.setScalar(scale);
  return g;
}

function buildWindow(w, H, mats) {
  const g = new THREE.Group();
  const dx = w.b[0] - w.a[0], dz = w.b[1] - w.a[1];
  const L = Math.hypot(dx, dz);
  const ang = Math.atan2(dz, dx);
  g.position.set(w.center[0], 0, w.center[1]);
  g.rotation.y = -ang;
  const t = w.t || 0.2;

  if (w.kind === 'sliding') {
    // 通高推拉门：左扇向右滑开 82%，右扇固定，留出左侧约 1.5m 真实通道
    const trackZ = t * 0.22;
    g.add(box(L, 0.035, 0.03, mats.frame, 0, 0.018, trackZ));
    g.add(box(L, 0.05, t * 0.7, mats.frame, 0, w.top - 0.025, 0));
    g.add(box(0.05, w.top, t * 0.7, mats.frame, -L / 2 + 0.025, w.top / 2, 0));
    g.add(box(0.05, w.top, t * 0.7, mats.frame, L / 2 - 0.025, w.top / 2, 0));
    if (H - w.top > 0.01) {
      g.add(box(L + 0.04, H - w.top, t, mats.wall, 0, (H + w.top) / 2, 0));
    }

    // 两轨推拉门：右扇固定在 +L/4，左扇向右完全滑开叠在右扇内侧，左侧留出 L/2 宽净空
    const pw = L / 2 + 0.02;
    const ph = w.top - 0.06;
    const mkPanel = (cx, cz) => {
      const p = new THREE.Group();
      p.position.set(cx, 0, cz);
      p.add(box(pw, 0.045, 0.04, mats.frame, 0, 0.045, 0));
      p.add(box(pw, 0.045, 0.04, mats.frame, 0, w.top - 0.045, 0));
      p.add(box(0.045, ph, 0.04, mats.frame, -pw / 2 + 0.022, w.top / 2, 0));
      p.add(box(0.045, ph, 0.04, mats.frame, pw / 2 - 0.022, w.top / 2, 0));
      const glass = box(pw - 0.05, ph - 0.06, 0.012, mats.glass, 0, w.top / 2, 0, false);
      glass.name = 'glassPane';
      p.add(glass);
      return p;
    };
    g.add(mkPanel(L / 4, trackZ));
    g.add(mkPanel(L / 4 - 0.04, -trackZ));
    // 供运镜系统查询的净空通道中心（局部坐标 x = -L/4，净宽 L/2）
    g.userData.clearLocalX = -L / 4;
    g.userData.isSliding = true;
  } else {
    const sill = w.sill ?? 0.9;
    if (sill > 0.01) {
      g.add(box(L + 0.04, sill, t, mats.wall, 0, sill / 2, 0));
    }
    if (H - w.top > 0.01) {
      g.add(box(L + 0.04, H - w.top, t, mats.wall, 0, (H + w.top) / 2, 0));
    }
    // 窗台石
    g.add(box(L + 0.08, 0.035, t + 0.05, mats.sillStone, 0, sill + 0.018, 0));

    const gh = w.top - sill - 0.04;
    const gy = (w.top + sill) / 2;
    const fw = 0.045;
    g.add(box(L, fw, 0.05, mats.frame, 0, w.top - fw / 2, 0));
    g.add(box(L, fw, 0.05, mats.frame, 0, sill + fw / 2, 0));
    g.add(box(fw, gh, 0.05, mats.frame, -L / 2 + fw / 2, gy, 0));
    g.add(box(fw, gh, 0.05, mats.frame, L / 2 - fw / 2, gy, 0));
    const panes = Math.max(1, Math.round(L / 1.25));
    for (let i = 1; i < panes; i++) {
      g.add(box(0.035, gh, 0.045, mats.frame, -L / 2 + (L * i) / panes, gy, 0));
    }
    const glass = box(L - 0.04, gh - 0.03, 0.012, mats.glass, 0, gy, 0, false);
    glass.name = 'glassPane';
    g.add(glass);
  }
  return g;
}

function buildDoor(d, H, mats) {
  const g = new THREE.Group();
  const a = THREE.MathUtils.degToRad(d.closedAngle);
  const ux = Math.cos(a), uz = Math.sin(a);
  const t = Math.max(0.09, d.thickness || 0.12);
  const midX = d.hinge[0] + (ux * d.width) / 2;
  const midZ = d.hinge[1] + (uz * d.width) / 2;

  // 门头过梁
  const header = box(d.width + 0.04, H - d.top, t, mats.wall, midX, (H + d.top) / 2, midZ);
  header.rotation.y = -a;
  g.add(header);

  // 铰链转轴 + 门扇
  const pivot = new THREE.Group();
  pivot.position.set(d.hinge[0], 0, d.hinge[1]);
  const leafW = d.width - 0.015;
  const leaf = box(leafW, d.top - 0.012, 0.042, mats.door, leafW / 2, d.top / 2 - 0.006, 0);
  const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.13, 10), mats.frame);
  handle.rotation.x = Math.PI / 2;
  handle.position.set(leafW - 0.08, 1.02, 0.035);
  pivot.add(leaf, handle);
  g.add(pivot);
  g.userData.pivot = pivot;
  g.userData.closedRad = a;
  g.userData.openRad = THREE.MathUtils.degToRad(d.open);
  return g;
}

function buildFurniture(it, mats) {
  const g = new THREE.Group();
  g.position.set(it.pos[0], 0, it.pos[1]);
  g.rotation.y = -THREE.MathUtils.degToRad(it.angle);
  const [L, W] = it.size;
  const h = it.h;
  const type = it.type;

  if (type === 'bed') {
    g.add(roundedBox(L, 0.26, W, 0.04, mats.oak, 0, 0.13, 0));
    g.add(roundedBox(L - 0.05, 0.22, W - 0.05, 0.06, mats.fabricLight, 0, 0.37, 0));
    // 蓬松被芯与搭毯
    const duvet = plushPillow(L * 0.62, 0.18, W * 0.96, mats.fabricLight);
    duvet.position.set(-L * 0.14, 0.50, 0);
    g.add(duvet);
    const throwBlanket = roundedBox(L * 0.22, 0.04, W * 0.98, 0.015, mats.pillowSage, -L * 0.32, 0.55, 0);
    g.add(throwBlanket);
    g.add(roundedBox(0.07, 0.85, W, 0.025, mats.oak, L / 2 - 0.035, 0.425, 0));
  } else if (type === 'pillow') {
    const p = plushPillow(L * 0.92, 0.18, W * 0.86, mats.ceramic);
    p.position.y = 0.56;
    p.rotation.y = 0.06;
    g.add(p);
  } else if (type === 'sofa' || type === 'lounge_chair') {
    g.add(roundedBox(L * 0.94, 0.28, W * 0.92, 0.05, mats.fabric, 0, 0.16, 0));
    // 独立坐垫
    const seats = type === 'sofa' ? 3 : 1;
    for (let i = 0; i < seats; i++) {
      const cw = (L * 0.86) / seats;
      const cx = -L * 0.43 + cw * (i + 0.5);
      const cushion = plushPillow(cw * 0.98, 0.17, W * 0.80, mats.fabricLight);
      cushion.position.set(cx, 0.38, 0.03);
      g.add(cushion);
    }
    g.add(roundedBox(L * 0.94, 0.46, 0.18, 0.05, mats.fabric, 0, 0.50, -W / 2 + 0.09));
    if (type === 'sofa') {
      g.add(roundedBox(0.18, 0.26, W * 0.95, 0.05, mats.fabric, -L / 2 + 0.09, 0.42, 0));
      g.add(roundedBox(0.18, 0.26, W * 0.95, 0.05, mats.fabric, L / 2 - 0.09, 0.42, 0));
      // 赤陶色与鼠尾草绿抱枕
      const p1 = plushPillow(0.38, 0.36, 0.16, mats.pillowTerra);
      p1.position.set(-L * 0.32, 0.57, -W * 0.22);
      p1.rotation.x = -0.30; p1.rotation.z = 0.14;
      const p2 = plushPillow(0.36, 0.34, 0.16, mats.pillowSage);
      p2.position.set(L * 0.30, 0.56, -W * 0.22);
      p2.rotation.x = -0.28; p2.rotation.z = -0.16;
      g.add(p1, p2);
    } else {
      const p1 = plushPillow(0.32, 0.30, 0.14, mats.pillowTerra);
      p1.position.set(0, 0.53, -W * 0.22);
      p1.rotation.x = -0.28;
      g.add(p1);
    }
  } else if (type === 'sofa_back') {
    g.add(roundedBox(L * 0.9, 0.28, Math.min(W, 0.22), 0.05, mats.fabricLight, 0, 0.62, 0));
  } else if (type === 'dining_table' || type === 'coffee_table' || type === 'desk') {
    const topY = h;
    const topMat = type === 'dining_table' ? mats.marble : mats.wood;
    const legMat = type === 'dining_table' ? mats.oak : mats.dark;
    g.add(roundedBox(L, 0.05, W, 0.015, topMat, 0, topY - 0.025, 0));
    const lx = L / 2 - 0.08, lz = W / 2 - 0.08;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      g.add(box(0.055, topY - 0.04, 0.055, legMat, sx * lx, (topY - 0.04) / 2, sz * lz));
    }
    if (type === 'coffee_table') {
      g.add(box(0.28, 0.025, 0.20, mats.pillowTerra, -0.16, topY + 0.012, 0.08));
      g.add(box(0.24, 0.022, 0.17, mats.ceramic, -0.15, topY + 0.036, 0.08));
      const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.032, 0.07, 14), mats.ceramic);
      cup.position.set(0.18, topY + 0.035, -0.10);
      cup.castShadow = true;
      g.add(cup);
    }
  } else if (type === 'chair') {
    g.add(roundedBox(L * 0.92, 0.05, W * 0.92, 0.015, mats.oak, 0, 0.44, 0));
    g.add(roundedBox(L * 0.90, 0.40, 0.04, 0.015, mats.oak, 0, 0.66, -W / 2 + 0.03));
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      g.add(box(0.034, 0.43, 0.034, mats.dark, sx * L * 0.36, 0.215, sz * W * 0.36));
    }
  } else if (type === 'bathtub') {
    g.add(box(L, h, W, mats.ceramic, 0, h / 2, 0));
    g.add(box(L - 0.14, 0.02, W - 0.14, mats.dark, 0, h - 0.04, 0));
  } else if (type === 'toilet') {
    g.add(box(L * 0.85, 0.36, W * 0.9, mats.ceramic, 0, 0.18, 0));
    g.add(box(L * 0.28, 0.72, W * 0.92, mats.ceramic, -L * 0.34, 0.36, 0));
  } else {
    // 柜体 / 冰箱 / 卫浴台盆 / 通用体块
    const bodyH = Math.max(0.1, h - 0.08);
    const bodyMat = type === 'fridge' ? mats.ceramic : (type === 'kitchen_counter' ? mats.oak : mats.cabinet);
    g.add(box(L * 0.96, bodyH, W * 0.96, bodyMat, 0, 0.06 + bodyH / 2, 0));
    g.add(box(L, 0.035, W, type === 'kitchen_counter' || type === 'vanity' ? mats.marble : mats.wood, 0, h - 0.017, 0));
    if (type === 'kitchen_counter' && L > 3) {
      // 嵌入式水槽与龙头
      g.add(box(0.62, 0.012, 0.40, mats.dark, L * 0.18, h + 0.002, 0));
      const tap = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.28, 10), mats.dark);
      tap.position.set(L * 0.18, h + 0.14, -W * 0.32);
      g.add(tap);
    }
  }
  return g;
}

function modelSliders(scene) {
  return (scene.windows || [])
    .filter(w => w.kind === 'sliding')
    .map(w => ({
      center: w.center,
      length: Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]),
      angle: Math.atan2(w.b[1] - w.a[1], w.b[0] - w.a[0]),
    }));
}

function addRails(parent, rails, mats) {
  for (const [[x0, z0], [x1, z1]] of rails || []) {
    const L = Math.hypot(x1 - x0, z1 - z0);
    const ang = Math.atan2(z1 - z0, x1 - x0);
    const rg = new THREE.Group();
    rg.position.set((x0 + x1) / 2, 0, (z0 + z1) / 2);
    rg.rotation.y = -ang;
    const glass = box(L, 1.04, 0.016, mats.glass, 0, 0.54, 0, false);
    glass.name = 'glassPane';
    rg.add(glass);
    rg.add(box(L, 0.04, 0.045, mats.frame, 0, 1.09, 0));
    rg.add(box(L, 0.04, 0.04, mats.frame, 0, 0.03, 0));
    parent.add(rg);
  }
}

function addOpenings(parent, windows, doors, H, mats, zBase = 0) {
  const slidingInfos = [];
  for (const w of windows || []) {
    const g = buildWindow(w, H, mats);
    parent.add(g);
    if (g.userData.isSliding) {
      const ang = Math.atan2(w.b[1] - w.a[1], w.b[0] - w.a[0]);
      slidingInfos.push({
        center: w.center,
        z: zBase,
        angle: ang,
        length: w.length,
        normal: [-Math.sin(ang), Math.cos(ang)],
        clearLocalX: g.userData.clearLocalX,
      });
    }
  }
  const doorPivots = [];
  for (const d of doors || []) {
    const g = buildDoor(d, H, mats);
    parent.add(g);
    g.userData.z = zBase;
    doorPivots.push(g.userData);
  }
  return { slidingInfos, doorPivots };
}

function buildMultiStory(scene, root, mats) {
  const stories = scene.stories;
  const ceiling = new THREE.Group();
  root.add(ceiling);
  const slidingInfos = [];
  const doorPivots = [];
  const interiorLights = [];
  const roofSlabs = new THREE.Group();
  roofSlabs.name = 'roofSlabs';
  root.add(roofSlabs);

  for (let si = 0; si < stories.length; si++) {
    const st = stories[si];
    const sg = new THREE.Group();
    sg.name = st.name || `story_${st.z}`;
    sg.position.y = st.z;
    root.add(sg);

    const H = st.height || 3.0;
    const slabT = st.slabThickness || 0.15;
    const footprint = (st.slabLoops && st.slabLoops.length) ? st.slabLoops : (st.floor || []);

    // 层间楼板 + 室内地坪（采用完整外包络，避免敞开拱门/过厅处地坪缺洞）
    if (!st.roofOnly && footprint.length) {
      const slab = extrude(footprint, slabT, [mats.slab, mats.slab], -slabT + 0.004);
      if (slab) sg.add(slab);
      const finish = flatPolygon(footprint, mats.floor, 0.008);
      if (finish) sg.add(finish);
    }

    // 墙体（地下层外墙封顶于室外地坪以下 0.15m，避免墙顶穿透草坪形成杂乱白线）
    const wallH = st.underground ? Math.max(0.2, Math.min(H, -st.z - 0.15)) : H;
    const { perimeter, interior } = splitWalls(st.walls || [], footprint);
    if (perimeter.length) {
      const p = extrude(perimeter, wallH, [mats.facadeCap, mats.facade], 0);
      if (p) sg.add(p);
    }
    if (interior.length) {
      const p = extrude(interior, wallH, [mats.wallCap, mats.wall], 0);
      if (p) sg.add(p);
    }

    // 楼梯井梯段：本层地坪通往上层（数据来自 stairs.py 的井道检测）
    if (st.stairShafts && st.stairShafts.length) {
      const rise = (si + 1 < stories.length) ? (stories[si + 1].z - st.z) : (st.height || 3);
      for (const shaft of st.stairShafts) {
        const flight = buildStairFlight(shaft, rise, mats.slab);
        if (flight) sg.add(flight);
      }
    }

    // 屋面 / 退台露台盖板（支持多标高屋顶分区 roofDecks；有四坡屋顶时结构底板位于各分区檐口标高）
    const deckY = (st.deckZ !== undefined && st.deckZ !== null) ? st.deckZ : H;
    const decks = (st.roofDecks && st.roofDecks.length)
      ? st.roofDecks
      : (st.roofLoops && st.roofLoops.length ? [{ z: deckY, loops: st.roofLoops }] : []);
    for (const d of decks) {
      const deck = extrude(d.loops, slabT, [mats.slab, mats.slab], d.z);
      if (deck) {
        // extrude 已将 d.z 写入 position.y；roofSlabs 挂在 root 下，需累加楼层世界标高 st.z
        deck.position.y = st.z + d.z;
        deck.userData.storyZ = st.z;
        roofSlabs.add(deck);
      }
    }

    // CAD 屋面线框重建的四坡屋顶 / 平露台网格（非索引化计算面法线，保持斜脊与屋脊硬朗）
    for (const hr of st.hipRoofs || []) {
      let geo = new THREE.BufferGeometry();
      const yOff = (hr.baseZ ?? st.z) - st.z;
      const pos = new Float32Array(hr.positions.length * 3);
      for (let i = 0; i < hr.positions.length; i++) {
        pos[i * 3] = hr.positions[i][0];
        pos[i * 3 + 1] = hr.positions[i][1] + yOff;
        pos[i * 3 + 2] = hr.positions[i][2];
      }
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setIndex(hr.indices);
      geo = geo.toNonIndexed();
      geo.computeVertexNormals();
      const roofMesh = new THREE.Mesh(geo, mats.roof);
      roofMesh.name = `${st.name || 'RF'}_hipRoof`;
      roofMesh.castShadow = true;
      roofMesh.receiveShadow = true;
      sg.add(roofMesh);
    }

    // 退台外沿女儿墙（屋顶层有结构底板 deckZ 时，女儿墙坐落在底板上而非出屋面墙体顶）
    if (st.parapets && st.parapets.length) {
      const ph = st.parapetHeight || 1.05;
      const paraBaseY = (st.deckZ !== undefined && st.deckZ !== null) ? deckY + slabT : H + slabT;
      const para = extrude(st.parapets, ph, [mats.facadeAccent, mats.facade], paraBaseY);
      if (para) sg.add(para);
    }

    // 室内吊顶（与人视镜头联动）
    if (st.ceilings && st.ceilings.length) {
      const ceilY = H - 0.012;
      const c = flatPolygon(st.ceilings, mats.ceiling, ceilY);
      if (c) {
        c.castShadow = false;
        // flatPolygon 已将 ceilY 写入 position.y；ceiling 挂在 root 下，需累加 st.z
        c.position.y = st.z + ceilY;
        ceiling.add(c);
      }
    }

    const op = addOpenings(sg, st.windows, st.doors, H, mats, st.z);
    slidingInfos.push(...op.slidingInfos);
    doorPivots.push(...op.doorPivots);
    addRails(sg, st.rails, mats);

    for (const it of st.furniture || []) {
      sg.add(buildFurniture(it, mats));
    }

    // 分层室内暖光：首层大堂/餐饮重点照明，上部楼层客房暖光在黄昏透出窗户
    if (!st.roofOnly && !st.underground) {
      const labels = (st.labels || []).filter(l => !['阳台', '过道', '上空'].includes(l.text));
      const isGround = Math.abs(st.z) < 0.5;
      let pts = [];
      if (labels.length) {
        if (isGround) {
          // 首层优先照亮主要公共休闲/餐饮/门厅空间，避免均匀抽样漏掉贵宾俱乐部等内室
          const pubKeys = ['贵宾俱乐部', '餐厅', '大堂吧', '阅览室', '休息区', '休息吧', '门厅', '大堂', '茶室'];
          const pubs = labels.filter(l => pubKeys.some(k => l.text.includes(k)) && !/上空|厨|厕|梯/.test(l.text));
          const source = pubs.length >= 3 ? pubs : labels;
          const sorted = [...source].sort((a, b) => a.pos[0] - b.pos[0]);
          const count = Math.min(6, sorted.length);
          for (let k = 0; k < count; k++) {
            pts.push(sorted[Math.floor(((k + 0.5) / count) * sorted.length)]);
          }
        } else {
          const sorted = [...labels].sort((a, b) => a.pos[0] - b.pos[0]);
          const count = Math.min(2, sorted.length);
          for (let k = 0; k < count; k++) {
            pts.push(sorted[Math.floor(((k + 0.5) / count) * sorted.length)]);
          }
        }
      } else if (st.furniture && st.furniture.length) {
        const f = st.furniture[0];
        pts.push({ pos: f.pos, text: '客房' });
      }
      for (const l of pts) {
        const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.20, 0.025, 20), mats.lightDisc.clone());
        disc.position.set(l.pos[0], H - 0.06, l.pos[1]);
        sg.add(disc);
        const pl = new THREE.PointLight('#ffc98a', 0.0, isGround ? 14.0 : 8.0, 1.6);
        pl.position.set(l.pos[0], H - 0.35, l.pos[1]);
        sg.add(pl);
        interiorLights.push({
          light: pl, disc,
          base: isGround ? (/餐|厅|俱乐部|阅览|休息/.test(l.text) ? 14.0 : 9.0) : 5.5,
        });
      }
    }
  }

  // 首层软装与窗帘（仅作用于 z≈0 的首层构件）
  addGroundDecor(scene, root, mats, interiorLights, true);

  return { ceiling, doorPivots, interiorLights, slidingInfos, roofSlabs };
}

function addGroundDecor(scene, root, mats, interiorLights, isMulti = false) {
  const H = scene.meta.wallHeight || 2.8;
  const groundWindows = isMulti
    ? scene.stories.find(s => Math.abs(s.z) < 0.5)?.windows || []
    : scene.windows || [];
  const groundFurniture = isMulti
    ? scene.furniture.filter(f => Math.abs(f.z || 0) < 0.5)
    : scene.furniture || [];

  const coffee = groundFurniture.find(f => f.type === 'coffee_table');
  if (coffee) {
    const rug = flatPolygon(
      [[[coffee.pos[0] - 1.45, coffee.pos[1] - 1.15], [coffee.pos[0] + 1.45, coffee.pos[1] - 1.15],
        [coffee.pos[0] + 1.45, coffee.pos[1] + 1.15], [coffee.pos[0] - 1.45, coffee.pos[1] + 1.15]]],
      mats.rug, 0.014,
    );
    if (rug) root.add(rug);
  }

  // 推拉门内侧亚麻纱帘（贴两侧墙垛，中央通道保持完全敞开）
  for (const s of modelSliders({ windows: groundWindows })) {
    const dx = Math.cos(s.angle), dz = Math.sin(s.angle);
    const L = s.length;
    for (const side of [-1, 1]) {
      const off = side * (L / 2 - 0.28);
      const cx = s.center[0] + dx * off - dz * 0.16;
      const cz = s.center[1] + dz * off + dx * 0.16;
      const cg = new THREE.Group();
      cg.position.set(cx, 0, cz);
      cg.rotation.y = -s.angle;
      for (let f = 0; f < 5; f++) {
        const fold = box(0.11, H - 0.12, 0.05 + (f % 2) * 0.03, mats.curtain, -0.24 + f * 0.12, (H - 0.12) / 2 + 0.04, 0, false);
        cg.add(fold);
      }
      root.add(cg);
    }
  }

  if (!isMulti) {
    // 公寓样板间的角落橄榄树
    const olive = buildPlant(1.15);
    olive.position.set(0.45, 0, 3.15);
    root.add(olive);
  }

  // 沙发上方抽象装饰画（仅公寓样板间；多层酒店沙发朝向各异，避免硬编码挂画悬空）
  const sofa = !isMulti ? groundFurniture.find(f => f.type === 'sofa') : null;
  if (sofa) {
    const art = new THREE.Group();
    art.position.set(sofa.pos[0] - 0.42, 1.68, sofa.pos[1]);
    art.rotation.y = Math.PI / 2;
    art.add(box(1.5, 0.78, 0.035, mats.oak, 0, 0, 0));
    art.add(box(1.42, 0.70, 0.038, mats.ceramic, 0, 0, 0.002));
    const arc = new THREE.Mesh(new THREE.CircleGeometry(0.22, 32, 0, Math.PI), mats.pillowTerra);
    arc.position.set(-0.25, -0.08, 0.024);
    const circle = new THREE.Mesh(new THREE.CircleGeometry(0.12, 32), mats.pillowSage);
    circle.position.set(0.28, 0.10, 0.024);
    const bar = box(0.55, 0.045, 0.006, mats.dark, 0.05, -0.18, 0.024, false);
    art.add(arc, circle, bar);
    root.add(art);
  }

  // 餐桌花艺 + 暖光吊灯（首层最多 4 张餐桌，让贵宾俱乐部/餐厅在黄昏成组亮起）
  const diningTables = groundFurniture.filter(f => f.type === 'dining_table').slice(0, 4);
  for (const dining of diningTables) {
    const [tx, tz] = dining.pos;
    const th = dining.h || 0.75;
    const vase = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.075, 0.22, 16), mats.ceramic);
    vase.position.set(tx - 0.25, th + 0.11, tz - 0.08);
    vase.castShadow = true;
    root.add(vase);
    for (let i = 0; i < 4; i++) {
      const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.28, 6), mats.leaf);
      stem.position.set(tx - 0.25 + (i - 1.5) * 0.02, th + 0.34, tz - 0.08);
      stem.rotation.z = (i - 1.5) * 0.14;
      root.add(stem);
      const bloom = new THREE.Mesh(new THREE.IcosahedronGeometry(0.04, 1), i % 2 ? mats.pillowTerra : mats.ceramic);
      bloom.position.set(tx - 0.25 + (i - 1.5) * 0.055, th + 0.48, tz - 0.08);
      root.add(bloom);
    }
    const bowlPts = [];
    for (let i = 0; i <= 8; i++) {
      const a = (i / 8) * Math.PI * 0.48;
      bowlPts.push(new THREE.Vector2(0.02 + Math.sin(a) * 0.11, 0.02 + (1 - Math.cos(a)) * 0.07));
    }
    const bowl = new THREE.Mesh(new THREE.LatheGeometry(bowlPts, 24), mats.terracotta);
    bowl.position.set(tx + 0.28, th, tz + 0.08);
    bowl.castShadow = true;
    root.add(bowl);
    for (let i = 0; i < 3; i++) {
      const fruit = new THREE.Mesh(new THREE.SphereGeometry(0.032, 12, 10), i === 1 ? mats.pillowSage : mats.pillowTerra);
      fruit.position.set(tx + 0.28 + (i - 1) * 0.04, th + 0.065, tz + 0.08 + (i % 2) * 0.03);
      root.add(fruit);
    }

    const pendantY = isMulti ? 1.95 : 1.72;
    for (const px of [-0.35, 0.35]) {
      const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, H - pendantY, 6), mats.dark);
      cord.position.set(tx + px, (H + pendantY) / 2, tz);
      root.add(cord);
      const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.15, 0.14, 20, 1, true), mats.dark);
      shade.position.set(tx + px, pendantY, tz);
      root.add(shade);
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.055, 16, 12), mats.lightDisc.clone());
      bulb.position.set(tx + px, pendantY - 0.04, tz);
      root.add(bulb);
      const pl = new THREE.PointLight('#ffbe78', 0.0, isMulti ? 5.2 : 4.2, 1.9);
      pl.position.set(tx + px, pendantY - 0.12, tz);
      root.add(pl);
      interiorLights.push({ light: pl, disc: bulb, base: isMulti ? 2.4 : 3.2 });
    }
  }
}

// 楼梯踏步剖面（planTo3D 启发式）：锯齿形剖面沿井道长轴拉伸成单跑梯段。
// v1 为单跑直通梯，run 超 6.8m 截断（井道墙遮挡，视觉无妨）；梯段藏在井道内，穿楼板不外露。
function buildStairFlight(shaft, rise, mat) {
  const { cx, cz, w, d } = shaft;
  const alongX = w >= d;
  const runFull = (alongX ? w : d) - 0.3;
  const run = Math.min(runFull, 6.8);
  const width = Math.min((alongX ? d : w) - 0.2, 2.6);
  if (run < 1.6 || width < 0.9 || rise < 2.0 || rise > 6.0) return null;
  const n = Math.max(4, Math.round(rise / 0.165));
  const tread = run / n;
  const riser = rise / n;
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  for (let i = 0; i < n; i++) {
    s.lineTo(i * tread, (i + 1) * riser);
    s.lineTo((i + 1) * tread, (i + 1) * riser);
  }
  s.lineTo(run, 0);
  s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth: width, bevelEnabled: false, curveSegments: 4 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  if (alongX) {
    mesh.position.set(cx - run / 2, 0, cz - width / 2);
  } else {
    mesh.rotation.y = Math.PI / 2;
    mesh.position.set(cx - width / 2, 0, cz + run / 2);
  }
  return mesh;
}

export function buildSceneGraph(scene) {
  const mats = createMaterials();
  const root = new THREE.Group();
  const H = scene.meta.wallHeight || 2.8;
  const span = Math.max(scene.meta.span[0], scene.meta.span[1]);

  // 场地地面（位于首层室外地坪 -0.45m 与室内 ±0.000 之间）
  const ground = new THREE.Mesh(new THREE.CircleGeometry(span * 3.2, 64), mats.ground);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = scene.stories ? -0.08 : -0.055;
  ground.receiveShadow = true;
  root.add(ground);

  let ceiling = null;
  let doorPivots = [];
  let interiorLights = [];
  let slidingInfos = [];
  let roofSlabs = null;

  if (scene.stories && scene.stories.length) {
    ({ ceiling, doorPivots, interiorLights, slidingInfos, roofSlabs } = buildMultiStory(scene, root, mats));
  } else {
    const floorMesh = flatPolygon(scene.floor, mats.floor, 0.005);
    if (floorMesh) root.add(floorMesh);

    for (const slab of scene.slabs || []) {
      const s = extrude([slab], 0.12, [mats.slab, mats.slab], -0.115);
      if (s) root.add(s);
    }

    const fp = (scene.slabLoops && scene.slabLoops.length) ? scene.slabLoops
      : ((scene.slabs && scene.slabs.length) ? scene.slabs : scene.floor);
    const { perimeter: pWalls, interior: iWalls } = splitWalls(scene.walls, fp);
    if (pWalls.length) { const m = extrude(pWalls, H, [mats.facadeCap, mats.facade]); if (m) root.add(m); }
    if (iWalls.length) { const m = extrude(iWalls, H, [mats.wallCap, mats.wall]); if (m) root.add(m); }

    ceiling = flatPolygon(scene.floor, mats.ceiling, H - 0.015);
    if (ceiling) {
      ceiling.castShadow = false;
      root.add(ceiling);
    }

    const op = addOpenings(root, scene.windows, scene.doors, H, mats, 0);
    slidingInfos = op.slidingInfos;
    doorPivots = op.doorPivots;
    addRails(root, scene.rails, mats);

    for (const it of scene.furniture) {
      root.add(buildFurniture(it, mats));
    }

    const labelPts = (scene.labels || []).filter(l => !['阳台', '过道'].includes(l.text));
    const lightPts = labelPts.length ? labelPts : [{ pos: [0, 0], text: '主空间' }];
    for (const l of lightPts.slice(0, 6)) {
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.18, 0.025, 24), mats.lightDisc.clone());
      disc.position.set(l.pos[0], H - 0.06, l.pos[1]);
      root.add(disc);
      const pl = new THREE.PointLight('#ffc98a', 0.0, 7.5, 1.8);
      pl.position.set(l.pos[0], H - 0.35, l.pos[1]);
      root.add(pl);
      interiorLights.push({ light: pl, disc, base: l.text === '客厅' || l.text === '餐厅' ? 9.0 : 6.0 });
    }

    addGroundDecor(scene, root, mats, interiorLights, false);
  }

  // 室外点缀树：按建筑实际外包络布置，避开主体与远角虚空
  const bLoops = scene.stories
    ? scene.stories.filter(s => !s.underground && !s.roofOnly).flatMap(s => (s.slabLoops && s.slabLoops.length ? s.slabLoops : s.floor || []))
    : (scene.floor || []);
  if (scene.stories && bLoops.length) {
    let mnx = Infinity, mxx = -Infinity, mnz = Infinity, mxz = -Infinity;
    for (const L of bLoops) for (const [x, z] of L) {
      mnx = Math.min(mnx, x); mxx = Math.max(mxx, x);
      mnz = Math.min(mnz, z); mxz = Math.max(mxz, z);
    }
    const inAnyLoop = (x, z) => bLoops.some(L => pointInLoop([x, z], L));
    // 行道树贴近楼体（≥2.5m  clearance）：街景机位在楼外远处，小树贴楼不挡视线；
    // 树冠刻意做小（半径 ~1m），避免 Flux 把近距离大树冠深度渲染成半透明圆盘伪影
    const candidates = [
      [mnx - 4.5, mnz + (mxz - mnz) * 0.25], [mnx - 5.0, mnz + (mxz - mnz) * 0.72],
      [mxx + 4.5, mnz + (mxz - mnz) * 0.30], [mxx + 5.0, mxz - 3.5],
      [mnx + (mxx - mnx) * 0.28, mxz + 4.5], [mnx + (mxx - mnx) * 0.78, mxz + 4.2],
      [mnx + (mxx - mnx) * 0.45, mnz - 4.5],
    ];
    for (const [tx, tz] of candidates) {
      // 距建筑外轮廓至少 2.5m，避免种进露台或门廊
      let tooClose = false;
      for (let r = 0; r < 8 && !tooClose; r++) {
        const a = (r / 8) * Math.PI * 2;
        if (inAnyLoop(tx + Math.cos(a) * 2.5, tz + Math.sin(a) * 2.5)) tooClose = true;
      }
      if (tooClose || inAnyLoop(tx, tz)) continue;
      const tg = new THREE.Group();
      tg.position.set(tx, -0.08, tz);
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.11, 1.9, 8), mats.trunk);
      trunk.position.y = 0.95; trunk.castShadow = true;
      tg.add(trunk);
      const crowns = [[0, 2.6, 0, 1.0], [-0.6, 2.2, 0.25, 0.7], [0.55, 2.3, -0.2, 0.72]];
      for (const [cx, cy, cz, cr] of crowns) {
        const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(cr, 2), mats.leaf);
        crown.position.set(cx, cy, cz);
        crown.scale.set(1, 0.88, 1);
        crown.castShadow = true;
        tg.add(crown);
      }
      root.add(tg);
    }
  } else {
    const treePositions = [
      [-span * 1.05, -span * 0.92], [span * 1.12, -span * 0.98],
      [-span * 0.68, -span * 1.02], [span * 0.32, -span * 1.12],
    ];
    for (const [tx, tz] of treePositions) {
      const tg = new THREE.Group();
      tg.position.set(tx, 0, tz);
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.10, 1.6, 8), mats.trunk);
      trunk.position.y = 0.8; trunk.castShadow = true;
      const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(1.05, 2), mats.leaf);
      crown.position.y = 2.15; crown.scale.set(1, 1.15, 1); crown.castShadow = true;
      tg.add(trunk, crown);
      root.add(tg);
    }
  }

  return {
    root, mats, ceiling, doorPivots, interiorLights, slidingInfos, span,
    height: scene.meta.height || H,
    roofSlabs,
    stories: scene.stories || null,
  };
}
