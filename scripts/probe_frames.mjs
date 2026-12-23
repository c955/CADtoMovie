// 探针：按任意时间点渲染静帧（复用 viewer + director）
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import { createStaticServer } from './serve.mjs';
import { findChrome } from './deps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCENE = process.argv[2] || 'output/hotel_full/scene.json';
const OUT = process.argv[3] || path.join(os.tmpdir(), 'c2m_probe');
const TIMES = (process.argv[4] || '10.5,11.9,13.3').split(',').map(Number);



const server = createStaticServer(ROOT);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const sceneUrl = `http://127.0.0.1:${port}/${SCENE.replace(/^\/+/, '')}`;
const pageUrl = `http://127.0.0.1:${port}/viewer/index.html?shot=1&scene=${encodeURIComponent(sceneUrl)}`;

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: 'new', args: ['--hide-scrollbars'] });
const page = await browser.newPage();
await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
await page.goto(pageUrl, { waitUntil: 'networkidle0', timeout: 60000 });
await page.waitForFunction('window.__c2m && window.__c2m.ready === true', { timeout: 60000 });

fs.mkdirSync(OUT, { recursive: true });
for (const t of TIMES) {
  const dataUrl = await page.evaluate(tt => {
    window.__c2m.renderFrame(tt);
    return window.__c2m.captureCanvas();
  }, t);
  const f = path.join(OUT, `probe_t${t}.png`);
  fs.writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log('✓', f);
}
await browser.close();
server.close();
