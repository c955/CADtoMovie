#!/usr/bin/env node
// CADtoMovie · 全本地 AI 写实化：Flux ControlNet(深度锁几何) 图生图 + Wan2.2 TI2V-5B 图生视频。
//
// 前置：~/ComfyUI 已装（.venv），模型已放入 models/（见 SKILL.md「本地写实化」）。
//   ComfyUI 服务未启动时本脚本会自动拉起（127.0.0.1:8188）。
//
// 用法：
//   node scripts/local_realistic.mjs frames [--only 6] [--denoise 0.7] [--strength 0.9] [--seed 42] \
//     [--out output/<proj>/photoreal] [--scene output/<proj>/build/scene.json] [--style-file style.txt] \
//     [--hero realistic/shot2.png]   # hero=基准外观帧，Redux 锚定全片统一立面材质/窗型/色调
//   node scripts/local_realistic.mjs animate --shot 6 [--steps 30] [--len 121]
//   node scripts/local_realistic.mjs all                       # 6 帧写实化 + 6 段视频
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const TIMELINE = require('./timeline.json');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// ComfyUI 目录可用环境变量覆盖（Windows 上装到 D 盘等）：COMFYUI_DIR
const COMFY = process.env.COMFYUI_DIR || path.join(process.env.HOME || process.env.USERPROFILE, 'ComfyUI');
const IS_WIN = process.platform === 'win32';
const COMFY_PY = path.join(COMFY, IS_WIN ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const API = process.env.COMFYUI_API || 'http://127.0.0.1:8188';
const args = process.argv.slice(2);
const CMD = args[0] || 'frames';
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const NUM = (name, def) => Number(opt(name, def));
const SEED = NUM('--seed', 42);
const DENOISE = NUM('--denoise', 1.0);
const STRENGTH = NUM('--strength', 0.45);
// --style-file <path>：项目专属风格描述（从图纸立面/材质标注提炼），追加进 Flux prompt
const STYLE_FILE = opt('--style-file', '');
const PROJECT_STYLE = STYLE_FILE && fs.existsSync(STYLE_FILE)
  ? ' ' + fs.readFileSync(STYLE_FILE, 'utf-8').trim() : '';
const STEPS = NUM('--steps', 20);
const LENGTH = NUM('--len', 121);
const ONLY = opt('--only', opt('--shot', ''));
// --out <dir>：项目输出根目录（默认 output/photoreal；多项目并存时各指各的，如 output/canteen/photoreal）
const OUT_BASE = path.resolve(ROOT, opt('--out', 'output/photoreal'));
// --scene <scene.json>：从 stories 推导「楼层数/层高/总高」事实，作为外观锚定写进每个镜头的提示词
const SCENE = opt('--scene', '');
// --hero <png>：基准外观帧（Redux 风格锚定源，全片统一一张）。不传则退回纯深度 CN 模式。
const HERO = opt('--hero', '');

const FRAMES_DIR = path.join(OUT_BASE, 'frames');
const REAL_DIR = path.join(OUT_BASE, 'realistic');
const CLIPS_DIR = path.join(OUT_BASE, 'clips');
fs.mkdirSync(REAL_DIR, { recursive: true });
fs.mkdirSync(CLIPS_DIR, { recursive: true });

// 外观锚定：同一栋楼在所有镜头里必须保持的事实（层数/层高/总高/平屋顶），由 scene.json 程序化生成，
//  appended 到每个镜头的 prompt 里且完全一致 —— 没有它时 Flux 每帧自由脑补层数与材质。
function buildFacts(scenePath) {
  try {
    const s = JSON.parse(fs.readFileSync(scenePath, 'utf-8'));
    const stories = (s.stories || []).filter(x => !x.roofOnly && !x.underground);
    if (stories.length) {
      const top = Math.max(...stories.map(x => (x.z || 0) + (x.height || 0)));
      const roofSt = (s.stories || []).filter(x => !x.underground).slice(-1)[0] || {};
      const parapet = roofSt.parapetHeight || 0;
      const floors = stories.map(x => x.height).join('/');
      const storyWord = stories.length === 1 ? 'story' : 'stories';
      return ` Building facts (identical in every shot, do not change): exactly ${stories.length} ${storyWord} with floor-to-floor heights ${floors}m, total building height ${(top + parapet).toFixed(1)}m including roof parapet, flat roof.`;
    }
    // 单层平铺格式（scene.json 顶层 walls/floor + meta.wallHeight，无 stories 数组）
    if (Array.isArray(s.walls) && s.meta && s.meta.wallHeight) {
      return ` Building facts (identical in every shot, do not change): exactly 1 story with floor height ${s.meta.wallHeight}m, flat roof.`;
    }
    return '';
  } catch { return ''; }
}
const FACTS = SCENE ? buildFacts(SCENE) : '';

// 分镜时间轴统一由 scripts/timeline.json 维护（时间/画面描述/运镜动效一处改、处处生效）
const SHOTS = Object.fromEntries(TIMELINE.shots.map(s => [s.id, s]));
const STYLE = 'Transform this 3D architectural render into a photorealistic photograph. Strictly preserve the exact camera angle, perspective, wall layout, window and door positions, rooflines and furniture placement of the input image. Ultra-detailed professional architectural photography, realistic PBR materials and natural lighting, no people, absolutely no text, no letters, no typography, no signage, no logos, no watermark, blank walls and blank facade.';
const WAN_NEG = 'people, person, human, humans, pedestrian, pedestrians, crowd, walking person, man, woman, 人物, 人, 行人, 人群, 色调艳丽,过曝,静态,细节模糊不清,字幕,风格,作品,画作,画面,静止,整体发灰,最差质量,低质量,JPEG压缩残留,丑陋的,残缺的,多余的手指,畸形的,毁容的,形态畸形的肢体,手指融合,静止不动的画面,杂乱的背景,三条腿,背景人很多,倒着走';

// ---------- ComfyUI 服务 ----------
async function ensureServer() {
  try {
    const r = await fetch(`${API}/system_stats`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) return;
  } catch { /* 未启动 */ }
  console.log('[comfy] 启动 ComfyUI 服务…');
  const out = fs.openSync(path.join(os.tmpdir(), 'comfy.log'), 'a');
  const child = spawn(COMFY_PY, ['main.py', '--port', '8188', '--listen', '127.0.0.1'],
    { cwd: COMFY, detached: !IS_WIN, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 2000));
    try {
      const r = await fetch(`${API}/system_stats`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) { console.log('[comfy] 服务就绪'); return; }
    } catch { /* retry */ }
  }
  console.error('[ERROR] ComfyUI 启动超时，查看 /tmp/comfy.log'); process.exit(2);
}

