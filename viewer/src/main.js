import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

import { buildSceneGraph } from './model.js';
import { createDirector, FILM_DURATION } from './director.js';

const Q = new URLSearchParams(location.search);
const SHOT = Q.has('shot');
if (SHOT) document.body.classList.add('shot');

const sceneUrl = Q.get('scene') || '/output/scene.json';
const stage = document.getElementById('stage');

const renderer = new THREE.WebGLRenderer({
  antialias: false,
  powerPreference: 'high-performance',
  preserveDrawingBuffer: true,
});
const DPR = SHOT ? 1 : Math.min(window.devicePixelRatio || 1, 1.75);
renderer.setPixelRatio(DPR);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 0.95;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#e7e4de');
scene.fog = new THREE.Fog('#e7e4de', 60, 140);

// HDRI 天空（Poly Haven CC0）：白天 / 黄昏各一张，供玻璃与 PBR 材质真实反射天空。
// 加载失败回退到程序化 RoomEnvironment，保证离线/无素材时仍能渲染。
const pmrem = new THREE.PMREMGenerator(renderer);
let envDay = null, envDusk = null;
try {
  const rgbe = new RGBELoader();
  const [hdrDay, hdrDusk] = await Promise.all([
    rgbe.loadAsync('assets/sky/day.hdr'),
    rgbe.loadAsync('assets/sky/dusk.hdr'),
  ]);
  hdrDay.mapping = THREE.EquirectangularReflectionMapping;
  hdrDusk.mapping = THREE.EquirectangularReflectionMapping;
  envDay = pmrem.fromEquirectangular(hdrDay).texture;
  envDusk = pmrem.fromEquirectangular(hdrDusk).texture;
} catch (e) {
  console.warn('[sky] HDRI 加载失败，回退程序化环境:', e);
}
const fallbackEnv = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environment = envDay || fallbackEnv;
scene.environmentIntensity = 0.28;
pmrem.dispose();

// 程序化昼夜渐变天穹（随导演时间线从午后晴空过渡到黄昏蓝调）
const skyUniforms = {
  topColor: { value: new THREE.Color('#7ea5cb') },
  bottomColor: { value: new THREE.Color('#f2e7d8') },
  offset: { value: 0.02 },
  exponent: { value: 0.75 },
};
const skyDome = new THREE.Mesh(
  new THREE.SphereGeometry(180, 32, 16),
  new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: /* glsl */`
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform vec3 topColor;
      uniform vec3 bottomColor;
      uniform float offset;
      uniform float exponent;
      varying vec3 vWorldPos;
      void main() {
        float h = normalize(vWorldPos).y;
        float k = pow(max(0.0, h + offset), exponent);
        gl_FragColor = vec4(mix(bottomColor, topColor, clamp(k, 0.0, 1.0)), 1.0);
      }
    `,
  }),
);
skyDome.renderOrder = -10;
scene.add(skyDome);

const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.08, 260);
camera.position.set(14, 12, 16);

// ---------- 灯光 ----------
const hemi = new THREE.HemisphereLight('#dce8f5', '#cfc7ba', 1.15);
scene.add(hemi);
const amb = new THREE.AmbientLight('#ffffff', 0.35);
scene.add(amb);

const sun = new THREE.DirectionalLight('#fff3e2', 3.4);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.bias = -0.00035;
sun.shadow.normalBias = 0.02;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 90;
scene.add(sun);
scene.add(sun.target);

// ---------- 后期：GTAO 环境光遮蔽 ----------
const composer = new EffectComposer(
  renderer,
  new THREE.WebGLRenderTarget(
    Math.floor(window.innerWidth * DPR),
    Math.floor(window.innerHeight * DPR),
    { type: THREE.HalfFloatType, samples: SHOT ? 4 : 2 },
  ),
);
composer.setSize(window.innerWidth, window.innerHeight);
composer.addPass(new RenderPass(scene, camera));
const gtao = new GTAOPass(scene, camera, window.innerWidth, window.innerHeight);
gtao.output = GTAOPass.OUTPUT.Default;
gtao.blendIntensity = 1.0;
gtao.updateGtaoMaterial({
  radius: 0.38,
  distanceExponent: 1.4,
  thickness: 1.2,
  distanceFallOff: 1.0,
  scale: 1.1,
  samples: 16,
});
gtao.updatePdMaterial({ radius: 6, lumaPhi: 8, depthPhi: 2.5, normalPhi: 3.5 });
composer.addPass(gtao);

