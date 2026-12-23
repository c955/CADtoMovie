// 打印 director 关键机位决策（dining/entry/shot3/duskFacade）
import path from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import { createStaticServer } from './serve.mjs';
import { findChrome } from './deps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCENE = process.argv[2] || 'output/office_full/scene.json';

const server = createStaticServer(ROOT);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const sceneUrl = `http://127.0.0.1:${port}/${SCENE.replace(/^\/+/, '')}`;
const pageUrl = `http://127.0.0.1:${port}/viewer/index.html?shot=1&scene=${encodeURIComponent(sceneUrl)}`;

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: 'new', args: ['--hide-scrollbars'] });
const page = await browser.newPage();
await page.setViewport({ width: 640, height: 360, deviceScaleFactor: 1 });
await page.goto(pageUrl, { waitUntil: 'networkidle0', timeout: 60000 });
await page.waitForFunction('window.__c2m && window.__c2m.ready === true', { timeout: 60000 });

const info = await page.evaluate(() => {
  const d = window.__c2m.director;
  const v = x => x ? [x.x ?? x.pos?.[0], x.y ?? x.pos?.[1], x.z ?? x.pos?.[1]] : null;
  return {
    dining: d.dining ? { text: d.dining.text, pos: d.dining.pos } : null,
    entry: { outside: v(d.entry.outside), threshold: v(d.entry.threshold), inside: v(d.entry.inside), lookInside: v(d.entry.lookInside), dolly: v(d.entry.dolly) },
  };
});
console.log(JSON.stringify(info, null, 1));
await browser.close();
server.close();
