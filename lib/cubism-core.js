/**
 * Live2D Cubism Core 的获取逻辑。
 *
 * 它是 Live2D 的专有运行时，不能随仓库分发。这里做两件事：
 *   1. 如果仓库 web/vendor 下已有（开发者手动放的），直接用；
 *   2. 否则在第一次被请求时从官方 CDN 下载到 $DSH_HOME/cache/dsh-live2d-pet/ 并复用。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { coreCacheDir } from './paths.js';
import { sendFile } from './serve.js';

export const CORE_FILE = 'live2dcubismcore.min.js';
const OFFICIAL_URL = 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js';

function vendoredPath(webRoot) {
  return path.join(webRoot, 'vendor', CORE_FILE);
}

function cachedPath() {
  return path.join(coreCacheDir(), CORE_FILE);
}

function exists(p) {
  try {
    return fs.statSync(p).size > 0;
  } catch {
    return false;
  }
}

/**
 * 返回可用的 Core 文件路径（必要时下载）。
 * @param {{webRoot: string}} options
 * @returns {Promise<string>}
 */
export async function ensureCubismCore({ webRoot }) {
  const vendored = vendoredPath(webRoot);
  if (exists(vendored)) return vendored;

  const cached = cachedPath();
  if (exists(cached)) return cached;

  const res = await fetch(OFFICIAL_URL);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length < 10_000) throw new Error('下载内容异常（' + bytes.length + ' 字节）');

  await fsp.mkdir(path.dirname(cached), { recursive: true });
  // 先写临时文件再改名，避免两个并发请求读到半个文件
  const tmp = cached + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, bytes);
  await fsp.rename(tmp, cached);
  console.log('[dsh-live2d-pet] Cubism Core 已下载到 ' + cached);
  return cached;
}

/**
 * 专门服务 /vendor/live2dcubismcore.min.js 的处理器。
 * @param {{webRoot: string}} options
 */
export function createCoreHandler({ webRoot }) {
  return async function handleCore(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end('method not allowed');
      return;
    }
    try {
      const file = await ensureCubismCore({ webRoot });
      sendFile(req, res, file, 'public, max-age=86400');
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.error('[dsh-live2d-pet] Cubism Core 获取失败：' + msg);
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        'Live2D Cubism Core 下载失败：' + msg + '\n' +
        '请检查网络后刷新页面；也可以手动执行 npm run setup 预先下载。\n',
      );
    }
  };
}