async function uploadImage(filePath) {
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('image', new Blob([buf], { type: 'image/png' }), path.basename(filePath));
  form.append('overwrite', '1');
  const r = await fetch(`${API}/upload/image`, { method: 'POST', body: form });
  const j = await r.json();
  return j.name; // ComfyUI input/ 下的文件名
}

// 新旧 ComfyUI 节点名映射（如 LoadVAE → VAELoader，0.49+ 改名）
const NODE_ALIASES = { LoadVAE: 'VAELoader' };
let objectInfoCache = null;
async function remapNodes(wf) {
  if (!objectInfoCache) objectInfoCache = await (await fetch(`${API}/object_info`)).json();
  for (const n of Object.values(wf)) {
    if (!objectInfoCache[n.class_type] && NODE_ALIASES[n.class_type] && objectInfoCache[NODE_ALIASES[n.class_type]]) {
      n.class_type = NODE_ALIASES[n.class_type];
    }
  }
  return wf;
}

async function runWorkflow(wf, label) {
  await remapNodes(wf);
  const r = await fetch(`${API}/prompt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: wf }),
  });
  const { prompt_id, error } = await r.json();
  if (error) { console.error(`[ERROR] ${label} 提交失败:`, error); process.exit(2); }
  process.stdout.write(`[${label}] 排队/渲染中…`);
  const t0 = Date.now();
  for (;;) {
    await new Promise(r => setTimeout(r, 3000));
    const h = await (await fetch(`${API}/history/${prompt_id}`)).json();
    if (h[prompt_id] && (h[prompt_id].status.completed || h[prompt_id].status.status_str === 'error')) {
      if (h[prompt_id].status.status_str === 'error') {
        console.error(`\n[ERROR] ${label} 渲染失败:`, JSON.stringify(h[prompt_id].status.messages?.slice(-2)).slice(0, 600));
        process.exit(2);
      }
      console.log(` 完成 (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
      return h[prompt_id].outputs;
    }
    process.stdout.write('.');
  }
}

