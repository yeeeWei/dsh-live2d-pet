#!/usr/bin/env node
/**
 * 不装 DSH 的本地预览：起一个静态服务器，模拟一个带输入框的对话页，
 * 然后按和 DSH 相同的方式加载桌宠。
 *
 *   npm run preview        # 打开 http://localhost:5177
 *
 * 好处：改 web/ 下的文件后刷新即可，不用重启 dsh web。
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStaticHandler } from '../lib/serve.js';
import { resolveModelDir } from '../lib/paths.js';
import { createCoreHandler, CORE_FILE } from '../lib/cubism-core.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.join(here, '..');
const webRoot = path.join(packageRoot, 'web');
const servePet = createStaticHandler(webRoot, '/dsh-live2d-pet');
// 模型不在仓库里：默认从 ~/.dsh/pet-models/DeepSeek 读，PET_MODEL_DIR 可覆盖
const modelDir = resolveModelDir(packageRoot);
const serveModel = createStaticHandler(modelDir, '/dsh-live2d-pet/model');
const serveCore = createCoreHandler({ webRoot });
const PORT = Number(process.env.PORT) || 5177;

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Live2D Pet 预览</title>
<style>
  html, body { margin: 0; height: 100%; }
  body { background: #0e1621; color: #cfe3f2; font: 14px/1.6 -apple-system, "PingFang SC", sans-serif; }
  #root { height: 100%; display: flex; flex-direction: column; }
  .top { flex: 1; padding: 40px 48px; overflow: auto; }
  .bubble { max-width: 680px; padding: 12px 16px; margin: 0 0 14px; border-radius: 12px; background: #16222e; border: 1px solid #23384a; }
  .composer { padding: 18px 48px 28px; }
  .card { max-width: 760px; padding: 12px; border-radius: 14px; background: #16222e; border: 1px solid #23384a; }
  textarea { width: 100%; box-sizing: border-box; min-height: 72px; resize: vertical; background: transparent; border: 0; outline: none; color: inherit; font: inherit; }
  .hint { color: #6f8ba0; font-size: 12px; margin-top: 8px; }
</style>
</head>
<body>
  <div id="root">
    <div class="top">
      <h2>Live2D Pet 本地预览</h2>
      <div class="bubble">这是模拟的 DSH 对话页。桌宠会挂在右下角，鼠标在页面里移动时它会看你。</div>
      <div class="bubble">左键拖拽可移动，单击戳一戳，右键打开动作菜单。</div>
    </div>
    <div class="composer">
      <div class="card"><textarea placeholder="模拟输入框（用于让桌宠识别当前是对话页）"></textarea></div>
      <div class="hint">预览地址：http://localhost:${PORT}</div>
    </div>
  </div>
  <script defer src="/dsh-live2d-pet/app.js"></script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(PAGE);
    return;
  }
  if (url === '/dsh-live2d-pet/vendor/' + CORE_FILE) {
    serveCore(req, res);
    return;
  }
  if (url.startsWith('/dsh-live2d-pet/model/')) {
    serveModel(req, res);
    return;
  }
  if (url.startsWith('/dsh-live2d-pet/')) {
    servePet(req, res);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, () => {
  console.log('预览已启动：http://localhost:' + PORT);
  console.log('模型目录：' + modelDir);
  console.log('提示：模型不在仓库里；Cubism Core 会在第一次请求时自动下载。');
});
