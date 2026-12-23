#!/usr/bin/env node
// 无头 Chrome 逐帧渲染 + FFmpeg 合成 MP4。
//
// 用法：
//   node scripts/render_movie.mjs                          # 默认 1920x1080 @ 24fps
//   node scripts/render_movie.mjs --width 1280 --height 720 --fps 24
//   node scripts/render_movie.mjs --stills-only             # 只输出 6 张关键帧静帧（时间轴见 scripts/timeline.json）
//   node scripts/render_movie.mjs --scene output/scene.json --out output/cad_to_movie.mp4
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { once } from 'events';
import puppeteer from 'puppeteer-core';
import { createStaticServer } from './serve.mjs';
import { findChrome, findFfmpeg } from './deps.mjs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const TIMELINE = require('./timeline.json');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const WIDTH = Number(opt('--width', 1920));
const HEIGHT = Number(opt('--height', 1080));
const FPS = Number(opt('--fps', 24));
const SCENE_REL = opt('--scene', 'output/scene.json');
const OUT_MP4 = path.resolve(ROOT, opt('--out', 'output/cad_to_movie.mp4'));
const STILLS_ONLY = args.includes('--stills-only');
const KEYFRAMES_ONLY = args.includes('--keyframes');
const STILLS_DIR = path.resolve(ROOT, opt('--stills-dir', 'output'));
fs.mkdirSync(STILLS_DIR, { recursive: true });

const sceneAbs = path.resolve(ROOT, SCENE_REL);
if (!fs.existsSync(sceneAbs)) {
  console.error(`[ERROR] 未找到场景文件: ${sceneAbs}\n请先运行: uv run python -m cad2movie build <your.dxf>`);
  process.exit(2);
}

const server = createStaticServer(ROOT);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
const sceneUrl = `${baseUrl}/${SCENE_REL.replace(/^\/+/, '')}`;
const pageUrl = `${baseUrl}/viewer/index.html?shot=1&scene=${encodeURIComponent(sceneUrl)}`;

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    '--enable-unsafe-swiftshader',
    `--window-size=${WIDTH},${HEIGHT}`,
  ],
});

const errors = [];
let ffmpegProc = null;

try {
  const page = await browser.newPage();
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
  page.on('requestfailed', req => errors.push(`requestfailed: ${req.url()} (${req.failure()?.errorText})`));

  console.log(`[1/4] 打开渲染器 (${WIDTH}x${HEIGHT})…`);
  await page.goto(pageUrl, { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForFunction('window.__c2m && window.__c2m.ready === true', { timeout: 60000 });

  const glInfo = await page.evaluate(() => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'WebGL2';
  });
  const meta = await page.evaluate(() => ({ duration: window.__c2m.duration, stats: window.__c2m.stats }));
  console.log(`      WebGL 渲染后端: ${glInfo}`);
  console.log(`      影片时长: ${meta.duration}s @ ${FPS}fps · 构件统计:`, meta.stats);

  // ---- 关键帧静帧（时间轴统一由 scripts/timeline.json 维护）----
  console.log('[2/4] 输出关键帧静帧供核验…');
  const keyframes = TIMELINE.shots.map(s => [s.still, s.t]);
  for (const [name, t] of keyframes) {
    const dataUrl = await page.evaluate(tt => {
      window.__c2m.renderFrame(tt);
      return window.__c2m.captureCanvas();
    }, t);
    fs.writeFileSync(path.join(STILLS_DIR, name), Buffer.from(dataUrl.split(',')[1], 'base64'));
    console.log(`      ✓ ${path.relative(ROOT, path.join(STILLS_DIR, name))} (t=${t}s)`);
  }

  if (KEYFRAMES_ONLY) {
    const kfDir = path.join(STILLS_DIR, 'keyframes');
    fs.mkdirSync(kfDir, { recursive: true });
    const shotFrames = [
      ['shot1_start.png', 0.05],
      ['shot1_end.png', 4.15],
      ['shot2_start.png', 4.25],
      ['shot2_end.png', 8.75],
      ['shot3_start.png', 8.85],
      ['shot3_end.png', 13.45],
    ];
    for (const [name, t] of shotFrames) {
      const dataUrl = await page.evaluate(tt => {
        window.__c2m.renderFrame(tt);
        return window.__c2m.captureCanvas();
      }, t);
      fs.writeFileSync(path.join(kfDir, name), Buffer.from(dataUrl.split(',')[1], 'base64'));
      console.log(`      ✓ output/keyframes/${name} (t=${t}s)`);
    }
  }

  if (errors.length) {
    throw new Error(`浏览器渲染期间出现 ${errors.length} 个错误:\n  ${errors.slice(0, 8).join('\n  ')}`);
  }

  if (STILLS_ONLY || KEYFRAMES_ONLY) {
    console.log('[OK] 静帧模式完成。');
  } else {
    // ---- 全片逐帧渲染并管道编码 ----
    const totalFrames = Math.round(meta.duration * FPS);
    fs.mkdirSync(path.dirname(OUT_MP4), { recursive: true });
    const ffmpeg = findFfmpeg();
    console.log(`[3/4] 逐帧渲染 ${totalFrames} 帧并编码 H.264 MP4…`);
    ffmpegProc = spawn(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      OUT_MP4,
    ], { stdio: ['pipe', 'inherit', 'inherit'] });

    const t0 = Date.now();
    for (let f = 0; f < totalFrames; f++) {
      const t = f / FPS;
      const dataUrl = await page.evaluate(tt => {
        window.__c2m.renderFrame(tt);
        return window.__c2m.captureCanvas();
      }, t);
      const buf = Buffer.from(dataUrl.split(',')[1], 'base64');
      if (!ffmpegProc.stdin.write(buf)) {
        await once(ffmpegProc.stdin, 'drain');
      }
      if ((f + 1) % FPS === 0 || f === totalFrames - 1) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`      帧 ${f + 1}/${totalFrames} (${((f + 1) / totalFrames * 100).toFixed(0)}%) · 已用时 ${elapsed}s`);
      }
      if (errors.length) {
        throw new Error(`渲染第 ${f} 帧时浏览器报错: ${errors[0]}`);
      }
    }
    ffmpegProc.stdin.end();
    const [code] = await once(ffmpegProc, 'exit');
    if (code !== 0) throw new Error(`ffmpeg 编码失败，退出码 ${code}`);
    ffmpegProc = null;

    // ---- 校验输出文件 ----
    console.log('[4/4] 校验成片参数…');
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', OUT_MP4], { encoding: 'utf-8' });
    const info = (probe.stderr || '').split('\n').filter(l => /Duration:|Stream #/.test(l)).map(l => l.trim()).join('\n      ');
    const sizeMB = (fs.statSync(OUT_MP4).size / 1024 / 1024).toFixed(2);
    console.log(`      ${info}`);
    console.log(`[OK] 成片已生成: ${OUT_MP4} (${sizeMB} MB, ${totalFrames} 帧, 0 浏览器错误)`);
  }
} finally {
  if (ffmpegProc) ffmpegProc.kill('SIGKILL');
  await browser.close();
  server.close();
}