async function downloadOutput(outputs, nodeId, destDir, rename) {
  const nodeOut = outputs[nodeId] || {};
  const files = nodeOut.images || nodeOut.videos || nodeOut.gifs || [];
  if (!files.length) { console.error('[ERROR] 输出为空:', JSON.stringify(outputs).slice(0, 300)); process.exit(2); }
  const f = files[0];
  const url = `${API}/view?filename=${encodeURIComponent(f.filename)}&type=${f.type}&subfolder=${encodeURIComponent(f.subfolder || '')}`;
  const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
  const dest = path.join(destDir, rename || f.filename);
  fs.writeFileSync(dest, buf);
  return dest;
}

// ---------- 工作流 ----------
// heroName 提供时：用 Flux Redux（StyleModel）把「基准外观帧」的立面材质/窗型/色调
// 锚定到本帧 —— 深度 CN 只管几何，Redux 管外观，二者叠加才有跨镜头一致性。
async function fluxWorkflow({ renderName, depthName, heroName, prompt, seed, denoise, strength, prefix }) {
  const wf = {
    '10': { class_type: 'LoadImage', inputs: { image: renderName } },
    '11': { class_type: 'LoadImage', inputs: { image: depthName } },
    '12': { class_type: 'ControlNetLoader', inputs: { control_net_name: 'flux-depth-controlnet.safetensors' } },
    '13': { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev-fp8.safetensors', weight_dtype: 'default' } },
    '14': { class_type: 'DualCLIPLoader', inputs: { clip_name1: 'clip_l.safetensors', clip_name2: 't5xxl_fp8_e4m3fn.safetensors', type: 'flux', device: 'default' } },
    '15': { class_type: 'LoadVAE', inputs: { vae_name: 'ae.safetensors' } },
    '16': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['14', 0] } },
    '17': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['14', 0] } },
    '24': { class_type: 'ModelSamplingFlux', inputs: { model: ['13', 0], shift: 3.4, max_shift: 1.15, base_shift: 0.5, stretch: false, width: 1280, height: 704 } },
    '20': { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['15', 0] } },
    '21': { class_type: 'KSampler', inputs: { model: ['24', 0], negative: ['18', 1], latent_image: ['20', 0], seed: seed, steps: 20, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise } },
    '22': { class_type: 'VAEDecode', inputs: { samples: ['21', 0], vae: ['15', 0] } },
    '23': { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: ['22', 0] } },
  };
  let positive = ['16', 0];
  if (heroName) {
    wf['25'] = { class_type: 'LoadImage', inputs: { image: heroName } };
    wf['26'] = { class_type: 'CLIPVisionLoader', inputs: { clip_name: 'sigclip_vision_patch14_384.safetensors' } };
    wf['29'] = { class_type: 'CLIPVisionEncode', inputs: { clip_vision: ['26', 0], image: ['25', 0], crop: 'none' } };
    wf['27'] = { class_type: 'StyleModelLoader', inputs: { style_model_name: 'flux1-redux-dev.safetensors' } };
    wf['28'] = { class_type: 'StyleModelApply', inputs: { conditioning: positive, style_model: ['27', 0], clip_vision_output: ['29', 0], strength: 0.85, strength_type: 'multiply' } };
    positive = ['28', 0];
  }
  wf['18'] = { class_type: 'ControlNetApplyAdvanced', inputs: { positive, negative: ['17', 0], control_net: ['12', 0], image: ['11', 0], vae: ['15', 0], strength, start_percent: 0, end_percent: 1 } };
  wf['19'] = { class_type: 'FluxGuidance', inputs: { guidance: 3.5, conditioning: ['18', 0] } };
  wf['21'].inputs.positive = ['19', 0];
  return wf;
}

