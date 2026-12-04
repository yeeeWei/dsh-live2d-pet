/**
 * 页面内桥接层：把旧版 Electron preload 暴露的 window.petBridge 用 DOM 事件重做一遍。
 *
 * 旧版桌宠的渲染层只认识这几件事：光标位置、拖拽、窗口尺寸、显隐/退出等系统操作。
 * 这里保留同样的接口名，但实现换成页面里的 pointer 事件与 CSS 定位 ——
 * 所以 pet.js 的行为层几乎不用改，鼠标跟随反而更直接（不再是主进程 80ms 轮询）。
 *
 * 必须在 pet.js 之前加载。
 */
(() => {
  const root = document.getElementById('dsh-live2d-pet-root');
  const stage = document.getElementById('stage');
  if (!root || !stage) return;

  const STORE_KEY = 'dsh-live2d-pet:pos';
  const MARGIN = 16;

  /** @type {{x:number, y:number, anchored:boolean}} */
  let pos = { x: 0, y: 0, anchored: true };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      pos = { x: saved.x, y: saved.y, anchored: saved.anchored !== false };
    }
  } catch {
    /* localStorage 不可用就用默认角落 */
  }

  let stageW = 320;
  let stageH = 460;

  function viewport() {
    return { w: window.innerWidth || 1, h: window.innerHeight || 1 };
  }

  function clamp() {
    const v = viewport();
    const maxX = Math.max(0, v.w - stageW);
    const maxY = Math.max(0, v.h - stageH);
    pos.x = Math.max(0, Math.min(pos.x, maxX));
    pos.y = Math.max(0, Math.min(pos.y, maxY));
  }

  function place() {
    if (pos.anchored) {
      const v = viewport();
      pos.x = v.w - stageW - MARGIN;
      pos.y = v.h - stageH - MARGIN;
    }
    clamp();
    stage.style.left = pos.x + 'px';
    stage.style.top = pos.y + 'px';
    invalidateRect();
  }

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(pos));
    } catch {
      /* ignore */
    }
  }

  /* ---------------- 光标位置 ---------------- */

  const cursorSubs = new Set();
  let rectCache = null;
  function invalidateRect() {
    rectCache = null;
  }

  function emitCursor(e) {
    if (!cursorSubs.size) return;
    const bounds = rectCache || (rectCache = stage.getBoundingClientRect());
    for (const cb of cursorSubs) {
      try {
        cb({ x: e.clientX, y: e.clientY, bounds });
      } catch {
        /* 单个订阅者出错不影响其它 */
      }
    }
  }

  // 捕获阶段监听：页面里的滚动容器滚动时也能及时更新矩形
  window.addEventListener('scroll', invalidateRect, true);
  window.addEventListener('resize', () => {
    place();
  });
  window.addEventListener('pointermove', emitCursor, { passive: true });

  /* ---------------- 拖拽 ---------------- */

  let drag = null;

  const bridge = {
    // —— 光标推送：页面直接监听 pointermove，比 IPC 轮询更快 ——
    onCursor(cb) {
      cursorSubs.add(cb);
      return () => cursorSubs.delete(cb);
    },

    // —— 拖拽：pet.js 传的是 clientX/clientY（移植时已从 screenX 改过来）——
    dragStart(x, y) {
      drag = { x, y, baseX: pos.x, baseY: pos.y };
    },
    dragMove(x, y) {
      if (!drag) return;
      pos.anchored = false;
      pos.x = drag.baseX + (x - drag.x);
      pos.y = drag.baseY + (y - drag.y);
      clamp();
      stage.style.left = pos.x + 'px';
      stage.style.top = pos.y + 'px';
      invalidateRect();
    },
    dragEnd() {
      if (!drag) return;
      drag = null;
      save();
    },

    // —— 尺寸：改宠物容器大小，并通知 pet.js 重新取景 ——
    resize(width, height) {
      const w = Math.max(120, Math.round(Number(width) || stageW));
      const h = Math.max(160, Math.round(Number(height) || stageH));
      stageW = w;
      stageH = h;
      stage.style.width = w + 'px';
      stage.style.height = h + 'px';
      invalidateRect();
      place();
      window.dispatchEvent(new CustomEvent('dsh-pet-resize'));
    },

    // —— 旧版系统集成：网页版没有托盘/穿透/多实例，保留空实现让 pet.js 不必到处判空 ——
    setClickThrough() {},
    toggleClickThrough() {},
    openModelFolder() {},
    toggleVisible() {},
    contextMenu() {},
    quit() {},
    spawnInstance() {},
    closeSelf() {},
    reportScale() {},
    onSetScale() {
      return () => {};
    },
    onInstance() {
      return () => {};
    },
    onResized() {
      return () => {};
    },
    onWindowBlur(cb) {
      const h = () => cb();
      window.addEventListener('blur', h);
      return () => window.removeEventListener('blur', h);
    },
    onFlags() {
      return () => {};
    },
    ready() {},
    log(msg) {
      console.log('[dsh-live2d-pet]', msg);
    },
  };

  window.petBridge = bridge;
  place();
})();
