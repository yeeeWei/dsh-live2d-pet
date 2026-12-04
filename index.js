/**
 * dsh-live2d-pet-web —— 宿主半侧
 *
 * 和旧版（独立 Electron 透明窗）最大的区别：
 *   - 这里不拉起任何进程，只做两件事：把 web/ 目录挂成静态路由，
 *     再往 DSH 页面 </body> 前注入一个 <script>，让桌宠渲染在页面里。
 *   - 因此桌宠和 DSH 界面同层，鼠标事件也来自页面本身，不需要 IPC 轮询。
 *
 * 挂载声明见 cordis.patch.yml；浏览器半侧的入口是 web/app.js。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStaticHandler } from './lib/serve.js';
import { resolveModelDir } from './lib/paths.js';
import { createCoreHandler, CORE_FILE } from './lib/cubism-core.js';

/** 插件名（必须与 cordis.patch.yml 的 row name 一致） */
export const name = 'dsh-live2d-pet-web';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.join(here, 'web');
const URL_PREFIX = '/dsh-live2d-pet';
const ENTRY = URL_PREFIX + '/app.js';
const MODEL_PREFIX = URL_PREFIX + '/model';
const CORE_URL = URL_PREFIX + '/vendor/' + CORE_FILE;

/** 桌面端（Electron 壳）只能吃结构化注入行，web 形态用 tapIndex，两条通道并存。 */
const DESKTOP_ROW_TEXT =
  '(function(){try{var d=document.body||document.head||document.documentElement;if(!d)return;' +
  'if(document.querySelector(\'script[data-dsh-live2d-pet]\'))return;' +
  'var s=document.createElement("script");s.src="' + ENTRY + '";' +
  's.setAttribute("data-dsh-live2d-pet","");s.onerror=function(){};d.appendChild(s)}catch(e){}})()';

/** 往 index.html 里塞一行入口脚本；已经注入过就不重复。 */
function injectEntry(html) {
  if (typeof html !== 'string' || html.includes(ENTRY)) return html;
  const tag = '<script defer src="' + ENTRY + '"></script>';
  if (html.includes('</body>')) return html.replace('</body>', tag + '</body>');
  return html + tag;
}

/**
 * Cordis 插件入口。
 * @param root - 根上下文。
 */
export function apply(root) {
  // ① 桌面端：结构化注入行。注册得越早越好（桌面壳只在启动时收集一次）。
  try {
    const off = root.on?.('webserver/index-inject', (table) => {
      try {
        if (!Array.isArray(table)) return;
        for (const row of table) {
          if (!row) continue;
          if (row.kind === 'script-src' && row.src === ENTRY) return;
          if (row.kind === 'script' && typeof row.text === 'string' && row.text.includes(ENTRY)) return;
        }
        table.push({ kind: 'script', placement: 'body', text: DESKTOP_ROW_TEXT });
      } catch {
        /* 注入表异常不影响 web 形态 */
      }
    });
    root.effect?.(() => () => {
      try {
        off?.();
      } catch {
        /* ignore */
      }
    });
  } catch {
    /* 老宿主没有这个事件，忽略 */
  }

  // ② Web 端：静态路由 + tapIndex 注入
  root.inject(['webServer'], (ctx) => {
    const webHandler = createStaticHandler(WEB_ROOT, URL_PREFIX);
    // 模型不在仓库里：从 ~/.dsh/pet-models/DeepSeek 或 PET_MODEL_DIR 指向的目录读取
    const modelDir = resolveModelDir(here);
    const modelHandler = createStaticHandler(modelDir, MODEL_PREFIX);
    const coreHandler = createCoreHandler({ webRoot: WEB_ROOT });
    console.log('[dsh-live2d-pet] 模型目录：' + modelDir);

    // 单独注册三条 prefix 时，路由匹配顺序依赖宿主实现；这里合并成一个入口，
    // 自己按"Core → 模型 → 静态资源"的顺序分派，行为可预测。
    const route = (req, res) => {
      let pathname = '';
      try {
        pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      } catch {
        /* 交给下游处理 */
      }
      if (pathname === CORE_URL) {
        coreHandler(req, res);
        return;
      }
      if (pathname === MODEL_PREFIX || pathname.startsWith(MODEL_PREFIX + '/')) {
        modelHandler(req, res);
        return;
      }
      webHandler(req, res);
    };

    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: URL_PREFIX,
      handler: route,
    }));

    ctx.effect(() => {
      const dispose = ctx.webServer.tapIndex((html) => injectEntry(html));
      return () => {
        try {
          dispose?.();
        } catch {
          /* ignore */
        }
      };
    });
  });
}
