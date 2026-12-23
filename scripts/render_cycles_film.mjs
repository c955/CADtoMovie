#!/usr/bin/env node
// CADtoMovie · 整楼影片的 Blender Cycles 逐帧渲染
// 流程：Three.js 导出 GLB + 整片时间线 → Blender Cycles 逐帧渲染 PNG 序列 → FFmpeg 合成 MP4。
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { ROOT, findFfmpeg } from './ffmpeg.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const has = name => args.includes(name);

const SCENE_REL = opt('--scene', 'output/scene.json');
const OUT_MP4 = path.resolve(ROOT, opt('--out', 'output/blender_film/film.mp4'));
const WORK_DIR = path.resolve(ROOT, opt('--work-dir', path.join(path.dirname(OUT_MP4), 'work')));
const SAMPLES = opt('--samples', '64');
const WIDTH = opt('--width', '1280');
const HEIGHT = opt('--height', '720');
const FPS = opt('--fps', '24');
const START = opt('--start', '');
const END = opt('--end', '');
const FRAMES = opt('--frames', '');   // 逗号分隔帧号（烟雾测试），覆盖 start/end
const CPU = has('--cpu');

function findBlender() {
  const candidates = [
    process.env.BLENDER_PATH,
    '/Applications/Blender.app/Contents/MacOS/Blender',
    `${process.env.HOME}/Applications/Blender.app/Contents/MacOS/Blender`,
    '/usr/bin/blender',
    '/usr/local/bin/blender',
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  const sys = spawnSync('which', ['blender'], { encoding: 'utf-8' });
  if (sys.status === 0 && sys.stdout.trim()) return sys.stdout.trim();
  return null;
}

const blender = findBlender();
if (!blender) {
  console.error('[ERROR] 未找到 Blender。请安装 Blender 5.x，或设置 BLENDER_PATH。');
  process.exit(2);
}

const ver = spawnSync(blender, ['--version'], { encoding: 'utf-8' });
console.log(`[cycles] 使用 Blender: ${blender}`);
console.log(`         ${(ver.stdout || '').split('\n')[0]}`);

function run(cmd, cmdArgs, label) {
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`[ERROR] ${label} 失败，退出码 ${r.status}`);
    process.exit(r.status || 1);
  }
}

fs.mkdirSync(WORK_DIR, { recursive: true });
const frameDir = path.join(WORK_DIR, 'frames');

// 1) 导出 GLB + 时间线
run(process.execPath, [
  'scripts/export_blender_film.mjs',
  '--scene', SCENE_REL,
  '--out-dir', WORK_DIR,
  '--fps', FPS,
  '--width', WIDTH,
  '--height', HEIGHT,
], '时间线导出');

// 2) Blender 逐帧渲染
const blendArgs = [
  '-b', '--factory-startup',
  '-P', path.join(ROOT, 'blender', 'render_cycles_film.py'),
  '--',
  '--glb', path.join(WORK_DIR, 'scene.glb'),
  '--timeline', path.join(WORK_DIR, 'timeline.json'),
  '--out-dir', frameDir,
  '--samples', SAMPLES,
  '--width', WIDTH,
  '--height', HEIGHT,
];
if (CPU) blendArgs.push('--cpu');
if (START) blendArgs.push('--start', START);
if (END) blendArgs.push('--end', END);
if (FRAMES) blendArgs.push('--frames', FRAMES);
if (has('--save-blend')) blendArgs.push('--blend-out', path.join(WORK_DIR, 'prototype.blend'));
if (has('--debug-sun-only')) blendArgs.push('--debug-sun-only');
if (opt('--exposure', '') !== '') blendArgs.push('--exposure', opt('--exposure'));

run(blender, blendArgs, 'Cycles 逐帧渲染');

// 3) FFmpeg 合成 MP4（仅当非烟雾测试，即渲染了完整序列时）
if (!FRAMES && !START && !END) {
  fs.mkdirSync(path.dirname(OUT_MP4), { recursive: true });
  const ffmpeg = findFfmpeg();
  run(ffmpeg, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-framerate', FPS,
    '-i', path.join(frameDir, 'frame_%04d.png'),
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-crf', '18',
    '-movflags', '+faststart',
    OUT_MP4,
  ], 'MP4 合成');
  const sizeMB = (fs.statSync(OUT_MP4).size / 1024 / 1024).toFixed(1);
  console.log(`[OK] Cycles 整楼影片完成 (${sizeMB} MB)`);
  console.log(`     ${OUT_MP4}`);
} else {
  console.log('[OK] 烟雾测试完成（已渲染指定帧，跳过 MP4 合成）');
  console.log(`     帧目录: ${frameDir}`);
}