function wanWorkflow({ startName, prompt, negative, seed, steps, length, prefix }) {
  return {
    '30': { class_type: 'LoadImage', inputs: { image: startName } },
    '31': { class_type: 'UNETLoader', inputs: { unet_name: 'wan2.2_ti2v_5B_fp16.safetensors', weight_dtype: 'default' } },
    '32': { class_type: 'CLIPLoader', inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan', device: 'default' } },
    '33': { class_type: 'LoadVAE', inputs: { vae_name: 'wan2.2_vae.safetensors' } },
    '34': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['32', 0] } },
    '35': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['32', 0] } },
    '36': { class_type: 'Wan22ImageToVideoLatent', inputs: { vae: ['33', 0], width: 1280, height: 704, length, batch_size: 1, start_image: ['30', 0] } },
    '37': { class_type: 'ModelSamplingSD3', inputs: { model: ['31', 0], shift: 8 } },
    '38': { class_type: 'KSampler', inputs: { model: ['37', 0], positive: ['34', 0], negative: ['35', 0], latent_image: ['36', 0], seed: seed, steps, cfg: 5, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1 } },
    '39': { class_type: 'VAEDecode', inputs: { samples: ['38', 0], vae: ['33', 0] } },
    '40': { class_type: 'CreateVideo', inputs: { images: ['39', 0], fps: 24 } },
    '41': { class_type: 'SaveVideo', inputs: { video: ['40', 0], filename_prefix: prefix, format: 'mp4', codec: 'h264' } },
  };
}

// ---------- 流程 ----------
function ensureFrames() {
  const need = Object.values(SHOTS).every(s => fs.existsSync(path.join(FRAMES_DIR, `${s.name}.png`)));
  if (need) return;
  console.log('[1/2] 底图/深度图缺失，先导出…');
  const expArgs = [path.join(ROOT, 'scripts/export_realistic_frames.mjs'), '--out', FRAMES_DIR];
  if (SCENE) expArgs.push('--scene', SCENE);
  spawnSync(process.execPath, expArgs, { cwd: ROOT, stdio: 'inherit' });
}

