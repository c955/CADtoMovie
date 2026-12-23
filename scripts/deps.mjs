// 外部依赖定位工具（共享版，勿在各脚本里再复制实现）。
//
// 两个历史坑：
// 1. 中文 Windows 上 `uv run python` 默认按 GBK 输出 ffmpeg 路径，
//    Node 按 UTF-8 解码会得到 U+FFFD 乱码路径 → spawn ENOENT 静默失败。
//    必须设 PYTHONIOENCODING=utf-8。
// 2. findChrome 曾散落 6 份互不同步的副本（有的缺 Windows 路径、有的缺 CHROME_PATH）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function findFfmpeg() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  const r = spawnSync('uv', ['run', 'python', '-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], {
    cwd: ROOT, encoding: 'utf-8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split('\n').pop().trim();
  const sys = spawnSync('which', ['ffmpeg'], { encoding: 'utf-8' });
  if (sys.status === 0 && sys.stdout.trim()) return sys.stdout.trim();
  throw new Error('未找到 ffmpeg，请安装 uv 或系统 ffmpeg');
}

export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  throw new Error('未找到 Chrome/Chromium/Edge，请设置 CHROME_PATH 环境变量');
}
