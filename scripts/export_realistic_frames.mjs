#!/usr/bin/env node
// 导出 6 个分镜的写实化底图：PBR 关键帧 PNG + 深度图 PNG（供本地 Flux ControlNet 用）。
// 用法：node scripts/export_realistic_frames.mjs [--scene output/hotel_full/scene.json] [--out output/photoreal/frames]
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import puppeteer from 'puppeteer-core';
import { createStaticServer } from './serve.mjs';
import { findChrome } from './deps.mjs';

const require = createRequire(import.meta.url);
const TIMELINE = require('./timeline.json');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const SCENE = opt('--scene', 'output/hotel_full/scene.json');
const OUT_DIR = path.resolve(ROOT, opt('--out', 'output/photoreal/frames'));
const DEPTH_INVERT = args.includes('--depth-invert');
// 分镜时间轴统一由 scripts/timeline.json 维护
const SHOTS = TIMELINE.shots.map(s => [s.name, s.t]);

fs.mkdirSync(OUT_DIR, { recursive: true });
const server = createStaticServer(ROOT);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const sceneUrl = `${base}/${SCENE.replace(/^\/+/, '')}`;
const pageUrl = `${base}/viewer/index.html?shot=1&scene=${encodeURIComponent(sceneUrl)}`;

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: 'new', args: ['--hide-scrollbars'] });
const page = await browser.newPage();
await page.setViewport({ width: 1920, height: 1080 });
await page.goto(pageUrl, { waitUntil: 'networkidle0' });
await page.waitForFunction('window.__c2m && window.__c2m.ready');

for (const [name, t] of SHOTS) {
  const { frame, depth, depthInv, seg } = await page.evaluate((tt, inv) => {
    const c = window.__c2m;
    c.renderFrame(tt);
    const frameUrl = c.captureCanvas();
    // 正/反双深度都导出：Flux 用反转深度（CN 0.45 无刻线伪影），普通深度留作调试/其它 CN
    const depthUrl = c.renderDepth(tt, { invert: false });
    const depthInvUrl = c.renderDepth(tt, { invert: true });
    const segUrl = c.renderSeg ? c.renderSeg(tt) : null;
    return { frame: frameUrl, depth: depthUrl, depthInv: depthInvUrl, seg: segUrl };
  }, t, DEPTH_INVERT);
  const save = (dataUrl, suffix) => {
    if (!dataUrl) return null;
    const p = path.join(OUT_DIR, `${name}${suffix}.png`);
    fs.writeFileSync(p, Buffer.from(dataUrl.split(',')[1], 'base64'));
    return p;
  };
  const f = save(frame, '');
  save(depth, '_depth');
  save(depthInv, '_depth_inv');
  save(seg, '_seg');
  console.log('✓', path.relative(ROOT, f), '+ depth×2 + seg');
}
await browser.close();
server.close();
console.log(`[OK] ${SHOTS.length} 组帧已导出到 ${path.relative(ROOT, OUT_DIR)}`);