async function doFrames(ids) {
  let heroName = '';
  if (HERO && fs.existsSync(HERO)) {
    console.log(`[flux] Redux 外观锚定: ${path.relative(ROOT, HERO)}`);
    heroName = await uploadImage(HERO);
  } else if (HERO) { console.error(`[警告] --hero 文件不存在，退回无锚定模式: ${HERO}`); }
  for (const id of ids) {
    const s = SHOTS[id];
    const render = path.join(FRAMES_DIR, `${s.name}.png`);
    // 反转深度图：该 Depth ControlNet 在反转极性下才能锁定构图且不产生刻线伪影
    const depthInv = path.join(FRAMES_DIR, `${s.name}_depth_inv.png`);
    const depth = fs.existsSync(depthInv) ? depthInv : path.join(FRAMES_DIR, `${s.name}_depth.png`);
    if (!fs.existsSync(render) || !fs.existsSync(depth)) { console.error(`[跳过] 缺底图 ${s.name}`); continue; }
    const outPath = path.join(REAL_DIR, `${s.name}.png`);
    if (fs.existsSync(outPath)) { console.log(`[跳过] 已存在 ${s.name}`); continue; }
    console.log(`[flux] 写实化 ${s.name} (denoise=${DENOISE}, cn=${STRENGTH}, seed=${SEED})`);
    const rn = await uploadImage(render);
    const dn = await uploadImage(depth);
    const wf = await fluxWorkflow({
      renderName: rn, depthName: dn, heroName, seed: SEED + id, denoise: DENOISE, strength: STRENGTH,
      // 顺序有讲究：Scene 描述 + 建筑事实锚定都必须紧随 STYLE（T5 长文本尾部会被截断）。
      // Scene 前置否则「本帧是哪个房间」输给外观先验（室内帧画成外观别墅）；FACTS 前置
      // 否则「单层/平屋顶」在尾部被截掉，外观帧脑补成两层坡顶 Manor（farmer_house shot2 实测）
      prompt: `${STYLE} Scene: ${s.desc}.${FACTS}${PROJECT_STYLE}`,
      prefix: `c2m/${s.name}`,
    });
    const outputs = await runWorkflow(wf, `flux-${s.name}`);
    const dest = await downloadOutput(outputs, '23', REAL_DIR, `${s.name}.png`);
    console.log('  ✓', path.relative(ROOT, dest));
  }
}

async function doAnimate(ids) {
  for (const id of ids) {
    const s = SHOTS[id];
    const start = path.join(REAL_DIR, `${s.name}.png`);
    if (!fs.existsSync(start)) { console.error(`[跳过] 缺写实帧 ${s.name}，先跑 frames`); continue; }
    const outPath = path.join(CLIPS_DIR, `${s.name}.mp4`);
    if (fs.existsSync(outPath)) { console.log(`[跳过] 已存在 ${s.name}.mp4`); continue; }
    console.log(`[wan ] 生成视频 ${s.name} (steps=${STEPS}, len=${LENGTH})`);
    const sn = await uploadImage(start);
    const wf = wanWorkflow({
      startName: sn, seed: SEED + id * 100, steps: STEPS, length: LENGTH,
      prompt: `First person view, ${s.motion}. ${s.desc}. Cinematic, photorealistic, smooth stable camera, no people.`,
      negative: WAN_NEG,
      prefix: `c2m/${s.name}`,
    });
    const outputs = await runWorkflow(wf, `wan-${s.name}`);
    const dest = await downloadOutput(outputs, '41', CLIPS_DIR, `${s.name}.mp4`);
    console.log('  ✓', path.relative(ROOT, dest));
  }
}

const ids = ONLY ? [Number(ONLY)] : Object.keys(SHOTS).map(Number);
await ensureServer();
if (CMD === 'frames') { ensureFrames(); await doFrames(ids); }
else if (CMD === 'animate') { await doAnimate(ids); }
else if (CMD === 'assemble') {
  // 把 6 段写实镜头按导演时间线合成成片（硬切，顺序 shot1..shot6）
  const { findFfmpeg } = await import('./ffmpeg.mjs');
  const ffmpeg = findFfmpeg();
  const list = path.resolve(CLIPS_DIR, 'concat.txt');
  const lines = Object.keys(SHOTS).map(id => {
    const p = path.join(CLIPS_DIR, `shot${id}.mp4`);
    if (!fs.existsSync(p)) { console.error(`[ERROR] 缺 ${p}，先跑 animate`); process.exit(2); }
    return `file '${p}'`;
  });
  fs.writeFileSync(list, lines.join('\n'));
  const out = path.join(OUT_BASE, 'film_realistic.mp4');
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart', out], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status || 1);
  console.log('[OK] 写实化成片:', path.relative(ROOT, out), `(${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`);
}
else if (CMD === 'all') { ensureFrames(); await doFrames(ids); await doAnimate(ids); }
else { console.error('未知命令:', CMD); process.exit(2); }
console.log('[OK] 本地写实化流程结束');
