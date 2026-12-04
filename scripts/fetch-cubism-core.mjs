#!/usr/bin/env node
/**
 * 预先下载 Live2D Cubism Core（可选）。
 *
 * 正常使用时不需要跑这个：宿主第一次收到 /vendor/live2dcubismcore.min.js 请求时
 * 会自动从官方下载并缓存。这里只是给"想提前下好 / 网络受限"的人一个手动入口。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureCubismCore } from '../lib/cubism-core.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.join(here, '..', 'web');

try {
  const file = await ensureCubismCore({ webRoot });
  console.log('Cubism Core 就绪：' + file);
} catch (err) {
  console.error('下载失败：' + (err && err.message ? err.message : err));
  process.exit(1);
}
