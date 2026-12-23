#!/usr/bin/env node
// 冒烟测试：sample → inspect → build 全链路 + timeline.json 校验。
// 用法：npm test   （无需 Chrome/GPU，任何机器可跑）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? '✓' : '✗'} ${name}${cond ? '' : '  ' + detail}`);
  if (!cond) failures++;
};
// 中文 Windows 上 Python 管道输出默认 GBK，必须强制 UTF-8，否则中文断言全是乱码
const UV_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8' };
const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf-8', timeout: 300000, env: UV_ENV, ...opts });

// ---- 1. sample → inspect → build 全链路 ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'c2m_smoke_'));
const dxf = path.join(tmp, 'smoke.dxf');
let r = run('uv', ['run', 'python', '-m', 'cad2movie', 'sample', '--out', dxf]);
check('sample 生成示例 DXF', r.status === 0 && fs.existsSync(dxf), (r.stderr || '').slice(-200));

r = run('uv', ['run', 'python', '-m', 'cad2movie', 'inspect', dxf]);
check('inspect 输出图层盘点', r.status === 0 && r.stdout.includes('角色推断'), (r.stderr || '').slice(-200));

const outDir = path.join(tmp, 'out');
r = run('uv', ['run', 'python', '-m', 'cad2movie', 'build', dxf, '--out', outDir]);
check('build 成功', r.status === 0, (r.stderr || '').slice(-200));

const scenePath = path.join(outDir, 'scene.json');
const overlayPath = path.join(outDir, 'overlay.png');
check('scene.json 生成', fs.existsSync(scenePath));
check('overlay.png 生成', fs.existsSync(overlayPath));
if (fs.existsSync(scenePath)) {
  const scene = JSON.parse(fs.readFileSync(scenePath, 'utf-8'));
  const walls = scene.stats?.wallLoops ?? scene.stats?.walls ?? 0;
  check('墙体环 > 0', walls > 0, JSON.stringify(scene.stats));
  const [sx, sy] = scene.meta?.span ?? [0, 0];
  check('平面跨度合理（3~100m）', sx > 3 && sx < 100 && sy > 3 && sy < 100, `span=${scene.meta?.span}`);
}

// ---- 2. timeline.json 与消费方一致性 ----
const tl = require('./timeline.json');
check('timeline 有 12 个分镜（60s 十二镜头结构）', Array.isArray(tl.shots) && tl.shots.length === 12 && tl.duration === 60);
const ts = tl.shots.map(s => s.t);
check('分镜时间均在片长内且递增', ts.every(t => t > 0 && t <= tl.duration) && ts.every((t, i) => i === 0 || t > ts[i - 1]));
check('分镜 name/still 无重复',
  new Set(tl.shots.map(s => s.name)).size === 12 && new Set(tl.shots.map(s => s.still)).size === 12);
check('每镜都有 desc 与 motion', tl.shots.every(s => s.desc && s.motion));
// 消费方引用检查：render_movie 与 export_realistic_frames 已改为读 timeline.json，此处防回退
const rm = fs.readFileSync(path.join(ROOT, 'scripts/render_movie.mjs'), 'utf-8');
const erf = fs.readFileSync(path.join(ROOT, 'scripts/export_realistic_frames.mjs'), 'utf-8');
check('render_movie.mjs 使用 timeline.json', rm.includes("require('./timeline.json')"));
check('export_realistic_frames.mjs 使用 timeline.json', erf.includes("require('./timeline.json')"));

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.error(`\n[FAIL] ${failures} 项未通过`); process.exit(1); }
console.log('\n[PASS] 冒烟测试全部通过');
