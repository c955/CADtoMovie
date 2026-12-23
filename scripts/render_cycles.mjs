#!/usr/bin/env node
// CADtoMovie · Blender Cycles 最小原型一键渲染
// 流程：Three.js 导出 GLB/相机 JSON → Blender Cycles 渲染 → 生成同机位对比图。
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { ROOT, findFfmpeg } from './ffmpeg.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const TIME = opt('--time', '6.1');
const SAMPLES = opt('--samples', '64');
const WIDTH = opt('--width', '1280');
const HEIGHT = opt('--height', '720');
const SCENE_REL = opt('--scene', 'output/scene.json');
const OUT_DIR = path.resolve(ROOT, opt('--out-dir', 'output/blender'));
const CPU = args.includes('--cpu');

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
  console.error('[ERROR] 未找到 Blender。请安装 Blender 5.x（macOS: brew install --cask blender），或设置 BLENDER_PATH。');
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

fs.mkdirSync(OUT_DIR, { recursive: true });
run(process.execPath, [
  'scripts/export_blender_scene.mjs',
  '--time', TIME,
  '--scene', SCENE_REL,
  '--out-dir', OUT_DIR,
  '--width', WIDTH,
  '--height', HEIGHT,
], '场景导出');

const cyclesOut = path.join(OUT_DIR, 'cycles_keyframe.png');
const blendOut = path.join(OUT_DIR, 'prototype.blend');
const blenderArgs = [
  '-b', '--factory-startup',
  '-P', path.join(ROOT, 'blender', 'render_cycles.py'),
  '--',
  '--glb', path.join(OUT_DIR, 'scene.glb'),
  '--frame', path.join(OUT_DIR, 'frame.json'),
  '--out', cyclesOut,
  '--samples', SAMPLES,
  '--width', WIDTH,
  '--height', HEIGHT,
];
if (CPU) blenderArgs.push('--cpu');
if (args.includes('--save-blend')) blenderArgs.push('--blend-out', blendOut);

run(blender, blenderArgs, 'Cycles 渲染');

const ffmpeg = findFfmpeg();
const comparison = path.join(OUT_DIR, 'comparison.png');
run(ffmpeg, [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-i', path.join(OUT_DIR, 'three_reference.png'),
  '-i', cyclesOut,
  '-filter_complex', 'hstack=inputs=2',
  comparison,
], '对比图生成');

const sizeMB = (fs.statSync(cyclesOut).size / 1024 / 1024).toFixed(2);
console.log(`[OK] Cycles 原型渲染完成 (${sizeMB} MB)`);
console.log(`     Cycles 关键帧: ${cyclesOut}`);
console.log(`     同机位对比图:  ${comparison}（左 Three.js / 右 Cycles）`);
