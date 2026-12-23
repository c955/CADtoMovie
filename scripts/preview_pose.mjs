#!/usr/bin/env node
// 多机位快速试拍工具：在同一浏览器会话中按指定时间与相机位姿输出 PNG，便于构图比选。
//
// 用法：
//   node scripts/preview_pose.mjs --scene output/hotel_full/scene.json --time 12.4 \
//     --out-dir output/hotel_full/debug \
//     --poses '[[35,-0.6,32.6,5.5],[36,0.2,32.0,5.8]]'
// 每个 pose 为 [camX, camZ, lookX, lookZ]（人视默认高 1.55m）或 [camX, camY, camZ, lookX, lookY, lookZ]。
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import { createStaticServer } from './serve.mjs';
import { findChrome } from './deps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const SCENE_REL = opt('--scene', 'output/scene.json');
const TIME = Number(opt('--time', 12.4));
const OUT_DIR = path.resolve(ROOT, opt('--out-dir', 'output/debug_poses'));
const PREFIX = opt('--prefix', 'pose');
const WIDTH = Number(opt('--width', 960));
const HEIGHT = Number(opt('--height', 540));
const POSES = JSON.parse(opt('--poses', '[]'));
fs.mkdirSync(OUT_DIR, { recursive: true });



const server = createStaticServer(ROOT);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const sceneUrl = `http://127.0.0.1:${port}/${SCENE_REL.replace(/^\/+/, '')}`;
const pageUrl = `http://127.0.0.1:${port}/viewer/index.html?shot=1&scene=${encodeURIComponent(sceneUrl)}`;

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--ignore-gpu-blocklist', '--enable-webgl',
    '--enable-unsafe-swiftshader', `--window-size=${WIDTH},${HEIGHT}`],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
  await page.goto(pageUrl, { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForFunction('window.__c2m && window.__c2m.ready === true', { timeout: 60000 });

  for (let i = 0; i < POSES.length; i++) {
    const p = POSES[i];
    const [cx, cy, cz, tx, ty, tz] = p.length === 4
      ? [p[0], 1.55, p[1], p[2], 1.20, p[3]]
      : p;
    await page.evaluate(({ t, cx, cy, cz, tx, ty, tz }) => {
      window.__c2m.renderFrame(t);
      window.__c2m.camera.position.set(cx, cy, cz);
      window.__c2m.camera.lookAt(tx, ty, tz);
      window.__c2m.camera.updateMatrixWorld(true);
      window.__c2m.renderCustom();
    }, { t: TIME, cx, cy, cz, tx, ty, tz });
    const out = path.join(OUT_DIR, `${PREFIX}_${String(i + 1).padStart(2, '0')}.png`);
    await page.screenshot({ path: out });
    console.log(`✓ ${out}`);
  }
} finally {
  await browser.close();
  server.close();
}
