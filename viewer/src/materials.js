import * as THREE from 'three';

// 可复现的伪随机数（保证每次打开与逐帧渲染贴图完全一致）
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCanvas(size = 512) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return [c, c.getContext('2d')];
}

function toTex(canvas, { srgb = false, repeat = [1, 1], aniso = 8 } = {}) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat[0], repeat[1]);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = aniso;
  return tex;
}

// 1. 自然橡木地板（2m × 2m 一循环，8 块 0.25m 宽长条板，低对比度错缝与细腻木纹）
function createOakTextures() {
  const S = 1024;
  const [c, ctx] = makeCanvas(S);
  const [rc, rctx] = makeCanvas(S);
  const rand = mulberry32(42);
  const COLS = 8;
  const plankW = S / COLS;

  for (let col = 0; col < COLS; col++) {
    const offset = (col % 3) * (S / 6);
    for (let row = -1; row < 3; row++) {
      const y0 = row * (S * 0.75) + offset;
      const baseL = 63 + rand() * 3.5;
      const grad = ctx.createLinearGradient(col * plankW, 0, (col + 1) * plankW, 0);
      grad.addColorStop(0, `hsl(31, 34%, ${baseL - 1.2}%)`);
      grad.addColorStop(0.5, `hsl(32, 38%, ${baseL + 1.2}%)`);
      grad.addColorStop(1, `hsl(30, 32%, ${baseL - 1}%)`);
      ctx.fillStyle = grad;
      ctx.fillRect(col * plankW, y0, plankW, S * 0.75);

      const rv = 150 + rand() * 18;
      rctx.fillStyle = `rgb(${rv}, ${rv}, ${rv})`;
      rctx.fillRect(col * plankW, y0, plankW, S * 0.75);

      // 纵向木纹丝
      for (let g = 0; g < 26; g++) {
        const gx = col * plankW + rand() * plankW;
        ctx.strokeStyle = `hsla(27, 36%, ${baseL - 10 - rand() * 8}%, ${0.05 + rand() * 0.08})`;
        ctx.lineWidth = 0.6 + rand() * 1.4;
        ctx.beginPath();
        ctx.moveTo(gx, y0);
        for (let yy = 0; yy <= S * 0.75; yy += 32) {
          ctx.lineTo(gx + Math.sin(yy * 0.012 + g) * 2.5 + (rand() - 0.5) * 1.5, y0 + yy);
        }
        ctx.stroke();
      }
      // 细腻板缝
      ctx.fillStyle = 'rgba(74, 54, 38, 0.32)';
      ctx.fillRect(col * plankW, y0, plankW, 1.6);
      ctx.fillRect(col * plankW, y0, 1.4, S * 0.75);
    }
  }
  return {
    map: toTex(c, { srgb: true, repeat: [0.5, 0.5] }),
    roughnessMap: toTex(rc, { repeat: [0.5, 0.5] }),
  };
}

// 2. 微水泥 / 矿物涂料墙面（细腻颗粒凹凸）
function createPlasterTextures() {
  const S = 512;
  const [c, ctx] = makeCanvas(S);
  const [bc, bctx] = makeCanvas(S);
  const rand = mulberry32(7);
  ctx.fillStyle = '#efece6';
  ctx.fillRect(0, 0, S, S);
  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, S, S);
  const img = ctx.getImageData(0, 0, S, S);
  const bimg = bctx.getImageData(0, 0, S, S);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (rand() - 0.5) * 9;
    img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
    const bn = 128 + (rand() - 0.5) * 28;
    bimg.data[i] = bimg.data[i + 1] = bimg.data[i + 2] = bn;
  }
  ctx.putImageData(img, 0, 0);
  bctx.putImageData(bimg, 0, 0);
  return {
    map: toTex(c, { srgb: true, repeat: [0.8, 0.8] }),
    bumpMap: toTex(bc, { repeat: [0.8, 0.8] }),
  };
}

// 3. 洞石 / 浅纹大理石（餐桌与厨房台面）
function createTravertineTextures() {
  const S = 512;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(99);
  ctx.fillStyle = '#ddd2c0';
  ctx.fillRect(0, 0, S, S);
  for (let i = 0; i < 26; i++) {
    const y = rand() * S;
    ctx.strokeStyle = `hsla(34, 22%, ${52 + rand() * 22}%, ${0.08 + rand() * 0.14})`;
    ctx.lineWidth = 1 + rand() * 6;
    ctx.beginPath();
    ctx.moveTo(0, y);
    for (let x = 0; x <= S; x += 24) {
      ctx.lineTo(x, y + Math.sin(x * 0.012 + i) * 10 + (rand() - 0.5) * 6);
    }
    ctx.stroke();
  }
  return { map: toTex(c, { srgb: true, repeat: [1, 1] }) };
}

