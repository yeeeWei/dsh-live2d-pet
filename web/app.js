/**
 * 浏览器半侧入口：在 DSH 页面里挂一个固定覆盖层，再按顺序加载
 * pixi → Cubism Core → pixi-live2d-display → bridge → pet.js。
 *
 * 由宿主半侧的 tapIndex 注入到 </body> 前，桌面端则由结构化注入行加载。
 */
(() => {
  if (window.__dshLive2dPet) return;
  window.__dshLive2dPet = true;

  const PREFIX = '/dsh-live2d-pet';
  const DEFAULT_SCALE = 0.8;

  /** 只在主聊天界面挂载，避免在插件市场等 SPA 页面里干扰 React。 */
  function isChatRoot(el) {
    if (!el || !el.querySelector) return false;
    return Boolean(
      el.querySelector('textarea') ||
      el.querySelector('[contenteditable="true"]') ||
      el.querySelector('[data-composer-input]') ||
      el.querySelector('[data-composer-seat],[data-composer-card]') ||
      el.querySelector('[role="textbox"][aria-multiline="true"]'),
    );
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = false;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('加载失败：' + src));
      document.body.appendChild(s);
    });
  }

  function loadCss(href) {
    if (document.querySelector('link[data-dsh-live2d-pet-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.setAttribute('data-dsh-live2d-pet-css', '');
    document.head.appendChild(link);
  }

  function buildDom() {
    const root = document.createElement('div');
    root.id = 'dsh-live2d-pet-root';
    // 关键样式内联一份：即使 style.css 还没加载完，PIXI 初始化时也能拿到非零尺寸
    root.style.cssText = 'position:fixed;inset:0;z-index:2147483000;pointer-events:none;';
    root.innerHTML = [
      '<div id="stage" style="position:absolute;left:0;top:0;width:320px;height:460px;pointer-events:auto;"></div>',
      '<div id="hud"></div>',
      '<div id="fatal"></div>',
      '<div id="label"></div>',
      '<div id="menu"></div>',
      '<div id="submenu"></div>',
    ].join('');
    document.body.appendChild(root);
    return root;
  }

  function showFatal(message) {
    const el = document.getElementById('fatal');
    if (!el) return;
    el.textContent = message;
    el.classList.add('on');
  }

  async function boot() {
    loadCss(PREFIX + '/style.css');
    buildDom();

    // 模型不在仓库里：先探一下，缺模型时直接给出放置位置，别等 PIXI 报一堆错
    try {
      const probe = await fetch(PREFIX + '/model/pet.manifest.json', { cache: 'no-store' });
      if (!probe.ok) {
        showFatal(
          '没有找到 Live2D 模型。\n' +
          '把整理好的模型目录放到：~/.dsh/pet-models/DeepSeek\n' +
          '或在启动 dsh web 前设置 PET_MODEL_DIR=<模型目录>。\n' +
          '目录里应包含 pet.model3.json 和 pet.manifest.json。',
        );
        return;
      }
    } catch (err) {
      showFatal('读取模型清单失败：' + (err && err.message ? err.message : err));
      return;
    }

    // pet.js 从这里读取调试开关与初始尺寸
    window.__DSH_PET_DEBUG__ = /[?&]petDebug=1\b/.test(location.search);
    window.__DSH_PET_SCALE__ = DEFAULT_SCALE;

    try {
      await loadScript(PREFIX + '/vendor/pixi.min.js');
      await loadScript(PREFIX + '/vendor/live2dcubismcore.min.js');
      await loadScript(PREFIX + '/vendor/cubism4.min.js');
      await loadScript(PREFIX + '/bridge.js');
      await loadScript(PREFIX + '/pet.js');
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if (msg.includes('live2dcubismcore')) {
        showFatal(
          '缺少 Live2D Cubism Core（专有运行时，不随仓库分发）。\n' +
          '正常情况下首次请求会自动从官方下载；如果失败，请检查网络，\n' +
          '或在项目目录执行：npm run setup\n' +
          '然后刷新页面。',
        );
      } else {
        showFatal('桌宠加载失败：' + msg);
      }
      console.error('[dsh-live2d-pet]', err);
    }
  }

  let started = false;
  function start() {
    if (started) return;
    started = true;
    boot();
  }

  function tryStart() {
    if (started) return true;
    if (isChatRoot(document.getElementById('root'))) {
      start();
      return true;
    }
    return false;
  }

  if (!tryStart()) {
    // DSH 是 React SPA：先等主聊天界面出现，找到之前不碰 DOM。
    const observer = new MutationObserver(() => {
      if (tryStart()) observer.disconnect();
    });
    observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
    const timer = setInterval(() => {
      if (tryStart()) clearInterval(timer);
    }, 2000);
  }
})();
