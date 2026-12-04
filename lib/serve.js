/**
 * 只读静态文件服务：把 URL 映射到磁盘、给 Content-Type、拒绝越权路径。
 * 没有目录列表，也没有写操作。
 */
import fs from 'node:fs';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.moc3': 'application/octet-stream',
  '.ttf': 'font/ttf',
};

/**
 * 把一个已知存在的文件发出去。
 * @param req - Node 请求。
 * @param res - Node 响应。
 * @param {string} abs - 文件的绝对路径。
 * @param {string} cacheControl - Cache-Control 值。
 */
export function sendFile(req, res, abs, cacheControl = 'no-cache') {
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': cacheControl,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(abs).pipe(res);
}

/**
 * 生成一个 (req, res) 处理器。
 * @param {string} root - 允许访问的根目录（绝对路径）。
 * @param {string} urlPrefix - 该根目录对外的 URL 前缀，例如 /dsh-live2d-pet。
 */
export function createStaticHandler(root, urlPrefix) {
  const base = path.resolve(root);
  const prefix = urlPrefix.replace(/\/+$/, '');

  return function handle(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end('method not allowed');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400);
      res.end('bad url');
      return;
    }

    if (!pathname.startsWith(prefix + '/') && pathname !== prefix) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    const rel = pathname.slice(prefix.length).replace(/^\/+/, '') || 'index.html';
    const abs = path.resolve(base, rel);
    const baseWithSep = base.endsWith(path.sep) ? base : base + path.sep;
    if (abs !== base && !abs.startsWith(baseWithSep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }

    sendFile(req, res, abs);
  };
}
