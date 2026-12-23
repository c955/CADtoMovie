#!/usr/bin/env node
// 将指定时间点的 Three.js 场景导出为 GLB + 相机/灯光 JSON，供 Blender Cycles 无头渲染。
import fs from 'fs';
import path from 'path';
import puppeteer from 'puppeteer-core';
import { createStaticServer } from './serve.mjs';
import { ROOT } from './ffmpeg.mjs';
import { findChrome } from './deps.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const TIME = Number(opt('--time', 6.1));
const SCENE_REL = opt('--scene', 'output/scene.json');
const OUT_DIR = path.resolve(ROOT, opt('--out-dir', 'output/blender'));
const WIDTH = Number(opt('--width', 1280));
const HEIGHT = Number(opt('--height', 720));



fs.mkdirSync(OUT_DIR, { recursive: true });
const server = createStaticServer(ROOT);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const sceneUrl = `http://127.0.0.1:${port}/${SCENE_REL.replace(/^\/+/, '')}`;
const pageUrl = `http://127.0.0.1:${port}/viewer/index.html?shot=1&scene=${encodeURIComponent(sceneUrl)}`;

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
try {
  const page = await browser.newPage();
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    else if (msg.type() === 'warning' && /GLTFExporter/.test(msg.text())) {
      console.log(`      [GLTFExporter] ${msg.text()}`);
    }
  });
  page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
  page.on('requestfailed', req => errors.push(`requestfailed: ${req.url()}`));

  await page.goto(pageUrl, { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForFunction('window.__c2m && window.__c2m.ready === true', { timeout: 60000 });
  console.log(`[export] 导出 t=${TIME}s 场景（${WIDTH}x${HEIGHT}）…`);

  const reference = await page.evaluate(tt => {
    window.__c2m.renderFrame(tt);
    return window.__c2m.captureCanvas();
  }, TIME);
  fs.writeFileSync(
    path.join(OUT_DIR, 'three_reference.png'),
    Buffer.from(reference.split(',')[1], 'base64'),
  );

  const data = await page.evaluate(tt => window.__c2m.exportForBlender(tt), TIME);
  if (errors.length) throw new Error(errors.join('\n'));

  const glbPath = path.join(OUT_DIR, 'scene.glb');
  fs.writeFileSync(glbPath, Buffer.from(data.glbBase64, 'base64'));
  delete data.glbBase64;
  data.source = { scene: SCENE_REL, width: WIDTH, height: HEIGHT };
  fs.writeFileSync(path.join(OUT_DIR, 'frame.json'), JSON.stringify(data, null, 2));

  const glbMB = (fs.statSync(glbPath).size / 1024 / 1024).toFixed(2);
  console.log(`      ✓ ${path.relative(ROOT, glbPath)} (${glbMB} MB)`);
  console.log(`      ✓ ${path.relative(ROOT, path.join(OUT_DIR, 'frame.json'))}`);
  console.log(`      ✓ ${path.relative(ROOT, path.join(OUT_DIR, 'three_reference.png'))}`);
} finally {
  await browser.close();
  server.close();
}