// 4. 织物（亚麻 / 羊羔绒经纬织纹）
function createFabricTextures(hex, seed = 11) {
  const S = 256;
  const [c, ctx] = makeCanvas(S);
  const [bc, bctx] = makeCanvas(S);
  const base = new THREE.Color(hex);
  const r = Math.round(base.r * 255), g = Math.round(base.g * 255), b = Math.round(base.b * 255);
  const rand = mulberry32(seed);
  ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
  ctx.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y += 3) {
    for (let x = 0; x < S; x += 3) {
      const v = (rand() - 0.5) * 26;
      ctx.fillStyle = `rgba(${Math.max(0, Math.min(255, r + v))}, ${Math.max(0, Math.min(255, g + v))}, ${Math.max(0, Math.min(255, b + v))}, 0.7)`;
      ctx.fillRect(x, y, 2, 2);
    }
  }
  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y += 4) {
    for (let x = 0; x < S; x += 4) {
      const v = 108 + rand() * 40;
      bctx.fillStyle = `rgb(${v}, ${v}, ${v})`;
      bctx.fillRect(x + ((y / 4) % 2) * 2, y, 2, 2);
    }
  }
  return {
    map: toTex(c, { srgb: true, repeat: [2, 2] }),
    bumpMap: toTex(bc, { repeat: [2, 2] }),
  };
}

// 5. 胡桃木（茶几）与自然橡木（橱柜 / 餐椅 / 门）
function createWoodTextures(c0, c1, c2, seed = 23) {
  const S = 512;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(seed);
  const grad = ctx.createLinearGradient(0, 0, S, 0);
  grad.addColorStop(0, c0);
  grad.addColorStop(0.5, c1);
  grad.addColorStop(1, c2);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, S, S);
  for (let i = 0; i < 64; i++) {
    const x = rand() * S;
    ctx.strokeStyle = `hsla(25, 34%, ${16 + rand() * 24}%, ${0.08 + rand() * 0.14})`;
    ctx.lineWidth = 0.7 + rand() * 2.0;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    for (let y = 0; y <= S; y += 32) {
      ctx.lineTo(x + Math.sin(y * 0.01 + i) * 4, y);
    }
    ctx.stroke();
  }
  return { map: toTex(c, { srgb: true, repeat: [1.5, 1.5] }) };
}

// 6. 编织地毯（米驼色 + 几何细边）
function createRugTexture() {
  const S = 512;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(77);
  ctx.fillStyle = '#c9b8a2';
  ctx.fillRect(0, 0, S, S);
  for (let i = 0; i < 9000; i++) {
    const v = (rand() - 0.5) * 30;
    ctx.fillStyle = `rgba(${201 + v}, ${184 + v}, ${162 + v}, 0.5)`;
    ctx.fillRect(rand() * S, rand() * S, 2, 3);
  }
  ctx.strokeStyle = 'rgba(110, 92, 74, 0.45)';
  ctx.lineWidth = 10;
  ctx.strokeRect(22, 22, S - 44, S - 44);
  ctx.strokeStyle = 'rgba(235, 226, 212, 0.5)';
  ctx.lineWidth = 3;
  ctx.strokeRect(38, 38, S - 76, S - 76);
  const tex = toTex(c, { srgb: true });
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  return { map: tex };
}

