#!/usr/bin/env node
// 将百炼生成的 3 段写实镜头统一规格并合成为最终电影感 MP4。
//
// 用法：
//   node scripts/assemble_realistic.mjs
//   node scripts/assemble_realistic.mjs --clips output/photoreal/clips --out output/cad_to_movie_realistic.mp4
//   node scripts/assemble_realistic.mjs --bgm ./music/ambient.mp3   # 可选背景音乐（自动闪避/淡入淡出）
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { ROOT, findFfmpeg } from './ffmpeg.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const CLIPS_DIR = path.resolve(ROOT, opt('--clips', 'output/photoreal/clips'));
const OUT_MP4 = path.resolve(ROOT, opt('--out', 'output/cad_to_movie_realistic.mp4'));
const BGM = opt('--bgm', null);
const FPS = 24;

// 与原片导演时间线严格对齐：4.2s + 4.6s + 4.7s = 13.5s（共 324 帧）
const SHOTS = [
  { file: 'shot1.mp4', frames: 101 },
  { file: 'shot2.mp4', frames: 110 },
  { file: 'shot3.mp4', frames: 113 },
];

const ffmpeg = findFfmpeg();

function hasAudio(file) {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf-8' });
  return /Stream #.*Audio:/.test(r.stderr || '');
}

for (const s of SHOTS) {
  s.abs = path.join(CLIPS_DIR, s.file);
  if (!fs.existsSync(s.abs)) {
    console.error(`[ERROR] 缺少镜头文件: ${s.abs}`);
    process.exit(2);
  }
  s.audio = hasAudio(s.abs);
}

const useNativeAudio = !BGM && SHOTS.every(s => s.audio);
const totalFrames = SHOTS.reduce((acc, s) => acc + s.frames, 0);

// 视频：逐段缩放裁切至 1920x1080、统一 24fps、精确裁帧，硬切拼接（避免 AI 镜头间叠化重影）
const vParts = SHOTS.map((s, i) =>
  `[${i}:v]fps=${FPS},scale=1920:1080:force_original_aspect_ratio=increase:flags=lanczos,` +
  `crop=1920:1080,setsar=1,trim=end_frame=${s.frames},setpts=PTS-STARTPTS[v${i}]`,
).join(';');
const vConcat = `${SHOTS.map((_, i) => `[v${i}]`).join('')}concat=n=${SHOTS.length}:v=1:a=0[vout]`;

let filterComplex = vParts + ';' + vConcat;
const mapArgs = ['-map', '[vout]'];

if (BGM) {
  const bgmAbs = path.resolve(ROOT, BGM);
  if (!fs.existsSync(bgmAbs)) {
    console.error(`[ERROR] 未找到背景音乐: ${bgmAbs}`);
    process.exit(2);
  }
  filterComplex +=
    `;[${SHOTS.length}:a]atrim=0:${totalFrames / FPS},asetpts=PTS-STARTPTS,` +
    `afade=t=in:st=0:d=1.2,afade=t=out:st=${(totalFrames / FPS - 1.8).toFixed(2)}:d=1.8,volume=0.55[aout]`;
  mapArgs.push('-map', '[aout]');
} else if (useNativeAudio) {
  const aParts = SHOTS.map((s, i) =>
    `[${i}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=end_sample=${Math.round((s.frames / FPS) * 48000)},asetpts=PTS-STARTPTS[a${i}]`,
  ).join(';');
  filterComplex += ';' + aParts + ';' +
    `${SHOTS.map((_, i) => `[a${i}]`).join('')}concat=n=${SHOTS.length}:v=0:a=1,` +
    `afade=t=out:st=${(totalFrames / FPS - 1.2).toFixed(2)}:d=1.2,volume=0.85[aout]`;
  mapArgs.push('-map', '[aout]');
}

fs.mkdirSync(path.dirname(OUT_MP4), { recursive: true });
const inputs = SHOTS.flatMap(s => ['-i', s.abs]);
if (BGM) inputs.push('-i', path.resolve(ROOT, BGM));

console.log(`[assemble] 合成 ${SHOTS.length} 个写实镜头 → ${OUT_MP4} (${totalFrames} 帧 @ ${FPS}fps)`);
console.log(`[assemble] 音轨模式: ${BGM ? '外部背景音乐' : useNativeAudio ? '模型原生环境音' : '无音轨'}`);

const r = spawnSync(ffmpeg, [
  '-y', '-hide_banner', '-loglevel', 'error',
  ...inputs,
  '-filter_complex', filterComplex,
  ...mapArgs,
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '17',
  '-pix_fmt', 'yuv420p', '-r', String(FPS),
  ...(mapArgs.length > 2 ? ['-c:a', 'aac', '-b:a', '192k'] : []),
  '-movflags', '+faststart',
  OUT_MP4,
], { stdio: 'inherit' });

if (r.status !== 0) {
  console.error(`[ERROR] ffmpeg 合成失败，退出码 ${r.status}`);
  process.exit(r.status || 1);
}

const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', OUT_MP4], { encoding: 'utf-8' });
const info = (probe.stderr || '').split('\n').filter(l => /Duration:|Stream #/.test(l)).map(l => l.trim()).join('\n  ');
const sizeMB = (fs.statSync(OUT_MP4).size / 1024 / 1024).toFixed(2);
console.log(`  ${info}`);
console.log(`[OK] 写实电影感成片已生成: ${OUT_MP4} (${sizeMB} MB)`);
