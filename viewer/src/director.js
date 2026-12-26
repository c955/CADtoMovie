import * as THREE from 'three';

const easeInOut = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const smooth = t => t * t * (3 - 2 * t);
const clamp01 = t => Math.min(1, Math.max(0, t));
const lerp = (a, b, k) => a + (b - a) * k;

export const FILM_DURATION = 60;

function pointInPoly(x, z, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], zi = poly[i][1], xj = poly[j][0], zj = poly[j][1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * 根据白模场景自动编排电影分镜与光影时间线。
 * 遵循人视高度 1.55–1.62m、室内 35–50mm 等效焦段、避免穿墙与家具碰撞的运镜纪律。
 */
export function createDirector(scene, model, camera, lights) {
  const span = model.span;
  const H = scene.meta.wallHeight || 2.8;
  const buildingH = scene.meta.height || H;
  const isMulti = !!(scene.stories && scene.stories.length);
  const onGround = item => Math.abs(item.z || 0) < 0.5;
  const floorLoops = scene.floor || [];
  const furniture = (scene.furniture || []).filter(onGround);
  const groundLabels = (scene.labels || []).filter(onGround);

  const inFloor = (x, z) => floorLoops.length === 0 || floorLoops.some(L => pointInPoly(x, z, L));
  const blocked = (x, z, pad = 0.32) => furniture.some(f => {
    const dx = x - f.pos[0], dz = z - f.pos[1];
    const a = -THREE.MathUtils.degToRad(f.angle || 0);
    const lx = dx * Math.cos(a) - dz * Math.sin(a);
    const lz = dx * Math.sin(a) + dz * Math.cos(a);
    return Math.abs(lx) < f.size[0] / 2 + pad && Math.abs(lz) < f.size[1] / 2 + pad;
  });

  // 墙体碰撞与视线检测：确保人视相机不站进墙体、不与目标之间隔墙取景
  const wallLoops = scene.walls || [];
  const inWall = (x, z) => wallLoops.some(L => pointInPoly(x, z, L));
  const clearSpot = (x, z, pad = 0.38) => inFloor(x, z) && !inWall(x, z) && !blocked(x, z, pad);
  const segmentClear = (x0, z0, x1, z1) => {
    for (let t = 0.08; t < 0.92; t += 0.07) {
      if (inWall(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t)) return false;
    }
    return true;
  };

  // 将墙面法向解析为“朝室外”方向：优先用内外地板测试，开敞门廊则结合朝向与建筑中心判定
  const orientOutward = (ox, oz, nx, nz) => {
    const probe = 1.3;
    const posIn = inFloor(ox + nx * probe, oz + nz * probe);
    const negIn = inFloor(ox - nx * probe, oz - nz * probe);
    if (posIn && !negIn) return [-nx, -nz];
    if (!posIn && !negIn) {
      if (Math.abs(nz) >= 0.3) return nz > 0 ? [nx, nz] : [-nx, -nz];
      return (ox * nx + oz * nz) > 0 ? [nx, nz] : [-nx, -nz];
    }
    return [nx, nz];
  };

  // 入口候选：首层推拉门 + 主入口门（含双扇门/对侧门廊），优先居中、朝南、室内纵深开阔者
  const candidates = [];
  for (const s of (model.slidingInfos || []).filter(onGround)) {
    const ux = Math.cos(s.angle), uz = Math.sin(s.angle);
    let [nx, nz] = orientOutward(s.center[0], s.center[1], -uz, ux);
    const ox = s.center[0] + ux * s.clearLocalX;
    const oz = s.center[1] + ux * s.clearLocalX;
    [nx, nz] = orientOutward(ox, oz, nx, nz);
    const inX = ox - nx * 2.1, inZ = oz - nz * 2.1;
    if (!inFloor(inX, inZ) || blocked(inX, inZ)) continue;
    const len = s.length || 3.2;
    candidates.push({
      score: len * 0.9 - Math.abs(ox) * 0.25 + oz * 0.25 + Math.max(0, nz) * 2.0,
      nx, nz, ox, oz, len,
    });
  }

  const rawDoors = (scene.doors || []).filter(d => d.width >= 0.7 && onGround(d));
  const used = new Set();
  for (let i = 0; i < rawDoors.length; i++) {
    if (used.has(i)) continue;
    const d1 = rawDoors[i];
    let bestJ = -1;
    let bestDist = Infinity;
    for (let j = i + 1; j < rawDoors.length; j++) {
      if (used.has(j)) continue;
      const d2 = rawDoors[j];
      const dx = d2.hinge[0] - d1.hinge[0], dz = d2.hinge[1] - d1.hinge[1];
      const dist = Math.hypot(dx, dz);
      let da = Math.abs(d1.closedAngle - d2.closedAngle) % 360;
      if (da > 180) da = 360 - da;
      // 标准双扇门（0.9~2.6m 对开）或同一南立面宽门廊的两侧门（≤6.5m、近似共线且均朝南开启）
      const isDouble = dist >= 0.9 && dist <= 2.6 && Math.abs(da - 180) < 25;
      const isPorticoPair = dist > 2.6 && dist <= 6.5 && d1.width >= 1.0 && d2.width >= 1.0
        && Math.abs(dz) < 0.8 && Math.abs(dx) > 2.4;
      if ((isDouble || isPorticoPair) && dist < bestDist) { bestJ = j; bestDist = dist; }
    }
    let ox, oz, width, nx, nz;
    if (bestJ >= 0) {
      used.add(bestJ);
      const d2 = rawDoors[bestJ];
      ox = (d1.hinge[0] + d2.hinge[0]) / 2;
      oz = (d1.hinge[1] + d2.hinge[1]) / 2;
      const dx = d2.hinge[0] - d1.hinge[0], dz = d2.hinge[1] - d1.hinge[1];
      const L = Math.hypot(dx, dz) || 1;
      nx = -dz / L; nz = dx / L;
      width = L;
    } else {
      if (d1.width < 0.95) continue;
      const a = THREE.MathUtils.degToRad(d1.closedAngle);
      const ux = Math.cos(a), uz = Math.sin(a);
      ox = d1.hinge[0] + ux * d1.width / 2;
      oz = d1.hinge[1] + uz * d1.width / 2;
      nx = -uz; nz = ux;
      width = d1.width;
    }
    [nx, nz] = orientOutward(ox, oz, nx, nz);
    const inX = ox - nx * 2.1, inZ = oz - nz * 2.1;
    if (!inFloor(inX, inZ) || blocked(inX, inZ, 0.2)) continue;
    candidates.push({
      score: width * 1.5 - Math.abs(ox) * 0.25 + oz * 0.25 + Math.max(0, nz) * 2.2,
      nx, nz, ox, oz, len: width,
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  let pick = candidates[0];

  // 显式入口覆盖（scene.meta.entryOverride）：门弧缺失/自动识别不可靠的图纸，
  // 由建模特配置指定主入口世界坐标与外法向，跳过快照启发式。
  const eo = scene.meta && scene.meta.entryOverride;
  if (eo) pick = { ox: eo.x, oz: eo.z, nx: eo.nx, nz: eo.nz, len: eo.width || 2.4 };

  let entry;
  if (pick) {
    const { ox, oz, nx, nz, len } = pick;
    const bigHall = isMulti && span > 40;
    const outDist = (eo && eo.outside) || 2.3;
    let step = bigHall ? Math.min(14.5, Math.max(6.0, len * 3.6)) : Math.min(3.2, Math.max(2.1, len * 0.72));
    if (bigHall && (!segmentClear(ox, oz, ox - nx * step, oz - nz * step) || blocked(ox - nx * step, oz - nz * step, 0.3))) {
      step = 3.2;
    }
    const lookDist = bigHall ? step + 15.0 : step + 4.2;
    entry = {
      nx, nz,
      outside: new THREE.Vector3(ox + nx * outDist, 1.62, oz + nz * outDist),
      threshold: new THREE.Vector3(ox, 1.60, oz),
      inside: new THREE.Vector3(ox - nx * step, 1.56, oz - nz * step),
      lookInside: new THREE.Vector3(ox - nx * lookDist, bigHall ? 1.35 : 1.18, oz - nz * lookDist),
    };
    if (eo) {
      // 手动指定入口的图纸（门洞由配置强制切出）：
      // 1) 入口轴线直进可能撞门廊内侧墙体（门廊+内厅两道墙格局），
      //    沿立面切向扫描可全程无墙穿越的横向偏移，让推进路径微弯穿过真实门洞；
      // 2) 推进只停到门内浅位，避免纵深擦墙；大堂 reveal（镜头4）仍用深的 inside/lookInside。
      const txv = -nz, tzv = nx;
      let lat = 0;
      for (const cand of [0, 1.4, -1.4, 2.8, -2.8, 4.2, -4.2, 5.6, -5.6, 7.0, -7.0]) {
        const sx = ox - nx * 1.2 + txv * cand, sz = oz - nz * 1.2 + tzv * cand;
        const ex = ox - nx * (step + 5.0) + txv * cand, ez = oz - nz * (step + 5.0) + tzv * cand;
        if (inFloor(ex, ez) && !blocked(ex, ez, 0.3) && segmentClear(sx, sz, ex, ez)) { lat = cand; break; }
      }
      entry.dolly = new THREE.Vector3(ox - nx * 2.6 + txv * lat, 1.58, oz - nz * 2.6 + tzv * lat);
      // 视线同步微弯：否则机位过了门洞、视线仍撞回原轴线上的墙段
      entry.dollyLook = entry.lookInside.clone();
      entry.dollyLook.x += txv * lat * 0.85;
    }
  } else {
    entry = {
      nx: 0, nz: 1,
      outside: new THREE.Vector3(-span * 0.25, 1.62, span * 0.68),
      threshold: new THREE.Vector3(-span * 0.25, 1.60, span * 0.42),
      inside: new THREE.Vector3(-span * 0.18, 1.58, span * 0.2),
      lookInside: new THREE.Vector3(0, 1.32, -span * 0.25),
    };
  }

  // —— 镜头2 · 外立面近景滑行：沿主入口立面切向平移，近距展示洞石挂板与玻璃反射 ——
  // 注意：主入口带深柱廊，相机必须离墙 ≥10m 才能脱出灰空间、看到真正外立面。
  let facadeGlide = null;
  if (pick) {
    const fx = pick.ox, fz = pick.oz, nx = pick.nx, nz = pick.nz;
    const tx = -nz, tz = nx;
    const slide = Math.min(16, Math.max(10, span * 0.15));
    // 显式入口（多为玻璃幕墙/带 canopy 的灰空间）：拉远退高，避免贴墙仰拍一片空墙
    const off = eo ? 22.0 : 13.5;
    const camY = eo ? 2.4 : 3.0;
    const lookY = eo ? 3.8 : 5.0;
    facadeGlide = {
      start: new THREE.Vector3(fx + tx * slide + nx * off, camY, fz + tz * slide + nz * off),
      end: new THREE.Vector3(fx - tx * slide + nx * off, camY, fz - tz * slide + nz * off),
      lookA: new THREE.Vector3(fx + tx * slide * 0.55, lookY, fz + tz * slide * 0.55),
      lookB: new THREE.Vector3(fx - tx * slide * 0.55, lookY, fz - tz * slide * 0.55),
    };
  }

  // —— 行道树让位：模型里自动种的装饰树若挡了「立面滑行/入口推进」的视线走廊，
  //    Flux 会把近距离树冠深度渲染成半透明圆盘伪影 —— 把走廊内的树整棵移除 ——
  {
    const corridors = [];
    if (facadeGlide) {
      const nx = entry.nx, nz = entry.nz;       // 立面外法向（指向相机侧）
      const tx = -nz, tz = nx;
      const g0 = facadeGlide.start, g1 = facadeGlide.end;
      const t0 = g0.x * tx + g0.z * tz, t1 = g1.x * tx + g1.z * tz;
      corridors.push({ nx, nz, tmin: Math.min(t0, t1) - 5, tmax: Math.max(t0, t1) + 5, dBack: -3, dFront: 24 });
    }
    // 入口推进走廊（镜头5/6）：outside → inside 线段两侧各 5m
    {
      const a = entry.outside, b = entry.inside || entry.threshold;
      corridors.push({ seg: [a.x, a.z, b.x, b.z], radius: 5.5 });
    }
    const inCorridor = (x, z) => corridors.some(c => {
      if (c.seg) {
        const [ax, az, bx, bz] = c.seg;
        const dx = bx - ax, dz = bz - az;
        const len2 = dx * dx + dz * dz || 1;
        let u = ((x - ax) * dx + (z - az) * dz) / len2;
        u = Math.max(0, Math.min(1, u));
        const px = ax + u * dx, pz = az + u * dz;
        return Math.hypot(x - px, z - pz) < c.radius;
      }
      const along = x * (-c.nz) + z * c.nx;   // 切向坐标
      const depth = x * c.nx + z * c.nz;      // 法向坐标（与 refDepth 同基准）
      return along >= c.tmin && along <= c.tmax &&
        depth >= (c.refDepth - c.dFront) && depth <= (c.refDepth + c.dBack);
    });
    // 法向深度要用同一参考点比较：补算 refDepth = 滑行线中点的法向坐标
    if (facadeGlide) {
      const c = corridors[0];
      const mx = (facadeGlide.start.x + facadeGlide.end.x) / 2;
      const mz = (facadeGlide.start.z + facadeGlide.end.z) / 2;
      c.refDepth = mx * c.nx + mz * c.nz;
    }
    const toRemove = [];
    model.root.traverse(o => {
      if (o.isMesh && o.geometry?.type === 'IcosahedronGeometry') {
        const p = o.getWorldPosition(new THREE.Vector3());
        if (inCorridor(p.x, p.z)) {
          // 只摘除「整棵装饰树」组（树组是 root 的直接子节点）；
          // 餐桌花艺等 IcosahedronGeometry 散件直接挂在 root 下，o.parent 即 root——
          // 误删会把整个模型摘出场景（farmer 住宅曾因此全帧空白）
          let g = o.parent;
          while (g && g.parent && g.parent !== model.root) g = g.parent;
          if (g && g !== model.root && g.parent === model.root) toRemove.push(g);
        }
      }
    });
    for (const g of new Set(toRemove)) g?.parent?.remove(g);
  }

  // —— 镜头4 · 大堂 reveal：入口内侧缓慢横移 + 扫视纵深 ——
  let lobbyShot = null;
  {
    const inside = entry.inside.clone();
    const look = entry.lookInside.clone();
    const dir = look.clone().sub(inside);
    dir.y = 0;
    const len = dir.length() || 1;
    dir.divideScalar(len);
    const px = -dir.z, pz = dir.x;
    const push = Math.min(2.6, len * 0.3);
    lobbyShot = {
      start: inside.clone().add(new THREE.Vector3(px * 1.4, 0, pz * 1.4)),
      end: inside.clone().add(dir.clone().multiplyScalar(push)).add(new THREE.Vector3(-px * 1.2, 0.04, -pz * 1.2)),
      lookA: look.clone(),
      lookB: look.clone().add(dir.clone().multiplyScalar(2.4)),
    };
  }

  // —— 镜头8 · 纵深推进：从大堂 reveal 终点沿主轴继续深入，穿层门框形成画框套画框 ——
  // 视线随推进持续下压：落幅停在近处地面/家具上，避免尽头撞白墙（纵深尽头几乎都是墙）。
  let depthShot = null;
  {
    const inside = entry.inside.clone();
    const look = entry.lookInside.clone();
    const dir = look.clone().sub(inside);
    dir.y = 0;
    const len = dir.length() || 1;
    dir.divideScalar(len);
    const start = lobbyShot.end.clone();
    let push = Math.min(3.2, len * 0.35);
    while (push > 0.6) {
      const ex = start.x + dir.x * push, ez = start.z + dir.z * push;
      if (clearSpot(ex, ez, 0.3) && segmentClear(start.x, start.z, ex, ez)) break;
      push -= 0.6;
    }
    depthShot = {
      start,
      end: start.clone().add(dir.clone().multiplyScalar(Math.max(push, 0.5))),
      lookA: lobbyShot.lookB.clone(),
      lookB: new THREE.Vector3(
        lobbyShot.lookB.x + dir.x * 1.8,
        Math.max(0.95, lobbyShot.lookB.y - 0.45),
        lobbyShot.lookB.z + dir.z * 1.8,
      ),
    };
  }

  // —— 镜头10 · 入口细节近景（黄昏）：贴门区缓慢横移，石材/金属框材质特写，暖光外溢 ——
  let entryDetail = null;
  if (pick) {
    const fx = pick.ox, fz = pick.oz, nx = pick.nx, nz = pick.nz;
    const tx = -nz, tz = nx;
    const bx = fx + nx * 3.4, bz = fz + nz * 3.4;
    entryDetail = {
      start: new THREE.Vector3(bx + tx * 2.2, 1.50, bz + tz * 2.2),
      end: new THREE.Vector3(bx - tx * 1.8, 1.46, bz - tz * 1.8),
      lookA: new THREE.Vector3(fx + tx * 0.6, 1.32, fz + tz * 0.6),
      lookB: new THREE.Vector3(fx - tx * 0.4, 1.38, fz - tz * 0.4),
    };
  }

  // —— 镜头11+12 · 黄昏外立面拉出 + 收尾大拉远：机位退到切向 ±35° 的斜侧向，
  // 避免正对宽庭院内立面（正对方形庭院 + 高女儿墙 = 满屏墙皮）——
  // 斜 3/4 视角让立面退距内收出透视纵深，屋面与侧翼同时入画 ——
  let duskFacade = null;
  if (pick) {
    const fx = pick.ox, fz = pick.oz, nx = pick.nx, nz = pick.nz;
    // 以入口为轴整体偏航 yaw：方位取 ±(32°~38°) 中不与建筑内庭院正对者
    let yaw = THREE.MathUtils.degToRad(35);
    const rot = (vx, vz, c, s) => [vx * c - vz * s, vx * s + vz * c];
    const dirOf = (c, s, d) => {
      const [rx, rz] = rot(nx, nz, c, s);
      return [rx * d, rz * d];
    };
    // 正对方向（rx,rz）若 8m 内无墙且 24m 内仍无墙 = 宽开敞（内庭院），换另一侧重试
    const facesCourt = (c, s) => {
      const [rx, rz] = rot(nx, nz, c, s);
      for (let d = 8; d <= 24; d += 4) if (inWall(fx + rx * d, fz + rz * d)) return false;
      return true;
    };
    const c0 = Math.cos(yaw), s0 = Math.sin(yaw);
    if (facesCourt(c0, s0) && !facesCourt(c0, -s0)) yaw = -yaw;
    const cy = Math.max(buildingH * 0.45, 9);
    const d1 = 24, d2 = 42;
    const [r1x, r1z] = dirOf(Math.cos(yaw), Math.sin(yaw), d1);
    const [r2x, r2z] = dirOf(Math.cos(yaw), Math.sin(yaw), d2);
    duskFacade = {
      start: new THREE.Vector3(fx + r1x, 5.0, fz + r1z),
      end: new THREE.Vector3(fx + r2x, 13.0, fz + r2z),
      lookA: new THREE.Vector3(fx, cy, fz),
      lookB: new THREE.Vector3(fx * 0.55 + r2x * 0.1, cy * 0.85, fz * 0.55 + r2z * 0.1),
    };
  } else {
    duskFacade = {
      start: new THREE.Vector3(span * 1.35, 9, span * 1.35),
      end: new THREE.Vector3(span * 1.9, 16, span * 1.9),
      lookA: new THREE.Vector3(0, buildingH * 0.4, 0),
      lookB: new THREE.Vector3(0, buildingH * 0.34, 0),
    };
  }

  // —— 镜头12 · 收尾大拉远：沿镜头11 的拉出方向继续升高退远，收纳全楼剪影与场地 ——
  let finale = null;
  {
    const out = duskFacade.end.clone().sub(duskFacade.start);
    out.y = 0;
    const ol = out.length() || 1;
    out.divideScalar(ol);
    const dist = Math.max(span * 0.9, 18);
    finale = {
      start: duskFacade.end.clone(),
      end: duskFacade.end.clone().add(out.multiplyScalar(dist)).setY(Math.max(buildingH * 0.72, duskFacade.end.y + 4)),
      lookA: duskFacade.lookB.clone(),
      lookB: new THREE.Vector3(0, buildingH * 0.3, 0),
    };
  }

  // 镜头三：优先取首层公共休闲/餐饮空间（贵宾俱乐部/餐厅/大堂吧/阅览室/休息区，排除室外露台与后厨、卫生间），
  // 多层建筑下综合评估空间优先级、家具密度、临近窗景与无遮挡机位；无标注时取首层最大餐桌/沙发组合
  const loungeKeys = ['贵宾俱乐部', '餐厅', '大堂吧', '阅览室', '休息区', '休息吧', '休息厅', '茶室', '咖啡', '餐吧', '阅览',
    '大堂', '门厅', '洽谈', '接待', '会议', '展厅'];
  const kwRank = l => {
    const idx = loungeKeys.findIndex(k => l.text.includes(k));
    return idx >= 0 ? 10 - idx * 0.7 : 0;
  };
  // 真外窗识别：沿法向 ±0.9m 探测，必须一侧在建筑外轮廓内、另一侧在轮廓外（排除内隔墙门联窗与封闭井道窗）
  const groundWinsAll = (isMulti ? scene.stories?.find(s => Math.abs(s.z) < 0.5)?.windows : scene.windows) || [];
  const exteriorWindows = [];
  for (const w of groundWinsAll) {
    const nx0 = w.dir[1], nz0 = -w.dir[0];
    const cx = w.center[0], cz = w.center[1];
    const plusIn = inFloor(cx + nx0 * 0.9, cz + nz0 * 0.9);
    const minusIn = inFloor(cx - nx0 * 0.9, cz - nz0 * 0.9);
    if (plusIn === minusIn) continue;
    const sign = plusIn ? -1 : 1;
    const len = w.length || Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
    exteriorWindows.push({
      cx, cz, nx: nx0 * sign, nz: nz0 * sign, ix: -nx0 * sign, iz: -nz0 * sign,
      tx: w.dir[0], tz: w.dir[1], len,
    });
  }
  // 窗与家具是否同室：从窗内侧 0.7m 处到家具中心无实墙阻挡
  const sameRoom = (ew, fx, fz) => segmentClear(ew.cx + ew.ix * 0.7, ew.cz + ew.iz * 0.7, fx, fz);

  let dining = null;
  if (isMulti) {
    let bestRoom = null;
    for (const l of groundLabels) {
      const rank = kwRank(l);
      if (rank <= 0 || /露台|连廊|庭院|上空|厨|厕|梯|井|入口/.test(l.text)) continue;
      const [tx, tz] = l.pos;
      if (!inFloor(tx, tz)) continue; // 排除室外露台/庭院标注
      const cluster = furniture.filter(f => (f.type === 'sofa' || f.type === 'dining_table' || f.type === 'coffee_table' || f.type === 'desk')
        && Math.hypot(f.pos[0] - tx, f.pos[1] - tz) < 7.5);
      let focal = [tx, tz];
      if (cluster.length >= 2) {
        // 按家具占地面积加权，让主桌/主沙发锚定空间中心，避免被零散边几拉偏
        let wSum = 0, sx = 0, sz = 0;
        for (const f of cluster) {
          const wt = Math.max(0.2, f.size[0] * f.size[1]);
          wSum += wt; sx += f.pos[0] * wt; sz += f.pos[1] * wt;
        }
        focal = [sx / wSum, sz / wSum];
      }
      const roomWins = exteriorWindows.filter(ew => Math.hypot(ew.cx - focal[0], ew.cz - focal[1]) < 9.5
        && sameRoom(ew, focal[0], focal[1]));
      const minWin = roomWins.reduce((m, ew) => Math.min(m, Math.hypot(ew.cx - focal[0], ew.cz - focal[1])), 99);
      let hasCam = false;
      for (const r of [3.4, 4.2, 2.6]) {
        for (let deg = 0; deg < 360 && !hasCam; deg += 30) {
          const a = THREE.MathUtils.degToRad(deg);
          const px = focal[0] + Math.cos(a) * r, pz = focal[1] + Math.sin(a) * r;
          if (clearSpot(px, pz) && segmentClear(px, pz, focal[0], focal[1])) hasCam = true;
        }
      }
      if (!hasCam) continue;
      // 黄昏镜头需要真实窗景层次：有同室外窗的房间显著加分，无同室外窗的房间降权
      const extBonus = roomWins.length
        ? 3.2 + Math.min(roomWins.length, 3) * 1.3 + Math.max(0, 10 - minWin) * 0.3
        : -4.5;
      const score = rank + Math.min(cluster.length, 8) * 0.8 + extBonus;
      if (!bestRoom || score > bestRoom.score) bestRoom = { score, label: { ...l, pos: focal } };
    }
    if (bestRoom) dining = bestRoom.label;
  }
  if (!dining) {
    dining = groundLabels.find(l => loungeKeys.some(k => l.text.includes(k))
      && !/上空|厨|厕|梯|井|入口|露台|连廊|庭院/.test(l.text));
  }
  let kitchen = groundLabels.find(l => l.text.includes('厨') && !l.text.includes('上空'));
  if (!dining) {
    dining = groundLabels.find(l => l.text.includes('餐') && !l.text.includes('厨') && !l.text.includes('上空'));
  }
  if (!dining) {
    const tables = furniture
      .filter(f => (f.type === 'dining_table' || f.type === 'sofa') && inFloor(f.pos[0], f.pos[1]))
      .sort((a, b) => (b.size[0] * b.size[1]) - (a.size[0] * a.size[1]));
    const hero = tables[0];
    if (hero) {
      dining = { pos: hero.pos };
      kitchen = { pos: [hero.pos[0] - 0.4, hero.pos[1] - 2.6] };
    }
  }
  if (!dining) {
    dining = { pos: [-span * 0.25, -span * 0.25] };
    kitchen = { pos: [dining.pos[0], dining.pos[1] - 1.2] };
  }
  if (!kitchen || Math.hypot(kitchen.pos[0] - dining.pos[0], kitchen.pos[1] - dining.pos[1]) > 14) {
    kitchen = { pos: [dining.pos[0] + 1.2, dining.pos[1] + 1.8] };
  }

  let shot3Start, shot3End, shot3LookA, shot3LookB;
  if (isMulti) {
    // 在同室真外窗中挑选黄昏窗景：南向/西向加分，北向/东向作为有效备选（不再误选隔壁内隔墙窗）
    const tx0 = dining.pos[0], tz0 = dining.pos[1];
    const winCands = [];
    for (const ew of exteriorWindows) {
      const dist = Math.hypot(ew.cx - tx0, ew.cz - tz0);
      if (dist > 14 || !sameRoom(ew, tx0, tz0)) continue;
      const sunDot = ew.nx * -0.28 + ew.nz * 0.96;
      const score = (sunDot + 1.0) * 1.6 + Math.min(ew.len, 8.0) * 0.45 - dist * 0.22;
      winCands.push({ ...ew, score });
    }
    winCands.sort((a, b) => b.score - a.score);
    let bestWin = null;
    if (winCands.length) {
      // 聚合主窗附近 6m 内同朝向窗群，按窗宽加权求取景锚点
      const seed = winCands[0];
      const cluster = winCands.filter(c => Math.hypot(c.cx - seed.cx, c.cz - seed.cz) < 6.0
        && (c.tx * seed.tx + c.tz * seed.tz) > 0.85);
      const wSum = cluster.reduce((s, c) => s + c.len, 0);
      bestWin = {
        cx: cluster.reduce((s, c) => s + c.cx * c.len, 0) / wSum,
        cz: cluster.reduce((s, c) => s + c.cz * c.len, 0) / wSum,
        ix: seed.ix, iz: seed.iz, tx: seed.tx, tz: seed.tz,
      };
    }
    if (bestWin) {
      const W = bestWin;
      // 房间主家具（最大桌/沙发）长轴方向：沿长轴斜向推进可获得透视缩短，避免短边正视大桌面堵满前景
      let hero = null;
      for (const f of furniture) {
        if (!['dining_table', 'desk', 'coffee_table', 'sofa'].includes(f.type)) continue;
        const d = Math.hypot(f.pos[0] - tx0, f.pos[1] - tz0);
        if (d > 6.5) continue;
        const area = f.size[0] * f.size[1];
        if (!hero || area > hero.area) {
          const ra = THREE.MathUtils.degToRad(f.angle || 0);
          hero = { area, ax: Math.cos(ra), az: Math.sin(ra), elongated: f.size[0] > f.size[1] * 1.25 };
        }
      }
      const rayDepth = (x0, z0, dx, dz, maxD = 14) => {
        for (let d = 0.5; d <= maxD; d += 0.35) {
          if (inWall(x0 + dx * d, z0 + dz * d) || !inFloor(x0 + dx * d, z0 + dz * d)) return d;
        }
        return maxD;
      };
      const validShot = (px, pz, lx, lz) => {
        if (!clearSpot(px, pz, 0.32) || inWall(lx, lz)) return false;
        if (!segmentClear(px, pz, lx, lz)) return false;
        return segmentClear(px, pz, W.cx + W.ix * 0.3, W.cz + W.iz * 0.3);
      };
      let bestPose = null;
      // 同时评估沿窗墙正/反两个切向，择优选取纵深开阔、长轴透视与窗景兼顾的机位
      // 该窗朝外看去的开敞度：窄天井对面的翼楼会在 10m 内挡死视野（只见到对面白墙），
      // 而宽庭院/室外则开敞。开敞度差的方向即使室内评分高也会拍出"窗外一堵白墙"。
      // 注意：必须从窗外 1m 处起测且只以墙体为遮挡——沿地板边界或贴窗墙测会被
      // inFloor 边界/窗墙自身瞬间截断，丧失区分度。
      const wallDepth = (x0, z0, dx, dz, maxD = 24) => {
        for (let d = 1.0; d <= maxD; d += 0.4) if (inWall(x0 + dx * d, z0 + dz * d)) return d;
        return maxD;
      };
      const ox = W.cx + W.ix * 1.0, oz = W.cz + W.iz * 1.0;
      const openDepth = wallDepth(ox, oz, -W.ix, -W.iz);
      const openPenalty = -Math.max(0, 16 - openDepth) * 0.5;
      for (const dirSign of [1, -1]) {
        const tx = W.tx * dirSign, tz = W.tz * dirSign;
        // 视线望向窗墙远端时，画面侧缘穿窗所见即该方向的景象：窄天井方向 6–8m 即撞
        // 对侧翼楼（画面边缘一堵白墙），按方向单独惩罚。
        const latBlocked = wallDepth(ox, oz, -tx, -tz);
        const latPenalty = -Math.max(0, 16 - latBlocked) * 0.75;
        for (const lat of [4.5, 3.9, 5.1, 5.7, 3.2]) {
          for (const depth of [1.9, 1.55, 2.25, 1.25]) {
            const px = W.cx + tx * lat + W.ix * depth;
            const pz = W.cz + tz * lat + W.iz * depth;
            for (const [lookLat, lookDepth] of [[0.8, 0.6], [1.6, 1.0], [0.2, 1.2]]) {
              const lx = W.cx + tx * lookLat + W.ix * lookDepth;
              const lz = W.cz + tz * lookLat + W.iz * lookDepth;
              if (!validShot(px, pz, lx, lz)) continue;
              let dx = lx - px, dz = lz - pz;
              const dl = Math.hypot(dx, dz) || 1;
              dx /= dl; dz /= dl;
              const ex = px + dx * 1.6, ez = pz + dz * 1.6;
              if (!validShot(ex, ez, lx, lz)) continue;
              const ahead = rayDepth(lx, lz, dx, dz);
              if (ahead < 2.2) continue;
              // 窗面可视性：视线与窗墙法向夹角宜在 20°~65°（既见窗外天空，又见室内纵深）
              const inc = Math.abs(dx * W.ix + dz * W.iz);
              const obliquity = 1.0 - Math.min(1.0, Math.abs(inc - 0.42) / 0.58);
              // 长桌长轴对齐度
              const align = hero && hero.elongated ? Math.abs(dx * hero.ax + dz * hero.az) : 0.5;
              // 主家具需位于画面中心附近（偏角 < 35°）
              const fx = tx0 - px, fz = tz0 - pz;
              const fl = Math.hypot(fx, fz) || 1;
              const focalDot = (fx * dx + fz * dz) / fl;
              if (focalDot < 0.72) continue;
              // 轻微避开贴脸立柱：视线两侧 2m 内若贴墙则减分，鼓励开阔框景
              const sideClear = inWall(px + dx * 1.4 + tz * 0.9, pz + dz * 1.4 + tx * 0.9) ? -0.8 : 0;
              const score = Math.min(ahead, 10) * 0.32 + align * 2.4 + obliquity * 1.5 + focalDot * 1.2 - depth * 0.12 + sideClear + openPenalty + latPenalty;
              if (!bestPose || score > bestPose.score) {
                bestPose = {
                  score,
                  start: new THREE.Vector3(px, 1.55, pz),
                  end: new THREE.Vector3(ex, 1.52, ez),
                  lookA: new THREE.Vector3(lx, 1.40, lz),
                  lookB: new THREE.Vector3(lx + dx * 0.8, 1.30, lz + dz * 0.8),
                };
              }
            }
          }
        }
      }
      if (bestPose) {
        shot3Start = bestPose.start;
        shot3End = bestPose.end;
        shot3LookA = bestPose.lookA;
        shot3LookB = bestPose.lookB;
      }
      // 次选：退到家具后方朝窗推进
      if (!shot3Start) {
        let vx = tx0 - W.cx, vz = tz0 - W.cz;
        const vl = Math.hypot(vx, vz);
        if (vl > 0.8) { vx /= vl; vz /= vl; } else { vx = W.ix; vz = W.iz; }
        for (const back of [4.2, 3.4, 2.8, 2.3]) {
          let done = false;
          for (const side of [0, 1.2, -1.2, 2.0, -2.0]) {
            const px = tx0 + vx * back - vz * side;
            const pz = tz0 + vz * back + vx * side;
            if (!validShot(px, pz, W.cx, W.cz)) continue;
            shot3Start = new THREE.Vector3(px, 1.55, pz);
            shot3End = new THREE.Vector3(px - vx * 0.85, 1.52, pz - vz * 0.85);
            shot3LookA = new THREE.Vector3(W.cx, 1.22, W.cz);
            shot3LookB = new THREE.Vector3(W.cx + vx * 0.6, 1.28, W.cz + vz * 0.6);
            done = true;
            break;
          }
          if (done) break;
        }
      }
    }
    if (!shot3Start) {
      // 无合适窗景时围绕目标在 3.5m 半径环上采样安全机位（必须与目标同室、无墙阻挡），优先东北侧朝西南取景
      const tx = tx0, tz = tz0;
      let best = null;
      for (let deg = 0; deg < 360; deg += 20) {
        const a = THREE.MathUtils.degToRad(deg);
        const r = 3.5;
        const px = tx + Math.cos(a) * r, pz = tz + Math.sin(a) * r;
        const mx = tx + Math.cos(a) * r * 0.5, mz = tz + Math.sin(a) * r * 0.5;
        if (!clearSpot(px, pz) || inWall(mx, mz) || !segmentClear(px, pz, tx, tz)) continue;
        const score = Math.cos(a) * 0.8 - Math.sin(a) * 0.9;
        if (!best || score > best.score) best = { score, a, px, pz };
      }
      if (best) {
        const ux = Math.cos(best.a), uz = Math.sin(best.a);
        shot3Start = new THREE.Vector3(tx + ux * 4.3, 1.55, tz + uz * 4.3);
        shot3End = new THREE.Vector3(tx + ux * 2.9, 1.52, tz + uz * 2.9);
        if (!clearSpot(shot3Start.x, shot3Start.z, 0.25)) shot3Start.copy(shot3End);
        shot3LookA = new THREE.Vector3(tx, 1.08, tz);
        shot3LookB = new THREE.Vector3(tx - ux * 2.2, 1.05, tz - uz * 2.2);
      } else {
        shot3Start = new THREE.Vector3(tx + 2.6, 1.55, tz + 2.6);
        shot3End = new THREE.Vector3(tx + 1.8, 1.52, tz + 1.8);
        shot3LookA = new THREE.Vector3(tx, 1.08, tz);
        shot3LookB = new THREE.Vector3(kitchen.pos[0], 1.10, kitchen.pos[1]);
      }
    }
  } else {
    let walkwayX = dining.pos[0] + 1.85;
    if (blocked(walkwayX, dining.pos[1] + 3.2) && !blocked(dining.pos[0] - 1.85, dining.pos[1] + 3.2)) {
      walkwayX = dining.pos[0] - 1.85;
    }
    shot3Start = new THREE.Vector3(walkwayX, 1.55, dining.pos[1] + 3.6);
    shot3End = new THREE.Vector3(walkwayX, 1.55, dining.pos[1] + 2.2);
    shot3LookA = new THREE.Vector3(dining.pos[0] - 0.5, 1.12, dining.pos[1] + 0.6);
    shot3LookB = new THREE.Vector3(kitchen.pos[0] - 0.4, 1.15, kitchen.pos[1] + 1.1);
  }

  // ———— 单层「装修图」室内分镜：门扇缺失的装修图（door=0、落地窗=墙洞），
  // 室外只有开场收尾 4 镜，8 镜室内逐房展示（客厅→茶室→酒吧→神龛→主卧→书房→黄昏玻璃）。
  // 每个房间机位用 clearSpot+segmentClear 搜索；任何一个房间找不到安全机位就整体回退旧分镜。————
  const ssRooms = (scene.labels || []).filter(l => /客厅|餐|卧|书房|儿童|酒吧|水吧|神龛/.test(l.text));
  let ss = null;
  let ssFail = '';
  // stories.length===1（单层包装成 stories 格式，如装修图重建地坪的场景）也按单层分镜处理
  const ssSingle = (!isMulti || (scene.stories && scene.stories.length === 1));
  if (ssSingle && ssRooms.length >= 4 && entry) {
    const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
    const roomFocal = (labelPos, types) => {
      const near = furniture.filter(f => Math.hypot(f.pos[0] - labelPos[0], f.pos[1] - labelPos[1]) < 4.5);
      const typed = types ? near.filter(f => types.includes(f.type)) : near;
      const use = typed.length ? typed : near;
      if (!use.length) return labelPos.slice();
      let w = 0, sx = 0, sz = 0;
      for (const f of use) {
        const wt = Math.max(0.2, f.size[0] * f.size[1]);
        w += wt; sx += f.pos[0] * wt; sz += f.pos[1] * wt;
      }
      return [sx / w, sz / w];
    };
    // azDeg：绕焦点的机位方位角（0=东 90=南 180=西 -90=北），按各房墙洞朝向给偏好
    const findPose = (fx, fz, azPrefs, radii = [2.9, 2.4, 3.5, 2.0]) => {
      for (const rr of radii) {
        for (const deg of azPrefs) {
          const a = THREE.MathUtils.degToRad(deg);
          const px = fx + Math.cos(a) * rr, pz = fz + Math.sin(a) * rr;
          if (!clearSpot(px, pz, 0.34)) continue;
          if (!segmentClear(px, pz, fx, fz)) continue;
          return V3(px, 1.56, pz);
        }
      }
      return null;
    };
    const labelPos = t => (ssRooms.find(l => l.text.includes(t)) || {}).pos;
    const shots = [];
    const ok = (name, focal, azPrefs, lookY = 1.12, fov = 42, strafeDeg = 0) => {
      const st = findPose(focal[0], focal[1], azPrefs);
      if (!st) { ssFail += ` ${name}:no-pose@${focal.map(v => v.toFixed(1))}`; return false; }
      const en = st.clone();
      if (strafeDeg) {
        const a = THREE.MathUtils.degToRad(strafeDeg);
        en.x += Math.cos(a) * 1.15; en.z += Math.sin(a) * 1.15;
        if (!clearSpot(en.x, en.z, 0.3)) en.copy(st);
      }
      const lookA = V3(focal[0], lookY, focal[1]);
      const lookB = V3(focal[0], lookY + 0.05, focal[1]);
      shots.push({ start: st, end: en, lookA, lookB, fov });
      return true;
    };
    const P = {};
    P.living = labelPos('客厅') || [-4.6, -5.3];
    // 客厅取南翼那枚（北翼另有一枚）
    const southLiv = ssRooms.filter(l => l.text.includes('客厅')).sort((a, b) => a.pos[1] - b.pos[1])[0];
    if (southLiv) P.living = southLiv.pos;
    P.livingF = roomFocal(P.living, ['sofa', 'dining_table', 'coffee_table']);
    P.teaF = roomFocal([-1.0, -5.3]);
    P.barF = [-5.3, 0.05];
    P.shrineF = [-2.9, 1.55];
    P.master = labelPos('主卧室') || [-3.27, 4.75];
    P.masterF = roomFocal(P.master, ['bed']);
    P.study = labelPos('书房') || [-9.66, 3.72];
    P.studyF = roomFocal(P.study, ['desk', 'sofa', 'chair']);

    let good = true;
    // S5 客厅 reveal：从 hall 一侧看沙发/餐桌组团，横移
    good &= ok('living', P.livingF, [90, 65, 115, 45], 1.10, 42, 160);
    // S6 茶室（东南房）：daybed+茶几组团
    good &= ok('tea', P.teaF, [80, 55, 105, 30], 1.05, 42, 150);
    // 固定机位（量过真实墙线/家具坐标，findPose 的环搜在这些小房间会贴脸或穿墙）
    const fixed = (name, cx, cz, lx, ly, lz, fov = 44, drift = 0.3) => {
      const st = V3(cx, 1.55, cz);
      if (!clearSpot(cx, cz, 0.3)) { ssFail += ` ${name}:not-clear`; return false; }
      const en = st.clone();
      en.x += drift * 0.5; en.z -= drift * 0.4;
      if (!clearSpot(en.x, en.z, 0.3)) en.copy(st);
      shots.push({ start: st, end: en, lookA: V3(lx, ly, lz), lookB: V3(lx + 0.1, ly + 0.04, lz), fov });
      return true;
    };
    // S7 酒吧：西南斜看吧台——台面纵深 + 后墙层次（Flux 阶段上吧台皮肤）
    good &= fixed('bar', -6.7, -1.05, -5.1, 1.05, 0.7, 46);
    // S8 神龛：水吧条带内正视神龛墙（白模无龛体几何，居中 flat 墙留给 Flux 摆神案）
    good &= fixed('shrine', -2.25, -0.85, -2.15, 1.2, 1.0, 42);
    // S9 主卧：东南角斜看套房——北玻璃 + 东侧案几 + 门洞暖光（避开餐桌正面 slab）
    good &= fixed('master', -0.95, 3.8, -2.3, 0.95, 6.0, 48);
    // S10 书房：从房间北侧隔段看南——边桌 + 通往别处的门洞纵深（东北角斜视角受共面墙楔形纹影响）
    good &= fixed('study', -9.66, 6.0, -9.66, 1.1, 3.9, 46);
    // S11 黄昏北玻璃：v1 机位（橙红暮光在画面右侧，暖灯反射——多轮迭代里最好的一版）
    const duskCam = V3(-4.1, 1.58, 6.55);
    const duskOk = clearSpot(duskCam.x, duskCam.z, 0.3);
    if (!duskOk) ssFail += ' dusk:not-clear';
    good &= duskOk;
    if (good) {
      ss = {
        living: shots[0], tea: shots[1], bar: shots[2],
        shrine: shots[3], master: shots[4], study: shots[5],
        dusk: {
          start: duskCam, end: duskCam.clone().add(V3(0.35, 0.02, -0.6)),
          lookA: V3(-4.1, 1.5, 9.6), lookB: V3(-3.4, 1.28, 9.2), fov: 44,
        },
      };
    }
  }

  const daySky = new THREE.Color('#d2dce2'); // 雾/背景：淡蓝灰，远处读作天色而非奶灰
  const duskSky = new THREE.Color('#1b2434');
  const daySkyTop = new THREE.Color('#4a7fc2'); // 深天蓝（光与立面互动的主角：玻璃可反）
  const duskSkyTop = new THREE.Color('#131b2c');
  const daySkyBottom = new THREE.Color('#f2ddb8'); // 暖地平线
  const duskSkyBottom = new THREE.Color('#d97544');
  const daySun = new THREE.Color('#fff3e2');
  const duskSun = new THREE.Color('#ff9548');
  const dayHemiSky = new THREE.Color('#dce8f5');
  const duskHemiSky = new THREE.Color('#3a4c6e');
  const tmpColor = new THREE.Color();
  const state = { lastDusk: 0 };

  function placeSpherical(tgt, dist, azDeg, elDeg) {
    const az = THREE.MathUtils.degToRad(azDeg);
    const el = THREE.MathUtils.degToRad(elDeg);
    camera.position.set(
      tgt.x + Math.sin(az) * Math.cos(el) * dist,
      tgt.y + Math.sin(el) * dist,
      tgt.z + Math.cos(az) * Math.cos(el) * dist,
    );
    camera.up.set(0, 1, 0);
    camera.lookAt(tgt);
  }

  function update(t, options = {}) {
    const time = clamp01(t / FILM_DURATION) * FILM_DURATION;
    let dusk = 0;

    // 十二镜头时间线（60s，每镜 5s，与写实化 Wan 单段 121 帧/5s 一一对应）。
    // 多层（酒店/贵宾楼）：白天航拍→环绕→低空进场→立面横移→入口前缓推→穿门→大堂→纵深
    //   →黄昏窗景→入口细节→立面亮灯→收尾拉远（8 室外 + 4 室内）。
    // 单层装修图（ss）：室内为主——航拍→环绕→降到门口→穿门→客厅→茶室→酒吧→神龛
    //   →主卧→书房→黄昏北玻璃→室外收尾（4 室外 + 8 室内）。
    if (time < 5) {
      // ---- 镜头 1：航拍建立（高空缓推 + 微环绕，收纳完整体量） ----
      const k = easeInOut(time / 5);
      const tgt = new THREE.Vector3(0, isMulti ? buildingH * 0.22 : 0.25, isMulti ? 0 : -0.25);
      const big = span > 30;
      placeSpherical(tgt, span * (big ? (isMulti ? 1.62 : 1.58) : 2.45), lerp(26, 48, k), lerp(36, 30, k));
      camera.fov = big ? 32 : 25;
      dusk = 0;
    } else if (time < 10) {
      // ---- 镜头 2：环绕下降（接续镜头1 的方位角，高度/距离同步压向场地） ----
      const k = easeInOut((time - 5) / 5);
      const tgt = new THREE.Vector3(0, isMulti ? buildingH * 0.22 : 0.25, isMulti ? 0 : -0.25);
      const big = span > 30;
      const dist = span * lerp(big ? (isMulti ? 1.62 : 1.58) : 2.45, big ? 1.15 : 1.8, k);
      placeSpherical(tgt, dist, lerp(48, 72, k), lerp(30, 19, k));
      camera.fov = 34;
      dusk = lerp(0, 0.06, smooth(k));
    } else if (time < 15) {
      // ---- 镜头 3：低空进场（从环绕末点直线压到主入口外点位，视线从建筑中心
      //      逐渐摇到门洞深处——为下一镜穿门铺垫。ss 分支终点即门口） ----
      const k = easeInOut((time - 10) / 5);
      const tgt = new THREE.Vector3(0, isMulti ? buildingH * 0.22 : 0.25, isMulti ? 0 : -0.25);
      const big = span > 30;
      const azE = THREE.MathUtils.degToRad(72), elE = THREE.MathUtils.degToRad(19);
      const dE = span * (big ? 1.15 : 1.8);
      const from = new THREE.Vector3(
        tgt.x + Math.sin(azE) * Math.cos(elE) * dE,
        tgt.y + Math.sin(elE) * dE,
        tgt.z + Math.cos(azE) * Math.cos(elE) * dE,
      );
      const to = ss ? entry.outside : (facadeGlide ? facadeGlide.start : from.clone().multiplyScalar(0.7).setY(3.0));
      camera.position.copy(from.lerp(to, k));
      // 视线前段锁建筑中心、末段摇到主立面/门洞：降落过程带「发现入口」的引导感
      const glideMid = ss
        ? entry.threshold.clone().lerp(entry.dollyLook || entry.lookInside, 0.45)
        : (facadeGlide ? facadeGlide.lookA.clone().lerp(facadeGlide.lookB, 0.35) : tgt);
      const look = tgt.clone().lerp(glideMid, smooth(Math.min(1, k * 1.25)));
      camera.up.set(0, 1, 0);
      camera.lookAt(look);
      camera.fov = ss ? lerp(30, 40, k) : lerp(30, 36, k);
      dusk = lerp(0.06, 0.18, smooth(k));
    } else if (time < 20) {
      if (ss) {
        // ---- 镜头 4（单层）：人视推进，穿过折叠玻璃门进入客厅 ----
        const k = easeInOut((time - 15) / 5);
        const p0 = entry.outside, p1 = entry.threshold, p2 = entry.dolly || entry.inside;
        const a = p0.clone().lerp(p1, k);
        const b = p1.clone().lerp(p2, k);
        camera.position.copy(a.lerp(b, k));
        const look = (entry.dollyLook || entry.lookInside).clone();
        look.x -= Math.sin(k * Math.PI) * 0.35;
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = lerp(40, 43, k);
        dusk = lerp(0.18, 0.32, smooth(k));
      } else {
        // ---- 镜头 4：外立面近景滑行（低机位横移，挂板/玻璃反射/入口 canopy） ----
        const k = easeInOut((time - 15) / 5);
        if (facadeGlide) {
          camera.position.lerpVectors(facadeGlide.start, facadeGlide.end, k);
          const look = facadeGlide.lookA.clone().lerp(facadeGlide.lookB, k);
          camera.up.set(0, 1, 0);
          camera.lookAt(look);
        } else {
          // 无门洞/立面识别失败时的兜底：环绕缓慢下降，避免 null 崩帧
          const tgt = new THREE.Vector3(0, isMulti ? buildingH * 0.22 : 0.25, isMulti ? 0 : -0.25);
          const dist = span * lerp(1.8, 1.5, k);
          placeSpherical(tgt, dist, lerp(60, 78, k), lerp(12, 9, k));
        }
        camera.fov = lerp(34, 40, k);
        dusk = lerp(0.14, 0.26, smooth(k));
      }
    } else if (time < 25 && ss) {
      // ---- 镜头 5：客厅 reveal（hall 一侧看沙发/餐桌组团，缓慢横移） ----
      const k = easeInOut((time - 20) / 5);
      camera.position.lerpVectors(ss.living.start, ss.living.end, k);
      const look = ss.living.lookA.clone().lerp(ss.living.lookB, smooth(k));
      camera.up.set(0, 1, 0);
      camera.lookAt(look);
      camera.fov = ss.living.fov;
      dusk = lerp(0.32, 0.40, smooth(k));
    } else if (time < 25) {
      // ---- 镜头 5：入口前缓推（斜向走位：从入口斜前方 8m 沿微弧线滑到正门外点位，
      //      避免中轴正视一堵平墙 5 秒；视线同步扫过门面落到门内深处） ----
      const k = easeInOut((time - 20) / 5);
      const txv = -entry.nz, tzv = entry.nx;
      const pStart = entry.outside.clone().add(new THREE.Vector3(entry.nx * 6.5 + txv * 3.2, 0.05, entry.nz * 6.5 + tzv * 3.2));
      const pMid = entry.outside.clone().add(new THREE.Vector3(entry.nx * 3.0 - txv * 0.8, 0.02, entry.nz * 3.0 - tzv * 0.8));
      const mid = pStart.clone().lerp(pMid, k);
      camera.position.copy(mid.lerp(entry.outside, k * k));
      const lookFar = (entry.dollyLook || entry.lookInside).clone();
      const look = entry.threshold.clone().lerp(lookFar, smooth(k));
      camera.up.set(0, 1, 0);
      camera.lookAt(look);
      camera.fov = 38;
      dusk = lerp(0.26, 0.42, smooth(k));
    } else if (time < 30) {
      if (ss) {
        // ---- 镜头 6：茶室（东南房 daybed/茶几组团） ----
        const k = easeInOut((time - 25) / 5);
        camera.position.lerpVectors(ss.tea.start, ss.tea.end, k);
        const look = ss.tea.lookA.clone().lerp(ss.tea.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = ss.tea.fov;
        dusk = lerp(0.40, 0.47, smooth(k));
      } else {
        // ---- 镜头 6：人视推进，穿过主入口进入室内 ----
        const k = easeInOut((time - 25) / 5);
        const p0 = entry.outside, p1 = entry.threshold, p2 = entry.dolly || entry.inside;
        const a = p0.clone().lerp(p1, k);
        const b = p1.clone().lerp(p2, k);
        const pos = a.lerp(b, k);
        camera.position.copy(pos);
        const look = (entry.dollyLook || entry.lookInside).clone();
        look.x -= Math.sin(k * Math.PI) * 0.35;
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = lerp(38, 42, k); // 约 35–40mm 等效
        dusk = lerp(0.42, 0.55, smooth(k));
      }
    } else if (time < 35) {
      if (ss) {
        // ---- 镜头 7：酒吧（沿吧台纵深看西） ----
        const k = easeInOut((time - 30) / 5);
        camera.position.lerpVectors(ss.bar.start, ss.bar.end, k);
        const look = ss.bar.lookA.clone().lerp(ss.bar.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = ss.bar.fov;
        dusk = lerp(0.47, 0.55, smooth(k));
      } else {
        // ---- 镜头 7：大堂 reveal（缓慢横移 + 扫视纵深，室内暖灯渐起） ----
        const k = easeInOut((time - 30) / 5);
        camera.position.lerpVectors(lobbyShot.start, lobbyShot.end, k);
        const look = lobbyShot.lookA.clone().lerp(lobbyShot.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = 40;
        dusk = lerp(0.55, 0.66, smooth(k));
      }
    } else if (time < 40) {
      if (ss) {
        // ---- 镜头 8：神龛 + 水吧（龛位特写纵深） ----
        const k = easeInOut((time - 35) / 5);
        camera.position.lerpVectors(ss.shrine.start, ss.shrine.end, k);
        const look = ss.shrine.lookA.clone().lerp(ss.shrine.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = ss.shrine.fov;
        dusk = lerp(0.55, 0.63, smooth(k));
      } else {
        // ---- 镜头 8：纵深推进（沿主轴穿入，画框套画框） ----
        const k = easeInOut((time - 35) / 5);
        camera.position.lerpVectors(depthShot.start, depthShot.end, k);
        const look = depthShot.lookA.clone().lerp(depthShot.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = 40;
        dusk = lerp(0.66, 0.76, smooth(k));
      }
    } else if (time < 45) {
      if (ss) {
        // ---- 镜头 9：主卧（床组 reveal） ----
        const k = easeInOut((time - 40) / 5);
        camera.position.lerpVectors(ss.master.start, ss.master.end, k);
        const look = ss.master.lookA.clone().lerp(ss.master.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = ss.master.fov;
        dusk = lerp(0.63, 0.72, smooth(k));
      } else {
        // ---- 镜头 9：黄昏室内窗景（蓝调亮灯，光从窗外暖橙涌进来） ----
        const k = easeInOut((time - 40) / 5);
        camera.position.copy(shot3Start.clone().lerp(shot3End, k));
        const look = shot3LookA.clone().lerp(shot3LookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = 42;
        dusk = lerp(0.76, 0.9, smooth(k));
      }
    } else if (time < 50) {
      if (ss) {
        // ---- 镜头 10：书房（书桌+沙发） ----
        const k = easeInOut((time - 45) / 5);
        camera.position.lerpVectors(ss.study.start, ss.study.end, k);
        const look = ss.study.lookA.clone().lerp(ss.study.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = ss.study.fov;
        dusk = lerp(0.72, 0.80, smooth(k));
      } else {
        // ---- 镜头 10：入口细节近景（材质特写，暖光外溢，蓝调时刻） ----
        const k = easeInOut((time - 45) / 5);
        camera.position.lerpVectors(entryDetail.start, entryDetail.end, k);
        const look = entryDetail.lookA.clone().lerp(entryDetail.lookB, k);
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = 44;
        dusk = lerp(0.9, 1.0, smooth(k));
      }
    } else if (time < 55) {
      if (ss) {
        // ---- 镜头 11：黄昏主卧北玻璃（室内暗下来，暖灯亮起，视线越过玻璃收庭院暮色） ----
        const k = easeInOut((time - 50) / 5);
        camera.position.lerpVectors(ss.dusk.start, ss.dusk.end, k);
        const look = ss.dusk.lookA.clone().lerp(ss.dusk.lookB, smooth(k));
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = ss.dusk.fov;
        dusk = lerp(0.82, 0.95, smooth(k));
      } else {
        // ---- 镜头 11：黄昏外立面亮灯 + 缓缓升高拉出（窗内暖光透出） ----
        const k = easeInOut((time - 50) / 5);
        camera.position.lerpVectors(duskFacade.start, duskFacade.end, k);
        const look = duskFacade.lookA.clone().lerp(duskFacade.lookB, k);
        camera.up.set(0, 1, 0);
        camera.lookAt(look);
        camera.fov = 36;
        dusk = 1.0;
      }
    } else {
      // ---- 镜头 12：收尾大拉远（沿拉出方向续升退远，全楼剪影 + 场地灯光） ----
      const k = easeInOut((time - 55) / 5);
      camera.position.lerpVectors(finale.start, finale.end, k);
      const look = finale.lookA.clone().lerp(finale.lookB, k);
      camera.up.set(0, 1, 0);
      camera.lookAt(look);
      camera.fov = 32;
      dusk = 1.0;
    }

    if (options.forceDusk !== undefined) dusk = options.forceDusk;
    if (options.freezeDusk === 0) dusk = 0;
    state.lastDusk = dusk;

    // 轴测/外立面/黄昏外拉镜头隐藏吊顶，人视室内镜头（穿门后至黄昏室内镜结束）显示吊顶。
    // 单层装修图：16.5s 穿门后显示，55.0s 室外收尾前隐藏；多层沿用 24.4–44.4 窗口。
    if (model.ceiling) model.ceiling.visible = ss ? (time >= 16.5 && time < 55.0) : (time >= 24.4 && time < 44.4);

    // ---- 灯光与氛围随时间线联动（西南午后侧光勾勒体量，随后沉入西南低空黄昏） ----
    const sunAz = THREE.MathUtils.degToRad(lerp(-38, -46, dusk));
    const sunEl = THREE.MathUtils.degToRad(lerp(27, 6, dusk));
    const sunDist = span * 2.2;
    lights.sun.position.set(
      Math.sin(sunAz) * Math.cos(sunEl) * sunDist,
      Math.sin(sunEl) * sunDist + 2.0,
      Math.cos(sunAz) * Math.cos(sunEl) * sunDist,
    );
    lights.sun.intensity = lerp(4.1, 1.2, dusk);
    lights.sun.color.copy(tmpColor.copy(daySun).lerp(duskSun, dusk));

    lights.hemi.intensity = lerp(0.58, 0.32, dusk);
    lights.hemi.color.copy(tmpColor.copy(dayHemiSky).lerp(duskHemiSky, dusk));
    lights.amb.intensity = lerp(0.12, 0.10, dusk);
    // IBL 环境：黄昏同步衰减；有 HDRI 时在白天/黄昏两张天空间切换（玻璃真实反射天空）
    if (lights.env) {
      lights.env.environmentIntensity = lerp(0.32, 0.12, dusk);
      if (lights.envDay && lights.envDusk) lights.env.environment = dusk > 0.5 ? lights.envDusk : lights.envDay;
    }

    if (lights.background) {
      lights.background.copy(tmpColor.copy(daySky).lerp(duskSky, dusk));
    }
    if (lights.skyUniforms) {
      lights.skyUniforms.topColor.value.copy(tmpColor.copy(daySkyTop).lerp(duskSkyTop, dusk));
      lights.skyUniforms.bottomColor.value.copy(tmpColor.copy(daySkyBottom).lerp(duskSkyBottom, dusk));
    }
    lights.fog.color.copy(tmpColor.copy(daySky).lerp(duskSky, dusk));
    const fogK = Math.max(1, span / 24);
    const duskFogK = Math.sqrt(fogK);
    // 白天雾推远（减霾、天空透出来）；黄昏保留适度雾距以托出窗灯氛围
    lights.fog.near = lerp(Math.max(62 * fogK, span * 3.6), 24 * duskFogK, dusk);
    lights.fog.far = lerp(Math.max(205 * fogK, span * 8.2), 80 * duskFogK, dusk);

    for (const { light, disc, base } of model.interiorLights) {
      light.intensity = base * dusk;
      disc.material.emissiveIntensity = 1.8 * dusk;
    }

    // 门扇在镜头 5 缓推前提前开启（21.8s–25.2s）：镜头 5 静帧（t=22.5）上
    // 门已半开、暖光外溢，也给 Wan「门在靠近时打开」的运动提示；
    // 相机 ~27.5s 到达门洞时门已全开
    const doorK = options.doorsOpen !== undefined
      ? options.doorsOpen
      : smooth(clamp01((time - 21.8) / 3.4));
    for (const d of model.doorPivots) {
      d.pivot.rotation.y = -(d.closedRad + d.openRad * doorK);
    }

    camera.updateProjectionMatrix();
  }

  return { update, duration: FILM_DURATION, entry, dining, shot3Start, shot3End, shot3LookA, shot3LookB, lobbyShot, depthShot, entryDetail, facadeGlide, duskFacade, finale, state, ss, ssFail: ssFail || null, _clearSpot: clearSpot };
}