// 7. 室外草地 / 微地形景观地面（航拍镜头用，柔和橄榄绿 + 暖土色）
function createLandscapeTexture() {
  const S = 1024;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(2024);
  ctx.fillStyle = '#9aa385';
  ctx.fillRect(0, 0, S, S);
  for (let i = 0; i < 140; i++) {
    const x = rand() * S, y = rand() * S, r = 30 + rand() * 120;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    const hue = 65 + rand() * 35;
    g.addColorStop(0, `hsla(${hue}, ${16 + rand() * 14}%, ${48 + rand() * 16}%, 0.35)`);
    g.addColorStop(1, `hsla(${hue}, 20%, 50%, 0)`);
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  return { map: toTex(c, { srgb: true, repeat: [6, 6] }) };
}

// 8. 暖色洞石 / 石灰华外立面：米黄基色 + 细腻矿物颗粒 + 大尺度横向叠砌色带 + 淡挂板分缝。
//    比纯白灰泥更「有材质」，在夕阳下会呈现暖金光泽，是光与立面互动的主角。
function createFacadeTexture() {
  const S = 1024;
  const [c, ctx] = makeCanvas(S);
  const [rc, rctx] = makeCanvas(S);
  const rand = mulberry32(303);

  // 底色：暖奶白洞石，带轻微横向渐变（石材层理，避免「纸箱棕」）
  const base = ctx.createLinearGradient(0, 0, 0, S);
  base.addColorStop(0, '#e2d6ba');
  base.addColorStop(0.5, '#d9ccae');
  base.addColorStop(1, '#dfd3b8');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, S, S);

  // 细腻矿物颗粒
  const img = ctx.getImageData(0, 0, S, S);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (rand() - 0.5) * 16;
    img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n * 0.85;
  }
  ctx.putImageData(img, 0, 0);

  // 大尺度柔和色带：横向（叠砌层理感）+ 竖向（挂板分格感），中低对比、宽渐变
  for (let i = 0; i < 9; i++) {
    const x = rand() * S;
    const w = 70 + rand() * 180;
    const g = ctx.createLinearGradient(x - w, 0, x + w, 0);
    const dl = (rand() - 0.5) * 26;
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.5, `rgba(96,80,52,${Math.abs(dl) / 255})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - w, 0, w * 2, S);
  }
  for (let i = 0; i < 6; i++) {
    const y = rand() * S;
    const h = 40 + rand() * 100;
    const g = ctx.createLinearGradient(0, y - h, 0, y + h);
    const dl = (rand() - 0.5) * 20;
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.5, `rgba(96,80,52,${Math.abs(dl) / 255})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, y - h, S, h * 2);
  }

  // 淡挂板分缝（低对比，任何尺度下都读作大面积石材拼缝）
  ctx.strokeStyle = 'rgba(110, 92, 62, 0.20)';
  ctx.lineWidth = 1.6;
  for (let i = 1; i < 4; i++) { const x = i * (S / 4) + (rand() - 0.5) * 26; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, S); ctx.stroke(); }
  for (let i = 1; i < 3; i++) { const y = i * (S / 3) + (rand() - 0.5) * 34; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(S, y); ctx.stroke(); }

  // 粗糙度：中灰颗粒 + 分缝略深，呈现洞石哑光质感
  rctx.fillStyle = '#8a8a8a';
  rctx.fillRect(0, 0, S, S);
  const rimg = rctx.getImageData(0, 0, S, S);
  for (let i = 0; i < rimg.data.length; i += 4) {
    const n = 120 + (rand() - 0.5) * 44;
    rimg.data[i] = rimg.data[i + 1] = rimg.data[i + 2] = n;
  }
  rctx.putImageData(rimg, 0, 0);
  rctx.strokeStyle = '#6c6c6c';
  rctx.lineWidth = 2.2;
  for (let i = 1; i < 4; i++) { const x = i * (S / 4); rctx.beginPath(); rctx.moveTo(x, 0); rctx.lineTo(x, S); rctx.stroke(); }

  return {
    map: toTex(c, { srgb: true, repeat: [0.12, 0.12] }),
    roughnessMap: toTex(rc, { repeat: [0.12, 0.12] }),
  };
}