// NaN 清洗：退化三角形/极值高光可能产生个别 NaN 像素，Bloom 多级模糊会把单点 NaN
// 扩散成全屏黑色矩形（1080p 特定机位曾整帧 85% 变黑）。在进 Bloom 前把 NaN/Inf 置零并限幅。
const nanScrub = new ShaderPass(new THREE.ShaderMaterial({
  uniforms: { tDiffuse: { value: null } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `
    varying vec2 vUv;
    uniform sampler2D tDiffuse;
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      if (isnan(c.r) || isnan(c.g) || isnan(c.b) || isinf(c.r) || isinf(c.g) || isinf(c.b)) c = vec4(0.0);
      gl_FragColor = clamp(c, vec4(0.0), vec4(64.0));
    }`,
}));
composer.addPass(nanScrub);

// 微光晕：阈值设于线性 HDR 2.0（位于 AgX 映射之前），仅黄昏灯泡与太阳高光溢出，避免白色墙面整体泛光发灰
const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.28, 0.50, 2.0);
composer.addPass(bloom);
composer.addPass(new OutputPass());

// 电影级调色与柔和暗角（在 sRGB 输出后处理）
const CinematicGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    vignette: { value: 0.24 },
    saturation: { value: 1.04 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform float vignette;
    uniform float saturation;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      float luma = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
      c.rgb = mix(vec3(luma), c.rgb, saturation);
      // 高光微暖、阴影微青橙对比
      c.rgb += vec3(0.012, 0.004, -0.008) * smoothstep(0.45, 1.0, luma);
      c.rgb += vec3(-0.006, 0.002, 0.012) * (1.0 - smoothstep(0.0, 0.45, luma));
      // 椭圆柔和暗角
      vec2 p = (vUv - 0.5) * vec2(1.0, 0.86);
      float vig = 1.0 - vignette * smoothstep(0.28, 0.78, dot(p, p) * 1.65);
      c.rgb *= vig;
      gl_FragColor = c;
    }
  `,
};
const gradePass = new ShaderPass(CinematicGradeShader);
composer.addPass(gradePass);

function fitShadow(span) {
  const r = span * 0.95;
  Object.assign(sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 1, far: span * 6 });
  sun.shadow.camera.updateProjectionMatrix();
}

// ---------- 载入场景 ----------
const res = await fetch(sceneUrl);
if (!res.ok) throw new Error(`无法加载场景文件: ${sceneUrl} (${res.status})`);
const sceneData = await res.json();
const model = buildSceneGraph(sceneData);
scene.add(model.root);
camera.far = Math.max(260, model.span * 8); // 大跨度总图/宾馆需更远裁剪面
camera.updateProjectionMatrix();
fitShadow(model.span);

const lights = { sun, hemi, amb, background: scene.background, fog: scene.fog, skyUniforms, env: scene, envDay, envDusk };
const director = createDirector(sceneData, model, camera, lights);
director.update(0);

document.getElementById('projectTitle').textContent = sceneData.meta.project || '建筑白模';
document.getElementById('projectSub').textContent =
  `${sceneData.meta.span[0]}m × ${sceneData.meta.span[1]}m · 层高 ${sceneData.meta.wallHeight}m · ${sceneData.stats.windows} 窗 / ${sceneData.stats.doors} 门`;
document.getElementById('scrub').max = String(FILM_DURATION);
document.getElementById('durationLabel').textContent = `${FILM_DURATION.toFixed(1)}s`;
document.getElementById('loader').classList.add('done');

// ---------- 交互控制 ----------
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.6, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.495;
controls.enabled = false;

let playing = false;
let playStart = 0;
let playOffset = 0;
let manualTime = 0;
let overrideDusk;
let overrideDoors;
let orbitMode = false;

const btnPlay = document.getElementById('btnPlay');
const scrub = document.getElementById('scrub');
const timeLabel = document.getElementById('timeLabel');

function stopPlayback() {
  playing = false;
  controls.enabled = !orbitMode ? false : true;
  btnPlay.textContent = '▶ 播放漫游影片';
}

btnPlay.addEventListener('click', () => {
  if (playing) {
    manualTime = playOffset + (performance.now() - playStart) / 1000;
    stopPlayback();
  } else {
    orbitMode = false;
    controls.enabled = false;
    playOffset = manualTime >= FILM_DURATION ? 0 : manualTime;
    playStart = performance.now();
    playing = true;
    btnPlay.textContent = '⏸ 暂停';
  }
});

scrub.addEventListener('input', () => {
  stopPlayback();
  orbitMode = false;
  controls.enabled = false;
  manualTime = Number(scrub.value);
  director.update(manualTime, { forceDusk: overrideDusk, doorsOpen: overrideDoors });
  composer.render();
});

document.getElementById('btnMode').addEventListener('click', () => {
  stopPlayback();
  orbitMode = !orbitMode;
  controls.enabled = orbitMode;
  if (orbitMode) {
    const sp = model.span;
    camera.position.set(sp * 1.1, sp * 1.15, sp * 1.3);
    camera.fov = 32;
    camera.updateProjectionMatrix();
    controls.target.set(0, 0.4, 0);
    controls.update();
  }
});

document.getElementById('btnDoors').addEventListener('click', () => {
  overrideDoors = overrideDoors === 1 ? 0 : 1;
  director.update(manualTime, { forceDusk: overrideDusk, doorsOpen: overrideDoors });
  composer.render();
});

document.getElementById('btnLight').addEventListener('click', () => {
  overrideDusk = overrideDusk === 1 ? 0 : 1;
  document.body.classList.toggle('night', overrideDusk === 1);
  director.update(manualTime, { forceDusk: overrideDusk, doorsOpen: overrideDoors });
  composer.render();
});

window.addEventListener('keydown', e => {
  if (e.code === 'Space') {
    e.preventDefault();
    document.getElementById('btnLight').click();
  } else if (e.key.toLowerCase() === 'h') {
    document.body.classList.toggle('clean');
  }
});

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
  gtao.setSize(window.innerWidth, window.innerHeight);
  if (!playing && !orbitMode) composer.render();
});

// ---------- 确定性逐帧渲染 API（供无头 Chrome 出片调用） ----------
window.__c2m = {
  ready: true,
  duration: FILM_DURATION,
  THREE,
  renderer,
  meta: sceneData.meta,
  stats: sceneData.stats,
  camera,
  director,
  model,
  lights,
  scene,
  composer,
  renderFrame(t) {
    playing = false;
    controls.enabled = false;
    director.update(t);
    document.body.classList.toggle('night', t > 24);
    composer.render();
    return true;
  },
  renderCustom() {
    playing = false;
    controls.enabled = false;
    composer.render();
    return true;
  },
  captureCanvas() {
    return renderer.domElement.toDataURL('image/png');
  },
  raycast(nx = 0, ny = 0) {
    const rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2(nx, ny), camera);
    return rc.intersectObject(model.root, true).slice(0, 4).map(hit => ({
      name: hit.object.name || hit.object.type,
      mat: hit.object.material?.name || '',
      point: hit.point.toArray().map(v => Number(v.toFixed(3))),
      dist: Number(hit.distance.toFixed(3)),
    }));
  },
  async exportForBlender(t) {
    playing = false;
    controls.enabled = false;
    director.update(t);
    document.body.classList.toggle('night', t > 10.2);
    composer.render();

    const exporter = new GLTFExporter();
    const glb = await exporter.parseAsync(model.root, {
      binary: true,
      onlyVisible: true,
      maxTextureSize: 1024,
    });
    const bytes = new Uint8Array(glb);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }

    const camDir = camera.getWorldDirection(new THREE.Vector3());
    const camTarget = camera.position.clone().add(camDir);
    return {
      time: t,
      glbBase64: btoa(binary),
      camera: {
        position: camera.position.toArray(),
        target: camTarget.toArray(),
        up: camera.up.toArray(),
        fov: camera.fov,
        aspect: camera.aspect,
      },
      lights: {
        sunPosition: sun.position.toArray(),
        sunTarget: sun.target.position.toArray(),
        sunColor: `#${sun.color.getHexString()}`,
        sunIntensity: sun.intensity,
        hemiColor: `#${hemi.color.getHexString()}`,
        hemiGroundColor: `#${hemi.groundColor.getHexString()}`,
        hemiIntensity: hemi.intensity,
        ambientIntensity: amb.intensity,
        skyTop: `#${skyUniforms.topColor.value.getHexString()}`,
        skyBottom: `#${skyUniforms.bottomColor.value.getHexString()}`,
        fogColor: `#${scene.fog.color.getHexString()}`,
      },
      interiorLights: model.interiorLights.map(({ light, base }) => ({
        // 室内灯是各层 story group 的子节点，position 为层内局部坐标；多层必须取世界坐标
        position: light.getWorldPosition(new THREE.Vector3()).toArray(),
        color: `#${light.color.getHexString()}`,
        intensity: light.intensity,
        base,
        distance: light.distance,
      })),
      stats: sceneData.stats,
    };
  },
  // 导出整片时间线：几何只导一次（t=13.3 门全开、吊顶可见、黄昏吊灯发光），逐帧导出相机/灯光
  async exportForBlenderFilm(opts = {}) {
    const fps = opts.fps || 24;
    const frames = opts.frames || Math.round(FILM_DURATION * fps);

    director.update(FILM_DURATION - 0.05);
    composer.render();
    const exporter = new GLTFExporter();
    const glb = await exporter.parseAsync(model.root, {
      binary: true,
      onlyVisible: true,
      maxTextureSize: 1024,
    });
    const bytes = new Uint8Array(glb);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }

    const lightsStatic = {
      interiorLights: model.interiorLights.map(({ light, base }) => ({
        position: light.getWorldPosition(new THREE.Vector3()).toArray(),
        color: `#${light.color.getHexString()}`,
        distance: light.distance,
        base,
      })),
    };

    const timeline = [];
    for (let i = 0; i < frames; i++) {
      const t = i / fps;
      director.update(t);
      const camDir = camera.getWorldDirection(new THREE.Vector3());
      const camTarget = camera.position.clone().add(camDir);
      timeline.push({
        t: Number(t.toFixed(4)),
        interior: t >= 12 && t < 28,
        dusk: Number((director.state?.lastDusk ?? 0).toFixed(3)),
        camera: {
          position: camera.position.toArray(),
          target: camTarget.toArray(),
          fov: camera.fov,
        },
        sun: {
          position: sun.position.toArray(),
          target: sun.target.position.toArray(),
          color: `#${sun.color.getHexString()}`,
          intensity: sun.intensity,
        },
        hemi: { intensity: hemi.intensity, color: `#${hemi.color.getHexString()}` },
        ambient: { intensity: amb.intensity },
        sky: {
          top: `#${skyUniforms.topColor.value.getHexString()}`,
          bottom: `#${skyUniforms.bottomColor.value.getHexString()}`,
        },
        interiorIntensity: model.interiorLights.map(({ light }) => light.intensity),
      });
    }

    return {
      glbBase64: btoa(binary),
      meta: {
        duration: FILM_DURATION, fps, frames, width: opts.width || 1920, height: opts.height || 1080,
        hdrDay: 'viewer/assets/sky/day.hdr', hdrDusk: 'viewer/assets/sky/dusk.hdr',
      },
      lightsStatic,
      timeline,
    };
  },
  testDirect(t) {
    director.update(t);
    renderer.render(scene, camera);
    return renderer.domElement.toDataURL('image/png');
  },
  // 深度图导出：自定义线性深度 ShaderMaterial（视空间 -mv.z，无打包/反转深度兼容问题），
  // 8bit 灰度（远=亮、天空=白），内容自适应拉伸 + 门洞黑洞填补。
  // 注意：far 不能小——far=span*3 时共面装饰板与墙在 RT 16bit 深度缓冲下交替胜出，
  // 产生扇形楔形纹（farmer_house 酒吧/书房实测）；far≥250 后消失。
  renderDepth(t, { invert = false } = {}) {
    playing = false;
    controls.enabled = false;
    director.update(t);
    const w = window.innerWidth, h = window.innerHeight;
    const span = model.span;
    const near = 0.1, far = Math.max(span * 3, 250);
    const rt = new THREE.WebGLRenderTarget(w, h);
    const prevOverride = scene.overrideMaterial;
    const prevBg = scene.background;
    const prevNear = camera.near, prevFar = camera.far;
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
    const depthMat = new THREE.ShaderMaterial({
      uniforms: { uNear: { value: near }, uFar: { value: far } },
      vertexShader: /* glsl */`
        varying float vZ;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vZ = -mv.z;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */`
        varying float vZ;
        uniform float uNear;
        uniform float uFar;
        void main() {
          float d = clamp((vZ - uNear) / (uFar - uNear), 0.0, 1.0);
          gl_FragColor = vec4(vec3(d), 1.0);
        }`,
      side: THREE.DoubleSide,
    });
    scene.overrideMaterial = depthMat;
    scene.background = null; // 关掉背景色，让天空落回 clear 色（白=远）
    const prevClear = new THREE.Color();
    renderer.getClearColor(prevClear);
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.setClearColor(0xffffff, 1); // 未覆盖像素（天空）= 远 = 白
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const buf = new Uint8Array(w * h * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
    renderer.setRenderTarget(null);
    renderer.setClearColor(prevClear, prevClearAlpha);
    scene.background = prevBg;
    scene.overrideMaterial = prevOverride;
    camera.near = prevNear;
    camera.far = prevFar;
    camera.updateProjectionMatrix();
    depthMat.dispose();
    const zBuf = new Float32Array(w * h);
    for (let p = 0, i = 0; p < w * h; p++, i += 4) zBuf[p] = buf[i] / 255;
    // 3×3 中值滤波：抹掉大平面上的细缝（手工楼板拼接缝在深度上是 2-5px 沟槽，
    // Flux + 别墅先验会脑补成屋顶泳池，farmer_house shot2 实测）。真实边缘只柔化 1px。
    {
      const src = Float32Array.from(zBuf);
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const p = y * w + x;
          const m = [src[p - w - 1], src[p - w], src[p - w + 1], src[p - 1], src[p], src[p + 1], src[p + w - 1], src[p + w], src[p + w + 1]];
          m.sort((a, b) => a - b);
          zBuf[p] = m[4];
        }
      }
    }
    // 先算内容自适应上界 hi（见下），门洞/开口黑洞填补：深度 ≈ hi（=内容极远）且不与
    // 图像边界相连的连通域 = 洞口虚空（背后是未建模空间），用边界环均值深度填充——
    // 否则 Flux 把黑洞读成极远，脑补室外台阶/诡异亮窗（farmer_house 实测）。
    // 注意阈值必须相对 hi（绝对 0.999 只抓 clear 色，抓不到「远处有物但极远」的洞口）。
    const sorted0 = Float32Array.from(zBuf).sort();
    const p98 = sorted0[Math.min(sorted0.length - 1, Math.ceil(sorted0.length * 0.98))];
    const meters2d = m => Math.min(Math.max((m - near) / (far - near), 0), 1);
    const hi = Math.min(Math.max(p98 * 1.5, meters2d(5)), meters2d(150));
    // 远景压缩：d0..hi 之间的深度按 0.15 斜率压缩，≥hi 的保持原值由归一化饱和——
    // 老版 far=span*3 的本质是远景剪切饱和（shot1 航拍因此通过），这里显式复现：
    // 草坪深度梯度被 Flux 读成梯田/阶梯看台（farmer_house shot2 实测），压缩+饱和后
    // 远景近乎平幕且保持单调；主体（<d0）不碰，p98 也不再被压缩影响。
    {
      const d0 = meters2d(55);
      const k = 0.15;
      for (let p = 0; p < w * h; p++) {
        const v = zBuf[p];
        if (v > d0 && v < hi) zBuf[p] = d0 + (v - d0) * k;
      }
    }
    {
      const VOID = hi * 0.92;
      const seen = new Uint8Array(w * h);
      const stack = [];
      const isVoid = p => zBuf[p] >= VOID;
      for (let p0 = 0; p0 < w * h; p0++) {
        if (seen[p0] || !isVoid(p0)) continue;
        const region = [];
        let touchesBorder = false;
        stack.push(p0); seen[p0] = 1;
        while (stack.length) {
          const q = stack.pop();
          region.push(q);
          const qx = q % w, qy = (q - qx) / w;
          if (qx === 0 || qy === 0 || qx === w - 1 || qy === h - 1) touchesBorder = true;
          for (let d = 0; d < 4; d++) {
            const nx = qx + (d === 0 ? 1 : d === 1 ? -1 : 0);
            const ny = qy + (d === 2 ? 1 : d === 3 ? -1 : 0);
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const np = ny * w + nx;
            if (!seen[np] && isVoid(np)) { seen[np] = 1; stack.push(np); }
          }
        }
        if (!touchesBorder && region.length > 40 && region.length < w * h * 0.25) {
          let sum = 0, cnt = 0;
          for (const q of region) {
            const qx = q % w, qy = (q - qx) / w;
            for (let d = 0; d < 4; d++) {
              const nx = qx + (d === 0 ? 1 : d === 1 ? -1 : 0);
              const ny = qy + (d === 2 ? 1 : d === 3 ? -1 : 0);
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              const np = ny * w + nx;
              if (zBuf[np] < VOID) { sum += zBuf[np]; cnt++; }
            }
          }
          const fill = cnt ? sum / cnt : 0.5;
          for (const q of region) zBuf[q] = fill;
        }
      }
    }
    // 内容自适应归一：98% 分位深度 ×1.5 为上界（折米 5m..40m 夹紧）、下界固定 0。
    // 老版 2%/98% 拉伸在室内小景深时把整幅压成 mush（farmer_house 实测）。
    const lo = 0;
    const range = Math.max(hi - lo, meters2d(2));
    const cnv = document.createElement('canvas');
    cnv.width = w; cnv.height = h;
    const ctx = cnv.getContext('2d');
    const img = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      const srcRow = (h - 1 - y) * w;  // GL 读回是上下翻转的
      for (let x = 0; x < w; x++) {
        let v = (zBuf[srcRow + x] - lo) / range;
        if (invert) v = 1 - v;
        const g = Math.round(Math.max(0, Math.min(1, v)) * 255);
        const o = (y * w + x) * 4;
        img.data[o] = img.data[o + 1] = img.data[o + 2] = g;
        img.data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    rt.dispose();
    return cnv.toDataURL('image/png');
  },
  // 语义分割图导出：按材质名把每个 mesh 临时换成纯色 MeshBasicMaterial，
  // 同一建筑部件在所有镜头里颜色恒定（墙=白、玻璃=蓝、楼板=橙、屋顶=红…），
  // 供跨帧一致性质检 / Flux 语义条件用。天空=黑、未命名材质=浅灰。
  renderSeg(t) {
    playing = false;
    controls.enabled = false;
    director.update(t);
    const w = window.innerWidth, h = window.innerHeight;
    const rt = new THREE.WebGLRenderTarget(w, h, { samples: 4 });
    const prevBg = scene.background;
    const SEG_TABLE = [
      [/glass|curtain/, 0x3c64e6],                                    // 玻璃/窗帘 → 蓝
      [/^roof$/, 0xd23232],                                           // 屋面 → 红
      [/slab/, 0xf09628],                                             // 楼板/楼梯 → 橙
      [/facadecap|facadeaccent|wallcap|^frame$|^dark$/, 0x969696],    // 压顶/女儿墙/钢框 → 灰
      [/^door$/, 0x965f2d],                                           // 门 → 棕
      [/^wall$|^facade$|ceiling|sillstone/, 0xffffff],                // 墙/天花/窗台 → 白
      [/floor|wood|oak|marble|rug|fabric|pillow|cabinet|ceramic|lightdisc/, 0xebd746], // 室内/家具 → 黄
      [/^leaf|leafLight|trunk|terracotta/, 0x32823c],                // 植物 → 绿
      [/^ground$/, 0x5aaa5a],                                         // 场地 → 浅绿
    ];
    const colorOf = (m) => {
      const n = (m && m.name) || '';
      for (const [re, c] of SEG_TABLE) if (re.test(n)) return c;
      return 0xc8c8c8; // 未命名材质
    };
    const swapped = [];
    scene.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const basic = mats.map((m) => new THREE.MeshBasicMaterial({ color: colorOf(m) }));
      swapped.push([o, o.material]);
      o.material = Array.isArray(o.material) ? basic : basic[0];
    });
    scene.background = null;
    const prevClear = new THREE.Color();
    renderer.getClearColor(prevClear);
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 1); // 天空 = 黑
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const buf = new Uint8Array(w * h * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
    renderer.setRenderTarget(null);
    renderer.setClearColor(prevClear, prevClearAlpha);
    for (const [o, m] of swapped) o.material = m;
    scene.background = prevBg;
    const cnv = document.createElement('canvas');
    cnv.width = w; cnv.height = h;
    const ctx = cnv.getContext('2d');
    const img = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      const srcRow = (h - 1 - y) * w;  // GL 读回上下翻转
      img.data.set(buf.subarray(srcRow * 4, (srcRow + w) * 4), y * w * 4);
    }
    ctx.putImageData(img, 0, 0);
    rt.dispose();
    return cnv.toDataURL('image/png');
  },
  debug() {
    const box = new THREE.Box3().setFromObject(model.root);
    return {
      bboxMin: box.min.toArray(), bboxMax: box.max.toArray(),
      children: model.root.children.length,
      render: { ...renderer.info.render },
      cameraPos: camera.position.toArray(),
      camDir: camera.getWorldDirection(new THREE.Vector3()).toArray(),
      wallLoops: sceneData.walls.map(w => w.length),
    };
  },
};

// ---------- 交互模式渲染循环 ----------
let lastNow = performance.now();
function loop(now) {
  requestAnimationFrame(loop);
  if (SHOT) return; // 出片模式完全由 __c2m.renderFrame 驱动，避免后台抖动
  const dt = Math.min(0.05, (now - lastNow) / 1000);
  lastNow = now;
  if (playing) {
    manualTime = playOffset + (now - playStart) / 1000;
    if (manualTime >= FILM_DURATION) {
      manualTime = FILM_DURATION;
      stopPlayback();
    }
    scrub.value = String(manualTime);
    timeLabel.textContent = `${manualTime.toFixed(1)}s`;
    director.update(manualTime, { forceDusk: overrideDusk, doorsOpen: overrideDoors });
    document.body.classList.toggle('night', manualTime > 10.2 && overrideDusk === undefined);
    composer.render();
  } else if (orbitMode) {
    controls.update(dt);
    composer.render();
  }
}
if (!SHOT) {
  composer.render();
  requestAnimationFrame(loop);
}