export function createPbrLibrary() {
  const oak = createOakTextures();
  const plaster = createPlasterTextures();
  const stone = createTravertineTextures();
  const walnut = createWoodTextures('#4c3424', '#5f432e', '#432c1e', 23);
  const oakWood = createWoodTextures('#9a764f', '#ad885e', '#8f6c46', 24);
  const sofaFabric = createFabricTextures('#cfc4b4', 11);
  const cushionFabric = createFabricTextures('#e6dfd3', 12);
  const terraFabric = createFabricTextures('#b87a5e', 13);
  const sageFabric = createFabricTextures('#8d9a84', 14);
  const rug = createRugTexture();
  const landscape = createLandscapeTexture();
  const facade = createFacadeTexture();

  const std = (opts) => new THREE.MeshStandardMaterial(opts);

  const lib = {
    wall: std({ color: '#ffffff', map: plaster.map, bumpMap: plaster.bumpMap, bumpScale: 0.012, roughness: 0.92 }),
    // 外立面：暖白石灰石挂板（细腻颗粒 + 大尺度色带 + 哑光粗糙度）
    facade: std({ color: '#ffffff', map: facade.map, roughnessMap: facade.roughnessMap, roughness: 0.55, envMapIntensity: 0.22 }),
    facadeCap: std({ color: '#cfc8ba', roughness: 0.9 }),
    facadeAccent: std({ color: '#45403a', roughness: 0.34, metalness: 0.66, envMapIntensity: 0.6 }),
    ceiling: std({ color: '#f7f4ee', roughness: 0.96, side: THREE.DoubleSide }),
    wallCap: std({ color: '#c9c4ba', roughness: 0.95 }),
    sillStone: std({ color: '#f4f2ee', map: stone.map, roughness: 0.35 }),
    floor: std({ color: '#ffffff', map: oak.map, roughnessMap: oak.roughnessMap, roughness: 0.85, envMapIntensity: 0.7 }),
    slab: std({ color: '#b9b4ab', roughness: 0.88 }),
    roof: std({ color: '#8d867b', map: plaster.map, bumpMap: plaster.bumpMap, bumpScale: 0.01, roughness: 0.9 }),
    ground: std({ color: '#ffffff', map: landscape.map, roughness: 0.98 }),
    frame: std({ color: '#2c3036', roughness: 0.32, metalness: 0.85 }),
    // 幕墙玻璃：白天高反射天空（envMapIntensity 上调，暮色靠 scene.environmentIntensity 同步衰减），
    // 半透明可透出室内；Cycles 侧由 tune_materials 强制 transmission=1 做物理透射。
    glass: new THREE.MeshPhysicalMaterial({
      color: '#cfe4ef', roughness: 0.035, metalness: 0.0,
      transparent: true, opacity: 0.30, side: THREE.DoubleSide, depthWrite: false,
      clearcoat: 0.55, clearcoatRoughness: 0.06, envMapIntensity: 0.62,
    }),
    curtain: std({
      color: '#f6f1e8', roughness: 0.95, transparent: true, opacity: 0.68,
      side: THREE.DoubleSide, depthWrite: false,
    }),
    door: std({ color: '#ffffff', map: oakWood.map, roughness: 0.55 }),
    fabric: std({ color: '#ffffff', map: sofaFabric.map, bumpMap: sofaFabric.bumpMap, bumpScale: 0.015, roughness: 0.96 }),
    fabricLight: std({ color: '#ffffff', map: cushionFabric.map, bumpMap: cushionFabric.bumpMap, bumpScale: 0.015, roughness: 0.95 }),
    pillowTerra: std({ color: '#ffffff', map: terraFabric.map, bumpMap: terraFabric.bumpMap, bumpScale: 0.015, roughness: 0.95 }),
    pillowSage: std({ color: '#ffffff', map: sageFabric.map, bumpMap: sageFabric.bumpMap, bumpScale: 0.015, roughness: 0.95 }),
    wood: std({ color: '#ffffff', map: walnut.map, roughness: 0.48 }),
    oak: std({ color: '#ffffff', map: oakWood.map, roughness: 0.6 }),
    marble: std({ color: '#ffffff', map: stone.map, roughness: 0.28, envMapIntensity: 0.9 }),
    cabinet: std({ color: '#e4ddd0', roughness: 0.7 }),
    ceramic: std({ color: '#f6f7f8', roughness: 0.18 }),
    dark: std({ color: '#2e3238', roughness: 0.42, metalness: 0.7 }),
    rug: std({ color: '#ffffff', map: rug.map, roughness: 1.0 }),
    leaf: std({ color: '#6f8463', roughness: 0.85 }),
    leafLight: std({ color: '#8ba276', roughness: 0.85 }),
    trunk: std({ color: '#6e5a48', roughness: 0.9 }),
    terracotta: std({ color: '#a86f52', roughness: 0.85 }),
    lightDisc: std({
      color: '#fff8ec', emissive: '#ffcf8f', emissiveIntensity: 0.0, roughness: 0.4,
    }),
  };

  // 写入语义名称，便于 GLB 导出后在 Blender 中按材质类型精确调整
  for (const [name, mat] of Object.entries(lib)) mat.name = name;
  return lib;
}
