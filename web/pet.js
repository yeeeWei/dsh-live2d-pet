/**
 * dsh-live2d-pet —— 渲染层 + 行为层
 *
 * 四层结构（越往下越"手感"，也越不依赖模型自带数据）：
 *   1. 渲染  ：pixi + pixi-live2d-display + Cubism 4 core
 *   2. 标定  ：实测哪个参数真的能带动头/眼/身体（不同模型的名字完全不一样）
 *   3. 行为  ：成对动作状态机、情绪表情调度、心情（mood）
 *   4. 活人感：头跟着眼睛转、呼吸/重心摇摆、扫视与走神、动作后的点头收势、眨眼抖动
 *
 * 为什么要第 2 层：这个模型 VTS 的「FaceAngleX」输出到的是自定义参数 `AngleX`，
 * 而标准名 `ParamAngleX` 在模型里虽然存在，却未必驱动头部。
 * 只按标准名写参数，结果就是"只有眼珠在动、头不动"，看起来像贴纸——非常诡异。
 * 所以启动时用几何位移实测一遍：给候选参数一个显著值，让 Cubism 重算，
 * 量顶点重心往哪走、走多远。谁真的让几何体动了，谁就是这一轴的执行参数。
 *
 * 硬约束（来自模型实际数据，见 pet.manifest.json）：
 *   - 动作是成对开关（举手开/关…），随机播会崩坏 → 小状态机 + 合法转移；
 *   - 表情分情绪型（可随机）与外观配置型（体型/裙长/脱鞋…，绝不随机）。
 */
'use strict';

(() => {
  /*
   * 网页版只内置一个模型（经典蓝白款），路径与存储 key 都固定，
   * 不再需要 URL 上的 model=<id> 与多模型行为档位。
   */
  const DEBUG = window.__DSH_PET_DEBUG__ === true;
  const SCALE = Math.max(0.35, Math.min(3, Number(window.__DSH_PET_SCALE__) || 0.8));
  const MODEL_URL = '/dsh-live2d-pet/model';
  const storeKey = (k) => k;

  /** 行为档位：这套数值是按内置模型调好的（全身模型 ±30° 转头的幅度） */
  const BEHAVIOR = {
    yawGain: 30, yawMax: 30,
    pitchGain: 30, pitchUp: 12, pitchDown: 9,
    rollGain: 30, rollMax: 30,
    nodMin: 4, nodMax: 7,
    bodyGain: 34, bodyMax: 30,
    eyeX: 0.9, eyeY: 0.34,
    sway: 1, wind: 1, breath: 1,
    zoom: 0.96,
    actions: null,
  };
  const B = window.petBridge || null;
  const DEMO = /[?&]petDemo=1\b/.test(location.search);

  /** 桌宠在 1x 缩放下的目标高度（CSS px） */
  const PET_HEIGHT = 460;

  /** 行为节奏（毫秒） */
  const T = {
    actionMin: 14000,
    actionMax: 34000,
    emotionMin: 4000,
    emotionMax: 9000,
    handHoldMin: 4200,
    handHoldMax: 8500,
    pairCooldown: 24000,
    dozeEveryMin: 45000,
    dozeEveryMax: 95000,
    moodMin: 35000,
    moodMax: 90000,
  };

  const hud = document.getElementById('hud');
  const labelEl = document.getElementById('label');
  const menuEl = document.getElementById('menu');
  const submenuEl = document.getElementById('submenu');
  const fatalEl = document.getElementById('fatal');
  const rnd = (min, max) => min + Math.random() * (max - min);
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function fatal(msg) {
    console.error('[pet]', msg);
    fatalEl.textContent = '桌宠出错了：\n' + msg;
    fatalEl.classList.add('on');
    if (B) B.log('fatal: ' + msg);
  }


  /* ------------------------------------------------------------------ *
   * 0. 素材清单
   * ------------------------------------------------------------------ */

  async function loadManifest() {
    const res = await fetch(MODEL_URL + '/pet.manifest.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('pet.manifest.json HTTP ' + res.status);
    return res.json();
  }

  /* ------------------------------------------------------------------ *
   * 1. 渲染
   * ------------------------------------------------------------------ */

  function createApp() {
    const app = new PIXI.Application({
      // 网页版：画布跟随宠物容器（#stage），不是整个浏览器窗口
      resizeTo: document.getElementById('stage'),
      backgroundAlpha: 0,
      antialias: true,
      powerPreference: 'low-power',
      autoDensity: false,
    });
    document.getElementById('stage').appendChild(app.view);
    app.view.style.width = '100%';
    app.view.style.height = '100%';
    app.view.style.pointerEvents = 'none';   // 命中交给 window 捕获 + alpha 判定
    return app;
  }

  /**
   * 模型画布里的**实际美术范围**（像素）。
   * 画布往往比角色大一圈（Q 版尤其严重：1000×1000 的画布里角色只占 57%），
   * 按画布取景就会一边裁一边留白，所以取景一律以这个矩形为准。
   */
  function computeArt(model) {
    const cm = model.internalModel.coreModel;
    const iw = model.internalModel.width;
    const ih = model.internalModel.height;
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    const n = cm.getDrawableCount();
    for (let i = 0; i < n; i++) {
      const v = cm.getDrawableVertexPositions(i);
      if (!v || !v.length) continue;
      for (let k = 0; k < v.length; k += 2) {
        const X = v[k], Y = v[k + 1];
        if (X < x0) x0 = X;
        if (X > x1) x1 = X;
        if (Y < y0) y0 = Y;
        if (Y > y1) y1 = Y;
      }
    }
    if (!(x1 > x0) || !(y1 > y0)) return { x: 0, y: 0, w: iw, h: ih };
    // 顶点在画布的归一化坐标 [-0.5, 0.5] 里；换回画布像素，y 轴翻转
    const art = {
      x: (x0 + 0.5) * iw,
      y: (0.5 - y1) * ih,
      w: (x1 - x0) * iw,
      h: (y1 - y0) * ih,
    };
    /*
     * 兜底：有些模型的顶点单位跟画布对不上（实测原版模型算出来比画布还大 1.8 倍），
     * 这时候"美术包围盒"是假的，宁可退回按画布取景（那套一直是好的）。
     */
    if (art.w > iw * 1.02 || art.h > ih * 1.02 || art.w < iw * 0.02 || art.h < ih * 0.02) {
      return { x: 0, y: 0, w: iw, h: ih };
    }
    return art;
  }

  let ART = null;      // 当前模型的美术矩形（画布像素）

  /** 把美术矩形按 zoom 塞进窗口，返回 { scale, x, y } */
  function fitArt(W, H) {
    const im = { w: ART.w, h: ART.h };
    const zoom = BEHAVIOR.zoom;
    const scale = Math.min(W / im.w, H / im.h) * zoom;
    const iw = ART.canvasW;
    const ih = ART.canvasH;
    return {
      scale: scale,
      x: W / 2 - (ART.x + ART.w / 2 - iw / 2) * scale,
      y: H / 2 - (ART.y + ART.h / 2 - ih / 2) * scale,
    };
  }

  function fitModel(app, model) {
    const iw = model.internalModel.width;
    const ih = model.internalModel.height;
    if (!(iw > 0) || !(ih > 0)) throw new Error('模型尺寸非法: ' + iw + 'x' + ih);
    ART = computeArt(model);
    ART.canvasW = iw;
    ART.canvasH = ih;
    if (DEBUG) window.__petArt = ART;
    const f = fitArt(app.renderer.width, app.renderer.height);
    model.scale.set(f.scale);
    model.position.set(f.x, f.y);
    return f.scale;
  }

  /**
   * 按 ArtMesh id 隐藏部件（渲染色前把 opacity 置 0，绕开 Cubism 内部的状态重算）。
   * 用途：个别模型有"给 VTS 专用"的部件，在标准 Web 运行时里会被渲染成突兀的实心方块。
   */
  /**
   * 把指定部件的透明度乘一个系数（不是清零）。
   * 模型里 ArtMesh743 / ArtMesh744 是"前倾时才出现"的两片投影，全开很重，留一半更自然。
   */
  function softenDrawables(model, ids, k) {
    if (!Array.isArray(ids) || !ids.length) return;
    const im = model.internalModel;
    const cm = im.coreModel;
    const raw = cm._model;
    const idx = ids.map((id) => cm.getDrawableIndex(id)).filter((i) => typeof i === 'number' && i >= 0);
    if (!idx.length) return;
    const r = im.renderer;
    const orig = r.drawModel.bind(r);
    r.drawModel = function patchedSoft() {
      for (const i of idx) raw.drawables.opacities[i] *= k;
      return orig();
    };
    console.log('[pet] softened drawables', ids.join(','), '->', idx.join(','), 'x' + k);
  }

  function applyHideDrawables(model, ids) {
    if (!Array.isArray(ids) || !ids.length) return;
    const im = model.internalModel;
    const cm = im.coreModel;
    const raw = cm._model;
    const idx = ids.map((id) => cm.getDrawableIndex(id)).filter((i) => typeof i === 'number' && i >= 0);
    if (!idx.length) return;
    const r = im.renderer;
    const orig = r.drawModel.bind(r);
    r.drawModel = function patched() {
      for (const i of idx) raw.drawables.opacities[i] = 0;
      return orig();
    };
    console.log('[pet] hidden drawables', ids.join(','), '->', idx.join(','));
  }

  /* ------------------------------------------------------------------ *
   * 1.5 覆盖层：非原作素材（道具 / 特效）
   *
   * 这类素材不参与模型的骨骼/物理，只能"贴"在模型上：
   *   - 每帧从模型的 drawable 顶点算出锚点（嘴巴、腰部）的屏幕坐标；
   *   - PIXI.Sprite / Graphics 画在模型上面一层；
   *   - 位置/缩放跟着模型走（窗口缩放、呼吸、前倾都跟得上），但素材本身不做形变。
   *
   * 配置在 runtime/overlay/index.json，素材在 runtime/overlay/assets/。
   * ------------------------------------------------------------------ */
  const OVERLAY_ANCHORS = {
    // 锚点 = 这几个 part 的可见 drawable 并集的中心；ox/oy 是相对 bbox 的偏移（可负）
    mouth: { parts: ['Part12', 'Part149', 'Part13'], ox: 0.34, oy: 0.62 },
    waist: { parts: ['Part89'], ox: 0.0, oy: 0.18 },
  };

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const easeOutBack = (k) => {
    const c1 = 1.70158, c3 = c1 + 1;
    const x = k - 1;
    return 1 + c3 * x * x * x + c1 * x * x;
  };

  function attachOverlayLayer(app, model, manifest) {
    const P = PIXI;
    const im = model.internalModel;
    const cm = im.coreModel;
    const raw = cm._model;
    const assets = (manifest && manifest.assets) || {};

    const root = new P.Container();
    root.eventMode = 'none';
    app.stage.addChild(root);

    // partId -> drawable 下标（只算一次；可见性每帧看 opacity）
    const partIdx = new Map();
    for (let i = 0; i < raw.parts.ids.length; i += 1) partIdx.set(String(raw.parts.ids[i]), i);
    const partDrawables = new Map();
    for (const [partId, pi] of partIdx) {
      const list = [];
      for (let i = 0; i < raw.drawables.parentPartIndices.length; i += 1) {
        if (raw.drawables.parentPartIndices[i] === pi) list.push(i);
      }
      partDrawables.set(partId, list);
    }

    const texCache = new Map();
    const sprites = new Map();
    const graphics = new Map();

    function texture(name) {
      const a = assets[name];
      if (!a) return null;
      if (!texCache.has(name)) {
        const tex = P.Texture.from(a.file);
        texCache.set(name, tex);
      }
      return texCache.get(name);
    }

    function sprite(name) {
      if (sprites.has(name)) return sprites.get(name);
      const tex = texture(name);
      if (!tex) return null;
      const s = new P.Sprite(tex);
      s.anchor.set(0.5, 0.5);
      s.alpha = 0;
      s.visible = false;
      root.addChild(s);
      sprites.set(name, s);
      return s;
    }

    function gfx(name) {
      if (graphics.has(name)) return graphics.get(name);
      const g = new P.Graphics();
      g.visible = false;
      root.addChild(g);
      graphics.set(name, g);
      return g;
    }

    function visibleBounds(indices) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
      for (const i of indices) {
        if (raw.drawables.opacities[i] < 0.05) continue;
        let b;
        try { b = im.getDrawableBounds(i); } catch { continue; }
        if (!(b.width > 0) || !(b.height > 0)) continue;
        x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
        x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height);
        n += 1;
      }
      return n ? { x0, y0, x1, y1 } : null;
    }

    /** 锚点的屏幕坐标 + 局部 bbox 尺寸（模型像素） */
    function anchor(kind) {
      const cfg = OVERLAY_ANCHORS[kind];
      if (!cfg) return null;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
      for (const pid of cfg.parts) {
        const b = visibleBounds(partDrawables.get(pid) || []);
        if (!b) continue;
        x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0);
        x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1);
        n += 1;
      }
      if (!n) return null;
      const w = x1 - x0, h = y1 - y0;
      const lx = x0 + w / 2 + (cfg.ox || 0) * w;
      const ly = y0 + h / 2 + (cfg.oy || 0) * h;
      const g = model.toGlobal(new P.Point(lx, ly));
      return { x: g.x, y: g.y, w, h };
    }

    const scale = () => model.scale.x;

    /* ---------------- 馋米饭：铁盆 + 蒸汽 + 闪光 + 口水 ---------------- */
    const RICE_DUR = 4.8;
    let rice = null;

    function startRice(now) {
      rice = { t0: now };
      const b = sprite('rice-basin');
      if (b) { b.visible = true; b.alpha = 0; }
      for (const n of ['rice-steam', 'rice-drool', 'rice-sparkle']) { const g = gfx(n); g.visible = true; }
      // 预取纹理（第一次显示时避免闪一帧空白）
      if (b && b.texture) b.texture.baseTexture.once && b.texture.baseTexture.once('loaded', () => {});
    }

    function stopRice() {
      rice = null;
      for (const s of sprites.values()) { s.visible = false; s.alpha = 0; }
      for (const g of graphics.values()) { g.visible = false; g.clear(); }
    }

    function tickRice(now) {
      if (!rice) return;
      const s = scale();
      const W = im.originalWidth;
      const t = (now - rice.t0) / 1000;
      if (t > RICE_DUR + 0.4) { stopRice(); return; }
      const a = anchor('waist');
      const bowl = sprite('rice-basin');
      if (!a || !bowl || !(bowl.texture && bowl.texture.width > 0)) return;

      const bw = 0.36 * W * s;                       // 目标宽（屏幕像素）
      const bs = bw / bowl.texture.width;            // 纹理缩放
      const inK = clamp01(t / 0.42);
      const pop = easeOutBack(inK);
      const outK = clamp01((t - (RICE_DUR - 1.1)) / 0.5);
      const alive = 1 - outK;
      // 盆会自己慢慢飘：横向 ±0.024W、纵向 ±0.012W，再叠一点呼吸感 —— 眼睛要跟着它走
      const bx = Math.sin(t * 1.5) * 0.048 * W * s;
      const by = Math.sin(t * 1.9 + 1.2) * 0.022 * W * s;

      bowl.visible = true;
      bowl.x = a.x + bx;
      bowl.y = a.y + by + outK * 0.03 * W * s;
      bowl.scale.set(bs * (0.55 + 0.45 * pop) * (1 - 0.18 * outK));
      bowl.rotation = Math.sin(t * 2.4) * 0.018 + bx / (W * s) * 0.12;
      bowl.alpha = Math.min(1, t / 0.16) * alive;
      rice.pose = { x: bowl.x, y: bowl.y - bw * 0.14, w: bw, h: bw * (bowl.texture.height / bowl.texture.width) };

      /* 蒸汽：三缕，绕圈上升，越升越淡 */
      const steam = gfx('rice-steam');
      steam.clear();
      if (t > 0.3 && alive > 0.02) {
        for (let i = 0; i < 3; i += 1) {
          const ph = (t * 0.42 + i * 0.31) % 1;
          const al = Math.sin(ph * Math.PI) * 0.38 * alive;
          if (al < 0.015) continue;
          steam.beginFill(0xeaf6ff, al);
          const r = (0.010 + 0.016 * ph) * W * s;
          steam.drawCircle(
            bowl.x + (i - 1) * bw * 0.17 + Math.sin(ph * 4 + i) * 0.006 * W * s,
            bowl.y - bw * 0.34 - ph * bw * 0.55,
            r,
          );
          steam.endFill();
        }
      }

      /* 闪光：出场那一下，盆右上方一个四角星 */
      const sparkle = gfx('rice-sparkle');
      sparkle.clear();
      if (t > 0.05 && t < 0.9) {
        const k = clamp01((t - 0.05) / 0.85);
        const al = Math.sin(k * Math.PI) * 0.9;
        const cx = bowl.x + bw * 0.42;
        const cy = bowl.y - bw * 0.30;
        const r = (0.03 + 0.05 * k) * W * s;
        sparkle.beginFill(0xfff6c8, al);
        sparkle.drawPolygon([cx, cy - r, cx + r * 0.22, cy - r * 0.18, cx + r, cy, cx + r * 0.22, cy + r * 0.18, cx, cy + r, cx - r * 0.22, cy + r * 0.18, cx - r, cy, cx - r * 0.22, cy - r * 0.18]);
        sparkle.drawCircle(cx, cy, r * 0.16);
        sparkle.endFill();
      }

      /* 口水：从嘴角挂下来 → 拉长 → 滴落一颗 → 收起 */
      const drool = gfx('rice-drool');
      drool.clear();
      const mouth = anchor('mouth');
      if (!mouth || t < 0.95 || t > 3.45) return;
      const mw = Math.max(6, mouth.w * s);           // 嘴宽（屏幕像素）；太小时给个下限
      const grow = clamp01((t - 0.95) / 0.55);
      const fade = t > 3.05 ? 1 - clamp01((t - 3.05) / 0.4) : 1;
      const al = 0.92 * fade * Math.min(1, (t - 0.95) / 0.15);
      if (al <= 0.01) return;
      // 嘴角：嘴的右下方一点点
      const x0 = mouth.x + mouth.w * s * 0.40;
      const y0 = mouth.y + mouth.h * s * 0.85;
      const strandW = 0.26 * mw;                     // 丝宽
      let L = (1.5 + 0.6 * grow) * mw;               // 丝长
      // 2.15s 起滴一颗：丝缩短、水滴坠下去
      let dropK = -1;
      if (t > 2.15 && t < 2.85) { dropK = clamp01((t - 2.15) / 0.7); L = Math.max(0.5 * mw, L - dropK * 0.5 * mw); }
      const sway = Math.sin(t * 7.5) * 0.06 * mw;    // 丝末端轻轻摆
      const x1 = x0 + sway;
      const y1 = y0 + L;
      drool.lineStyle(Math.max(0.8, strandW * 0.35), 0x6fb0e6, 0.6 * fade);
      drool.beginFill(0xbfe4ff, al);
      // 丝：上宽下窄
      drool.moveTo(x0 - strandW / 2, y0);
      drool.quadraticCurveTo(x0 - strandW * 0.35 + sway * 0.4, y0 + L * 0.55, x1 - strandW * 0.22, y1);
      drool.lineTo(x1 + strandW * 0.22, y1);
      drool.quadraticCurveTo(x0 + strandW * 0.35 + sway * 0.4, y0 + L * 0.55, x0 + strandW / 2, y0);
      drool.closePath();
      // 嘴角的小珠子（水光）
      drool.drawCircle(x0, y0, strandW * 0.55);
      // 垂着的水滴（丝末端）
      const dr = 0.78 * mw;
      drool.drawCircle(x1, y1 + dr * 0.55, dr * 0.45);
      drool.moveTo(x1 - dr * 0.22, y1 + dr * 0.1);
      drool.lineTo(x1, y1 - dr * 0.35);
      drool.lineTo(x1 + dr * 0.22, y1 + dr * 0.1);
      drool.closePath();
      drool.endFill();
      drool.lineStyle(0);
      // 高光
      drool.beginFill(0xffffff, 0.9 * fade);
      drool.drawCircle(x0 - strandW * 0.18, y0 + L * 0.30, Math.max(0.5, strandW * 0.2));
      drool.drawCircle(x1 - dr * 0.12, y1 + dr * 0.45, Math.max(0.45, dr * 0.16));
      drool.endFill();
      // 滴落的那颗：从丝末端掉下去
      if (dropK >= 0) {
        const da = (1 - dropK) * 0.95;
        const dy = dropK * dropK * 1.5 * mw;
        drool.beginFill(0xbfe4ff, da);
        drool.drawCircle(x1, y1 + dr * 0.55 + dy, dr * 0.42);
        drool.moveTo(x1 - dr * 0.2, y1 + dr * 0.55 + dy);
        drool.lineTo(x1, y1 + dr * 0.55 + dy - dr * 0.5);
        drool.lineTo(x1 + dr * 0.2, y1 + dr * 0.55 + dy);
        drool.closePath();
        drool.endFill();
        drool.beginFill(0xffffff, da * 0.85);
        drool.drawCircle(x1 - dr * 0.1, y1 + dr * 0.45 + dy, Math.max(0.4, dr * 0.12));
        drool.endFill();
      }
    }

    return {
      assets,
      anchor,
      scale,
      sprite,
      gfx,
      startRice,
      stopRice,
      tick: tickRice,
      preload() {
        sprite('rice-basin');
      },
      /** 当前盆的位置（屏幕坐标）；动作外返回 null */
      bowlPose() { return rice && rice.pose ? rice.pose : null; },
    };
  }

  /* ------------------------------------------------------------------ *
   * 2. 参数标定：哪个参数真的能带动头 / 眼 / 身体
   * ------------------------------------------------------------------ */

  /**
   * 语义角色 → 候选参数名。
   * 一个角色可能有好几套命名（标准名 / 自定义名 / 建模师个人习惯），
   * 到底哪个真的动，交给 calibrateAxes 实测。
   */
  /**
   * 参数别名：桌宠驱动层写的是"作者模型那套名字"（AngleX / PositionX …），
   * 但标准 Cubism 模型用的是 ParamAngleX / ParamBodyAngleX。
   * 写之前先解析一次，模型缺哪个就用同义的那个 —— 老模型有 AngleX，解析结果就是自己，行为不变。
   */
  const PARAM_ALIASES = {
    AngleX: ['ParamAngleX', 'FaceAngleX'],
    AngleY: ['ParamAngleY', 'FaceAngleY'],
    AngleZ: ['ParamAngleZ', 'FaceAngleZ'],
    PositionX: ['ParamBodyAngleX', 'BodyAngleX'],
    PositionY: ['ParamBodyAngleY', 'BodyAngleY'],
    PositionZ: ['ParamBodyAngleZ', 'BodyAngleZ'],
    BodyAngleX: ['ParamBodyAngleX'],
    BodyAngleY: ['ParamBodyAngleY'],
    BodyAngleZ: ['ParamBodyAngleZ'],
    EyeBallX: ['ParamEyeBallX'],
    EyeBallY: ['ParamEyeBallY'],
    Breath: ['ParamBreath'],
    MouthOpen: ['ParamMouthOpenY'],
  };

  /**
   * 参数是否真的存在。
   * 注意：Cubism 的 getParameterIndex 对**不存在**的 id 返回的是 `parameterCount`
   * （比如 65），不是 -1 —— 只判断 `< 0` 会全部误判为存在（踩过）。
   */
  function paramIndexSafe(cm, id) {
    try {
      const i = cm.getParameterIndex(id);
      const n = typeof cm.getParameterCount === 'function'
        ? cm.getParameterCount()
        : ((cm._model && cm._model.parameters && cm._model.parameters.count) || 0);
      return i >= 0 && i < n ? i : -1;
    } catch {
      return -1;
    }
  }

  /**
   * 造一个 id → 真实存在的参数 id 的解析器（带缓存）。
   * 只做"找不到就换同义词"，不做任何数值换算。
   */
  function makeParamResolver(cm) {
    const cache = new Map();
    return function resolve(id) {
      if (cache.has(id)) return cache.get(id);
      let out = id;
      if (paramIndexSafe(cm, id) < 0) {
        for (const alt of (PARAM_ALIASES[id] || [])) {
          if (paramIndexSafe(cm, alt) >= 0) { out = alt; break; }
        }
      }
      cache.set(id, out);
      return out;
    };
  }

  const ROLE_CANDIDATES = {
    headX: ['AngleX', 'ParamAngleX', 'FaceAngleX', 'PositionX'],
    headY: ['AngleY', 'ParamAngleY', 'FaceAngleY', 'PositionY'],
    headZ: ['AngleZ', 'ParamAngleZ', 'FaceAngleZ', 'PositionZ'],
    eyeX: ['ParamEyeBallX', 'EyeBallX', 'EyeBall_X'],
    eyeY: ['ParamEyeBallY', 'EyeBallY', 'EyeBall_Y'],
    bodyX: ['ParamBodyAngleX', 'BodyAngleX', 'ParamBodyAngleX2'],
    bodyY: ['ParamBodyAngleY', 'BodyAngleY', 'ParamBodyAngleY2'],
    bodyZ: ['ParamBodyAngleZ', 'BodyAngleZ', 'ParamBodyAngleRZ'],
    hipX: ['HipAngleX', 'HipAngleX2', 'HipAngleXq', 'ParamHipAngleZ2'],
    hipZ: ['HipAngleZ', 'ParamHipAngleZ', 'HipZ1', 'HipZ2'],
    shoulderY: ['ShoulderY', 'ShoulderYy'],
    shoulderZ: ['ShoulderZ', 'ShoulderX'],
    chestY: ['ChestY1', 'ChestYBS', 'ChestY2', 'ChestY3'],
    chestX: ['ChestX1', 'ChestXBS', 'ChestX2'],
    legZ: ['LEGAngleZ2'],
    breath: ['ParamBreath', 'Breath', 'Param呼吸'],
  };

  function calibrateAxes(model) {
    const im = model.internalModel;
    const cm = im.coreModel;
    const count = cm.getDrawableCount();

    // 全模型采样：测头/身体
    const stepAll = Math.max(1, Math.floor(count / 48));
    const allIdx = [];
    for (let i = 0; i < count; i += stepAll) allIdx.push(i);

    // 眼部采样：只取头脸区域的小网格，避免被裙摆/尾巴的位移淹掉
    const eyeIdx = [];
    for (let i = 0; i < count; i++) {
      const v = cm.getDrawableVertexPositions(i);
      if (!v || !v.length) continue;
      let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (let k = 0; k < v.length; k += 2) {
        x0 = Math.min(x0, v[k]); x1 = Math.max(x1, v[k]);
        y0 = Math.min(y0, v[k + 1]); y1 = Math.max(y1, v[k + 1]);
      }
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      if (Math.abs(cx) < 0.16 && cy > 0.42 && cy < 0.68 && x1 - x0 < 0.22) eyeIdx.push(i);
    }

    const centroid = (idxs) => {
      let sx = 0, sy = 0, n = 0;
      for (const i of idxs) {
        const v = cm.getDrawableVertexPositions(i);
        if (!v || !v.length) continue;
        for (let k = 0; k < v.length; k += 2) { sx += v[k]; sy += v[k + 1]; n += 1; }
      }
      return n ? [sx / n, sy / n] : [0, 0];
    };

    const probe = (id, idxs) => {
      const pi = paramIndexSafe(cm, id);
      if (pi < 0) return null;
      const def = cm.getParameterDefaultValue(pi);
      const max = cm.getParameterMaximumValue(pi);
      const min = cm.getParameterMinimumValue(pi);
      const span = Math.max(1e-6, max - min);
      const target = clamp(def + span * 0.35, min, max);
      cm.saveParameters();
      cm.update();
      const a = centroid(idxs);
      cm.setParameterValueByIndex(pi, target);
      cm.update();
      const b = centroid(idxs);
      cm.loadParameters();
      cm.update();
      return { d: [b[0] - a[0], b[1] - a[1]], max, min, def };
    };

    const axes = {};
    const used = new Set();
    for (const [role, candidates] of Object.entries(ROLE_CANDIDATES)) {
      const isEye = role.startsWith('eye');
      const idxs = isEye && eyeIdx.length ? eyeIdx : allIdx;
      // 眼睛要求的位移阈值低一个量级；呼吸这类有专用参数的直接认
      const threshold = role === 'breath' ? 1e-5 : isEye ? 3e-5 : 4e-4;
      for (const id of candidates) {
        if (used.has(id)) continue;
        const r = probe(id, idxs);
        if (!r) continue;
        const [dx, dy] = r.d;
        const along = role.endsWith('Y') ? dy : dx;
        const other = role.endsWith('Y') ? dx : dy;
        const mag = Math.hypot(dx, dy);
        const unipolar = r.min >= -1e-6 && r.max > r.min;   // 0..1 这类
        const dirOk = role === 'breath' || unipolar || mag <= threshold
          ? true
          : Math.abs(along) >= Math.abs(other) * 0.8;
        if (mag > threshold && dirOk) {
          axes[role] = {
            id,
            sign: along >= 0 ? 1 : -1,
            min: r.min,
            max: r.max,
            def: r.def,
            span: Math.max(1e-6, r.max - r.min),
            mag,
          };
          used.add(id);
          break;
        }
      }
    }

    console.log('[pet] 参数标定', JSON.stringify(axes));
    return axes;
  }

  /* ------------------------------------------------------------------ *
   * 3. 行为：动作 / 表情 / 心情
   * ------------------------------------------------------------------ */

  const MOODS = {
    calm: { sway: 1.0, actionMul: 1.0, lookAtCursor: 0.75 },
    curious: { sway: 1.25, actionMul: 0.7, lookAtCursor: 0.95 },
    sleepy: { sway: 0.65, actionMul: 1.9, lookAtCursor: 0.45 },
  };

  function createBrain(model, manifest, overlay) {
    const mm = model.internalModel.motionManager;
    const em = mm.expressionManager;

    const norm = (p) => { try { return decodeURIComponent(String(p)).replace(/\\/g, '/'); } catch { return String(p).replace(/\\/g, '/'); } };
    const motionIndex = new Map();
    for (const [group, list] of Object.entries(mm.definitions || {})) {
      (list || []).forEach((d, i) => {
        const f = d.File || d.file;
        if (f) motionIndex.set(norm(String(f)), { group, index: i });
      });
    }

    const idleRefs = (manifest.motions.idle || []).map((m) => motionIndex.get(norm(m.file))).filter(Boolean);
    const pairRefs = (manifest.motions.pairs || [])
      .map((p) => ({ key: p.key, open: motionIndex.get(norm(p.open.file)), close: motionIndex.get(norm(p.close.file)) }))
      .filter((p) => p.open && p.close);
    const available = (n) => (em ? em.definitions : []).some((d) => (d.Name ?? d.name) === n);
    // 随机池：只放 manifest 里 emotion 那一列
    const emotionNames = (manifest.expressions.emotion || []).filter(available);
    // 手动可选：池子 + 只允许点播的（比如「爱心眼」不参与随机，但菜单里还能选）
    const menuEmotions = [...new Set([...emotionNames, ...((manifest.expressions.manual || []).filter(available))])];

    const hasExpression = (n) => {
      try { return (em ? em.definitions : []).some((d) => (d.Name ?? d.name) === n); } catch { return false; }
    };

    /*
     * 换美术时"转腕"的补偿量（每个姿势可选）。
     *
     * 姿势美术和默认手臂在同一组参数下，手腕的角度差一点点；实测只有举手那条左臂
     * 差得明显（~0.2，见 README），狗尾草/竖手指的右臂两套美术基本重合。
     * 换图时在这个参数上加一个偏置、再 220ms 收回去，换图那一下就读成一次转腕。
     */
    const HAND_TURN = { '举手': { param: 'Param61', delta: 0.2, dur: 0.22 } };

    /*
     * 换美术的时机（按动作时长的比例）。手臂在裙子/胸口附近换图会穿帮，所以不能"立刻/最后"：
     * 要等手臂离开身体（或离开裙子）的那一小段再换。
     *
     * 每个姿势的手臂轨迹不一样，比例要单独调（实测见 README）：
     *   举手   —— 手一直往胸前去，40%/50% 那段手臂已经在半空；
     *   狗尾草 —— 手臂会横过胸口，开的时候要早点换（35%），放的时候要等它离开胸口再换（75%）。
     */
    const ART_SWITCH = {
      '举手': { open: 0.40, close: 0.50 },
      '狗尾草': { open: 0.35, close: 0.75 },
    };
    const ART_SWITCH_DEFAULT = { open: 0.40, close: 0.50 };

    const state = {
      hand: null, handUntil: 0, handTimer: 0, pendingOpen: 0, handToken: 0,
      lastHandPair: null, armHiddenSince: 0, armRetries: 0, handSwitch: {},
      closeDur: {}, switchReleaseAt: 0,
      closing: null,           // 正在放下：{ key, until }。这段时间里美术自身的 close 动作说了算
      ease: null,              // 参数混入：兜底放下（没有 close 动作时）/ 放下后的收尾归位
      turn: null,              // 转腕：{ t0, dur, param, from }，换美术时把手腕转回来
      artOn: 0,                // 这个时刻之前先放默认手臂（让手从裙子后面出来/进去）
      holdParams: null,        // 举着时冻结的手臂参数（key, values），防止 IDLE 把姿势带歪
      poseRecord: null,        // 正在录制 open 动作每一帧的参数（取最后一帧当冻结值）
      openDur: {},
      poseParamIds: [],        // 每个姿势 open 动作动画的那些参数 id
      idleParamIds: [],        // IDLE 自己在动的参数 id（收尾时避开）
      emotion: null, emotionTimer: 0, emotionToken: 0, mood: 'calm', lastPairAt: {}, lookAtCursor: 0.8,
      wink: null, lean: null, laugh: null, loading: null, switching: false,
      pauseUntil: 0,      // 交互/拖动期间暂停自主行为
      dragEmotion: null,  // 拖动时挂着的表情
      dragFast: false,    // 本轮拖动是否为快速
      pokeLockUntil: 0,   // 连点保护
      dragging: false,
      lastEmotion: null,
      action: null,       // 正在演的小动作：{ id, t0, dur }
      motionOk: 0, motionFail: 0,
    };

    const timers = new Set();
    function later(fn, ms) {
      const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
      timers.add(id);
      return id;
    }

    function playMotion(ref, priority) {
      if (!ref) { state.motionFail += 1; return false; }
      try {
        model.motion(ref.group, ref.index, priority);
        state.motionOk += 1;
        return true;
      } catch (e) {
        state.motionFail += 1;
        console.warn('[pet] motion fail', e);
        return false;
      }
    }

    /**
     * 放下（关键顺序：先落手，再换图层）
     *
     * 模型的美术结构：手臂有两套 ——
     *   姿势美术（`举手` / `狗尾草` / `竖食指` 那些 part）画在**最上层**；
     *   默认手/小臂（`手` / `手臂→`）画在**裙子/身体后面**（renderOrder 70~104 < 裙子的 169~228）。
     * 所以如果先把 `Movement*` 归零、再转手臂，会出现"断臂"：
     * 默认手+小臂还举在胸前 → 被身体/裙子挡住，只剩开在面前的大臂袖子。
     *
     * 正确顺序是：播 close 动作，让**姿势美术**（最前层）把手臂放下去，
     * 等手臂真的落到身侧，最后才把 `Movement*` 归零、切回藏在后面的默认手臂。
     * close 动作自带的开关轨道在半途就归零了（那时两套美术的手还差一截），
     * 所以这段时间由驱动层把开关按住（`state.closing`），到动作结束才放开。
     *
     * 万一没有 close 动作可播（换模型 / 动作加载失败），退回兜底：
     * 保持姿势美术，把参数插值回默认值（手臂落下）之后，再把开关归零。
     */
    function closeHand() {
      if (state.pendingOpen) { clearTimeout(state.pendingOpen); state.pendingOpen = 0; }
      if (state.handTimer) { clearTimeout(state.handTimer); state.handTimer = 0; }
      const key = state.hand;
      if (!key) return;
      if (isClosing(performance.now())) return;   // 已经在放下，别重入（会打断在播的 close 动作）

      const pair = pairRefs.find((p) => p.key === key);
      const now = performance.now();
      state.hand = null;
      state.handUntil = 0;
      state.armHiddenSince = 0;
      state.armRetries = 0;
      state.holdParams = null;                       // 解除"举着时冻结参数"，让 close 动作接管参数
      state.poseRecord = null;
      state.lastHandPair = key;

      const dur = (state.closeDur && state.closeDur[key]) || 1.1;   // 秒
      const played = pair ? playMotion(pair.close, 3) : false;
      if (played) {
        /*
         * 美术什么时候换回来：动作走到一半、手臂还在半空时换（而不是等手落到胯上）。
         * 换回来之后由**默认手臂**继续把手臂放下 —— 它在裙子后面，
         * 这一段下降会自然被裙子吃掉，看起来就是"手收进裙子后面"，没有消失的跳变。
         */
        const sw = ART_SWITCH[key] || ART_SWITCH_DEFAULT;
        const switchDelay = dur * sw.close * 1000;
        state.closing = { key, t0: now, until: now + dur * 1000 + 60, switchAt: now + switchDelay };
        // 如果这条 open 还没走到换美术的时机就被放下了，就别再把它切出来
        const artWasOn = now >= (state.artOn || 0);
        state.switchReleaseAt = artWasOn ? state.closing.switchAt : now;
        state.ease = null;
        // 换回来那一下，反向补一次转腕（默认手臂 +delta → 0）
        const turnCfg = HAND_TURN[key];
        if (turnCfg) {
          later(() => {
            if (state.hand || !state.closing) return;
            state.turn = {
              t0: performance.now(), dur: turnCfg.dur, param: turnCfg.param, from: turnCfg.delta,
              base: paramValue(turnCfg.param),
            };
          }, switchDelay);
        }
        // 收尾：等转腕结束、动作也走完，再把残留的手臂参数收回默认值
        later(startSettle, Math.max(dur * 1000, switchDelay + 140 + (turnCfg ? turnCfg.dur * 1000 : 0)) + 100);
      } else {
        startLowering();                             // 兜底：先落手再切图层
      }
    }

    /** 是否正在放下（close 动作还在播、姿势美术应该继续留在最前层） */
    function isClosing(now) {
      return !!state.closing && now < state.closing.until;
    }

    function openHand(key, holdOverride, token) {
      if (token !== state.handToken) return;      // 这次"打开"已经被后来的调用取消
      const pair = pairRefs.find((p) => p.key === key);
      if (!pair) return;
      // 成交动作必须成对播：手上已经有别的姿势，先播它的 close
      if (state.hand && state.hand !== key) closeHand();
      playMotion(pair.open, 3);
      state.hand = key;
      /*
       * 美术什么时候换：不是一抬手就换，而是等手臂抬离裙子（约 40% 进度）再换。
       * 早期让**默认手臂**跟着抬 —— 它在裙子后面，手是"从裙子后面伸出来"的；
       * 等手臂离开裙子范围，再切到姿势美术（它画在最前面，再早切会看见手凭空冒出来）。
       */
      const od = ((state.openDur && state.openDur[key]) || 1.2);
      const sw = ART_SWITCH[key] || ART_SWITCH_DEFAULT;
      const artDelay = od * sw.open * 1000;
      state.artOn = performance.now() + artDelay;
      const turnCfg = HAND_TURN[key];
      if (turnCfg) {
        later(() => {
          if (state.hand !== key || isClosing(performance.now())) return;
          state.turn = {
            t0: performance.now(), dur: turnCfg.dur, param: turnCfg.param, from: -turnCfg.delta,
            base: paramValue(turnCfg.param),
          };
        }, artDelay);
      }
      state.lastHandPair = key;
      state.armHiddenSince = 0;
      state.switchReleaseAt = 0;
      state.armRetries = 0;
      state.closing = null;      // 上一轮放下已经结束（setHand 里等过它了）
      state.ease = null;
      state.lastPairAt[key] = performance.now();
      if (typeof brain.onAction === 'function') brain.onAction(key);
      const hold = holdOverride || rnd(T.handHoldMin, T.handHoldMax);
      state.handUntil = performance.now() + hold;
      /*
       * 录下 open 动作每一帧的姿势参数，动作放完时把**最后一帧**当作冻结值。
       * 不能等固定时间拍一次快照：IDLE 会持续改写这些参数（实测 Param56/57 在 0.03~0.99 之间来回），
       * 拍早拍晚都拍到 IDLE 的值，姿势就歪了。
       */
      state.poseRecord = {
        key,
        ids: state.poseParamIds || [],
        until: performance.now() + ((state.openDur && state.openDur[key]) || 1.2) * 1000,
        values: null,
      };
      if (state.handTimer) clearTimeout(state.handTimer);
      state.handTimer = later(() => { if (state.hand === key) closeHand(); }, hold);
    }

    /**
     * 每帧兜底（美术侧）：状态说"手已经放下"，但某套默认手臂的美术还藏着，
     * 说明姿势美术还挂在前面 —— 把状态机掰回来，让驱动层把开关写 0。
     *
     * 为什么需要：手部姿势靠参数切美术。动作被插入 / 被打断时，
     * 偶尔会出现"状态改了、开关没归零"。
     * 注意要**两套默认手臂分别判断**：`举手` 藏的是 Part129/131，
     * `狗尾草`/`竖手指` 藏的是 Part128/130，只看一套会漏。
     */
    function handArtWatch(now) {
      const cm2 = model.internalModel.coreModel;
      const raw = cm2._model;
      if (!raw || !raw.drawables) return;
      if (isClosing(now)) { state.armHiddenSince = 0; return; }
      let stuck = false;
      try {
        const sets = ART_ARM_SETS
          .map((ids) => ids.map((id) => { try { return cm2.getDrawableIndex(id); } catch { return -1; } })
            .filter((i) => typeof i === 'number' && i >= 0))
          .filter((idx) => idx.length > 0);
        // 某一套被整整齐齐地藏起来 = 那套的姿势美术还开着
        stuck = sets.some((idx) => idx.every((i) => raw.drawables.opacities[i] < 0.5));
      } catch { return; }
      if (!stuck || state.hand || now < state.switchReleaseAt) { state.armHiddenSince = 0; state.armRetries = 0; return; }
      if (!state.armHiddenSince) { state.armHiddenSince = now; return; }
      if (now - state.armHiddenSince < 1000) return;
      if (state.armRetries >= 4) return;
      state.armRetries += 1;
      state.armHiddenSince = now;
      /*
       * 这里**不要**重播 close 动作：那种情况下手臂参数早已回到静止值，
       * 再播一遍 close 会把它从静止值拉回"举着手"的第一帧，反而又抬一次手。
       * 直接把状态机掰回"已放下"，让驱动层下一帧把 Movement* 写 0 就够了。
       */
      console.warn('[pet] 手臂美术没回来（开关没归零），强制换回默认手臂：' + state.lastHandPair);
      state.closing = null;
      state.switchReleaseAt = 0;
    }

    /**
     * 每帧兜底：手举的时间超了还没放下，就强制放下。
     * 定时器可能被"同 key 复用 / 连点 / 动作被打断"弄丢，光靠 setTimeout 会卡在举手不放。
     */
    function guardHand(now) {
      if (!state.hand || !state.handUntil) return;
      if (now > state.handUntil + 900) closeHand();
    }

    function setHand(key, holdOverride) {
      // 任何一次 setHand 都先作废"还在等待里的 open"
      state.handToken = (state.handToken || 0) + 1;
      const token = state.handToken;
      if (state.pendingOpen) { clearTimeout(state.pendingOpen); state.pendingOpen = 0; }

      if (!key) { closeHand(); return; }

      if (state.hand === key) {
        // 已经在举着同一只手：续时间，并且**取消旧的 close 定时器**，否则它会按旧 deadline 提前放下
        const hold = holdOverride || rnd(T.handHoldMin, T.handHoldMax);
        state.handUntil = performance.now() + hold;
        if (state.handTimer) clearTimeout(state.handTimer);
        state.handTimer = later(() => { if (state.hand === key) closeHand(); }, hold);
        return;
      }
      if (state.hand) closeHand();
      /*
       * 换手要等上一只手**放完**再抬：close 动作要 1 秒左右才把开关归零，
       * 中途插一条 open 会把美术半途切回去（又是断臂）。
       * 没有在放的时候仍然留 420ms，让切换参数先走完。
       */
      const wait = Math.max(420, state.closing ? Math.max(0, state.closing.until - performance.now()) + 80 : 0);
      state.pendingOpen = later(() => { state.pendingOpen = 0; openHand(key, holdOverride, token); }, wait);
    }

    /** 读当前参数值（读不到就 0），转腕记录 base 用 */
    function paramValue(pid) {
      try {
        const cm2 = model.internalModel.coreModel;
        const v = cm2.getParameterValueById(pid);
        return Number.isFinite(v) ? v : 0;
      } catch { return 0; }
    }

    /** 取参数默认值（模型的"中性"值），取不到返回 null */
    function paramDefault(pid) {
      try {
        const cm2 = model.internalModel.coreModel;
        const i = typeof cm2.getParameterIndex === 'function' ? cm2.getParameterIndex(pid) : -1;
        if (!(i >= 0 && i < cm2.getParameterCount())) return null;
        const v = cm2.getParameterDefaultValue(i);
        return Number.isFinite(v) ? v : null;
      } catch { return null; }
    }

    /**
     * 兜底放下（美术没有 close 动作 / 动作播不出来时）。
     * 顺序同样必须是"先落手、再换图层"：保持姿势美术，把参数插回默认值（手臂落下），
     * 落完才让驱动层把 `Movement*` 归零。
     */
    function startLowering() {
      const now = performance.now();
      const keys = [];
      try {
        const cm2 = model.internalModel.coreModel;
        for (const pid of (state.poseParamIds || [])) {
          const b = paramDefault(pid);
          if (b === null) continue;
          const cur = cm2.getParameterValueById(pid);
          if (!Number.isFinite(cur) || Math.abs(cur - b) < 0.02) continue;
          keys.push([pid, cur, b]);
        }
      } catch { /* 忽略 */ }
      state.ease = { t0: now, dur: 0.32, keys };
      state.closing = null;
      state.switchReleaseAt = now + (keys.length ? 360 : 0);   // 手落下去之后才允许换美术
      if (!keys.length) console.warn('[pet] 没有可播的 close 动作，手臂参数已在默认值，直接换回默认美术');
    }

    /**
     * 放下之后的收尾：把残留的手臂参数轻轻收回**默认值**。
     *
     * 为什么需要：这个运行时对每条动作的尾部做淡出（模型里 FadeOutTime=0.4s），
     * close 动作最后 0.4 秒其实没走完 —— 实测狗尾草的手腕停在 -0.39 而不是作者写的 -0.009。
     * 不收回来的话，就是交接里说的"归位后手臂姿态和没举过手时仍有细微差别"。
     * 跳过 IDLE 自己在动的参数（光效 Param56/57 等），别和待机打架。
     */
    function startSettle() {
      if (state.hand || isClosing(performance.now())) return;   // 又举起来了 / 还在放：别抢
      const skip = new Set(state.idleParamIds || []);
      const keys = [];
      try {
        const cm2 = model.internalModel.coreModel;
        for (const pid of (state.poseParamIds || [])) {
          if (skip.has(pid)) continue;
          const b = paramDefault(pid);
          if (b === null) continue;
          const cur = cm2.getParameterValueById(pid);
          if (!Number.isFinite(cur) || Math.abs(cur - b) < 0.02) continue;
          keys.push([pid, cur, b]);
        }
      } catch { /* 忽略 */ }
      if (keys.length) state.ease = { t0: performance.now(), dur: 0.25, keys };
    }

    /** 每帧把参数混入（兜底落手 / 收尾归位）写进去 */
    function applyEase(now, setP) {
      const r = state.ease;
      if (!r) return;
      const k = Math.min(1, (now - r.t0) / (r.dur * 1000));
      const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k);
      for (const [pid, v0, v1] of r.keys) setP(pid, v0 + (v1 - v0) * e);
      if (k >= 1) state.ease = null;
    }

    /** 把手上/脸上的状态一次性复位（预览与调试用） */
    function resetAll() {
      state.action = null;
      if (overlay) overlay.stopRice();
      closeHand();
      clearEmotion();
      state.laugh = null;
      state.lean = null;
      state.wink = null;
    }

    /** 交互后给一段"喘息"：这段时间内自主行为让路，避免刚被戳完就开始自己加戏 */
    function postpone(ms) {
      state.pauseUntil = Math.max(state.pauseUntil, performance.now() + ms);
    }

    function pickPair() {
      const now = performance.now();
      const ok = pairRefs.filter((p) => now - (state.lastPairAt[p.key] || 0) > T.pairCooldown);
      return ok.length ? pick(ok) : null;
    }

    function clearEmotion() {
      state.emotionToken = (state.emotionToken || 0) + 1;   // 作废在途的过渡
      if (state.emotionTimer) { clearTimeout(state.emotionTimer); state.emotionTimer = 0; }
      state.switching = false;
      state.emotion = null;
      state.dragEmotion = null;      // 别留下指向已清表情的僵尸引用
      try { em && em.resetExpression(); } catch { /* 忽略 */ }
    }

    /**
     * 换表情走"带过渡"的路径：
     * 这个模型的表情本质是美术开关（keyN 参数切图），换图是瞬变的、没法插值；
     * 所以过渡靠**先回到中性 + 顺手眨一下眼**来遮住那一下跳变（≈170ms），
     * 比直接硬切自然得多。发呆中不走过渡（要立刻看到加载表情）。
     */
    function setEmotion(name, holdMs) {
      if (!name) return;

      // 每次调用递增 token：旧的过渡定时器就算已经排上队，也不会再回盖新表情
      state.emotionToken = (state.emotionToken || 0) + 1;
      const token = state.emotionToken;
      if (state.emotionTimer) { clearTimeout(state.emotionTimer); state.emotionTimer = 0; }

      const applyNow = () => {
        if (token !== state.emotionToken) return;      // 已被后来的调用取代
        state.switching = false;
        try { model.expression(name); state.emotion = name; }
        catch (e) { console.warn('[pet] expression fail', name, e); return; }
        if (holdMs) later(() => { if (state.emotion === name) clearEmotion(); }, holdMs);
      };

      const needTransition = state.emotion && state.emotion !== name && !state.loading;
      if (!needTransition) { applyNow(); return; }

      state.switching = true;
      try { em && em.resetExpression(); } catch { /* 忽略 */ }
      state.emotion = null;
      try { if (typeof brain.blink === 'function') brain.blink(); } catch { /* 忽略 */ }
      state.emotionTimer = later(applyNow, 170);
    }

    function randomEmotion(holdMs) {
      if (state.loading) return;      // 发呆中不许换表情
      if (!emotionNames.length) return;
      let name = pick(emotionNames);
      if (emotionNames.length > 1 && name === state.lastEmotion) {
        name = pick(emotionNames.filter((n) => n !== state.lastEmotion));
      }
      state.lastEmotion = name;
      if (name === '加载') { startLoading(); return; }   // 抽到「加载」= 真的呆住一会儿
      setEmotion(name, holdMs || rnd(T.emotionMin, T.emotionMax));
    }

    function rollMood() {
      const r = Math.random();
      const next = r < 0.55 ? 'calm' : r < 0.88 ? 'curious' : 'sleepy';
      const cfg = MOODS[next];
      state.mood = next;
      state.lookAtCursor = cfg.lookAtCursor;
      if (typeof brain.onMood === 'function') brain.onMood(next, cfg);
      later(rollMood, rnd(T.moodMin, T.moodMax));
    }

    function scheduleAction() {
      const cfg = MOODS[state.mood] || MOODS.calm;
      later(() => {
        // 交互中 / 拖动中 / 刚被戳完 / 发呆中：不给自己加戏
        if (state.loading) {
          scheduleAction();
          return;
        }
        if (state.dragging || performance.now() < state.pauseUntil) {
          const wait = state.dragging ? 1500 : Math.max(300, state.pauseUntil - performance.now() + 300);
          later(scheduleAction, wait);   // 之前把 wait 算出来就扔了，等于又睡 14~34 秒
          return;
        }
        const roll = Math.random();
        if (roll < 0.18) {
          wiggleTail(rnd(5, 9));            // 先抖个尾巴（最常见的小动作）
        } else if (roll < 0.5) {
          const pair = pickPair();
          if (pair) setHand(pair.key);
          else randomEmotion();
        } else if (roll < 0.85) {
          randomEmotion();
        } else {
          const pair = pickPair();
          if (pair) setHand(pair.key);
          later(() => randomEmotion(), 500);
        }
        scheduleAction();
      }, rnd(T.actionMin, T.actionMax) * cfg.actionMul);
    }

    function scheduleDoze() {
      later(() => {
        const busy = state.loading || state.dragging || state.dragEmotion
          || performance.now() < state.pauseUntil;
        if (!busy) {                   // 发呆/拖动/刚交互完：这一轮清场跳过
          closeHand();
          clearEmotion();
        }
        scheduleDoze();
      }, rnd(T.dozeEveryMin, T.dozeEveryMax));
    }

    /**
     * 点击交互的动作目录（也就是"戳一下可能发生什么"的清单）。
     * 权重是相对值，总和不必是 100。想加新动作就往这里加一条。
     */
    const ALL_INTERACTIONS = [
      // chooser: 这条本身没有动作，只是"选一个具体项"的入口；
      // 当前模型没得选（比如没有手势动作、没有衣橱）时整条隐藏，而不是掉进「动作」里变空项。
      { id: 'expression', name: '随机表情', weight: 26, chooser: true },
      { id: 'hand', name: '换个手部姿势', weight: 24, chooser: true },
      { id: 'wink', name: '歪头 wink', weight: 18 },
      { id: 'fluster', name: '抚胸微笑（前倾）', weight: 16 },
      { id: 'tail', name: '尾巴抖一抖', weight: 12 },
      { id: 'nod', name: '轻轻点头', weight: 4 },
      { id: 'loading', name: '发呆（加载中）', weight: 3 },
    ];

    // 按模型档位裁剪：Q 版只留参数演得出来的那几个
    const INTERACTIONS = BEHAVIOR.actions
      ? ALL_INTERACTIONS.filter((x) => BEHAVIOR.actions.indexOf(x.id) >= 0)
      : ALL_INTERACTIONS;

    function pickInteraction() {
      const pool = INTERACTIONS.filter((x) => x.weight > 0);
      const total = pool.reduce((a, x) => a + x.weight, 0);
      let roll = Math.random() * total;
      for (const item of pool) {
        roll -= item.weight;
        if (roll <= 0) return item;
      }
      return pool[0] || INTERACTIONS[0];
    }

    /** 歪头 wink：单眼闭合 + 歪头，0.9 秒 */
    function wink() {
      // wink 是单眼动作，这期间必须禁掉自动眨眼/遮跳变眨眼，否则两只眼会一起闭上
      if (typeof brain.suppressBlink === 'function') brain.suppressBlink(1400);
      state.wink = { t0: performance.now(), dur: 0.95, side: Math.random() < 0.5 ? 'R' : 'L' };
      if (typeof brain.onAction === 'function') brain.onAction('wink');
    }

    /**
     * 抚胸微笑（前倾）：手放胸口 + 眯眼微笑 + 身体前倾。
     *   - 手放胸口 = 「举手」那组成对动作的"打开"（卖家的叫法是 抚胸手）
     *   - 眯眼微笑 = 合并表情「＞＜加兔牙」（运行时一次只能一条表情，所以在文件层面并好了）
     *   - 前倾 = 推 LeanInput（物理输入，实测负值是朝镜头倾）
     */
    function fluster() {
      const pair = pairRefs.find((p) => p.key === '举手') || pairRefs[0];
      if (pair) setHand(pair.key, 3800);
      // 笑：不靠 ＞＜，用「兔牙」（笑牙）+ 程序化张嘴（驱动层按 2.6Hz 开合，像真的在笑）
      const smile = hasExpression('兔牙') ? '兔牙' : null;
      if (smile) setEmotion(smile, 3600);
      state.laugh = { t0: performance.now(), dur: 3.2 };
      state.lean = { t0: performance.now(), dur: 2.8, amp: 1.0 };
      if (typeof brain.onAction === 'function') brain.onAction('fluster');
    }

    /** 尾巴抖一抖：没有独立尾巴骨骼（实测最能动尾巴的是 ParamBodyAngleZ，
     *  而它是物理输出），所以用"给底盘一个衰减振荡"来带动尾巴的物理余波。 */
    function wiggleTail(amp) {
      brain.tailWiggle = { t0: performance.now(), dur: 1.0, amp: amp || 7 };
      if (typeof brain.onAction === 'function') brain.onAction('tail');
    }

    /**
     * 馋米饭：铁盆出现 → 爱心眼 + 脸红 + 低头 → 流口水 → 盆消失。
     *
     * 这是"没有官方动作"的小剧：盆是覆盖层贴图（overlay/rice-basin），
     * 表情不走 exp3（运行时一次只能一条表情），而是直接写 key4/key7 参数，
     * 这样"爱心眼 + 脸红 + 张嘴"能同时出现；头部/嘴巴在 afterMotionUpdate 的最后写，
     * 每帧按时间包络收放，动作结束自然回落。
     */
    function riceBowl() {
      if (state.loading || state.action) return false;
      const now = performance.now();
      const DUR = 4800;
      closeHand();
      state.action = { id: 'rice', t0: now, dur: DUR };
      if (typeof brain.suppressBlink === 'function') brain.suppressBlink(DUR + 800);
      if (overlay) overlay.startRice(now);
      postpone(DUR);
      later(() => { if (state.action && state.action.id === 'rice') state.action = null; }, DUR + 60);
      if (typeof brain.onAction === 'function') brain.onAction('rice');
      if (DEBUG) console.warn('[pet] 馋米饭：盆出现，口水预备');
      return true;
    }

    /** 切换某一组手部动作（已开就关，没开就开） */
    function togglePair(key) {
      if (state.hand === key) setHand(null);
      else setHand(key);
    }

    /**
     * 「加载」发呆：一段时间里彻底不响应交互（左右键都没反应、也不跟鼠标）。
     * 表情用合并好的「加载加圈圈眼」（key8 + key3~key6，参数不冲突）。
     */
    function loadingExpressionName() {
      if (hasExpression('加载加圈圈眼')) return '加载加圈圈眼';
      if (hasExpression('加载')) return '加载';
      return null;
    }

    /** 发呆期间若表情被别的定时器清掉了，把它补回来（视觉和状态不许脱节） */
    function ensureLoadingVisual() {
      if (!state.loading || state.switching) return;
      const name = loadingExpressionName();
      if (name && state.emotion !== name) setEmotion(name, 0);
    }

    function startLoading(durMs) {
      if (state.loading) return true;      // 已经在发呆：别重入（会让前一个定时器提前结束它）
      const name = loadingExpressionName();
      // 模型里没有「加载」表情就别装发呆：宁可正常交互，也不要"卡住但什么都没有"
      if (!name) {
        if (DEBUG) console.warn('[pet] 没有可用的加载表情，跳过发呆');
        return false;
      }
      const dur = durMs || rnd(4500, 6500);
      state.loading = { t0: performance.now(), dur };
      closeHand();
      clearEmotion();
      setEmotion(name, 0);                  // 不过期，等 loading 结束统一清
      if (DEBUG) console.warn('[pet] 加载中（交互暂停 ' + Math.round(dur) + 'ms）');
      later(() => {
        if (!state.loading) return;
        state.loading = null;
        clearEmotion();
        postpone(600);
        if (DEBUG) console.warn('[pet] 加载结束，恢复交互');
      }, dur);
      return true;
    }

    /** 某个交互下的具体选项（右键菜单的二级列表用） */
    function optionsFor(id) {
      if (id === 'expression') return menuEmotions.map((n) => ({ id: 'expr:' + n, label: n }));
      if (id === 'hand') return pairRefs.map((x) => ({ id: 'hand:' + x.key, label: x.key }));
      return [];
    }

    /** 执行某个交互（右键菜单与"戳一戳"共用这一条路径） */
    function runInteraction(id) {
      if (id === 'loading') return startLoading();
      if (state.loading) return false;          // 发呆期间不接受任何交互
      if (id.startsWith('expr:')) {
        const name = id.slice(5);
        if (hasExpression(name)) { setEmotion(name, rnd(2000, 3200)); state.lastEmotion = name; }
        return true;
      }
      if (id.startsWith('hand:')) {
        setHand(id.slice(5), rnd(2600, 4200));
        return true;
      }
      switch (id) {
        case 'wink': wink(); break;
        case 'fluster': fluster(); break;
        case 'tail': wiggleTail(rnd(6, 10)); break;
        case 'rice': riceBowl(); break;
        case 'nod': if (typeof brain.onAction === 'function') brain.onAction('nod'); break;
        case 'hand': {
          const pair = pickPair();
          if (pair) setHand(pair.key, rnd(2400, 4000));
          else randomEmotion(rnd(1800, 3000));
          break;
        }
        case 'expression':
        default: randomEmotion(rnd(1800, 3200)); break;
      }
      return true;
    }

    function poke() {
      if (state.loading) return false;          // 发呆中：点它也没反应
      if (state.action) return false;           // 小动作演到一半：让它演完
      const now = performance.now();
      if (now < state.pokeLockUntil) return false;       // 连点保护：0.8 秒内只应一次
      state.pokeLockUntil = now + 800;

      // 被戳 → 立刻精神起来（打盹时尤其明显）
      if (state.mood === 'sleepy') {
        state.mood = 'curious';
        state.lookAtCursor = MOODS.curious.lookAtCursor;
        if (typeof brain.onMood === 'function') brain.onMood('curious', MOODS.curious);
      }

      const picked = pickInteraction();
      runInteraction(picked.id);
      if (DEBUG) console.warn('[pet] 戳 →', picked.name);
      // 反应结束后留 1.4 秒安静，再让自主行为接回来
      postpone(3600);
      if (typeof brain.onPoke === 'function') brain.onPoke();
      return true;
    }

    /**
     * 被拎起来时的表情：＞＜（0.8）或 脸红（0.2）。
     * 拖动期间一直挂着（不设过期时间），松手后再淡出，像"被拎着不好意思/挣扎"。
     */
    const DRAG_EMOTIONS = [['＞＜', 0.8], ['脸红', 0.2]];
    // 拖得飞快时，把两个表情合起来用（准备模型时已把两份 .exp3.json 的参数并成一条）
    const DRAG_FAST_EMOTION = '＞＜加脸红';

    function pickDragEmotion() {
      const roll = Math.random();
      let acc = 0;
      for (const [name, weight] of DRAG_EMOTIONS) {
        acc += weight;
        if (roll <= acc && emotionNames.includes(name)) return name;
      }
      return emotionNames.includes(DRAG_EMOTIONS[0][0]) ? DRAG_EMOTIONS[0][0] : emotionNames[0];
    }

    /** 拖得猛（速度超阈值）→ 换成「＞＜ + 脸红」的合并表情 */
    function setDragFast(fast) {
      if (!fast || !state.dragging || state.dragFast) return;
      if (!hasExpression(DRAG_FAST_EMOTION)) return;
      state.dragFast = true;
      state.dragEmotion = DRAG_FAST_EMOTION;
      setEmotion(DRAG_FAST_EMOTION, 0);
    }

    /** 拖动开始/结束：拖动期间完全暂停自主行为，松手后缓一拍再恢复 */
    function setDragging(on) {
      const next = !!on;
      if (next === state.dragging) return;
      state.dragging = next;

      if (next) {
        const name = pickDragEmotion();
        if (name) {
          setEmotion(name, 0);          // 0 = 不过期，挂着直到松手
          state.dragEmotion = name;
        }
      } else {
        state.dragFast = false;
        const held = state.dragEmotion;
        state.dragEmotion = null;
        // 松手后 0.5~0.9 秒再淡出，别"啪"一下恢复
        if (held) later(() => { if (state.emotion === held) clearEmotion(); }, rnd(500, 900));
        postpone(1200);
      }
    }

    /**
     * 手部姿势靠 `Movement1/2/3` 三个开关参数切美术（每个 open 动作会把对应的那个推到 1）。
     * 坑在于**有些 close 动作并不把所有开关归零**（「竖手指切回默认」只关 Movement3），
     * 所以一旦某条 close 被后面的动作顶掉，开关就卡在 1 —— 表现就是"手一直举着放不下来"。
     * 启动时读一遍每个 open 动作，建立 参数 → 姿势 的映射，之后由驱动层独占写入。
     */
    async function collectHandSwitches(pairs) {
      const map = {};        // Movement 参数 id → 姿势 key
      const closeDur = {};   // 姿势 key → close 动作时长（秒）
      const openDur = {};    // 姿势 key → open 动作时长（秒）
      const paramIds = new Set();   // 姿势 open 动作动画到的参数（举着时要冻结它们）
      const idleIds = new Set();    // IDLE 自己在动的参数（收尾时不许抢）
      const load = async (file) => {
        const url = MODEL_URL + '/' + String(file).split('/').map(encodeURIComponent).join('/');
        const res = await fetch(url);
        return res.json();
      };
      for (const m of (manifest.motions.idle || [])) {
        try {
          const json = await load(m.file);
          for (const c of json.Curves || []) {
            if (c.Target === 'Parameter' && c.Id) idleIds.add(String(c.Id));
          }
        } catch { /* 没有 IDLE 文件就算了 */ }
      }
      for (const p of pairs) {
        try {
          const json = await load(p.open.file);
          for (const c of json.Curves || []) {
            if (c.Target !== 'Parameter') continue;
            if (!/^Movement\d+$/.test(String(c.Id))) {
              if (c.Id) paramIds.add(String(c.Id));      // 非开关参数 = 手臂/袖子的形状参数
              continue;
            }
            const segs = c.Segments || [];
            const last = segs[segs.length - 1];
            if (typeof last === 'number' && last > 0.5) map[c.Id] = p.key;
          }
        } catch { /* 这个模型没有开关参数就算了 */ }
        try {
          const oj = await load(p.open.file);
          const od = Number(oj && oj.Meta && oj.Meta.Duration);
          if (Number.isFinite(od) && od > 0) openDur[p.key] = od;
        } catch { /* 忽略 */ }
        try {
          const cj = await load(p.close.file);
          const d = Number(cj && cj.Meta && cj.Meta.Duration);
          if (Number.isFinite(d) && d > 0) closeDur[p.key] = d;
        } catch { /* 忽略 */ }
      }
      return { map, closeDur, openDur, paramIds: [...paramIds], idleParamIds: [...idleIds] };
    }

    const brain = {
      state, pairRefs, emotionNames, idleRefs, poke, setEmotion, setHand,
      wiggleTail, togglePair, randomEmotion, setDragging, setDragFast, postpone,
      interactions: INTERACTIONS, wink, fluster, runInteraction, optionsFor, startLoading, ensureLoadingVisual, menuEmotions, guardHand, resetAll, handArtWatch, collectHandSwitches, applyEase, riceBowl,
      tailWiggle: null,
      start() { rollMood(); scheduleAction(); scheduleDoze(); },
      stop() {
        for (const id of timers) clearTimeout(id);
        timers.clear();
        clearEmotion();
      },
    };
    return brain;
  }

  /* ------------------------------------------------------------------ *
   * 4. 活人感：头随身动、呼吸、重心、点头收势、眨眼抖动
   * ------------------------------------------------------------------ */

  function createParamWriter(model, axes) {
    const cm = model.internalModel.coreModel;
    return {
      /** 按"参数自身量程的百分比"叠加到当前值（ratio: -1..1），自动带上模型自己的方向符号 */
      ratio(role, v) {
        const a = axes[role];
        if (!a || !v) return;
        try { cm.addParameterValueById(a.id, v * a.span * 0.5 * a.sign, 1); } catch { /* 没有这个参数 */ }
      },
      /** 直接写值，只用于 0..1 这类"驱动型"参数（呼吸） */
      set01(role, t) {
        const a = axes[role];
        if (!a) return;
        try { cm.setParameterValueById(a.id, a.min + (a.max - a.min) * clamp(t, 0, 1), 1); } catch { /* 忽略 */ }
      },
    };
  }

  /**
   * 驱动层：**唯一**写参数的地方。
   *
   * 读 physics3.json 得到的事实（131 条物理链）：
   *   AngleX/Y/Z     → ParamAngleX/Y/Z（头部，带滞后）→ 前后发、耳、蝴蝶结
   *   PositionX/Y/Z  → ParamBodyAngleX/Z、HipAngle*、手臂、裙摆
   *   ParamBreath    → 胸、裙摆、袖子、头发、耳朵（一大片）
   * 这些是**输入**参数：物理每帧把输出算出来覆盖掉，所以对它们必须 set（不是 add），
   * 否则会一直累加直到顶到上限（真的会顶到 30）。
   *
   * 所以：所有"活人感"在这里汇合成一组绝对值，一次写完，物理负责余波。
   */
  // 默认手臂的两套美术（左/右各一套），摆姿势时对应那一套会被藏起来。
  // 用来判断"状态说手放下了，但姿势美术还没换回来"。
  // 这张表是按本模型实测的（见 README / HANDOFF）：举手 → Part129/131，狗尾草·竖手指 → Part128/130。
  const ART_ARM_SETS = [
    ['ArtMesh596', 'ArtMesh597', 'ArtMesh611'],   // Part128 手臂→ / Part130 手
    ['ArtMesh610', 'ArtMesh687', 'ArtMesh692'],   // Part129 手臂→ / Part131 手
  ];

  function attachDriverLayer(model, brain, look) {
    const im = model.internalModel;
    const cm = im.coreModel;
    /*
     * 动作开关（Movement*）的平滑值。模型里这个参数是**线性控制美术不透明度**的
     * （实测 Movement2=0.5 → 姿势美术 0.5、默认手 0.5），所以让值平滑过渡，
     * 换美术就从"硬切"变成一次 ~140ms 的交叉溶解。
     * 用固定时长的 smoothstep（不是指数衰减）：起止都软，尾巴不拖。
     */
    const swAnim = Object.create(null);     // param -> { from, to, t0 }
    const SWITCH_DUR = 0.08;                // 秒（交叉溶解时长，短到看不出重影）
    const swEase = (a, now) => {
      const k = Math.min(1, (now - a.t0) / (SWITCH_DUR * 1000));
      const e = k * k * (3 - 2 * k);
      return a.from + (a.to - a.from) * e;
    };
    const smooth = (key, target, now) => {
      let a = swAnim[key];
      if (!a || a.to !== target) {
        const cur = a ? swEase(a, now) : 0;
        a = swAnim[key] = { from: cur, to: target, t0: now };
      }
      return swEase(a, now);
    };
    /*
     * 注意：cubism4 的 getParameterIndex 对未知 id 会返回 `count + n` 的合成索引（不是 -1），
     * 所以"存在"必须用 `0 <= idx < count` 判断，否则会往一个虚构槽位里写值。
     */
    const pcount = cm.getParameterCount();
    const idxCache = new Map();
    const paramIndex = (id) => {
      if (idxCache.has(id)) return idxCache.get(id);
      let i = -1;
      try { i = cm.getParameterIndex(id); } catch { i = -1; }
      if (!(i >= 0 && i < pcount)) i = -1;
      idxCache.set(id, i);
      return i;
    };
    const has = (id) => paramIndex(id) >= 0;
    const resolveId = makeParamResolver(cm);           // AngleX → ParamAngleX（按模型实际有的名字）
    const setP = (id, v) => {
      if (!Number.isFinite(v)) return;                 // NaN/Infinity 会让顶点变 NaN，整帧消失
      const rid = resolveId(id);
      try { cm.setParameterValueById(rid, v, 1); } catch { /* 忽略 */ }
    };

    const t0 = performance.now();

    /*
     * 内建的 CubismBreath 也会每帧 add 一个 ±0.125 的 ParamBreath，
     * 和我们这里的呼吸叠在一起会出现约 8 秒的拍频、顶端还会被夹出平顶。
     * 驱动层既然独占呼吸，就把内建那个关掉。
     */
    try { im.breath = undefined; } catch { /* 忽略 */ }

    // 呼吸
    let breathPhase = rnd(0, 6.28);
    let breathFreq = rnd(0.20, 0.27);
    let nextFreqAt = performance.now() + rnd(12000, 26000);
    let breath = 0.5;

    // 风：基础微风 + 周期性阵风（阵风才是能把裙摆掀起来的那下）
    let gust = 0;
    let gustFast = 0;
    const gustBurst = { level: 0, target: 0, next: performance.now() + rnd(3000, 7000) };

    // 重心
    const shift = { target: rnd(-0.5, 0.5), current: 0, next: performance.now() + rnd(6000, 14000) };

    let sway = 1;
    let wavesTarget = 1;
    let nodLeft = 0;
    let nodStrength = 0;
    let lastTick = performance.now();

    brain.onAction = () => {
      nodLeft = 0.55;
      nodStrength = rnd(BEHAVIOR.nodMin, BEHAVIOR.nodMax);   // 度
      if (brain.state.mood === 'sleepy') { nodLeft *= 0.6; nodStrength *= 0.7; }
    };
    brain.onMood = (_mood, cfg) => { wavesTarget = cfg.sway; };

    /*
     * 时机：**afterMotionUpdate**（动作已播完、物理还没算）。
     * 写在 beforeModelUpdate 是错的——那时物理已经算过了，我们的输入
     * 会被下一帧的 loadParameters 还原掉，物理永远看不见。
     */
    im.on('afterMotionUpdate', () => {
      const now = performance.now();
      const dt = Math.min(0.05, (now - lastTick) / 1000);
      lastTick = now;
      const t = (now - t0) / 1000;
      sway += (wavesTarget - sway) * Math.min(1, dt * 1.2);

      /* 风：慢阵风推底盘，快细流推头，物理去抖发丝裙摆 */
      const slow = Math.sin(t * 2 * Math.PI * 0.16) * 0.6 + Math.sin(t * 2 * Math.PI * 0.37 + 1.7) * 0.4;
      const fast = Math.sin(t * 2 * Math.PI * 1.15 + 0.6) * 0.5 + Math.sin(t * 2 * Math.PI * 2.3) * 0.5;
      gust += (slow - gust) * Math.min(1, dt * 1.4);
      gustFast += (fast - gustFast) * Math.min(1, dt * 6);

      // 阵风包络：隔几秒来一下，持续 1.2~2.6 秒再落回去
      if (now > gustBurst.next) {
        if (gustBurst.target < 0.4) {
          gustBurst.target = rnd(0.7, 1.0);
          gustBurst.next = now + rnd(1200, 2600);
        } else {
          gustBurst.target = rnd(0.15, 0.3);
          gustBurst.next = now + rnd(3500, 9000);
        }
      }
      gustBurst.level += (gustBurst.target - gustBurst.level) * Math.min(1, dt * 2.2);
      const wind = gust * gustBurst.level;              // -1..1 的实际风力
      /* 呼吸：ParamBreath 是这套骨架的总开关（胸/裙/袖/发/耳都会被它带动） */
      if (now > nextFreqAt) {
        nextFreqAt = now + rnd(12000, 26000);
        breathFreq = rnd(0.19, 0.29);
      }
      breathPhase += dt * Math.PI * 2 * breathFreq * (0.8 + 0.4 * sway);
      const bTarget = 0.5 - 0.5 * Math.cos(breathPhase);
      breath += (bTarget - breath) * Math.min(1, dt * 6);
      setP('ParamBreath', clamp(0.10 + breath * 0.60 + wind * 0.18, 0, 1));


      /* 重心转移 */
      if (now > shift.next) {
        shift.next = now + rnd(6000, 15000);
        shift.target = rnd(-0.55, 0.55);
      }
      shift.current += (shift.target - shift.current) * Math.min(1, dt * 0.5);

      /* ---- 汇总成绝对值（度） ---- */
      const L = look.state;
      const swayZ = Math.sin(t * 2 * Math.PI * 0.047 + 1.3) * 2.2 * sway * BEHAVIOR.sway;
      const swayX = Math.sin(t * 2 * Math.PI * 0.068 + 0.7) * 1.4 * sway * BEHAVIOR.sway;

      /* 张嘴笑：MouthOpen / JawOpen 按 2.6Hz 开合，配 MouthForm/Smile 做出"笑着说话"的感觉 */
      const lh = brain.state.laugh;
      if (lh) {
        const lt = (now - lh.t0) / 1000;
        if (lt > lh.dur) brain.state.laugh = null;
        else {
          const env = Math.min(1, lt / 0.3) * Math.min(1, (lh.dur - lt) / 0.6);
          // 只开合前三下（2.6Hz → 每下 ~0.38s），之后收成微笑不动，免得一直叭叭叭
          const OPEN_CYCLES = 3;
          const talkFor = OPEN_CYCLES / 2.6;
          let openY = 0.16;
          let jaw = 0.12;
          if (lt < talkFor) {
            const osc = 0.5 + 0.5 * Math.sin(lt * Math.PI * 2 * 2.6);
            openY = 0.22 + 0.5 * env * osc;
            jaw = 0.18 + 0.32 * env * osc;
          }
          setP('ParamMouthOpenY', openY * env);
          setP('JawOpen', jaw * env);
          setP('ParamMouthForm', 0.6 * env);
          setP('MouthSmile_L', 0.75 * env);
          setP('MouthSmile_R', 0.75 * env);
          setP('EyeSmile', 0.5 * env);
        }
      }

      /* 抚胸前倾：前 0.5 秒慢慢倾过去，保持，最后 0.8 秒回来（不是突然贴脸） */
      let leanVal = 0;
      const ln = brain.state.lean;
      if (ln) {
        const lt = (now - ln.t0) / 1000;
        if (lt > ln.dur) brain.state.lean = null;
        else {
          const env = Math.min(1, lt / 0.5) * Math.min(1, (ln.dur - lt) / 0.8);
          leanVal = -7 * env * ln.amp;       // 实测：LeanInput 负值 = 朝镜头倾。
          // 但这个值越大，下巴/脖子那块投影就越黑越大（模型自带的阴影美术），-7 是"看得出前倾、又不糊"的点
        }
      }

      /* 歪头 wink 的"歪头"部分（眼睛闭合在 beforeModelUpdate 里补，见下） */
      let winkTilt = 0;
      const wk = brain.state.wink;
      if (wk) {
        const wt = (now - wk.t0) / 1000;
        if (wt > wk.dur) brain.state.wink = null;
        else winkTilt = Math.sin(Math.min(1, wt / wk.dur) * Math.PI) * 6.0;
      }

      /* 尾巴抖动：一个 3.2Hz、指数衰减的脉冲，靠底盘振荡把尾巴甩起来 */
      let wiggle = 0;
      const tw = brain.tailWiggle;
      if (tw) {
        const tt = (now - tw.t0) / 1000;
        if (tt > tw.dur) brain.tailWiggle = null;
        else wiggle = Math.sin(tt * Math.PI * 2 * 3.2) * Math.exp(-tt * 3.2) * tw.amp;
      }

      if (typeof brain.guardHand === 'function') brain.guardHand(now);   // 手举太久就强制放下
      /*
       * 手部开关（Movement1/2/3）—— 该让哪套美术"完全露出来"：
       *   举着     → 当前姿势（但要等 `artOn`：先让默认手臂把手从裙子后面抬出来）；
       *   放下中/兜底 → 那个姿势先按着，到 `switchReleaseAt` 再松手；
       *   其它     → 没有（全部回到默认手臂）。
       * 换图的时刻都安排在手臂离裙子有距离的时候，裙子的前后关系负责"出现/消失"。
       *
       * 而且不做硬切：Cubism 里这个值**线性控制两套美术的不透明度**
       * （实测 Movement2=0.5 → 姿势美术 0.5、默认手 0.5），所以让值平滑过渡，
       * 换美术就是一次 ~140ms 的交叉溶解 —— 正好盖住那一下"换图"。
       */
      const st = brain.state;
      const swMap = st.handSwitch || {};
      const holdKey = st.hand
        ? (now >= (st.artOn || 0) ? st.hand : null)
        : (now < st.switchReleaseAt ? st.lastHandPair : null);
      for (const [param, key] of Object.entries(swMap)) {
        setP(param, smooth(param, holdKey === key ? 1 : 0, now));
      }
      // 录制 open 动作的参数；动作放完就把最后一帧作为"冻结值"
      const rec = st.poseRecord;
      if (rec) {
        if (st.hand !== rec.key) {
          st.poseRecord = null;
        } else {
          try {
            const cmv = model.internalModel.coreModel;
            const vals = {};
            for (const pid of rec.ids) vals[pid] = cmv.getParameterValueById(pid);
            rec.values = vals;
          } catch { /* 忽略 */ }
          if (now >= rec.until) {
            st.holdParams = rec.values ? { key: rec.key, values: rec.values } : null;
            st.poseRecord = null;
          }
        }
      }

      if (typeof brain.applyEase === 'function') brain.applyEase(now, setP);   // 兜底放下：先落手
      // 举着的时候把这套参数钉住（IDLE 一直在改它们，不钉住姿势会慢慢变形）
      if (st.holdParams && st.hand === st.holdParams.key) {
        for (const [pid, v] of Object.entries(st.holdParams.values)) setP(pid, v);
      }
      /*
       * 转腕：换美术的瞬间给手腕一个偏置、再缓慢收回。
       * 两套美术的手在同一组参数下差一个很小的腕部角度（实测举手那条左臂约 0.2），
       * 直接换图就是"手的方向忽然变了"；把这个差值当作一次转腕放掉，
       * 换图那一下的跳变就被一次真实的旋转盖住了。（放在最后写，避免被上面的归位覆盖）
       */
      const turn = st.turn;
      if (turn) {
        const k = Math.min(1, (now - turn.t0) / (turn.dur * 1000));
        const e = k * k * (3 - 2 * k);
        const off = turn.from * (1 - e);
        // 绝对写：base 是转腕开始时那个参数的值。不能用"当前值 + off"——
        // 动作淡入期间会把上一帧的偏置混进 base，越加越大。
        if (k >= 1 || Math.abs(off) < 0.002) {
          setP(turn.param, turn.base);
          st.turn = null;
        } else {
          setP(turn.param, turn.base + off);
        }
      }
      if (typeof brain.handArtWatch === 'function') brain.handArtWatch(now); // 状态放下了但美术没回来
      const frozen = !!brain.state.loading;
      if (frozen) brain.ensureLoadingVisual();   // 表情被谁清掉了就立刻补回来
      let angX = L.headX * BEHAVIOR.yawGain;      // 左右转头
      let angY = L.headY * BEHAVIOR.pitchGain;    // 抬头/低头
      let angZ = L.headZ * BEHAVIOR.rollGain;     // 歪头

      angX += (swayX + wind * 1.1) * BEHAVIOR.wind;
      angY += (breath - 0.5) * 1.6 * BEHAVIOR.breath + Math.sin(t * 2 * Math.PI * 0.11) * 0.6 * BEHAVIOR.wind;
      angZ += (swayZ + wind * 1.6 + gustFast * 0.4) * BEHAVIOR.wind + winkTilt;

      if (nodLeft > 0) {
        nodLeft = Math.max(0, nodLeft - dt);
        const k = Math.sin((1 - nodLeft / 0.55) * Math.PI);
        angY -= nodStrength * k;
        angZ += nodStrength * 0.3 * k;
      }

      setP('AngleX', clamp(angX, -BEHAVIOR.yawMax, BEHAVIOR.yawMax));
      // 低头比抬头更容易把"下巴+脖子"压到胸前，那块自带的投影会糊成一大片；
      // 所以俯仰做不对称收窄（原版低头 9° / 抬头 12°，Q 版更小）
      setP('AngleY', clamp(angY, -BEHAVIOR.pitchDown, BEHAVIOR.pitchUp));
      setP('AngleZ', clamp(angZ, -BEHAVIOR.rollMax, BEHAVIOR.rollMax));

      /* 底盘：左右重心 + 风（风比之前大得多，裙摆/丝带才看得出来）；Y 不动，不上下飘 */
      if (frozen) {
        setP('PositionX', 0);
        setP('PositionY', 0);
        setP('PositionZ', 0);
        setP('LeanInput', 0);
      } else {
        setP('PositionX', clamp(L.bodyX * BEHAVIOR.bodyGain + (shift.current * 5 + wind * 6.5 + wiggle * 0.35) * BEHAVIOR.wind, -BEHAVIOR.bodyMax, BEHAVIOR.bodyMax));
        setP('PositionY', 0);
        setP('PositionZ', clamp((wind * 16 + wiggle) * BEHAVIOR.wind + L.bodyX * 10, -BEHAVIOR.bodyMax, BEHAVIOR.bodyMax));
        setP('LeanInput', leanVal);
      }

      /* 眼睛：左右给满，上下只给 1/3（翻白眼很难看），仰头交给 AngleY */
      setP('ParamEyeBallX', frozen ? 0 : clamp(L.eyeX * BEHAVIOR.eyeX, -1, 1));
      setP('ParamEyeBallY', frozen ? 0 : clamp(-L.eyeY * BEHAVIOR.eyeY, -1, 1));   // 实测：正值=向上，取反
    });

    /*
     * wink 的眼睛闭合已经收归 attachBlink 的"唯一写者"里（见那里的长注释）；
     * 这里只保留歪头，眼睛由眨眼控制器每帧统一写。
     */
  }

  /**
   * 小动作层：只靠参数演的戏（没有对应的官方动作文件）。
   *
   * 注册在驱动层之后（同一个 afterMotionUpdate 事件、后注册者后跑），
   * 所以这里写的是"最后一手"：低头、张嘴、爱心眼、脸红都盖在驱动层之上。
   * 驱动层每帧写绝对值，这里只做"叠加后夹紧"，不会累积。
   */
  function attachActionLayer(model, brain, overlay) {
    const im = model.internalModel;
    const cm = im.coreModel;
    const pcount = cm.getParameterCount();
    const idxCache = new Map();
    const paramIndex = (id) => {
      if (idxCache.has(id)) return idxCache.get(id);
      let i = -1;
      try { i = cm.getParameterIndex(id); } catch { i = -1; }
      if (!(i >= 0 && i < pcount)) i = -1;
      idxCache.set(id, i);
      return i;
    };
    const resolveId = makeParamResolver(cm);
    const setP = (id, v) => {
      if (!Number.isFinite(v)) return;
      const rid = resolveId(id);
      try { cm.setParameterValueById(rid, v, 1); } catch { /* 忽略 */ }
    };
    const cur = (id) => {
      try { return cm.getParameterValueById(resolveId(id)); } catch { return 0; }
    };

    im.on('afterMotionUpdate', () => {
      const a = brain.state.action;
      if (!a || a.id !== 'rice') return;
      const now = performance.now();
      const t = (now - a.t0) / 1000;
      const dur = a.dur / 1000;
      // 包络：0.55s 起 → 结束前 0.95s 落回 0
      const env = Math.min(1, Math.max(0, t / 0.55)) * Math.min(1, Math.max(0, (dur - 0.4 - t) / 0.55));
      if (env <= 0.0001) {
        // 收尾：继续写 0，把"参数最后值"真正落回去（否则会留 0.02 的残影）
        setP('key4', 0); setP('key7', 0);
        setP('ParamMouthOpenY', 0); setP('ParamMouthForm', 0);
        return;
      }

      // 眼睛 + 头的朝向：**暂停跟随鼠标**，全程盯住盆（盆在飘，视线就跟着飘）
      const pose = overlay && overlay.bowlPose ? overlay.bowlPose() : null;
      const mouth = overlay && overlay.anchor ? overlay.anchor('mouth') : null;
      let gx = 0, gy = 0;
      if (pose && mouth) {
        const s = model.scale.x;
        const W = model.internalModel.originalWidth;
        gx = Math.min(1, Math.max(-1, (pose.x - mouth.x) / s / (0.042 * W)));  // 横向量程
        gy = Math.min(1, Math.max(-1, (pose.y - mouth.y) / s / (0.16 * W)));   // 纵向量程（盆在下方）
      }
      setP('ParamEyeBallX', gx * 0.78 * env);
      // 实测：ParamEyeBallY 正值 = 看上面；盆在下面要看下面，所以取负。
      // 幅度不能给满：给到 -0.9 时瞳孔会被下眼睑吃掉，看着像闭眼；-0.34±0.06 刚好"盯着盆里的饭"。
      setP('ParamEyeBallY', -(0.34 + 0.06 * Math.sin(t * 1.9 + 1.2)) * env);
      setP('AngleX', Math.min(30, Math.max(-30, cur('AngleX') * (1 - env) + gx * 8 * env)));
      setP('AngleY', Math.min(12, Math.max(-9, cur('AngleY') * (1 - env) + (-5.0 - 1.6 * gy) * env)));
      setP('AngleZ', Math.min(30, Math.max(-30, cur('AngleZ') + 3.2 * env)));

      // 嘴：微张 + 一点点"咽口水"的起伏
      setP('ParamMouthOpenY', Math.max(0, env * (0.24 + 0.08 * Math.sin(t * 2.1) + 0.04)));
      setP('ParamMouthForm', 0.35 * env);

      // 爱心眼：只在开头"看到饭"那一下（爱心眼的眼白是固定的，看不出版看向哪，
      // 后面换成正常眼睛，视线跟随才读得出来）；脸红全程保留。
      const heart = env * Math.min(1, Math.max(0, 1 - (t - 1.45) / 0.4));
      setP('key4', heart);
      setP('key7', 0.85 * env);
    });
  }

  /**
   * 眨眼：自己实现，不用运行时的 EyeBlink。
   *
   * 为什么不用：pixi-live2d-display 的 EyeBlink 只在 `motionUpdated === false` 时才更新
   * （见 Cubism4InternalModel.update：`if (!motionUpdated) eyeBlink.update(...)`）。
   * 而我们的 IDLE 动作是永远循环的 → motionUpdated 永远 true → **它从来不会眨眼**。
   * 所以这里在 `beforeModelUpdate`（动作之后）自己写 ParamEyeL/ROpen。
   *
   * 节奏：间隔取 [2.4s, 7s] 随机；1/50 概率眨完补第二下（双眨）。
   */
  function attachBlink(model, brain) {
    const cm = model.internalModel.coreModel;
    const im = model.internalModel;
    const has = (id) => { try { return cm.getParameterIndex(id) >= 0; } catch { return false; } };
    // 没有眼睛参数也要返回空实现：调用方是无条件取 .trigger/.suppress 的
    if (!has('ParamEyeLOpen') && !has('ParamEyeROpen')) {
      console.warn('[pet] 模型没有 ParamEyeLOpen/ROpen，眨眼功能关闭');
      return { trigger: () => false, suppress: () => {}, state: () => ({ disabled: true }) };
    }

    const B = {
      intervalMin: 2400,
      intervalMax: 7000,
      close: 0.09,
      hold: 0.05,
      open: 0.16,
      doubleChance: 1 / 50,     // 眨两次的概率
      doubleGap: 0.16,          // 两下之间隔多久（秒）
    };
    const DUR = B.close + B.hold + B.open;

    let nextAt = performance.now() + rnd(B.intervalMin, B.intervalMax);
    let blink = null;           // { t0, dur }
    let pendingSecondAt = 0;    // 双眨的第二下
    let suppressUntil = 0;      // 这段时间内禁止自动眨眼（wink 等单眼动作期间）


    /**
     * 手动/事件触发的眨眼：**同时重置自动眨眼的间隔计时**。
     * 不这样做的话，表情切换时那个"遮跳变"的眨眼会和排好的自动眨眼挤在一起
     * （甚至叠上双眨），看着就像眼睛在抽。
     */
    const trigger = () => {
      const now = performance.now();
      if (now < suppressUntil) return false;                  // 被 wink 压制着，不眨
      blink = { t0: now, dur: DUR };
      pendingSecondAt = 0;                                    // 取消待触发的第二下
      nextAt = now + rnd(B.intervalMin, B.intervalMax);        // 间隔重新起算
      return true;
    };

    /** 接下来 ms 毫秒内禁止自动眨眼（单眼动作期间用，避免 wink 和眨眼叠在一起） */
    const suppress = (ms) => {
      const now = performance.now();
      suppressUntil = Math.max(suppressUntil, now + ms);
      // 注意：**不要**在这里把 blink 置空。置空等于"取消到一半"，而取消的路径
      // 又不会写回睁眼值——之前 wink 撞上眨眼，另一只眼就卡在半闭（见 HANDOFF）。
      // 让它按自己的 0.3s 走完，写者每帧都会给出明确值。
      pendingSecondAt = 0;
      nextAt = Math.max(nextAt, suppressUntil + rnd(B.intervalMin, B.intervalMax));
    };
    // 调试句柄（attachBlink 比 __pet 先建好，所以先挂这里，启动末尾再并进去）
    window.__blink = {
      trigger,
      suppress,
      state: () => ({
        inBlink: !!blink,
        nextInMs: Math.round(nextAt - performance.now()),
        pendingSecond: !!pendingSecondAt,
        suppressedMs: Math.max(0, Math.round(suppressUntil - performance.now())),
      }),
    };

    /*
     * **ParamEyeLOpen / ParamEyeROpen 的唯一写者。**
     *
     * 以前 wink 在驱动层里也写这两个参数（只写一只眼），`suppress()` 又会把正在走的眨眼
     * 直接掐掉——掐掉的那一帧另一只眼停在"半闭"，而 wink 只负责一只眼，于是那只眼
     * 会一直闭着，直到下一次自动眨眼（2.4~7s 后）才被顺手打开。这就是"wink 撞眨眼，
     * 一只眼忘记睁开"。
     *
     * 现在把两个参数收归这里：每帧都算出一个完整的 (左闭、右闭) 并**无条件写回**；
     * wink 只是"让某一只眼的闭眼程度取更大值"的输入。任何取消/打断都不会留中间态。
     */
    const writeEyes = (kL, kR) => {
      try {
        if (has('ParamEyeLOpen')) cm.setParameterValueById('ParamEyeLOpen', 1 - kL, 1);
        if (has('ParamEyeROpen')) cm.setParameterValueById('ParamEyeROpen', 1 - kR, 1);
      } catch { /* 忽略 */ }
    };

    im.on('afterMotionUpdate', () => {
      const now = performance.now();

      // 该眨了吗
      if (!blink && !pendingSecondAt && now >= nextAt && now >= suppressUntil) {
        blink = { t0: now, dur: DUR };
        nextAt = now + rnd(B.intervalMin, B.intervalMax);
        if (Math.random() < B.doubleChance) pendingSecondAt = now + (DUR + B.doubleGap) * 1000;
      }

      // 双眨的第二下（第一下播完才触发，所以这里是"再来一次"）
      if (!blink && pendingSecondAt && now >= pendingSecondAt) {
        pendingSecondAt = 0;
        blink = { t0: now, dur: DUR };
      }

      let k = 0;
      if (blink) {
        const t = (now - blink.t0) / 1000;
        if (t < B.close) k = t / B.close;
        else if (t < B.close + B.hold) k = 1;
        else if (t < blink.dur) k = 1 - (t - B.close - B.hold) / B.open;
        else blink = null;
      }

      // wink：只叠加一只眼，并且在这一帧内解决，不跨帧
      let kL = k;
      let kR = k;
      const wk = brain && brain.state ? brain.state.wink : null;
      if (wk) {
        const wt = (now - wk.t0) / 1000;
        if (wt > wk.dur) brain.state.wink = null;
        else {
          const wkK = Math.sin(Math.min(1, wt / wk.dur) * Math.PI) * 0.97;
          if (wk.side === 'R') kR = Math.max(kR, wkK);
          else kL = Math.max(kL, wkK);
        }
      }
      writeEyes(kL, kR);
    });

    return { trigger, suppress };
  }

  /* ------------------------------------------------------------------ *
   * 5. 注意力：眼先动、头跟上、身体带一点；走神时慢慢扫视
   * ------------------------------------------------------------------ */

  function createLook(model, brain) {
    let cursor = null;
    let bounds = null;
    let lastCursor = null;
    let lastMoveAt = performance.now();

    // 状态（只算，不写参数；写参数统一交给驱动层，避免多个写者互相打架）
    const state = {
      eyeX: 0, eyeY: 0,
      headX: 0, headY: 0, headZ: 0,
      bodyX: 0,
      near: false,
    };

    const headV = { x: 0, y: 0 };
    let wander = { x: 0, y: 0, next: 0 };
    /*
     * 注意力是"决定"出来的，不是每帧掷骰子。
     * 之前这里是每帧 Math.random() 决定看鼠标还是走神 —— 鼠标一停，
     * 视线就在两个目标之间疯狂来回切，看起来就是眼睛在颤抖。
     * 现在：决定一保持 1.5~3.5 秒；鼠标一动立刻切回来看你（迟滞）。
     */
    let attention = 'cursor';
    let nextDecideAt = 0;

    // 视线方向以宠物容器为参考系（网页版里窗口是整个 DSH 页面，不能用它）
    const canvasSize = () => {
      const el = document.getElementById('stage');
      return { w: (el && el.clientWidth) || 1, h: (el && el.clientHeight) || 1 };
    };

    function onCursor(payload) {
      cursor = { x: payload.x, y: payload.y };
      bounds = payload.bounds;
      if (lastCursor) {
        const moved = Math.hypot(cursor.x - lastCursor.x, cursor.y - lastCursor.y);
        if (moved > 6) lastMoveAt = performance.now();
      }
      lastCursor = cursor;
    }

    /** 画布点 → 视线方向（-1..1），tanh 软饱和 */
    function dirTo(x, y) {
      const { w: cw, h: ch } = canvasSize();
      const dx = (x - cw / 2) / Math.max(150, cw * 2.0);
      const dy = (y - ch * 0.26) / Math.max(180, ch * 1.0);
      return { x: Math.tanh(dx * 1.8), y: Math.tanh(dy * 1.5) };
    }

    function update(dt) {
      if (brain.state.loading) return;   // 发呆中：视线完全不动
      if (!cursor || !bounds) return;
      const { w: cw, h: ch } = canvasSize();
      const now = performance.now();

      const local = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };
      const inside = local.x > -40 && local.x < cw + 40 && local.y > -40 && local.y < ch + 40;
      const idleMs = now - lastMoveAt;
      state.near = idleMs < 700;

      // 鼠标在动 → 立刻看它；否则按"每隔 1.5~3.5 秒重新决定一次"来切换
      if (idleMs < 700 && inside) {
        attention = 'cursor';
        nextDecideAt = now + rnd(1500, 3500);
      } else if (now > nextDecideAt) {
        const pCursor = (inside ? 0.55 : 0.22) * brain.state.lookAtCursor;
        attention = Math.random() < pCursor ? 'cursor' : 'wander';
        nextDecideAt = now + rnd(1500, 3500);
      }
      const useCursor = attention === 'cursor';

      let target;
      if (useCursor) target = local;
      else {
        if (now > wander.next) {
          wander = { x: cw * rnd(0.25, 0.75), y: ch * rnd(0.10, 0.34), next: now + rnd(1100, 3000) };
        }
        target = { x: wander.x, y: wander.y };
      }

      const dir = dirTo(target.x, target.y);
      const reactive = idleMs < 700 ? 1 : 0.6;

      // 眼睛：快
      const eyeK = Math.min(0.85, 1 - Math.exp(-dt * 24 * reactive));
      state.eyeX += (dir.x - state.eyeX) * eyeK;
      state.eyeY += (dir.y - state.eyeY) * eyeK;

      // 头：欠阻尼弹簧（有过冲，像真人转头）
      const tx = dir.x * 0.62;
      const ty = -dir.y * 0.58;
      const stiffness = 38 * reactive;
      const damping = 10.5;
      headV.x += (tx - state.headX) * stiffness * dt - headV.x * damping * dt;
      state.headX += headV.x * dt;
      headV.y += (ty - state.headY) * stiffness * dt - headV.y * damping * dt;
      state.headY += headV.y * dt;

      // 左右转顺手歪头；身体跟一点
      state.headZ += (dir.x * -0.16 - state.headZ) * Math.min(1, dt * 5);
      state.bodyX += (dir.x * 0.30 - state.bodyX) * Math.min(1, dt * 2.6);
    }

    return { onCursor, update, state };
  }

  /* ------------------------------------------------------------------ *
   * 6. 启动
   * ------------------------------------------------------------------ */

  (async () => {
    let manifest;
    try {
      manifest = await loadManifest();
    } catch (e) {
      fatal('读不到 pet.manifest.json：' + e.message);
      return;
    }

    const app = createApp();

    let model;
    try {
      model = await PIXI.live2d.Live2DModel.from(MODEL_URL + '/' + encodeURIComponent(manifest.model), {
        autoInteract: false,
        autoUpdate: true,
      });
    } catch (e) {
      fatal('模型加载失败：' + (e && e.message ? e.message : e));
      return;
    }

    model.anchor.set(0.5, 0.5);
    app.stage.addChild(model);
    const baseScale0 = fitModel(app, model);
    const stageSize = (() => {
      const el = document.getElementById('stage');
      return { w: (el && el.clientWidth) || 1, h: (el && el.clientHeight) || 1 };
    })();
    const base = { scale: baseScale0, x: model.x, y: model.y, width: stageSize.w, height: stageSize.h };
    applyHideDrawables(model, manifest.hideDrawables);

    // 标定必须在动画开始前做（它会临时改参数再还原）
    let axes = {};
    try { axes = calibrateAxes(model); } catch (e) { console.warn('[pet] 标定失败', e); }

    const iw = model.internalModel.width;
    const ih = model.internalModel.height;

    // 每只实例可以有自己的大小。优先级：上次手动选的（localStorage）> 宿主的 PET_SCALE。
    // 新开的实例会继承上一次选的尺寸，之后各自独立。
    let curScale = SCALE;
    try {
      let saved = Number(localStorage.getItem(storeKey('pet.scale')));
      if (!Number.isFinite(saved) || saved <= 0) {
        // 迁移多模型之前的老 key
        const legacy = Number(localStorage.getItem('pet.scale'));
        if (Number.isFinite(legacy) && legacy >= 0.35) {
          saved = legacy;
          try { localStorage.setItem(storeKey('pet.scale'), String(legacy)); } catch { /* 忽略 */ }
        }
      }
      if (Number.isFinite(saved) && saved >= 0.35 && saved <= 3) curScale = saved;
    } catch { /* 无 localStorage 就用宿主的 */ }

    const desiredH = Math.round(PET_HEIGHT * curScale);
    const desiredW = Math.round(desiredH * (ART.w / ART.h));
    let baseWidth = desiredW;
    let baseHeight = desiredH;
    if (B) B.resize(baseWidth, baseHeight);

    /**
     * 改这一只的大小。
     * 只改窗口尺寸——渲染层的 resize 回调会因为高度变了自动重新 fit，
     * 所以模型、行为、物理一个都不用动。
     */
    function instanceScale() { return curScale; }
    function applyInstanceScale(next) {
      const v = Math.max(0.35, Math.min(3, Number(next) || 1));
      if (Math.abs(v - curScale) < 1e-4) return;
      curScale = v;
      baseHeight = Math.round(PET_HEIGHT * v);
      baseWidth = Math.round(baseHeight * (ART.w / ART.h));
      try { localStorage.setItem(storeKey('pet.scale'), String(v)); } catch { /* 忽略 */ }
      if (B) {
        B.resize(baseWidth, baseHeight);
        if (B.reportScale) B.reportScale(v);
      }
      console.log('[pet] 本实例尺寸 → ' + Math.round(v * 100) + '%');
    }
    if (B && B.reportScale) B.reportScale(curScale);
    if (DEBUG) {
      // 调试口：控制台里直接改这一只的尺寸（右键菜单/托盘走的是同一个函数）
      window.__petDebug = {
        applyScale: applyInstanceScale,
        instanceScale: instanceScale,
      };
    }
    if (B && B.onSetScale) {
      B.onSetScale((v) => applyInstanceScale(v));   // 托盘菜单也能改当前这只的尺寸
    }

    /*
     * 容器尺寸变化（切换缩放档位、浏览器窗口变化）时重新取景：
     * 画布跟着 #stage 走，模型按美术包围盒重新塞进新尺寸。
     * 旧版这里还有"开菜单时窗口变宽 200px"的位移补偿，网页版菜单画在整页覆盖层里，不需要了。
     */
    function refitViewport() {
      const el = document.getElementById('stage');
      const nw = (el && el.clientWidth) || 1;
      const nh = (el && el.clientHeight) || 1;
      app.renderer.resize(nw, nh);
      const f = fitArt(nw, nh);
      model.scale.set(f.scale);
      model.x = f.x;
      model.y = f.y;
      base.x = model.x;
      base.y = model.y;
      base.width = nw;
      base.height = nh;
      app.render();
    }
    window.addEventListener('dsh-pet-resize', refitViewport);
    window.addEventListener('resize', refitViewport);
    // 首次 B.resize 在监听器挂上之前就发过事件了。这里补一次，
    // 否则画布缓冲还停留在 320×460，而 CSS 容器已经缩到 80%，会被非等比拉伸。
    refitViewport();

    // 网页版不加载覆盖层（铁盆等道具已从开源版裁掉）
    const overlay = null;

    let brain2;
    try {
      brain2 = createBrain(model, manifest, overlay);
      brain2.start();
    } catch (e) {
      fatal('大脑初始化失败：' + (e && e.message ? e.message : e));
      console.error('[pet] brain init fail', e);
      return;
    }
    const brain = brain2;
    brain.collectHandSwitches(manifest.motions.pairs || []).then(({ map, closeDur, openDur, paramIds, idleParamIds }) => {
      brain.state.handSwitch = map;
      brain.state.closeDur = closeDur;
      brain.state.poseParamIds = paramIds || [];
      brain.state.idleParamIds = idleParamIds || [];
      brain.state.openDur = openDur || {};
      const pairs = Object.entries(map).map(([param, key]) => `${param}→${key}`).join(', ');
      if (pairs) console.log('[pet] 手部开关: ' + pairs + '；close 时长 ' + JSON.stringify(closeDur));
      else console.warn('[pet] 没找到 Movement* 手部开关，退回动作自身控制');
    });

    // 把"戳一下可能发生什么"的目录打出来，方便对照/调试
    if (DEBUG) {
      console.warn('[pet] 交互目录: ' + brain.interactions.map((i) => `${i.name}(${i.weight})`).join(' / '));
    }
    
    let look;
    try {
    const blinkCtl = attachBlink(model, brain);
    // 前倾时模型自己会点亮两片胸口投影（ArtMesh743/744），全强度太重，压到 45%
    softenDrawables(model, ['ArtMesh743', 'ArtMesh744'], 0.45);
    brain.blink = blinkCtl.trigger;
    brain.suppressBlink = blinkCtl.suppress;

    look = createLook(model, brain);
    attachDriverLayer(model, brain, look);
    attachActionLayer(model, brain, overlay);
    if (overlay) app.ticker.add(() => overlay.tick(performance.now()));
    if (B) B.onCursor((p) => look.onCursor(p));
    } catch (e) {
      fatal('渲染层初始化失败：' + (e && e.message ? e.message : e));
      console.error('[pet] init fail', e);
      return;
    }

    let lastFrame = performance.now();
    app.ticker.add(() => {
      const now = performance.now();
      const dt = Math.min(0.05, (now - lastFrame) / 1000);
      lastFrame = now;
      look.update(dt);
    });

    // 从后台标签页回来时，浏览器可能刚丢弃/重建过 GPU 资源。
    // 重置计时并立刻渲染一帧，避免把离开期间的时间当成一个大步长。
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      lastFrame = performance.now();
      app.render();
    });

    /* ---- 鼠标交互：按画布 alpha 命中，透明区域把事件还给页面 ---- */
    const stageEl = document.getElementById('stage');
    const canvasEl = app.view;
    const alphaBuf = new Uint8Array(4);
    let press = null;
    let suppressClickUntil = 0;
    let menuOpen = false;

    /**
     * 光标是否落在模型真正画出来的像素上。
     * #stage 是 320×460 的矩形，但角色只占其中一部分；透明处若也接管事件，
     * 就会吞掉页面右下角的点击。这里直接读 WebGL 画布的 alpha 做逐像素判定。
     */
    function hitPet(clientX, clientY) {
      const rect = canvasEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (!canvasEl.width || !canvasEl.height) return false;
      if (clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) return false;
      const gl = app.renderer.gl;
      if (!gl) return true;   // 没有 WebGL 上下文时退回整块可点，至少不丢交互
      try {
        const x = Math.floor((clientX - rect.left) * (canvasEl.width / rect.width));
        const y = Math.floor((clientY - rect.top) * (canvasEl.height / rect.height));
        // 没开 preserveDrawingBuffer：同一个任务里先重绘再读，避免读到已清空的缓冲。
        // 只在按下/右键时发生，不进入逐帧路径。
        app.renderer.render(app.stage);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.readPixels(x, canvasEl.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, alphaBuf);
        return alphaBuf[3] > 8;   // 留一点抗锯齿边缘
      } catch {
        return true;
      }
    }

    function isOverlayUi(target) {
      return Boolean(target && (menuEl.contains(target) || submenuEl.contains(target) || fatalEl.contains(target)));
    }

    /** 手势统一收尾：无论正常松手、被菜单吞掉、还是 pointercancel，都从这里复位 */
    function endGesture() {
      const was = press;
      press = null;
      document.documentElement.style.cursor = '';
      if (!was) return { was: null };
      if (B) B.dragEnd();
      if (was.moved) brain.setDragging(false);   // 拖过就一定要把 dragging 复位
      return { was };
    }

    // 捕获阶段监听整页：透明处不拦截，事件继续落到下面的真实页面元素上
    window.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (isOverlayUi(e.target)) return;          // 菜单/错误提示自己处理
      if (menuOpen) {
        const onPet = hitPet(e.clientX, e.clientY);
        closeMenu();                              // 菜单开着时，这一下只负责关菜单
        if (onPet) {
          e.preventDefault();
          e.stopPropagation();
          suppressClickUntil = performance.now() + 600;
        }
        return;
      }
      if (brain.state.loading) return;            // 发呆中：拖不动、也戳不动
      if (!hitPet(e.clientX, e.clientY)) return;  // 透明区域：交给页面
      e.preventDefault();
      e.stopPropagation();
      suppressClickUntil = performance.now() + 600;   // 吞掉随后合成的 click
      press = { x: e.clientX, y: e.clientY, moved: false, t: performance.now(), samples: [] };
      if (B) B.dragStart(e.clientX, e.clientY);
      document.documentElement.style.cursor = 'grabbing';
    }, true);

    window.addEventListener('pointermove', (e) => {
      if (!press) return;
      // 没按键了（在窗口外松手、或者 up 事件丢了）→ 补收尾，别让窗口粘着鼠标走
      if (e.buttons === 0) { endGesture(); return; }
      const dx = e.clientX - press.x;
      const dy = e.clientY - press.y;
      if (!press.moved && Math.hypot(dx, dy) > 3) {
        press.moved = true;
        brain.setDragging(true);          // 真开始拖了：挂上 ＞＜ / 脸红，并暂停自主行为
      }
      if (press.moved) {
        /*
         * 速度用"最近 120ms 窗口"算，而不是相邻两个事件：
         * 指针事件会被合并，相邻事件经常只差 1ms、几像素，瞬时速度完全失真。
         */
        const now = performance.now();
        press.samples.push({ t: now, x: e.clientX, y: e.clientY });
        while (press.samples.length > 2 && now - press.samples[0].t > 120) press.samples.shift();
        const first = press.samples[0];
        const dtm = Math.max(8, now - first.t);
        const speed = Math.hypot(e.clientX - first.x, e.clientY - first.y) / dtm;
        if (speed > 1.1) brain.setDragFast(true);   // ≈1100 px/s 以上算"猛"
        if (B) B.dragMove(e.clientX, e.clientY);
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    window.addEventListener('pointerup', (e) => {
      if (e.button !== 0 || !press) return;
      const held = performance.now() - press.t;
      const { was } = endGesture();            // 手势一定要收尾（含 dragEnd / dragging 复位）
      e.preventDefault();
      e.stopPropagation();
      if (!was || was.moved) return;
      if (held < 600) {
        // tap 要的是画布内坐标，不是 offsetX（现在事件的 target 是页面元素）
        const rect = canvasEl.getBoundingClientRect();
        try { model.tap(e.clientX - rect.left, e.clientY - rect.top); } catch { /* 忽略 */ }
        brain.poke();
      }
    }, true);

    // up 丢了也要复位（窗口外松手 / 系统取消 / 拖拽途中被隐藏）
    window.addEventListener('pointercancel', () => { if (press) endGesture(); }, true);
    window.addEventListener('blur', () => { if (press) endGesture(); });

    // 被桌宠吃掉的那次按下会再合成一个 click；在捕获阶段吞掉它，页面就不会误触
    window.addEventListener('click', (e) => {
      if (performance.now() > suppressClickUntil) return;
      suppressClickUntil = 0;
      if (isOverlayUi(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
    }, true);

    /* ---- 自绘右键菜单：动作目录（带二级"具体选项"） ---- */
    let menuAnchor = null;
    let hoverTimer = 0;

    function hideSubmenu() {
      clearTimeout(hoverTimer);
      submenuEl.classList.remove('on');
      submenuEl.innerHTML = '';
      for (const btn of menuEl.querySelectorAll('button.hot')) btn.classList.remove('hot');
    }

    function hideSubmenuSoon() {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(hideSubmenu, 160);   // 给鼠标挪到二级面板的时间
    }

    function showSubmenu(parentBtn, options, onPick) {
      clearTimeout(hoverTimer);
      hideSubmenu();
      if (!options.length) return;
      parentBtn.classList.add('hot');
      submenuEl.innerHTML = '';
      for (const opt of options) {
        const btn = document.createElement('button');
        btn.textContent = opt.label;
        btn.onclick = (ev) => {
          ev.stopPropagation();
          if (onPick) { onPick(opt); return; }     // 非"动作"的二级项（比如尺寸）
          closeMenu();
          brain.postpone(3200);
          brain.runInteraction(opt.id);
          if (DEBUG) console.warn('[pet] 菜单 → ' + opt.label);
        };
        submenuEl.appendChild(btn);
      }
      submenuEl.classList.add('on');

      // 贴在**被悬停的那一项**旁边（不是整个菜单的顶部），否则鼠标够不过去、点不到
      const m = menuEl.getBoundingClientRect();
      const b = parentBtn.getBoundingClientRect();
      const sm = submenuEl.getBoundingClientRect();
      let left = m.right + 4;
      if (left + sm.width > window.innerWidth - 4) left = m.left - sm.width - 4;
      let top = b.top - 4;
      // 别超出窗口上下边
      if (top + sm.height > window.innerHeight - 4) top = Math.max(4, window.innerHeight - sm.height - 4);
      if (top < 4) top = 4;
      submenuEl.style.left = Math.max(4, left) + 'px';
      submenuEl.style.top = Math.max(4, top) + 'px';
    }

    function closeMenu() {
      menuOpen = false;
      hideSubmenu();
      menuEl.classList.remove('on');
      menuEl.innerHTML = '';
    }

    /** 菜单锚点就是右键那一瞬间的视口坐标（覆盖层铺满整页，不需要屏幕坐标换算） */
    function positionMenu() {
      if (!menuAnchor || !menuOpen) return;
      const rect = menuEl.getBoundingClientRect();
      const w = window.innerWidth;
      const h = window.innerHeight;
      const left = Math.max(4, Math.min(menuAnchor.x, w - rect.width - 4));
      const top = Math.max(4, Math.min(menuAnchor.y, h - rect.height - 4));
      menuEl.style.left = left + 'px';
      menuEl.style.top = top + 'px';
    }

    function openMenu(x, y) {
      menuEl.innerHTML = '';
      menuAnchor = { x, y };

      const addItem = (label, onClick, options, onPick) => {
        const btn = document.createElement('button');
        const span = document.createElement('span');
        span.textContent = label;
        btn.appendChild(span);
        if (options && options.length) {
          const more = document.createElement('span');
          more.className = 'more';
          more.textContent = options.length + ' ›';
          btn.appendChild(more);
          btn.addEventListener('mouseenter', () => showSubmenu(btn, options, onPick));
          btn.addEventListener('mouseleave', hideSubmenuSoon);
        } else {
          btn.addEventListener('mouseenter', hideSubmenuSoon);
        }
        btn.onclick = (ev) => {
          ev.stopPropagation();
          if (options && options.length) return;   // 有二级的项本身不触发，等选具体选项
          closeMenu();
          brain.postpone(3200);
          onClick();
        };
        menuEl.appendChild(btn);
        return btn;
      };

      /*
       * 一级菜单只留"还有二级选项"的（随机表情 / 换个手部姿势 / 换装），
       * 其余"点一下就跑"的单动作统一收进「动作」目录。
       * 新增动作只要往 brain.interactions 里加一条、不给它 options，就会自动落进「动作」。
       */
      const withOpts = [];
      const plainActs = [];
      for (const it of brain.interactions) {
        const opts = brain.optionsFor(it.id) || [];
        if (opts.length) withOpts.push({ it, opts });
        else if (!it.chooser) plainActs.push(it);   // 选择器没得选就整条不显示
      }
      for (const { it, opts } of withOpts) {
        addItem(it.name, () => brain.runInteraction(it.id), opts);
      }
      if (plainActs.length) {
        addItem('动作', () => {}, plainActs.map((it) => ({ id: it.id, label: it.name })));
      }

      const sep = document.createElement('div');
      sep.className = 'sep';
      menuEl.appendChild(sep);

      // 这一只的尺寸（每只实例各自独立）
      const SIZES = [
        { label: '小  70%', v: 0.7 },
        { label: '标准 100%', v: 1.0 },
        { label: '大  140%', v: 1.4 },
        { label: '特大 190%', v: 1.9 },
      ];
      const curSize = instanceScale();
      addItem(
        '尺寸',
        () => {},
        SIZES.map((x) => ({
          label: x.label + (Math.abs(x.v - curSize) < 0.06 ? '  ✓' : ''),
          v: x.v,
        })),
        (pick) => { applyInstanceScale(pick.v); closeMenu(); },
      );

      // 网页版没有托盘/穿透/多实例；"隐藏后怎么叫回来"没有好答案，所以系统项一律不放。
      // 需要重载时刷新页面即可。
      menuEl.classList.add('on');
      menuOpen = true;

      positionMenu();
      requestAnimationFrame(() => positionMenu());
    }

    menuEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    menuEl.addEventListener('pointerup', (e) => e.stopPropagation());
    submenuEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    submenuEl.addEventListener('pointerup', (e) => e.stopPropagation());
    menuEl.addEventListener('mouseleave', hideSubmenuSoon);
    submenuEl.addEventListener('mouseenter', () => clearTimeout(hoverTimer));
    submenuEl.addEventListener('mouseleave', hideSubmenuSoon);

    // 右键：只有按在可见像素上才接管；透明处保留浏览器原生菜单
    window.addEventListener('contextmenu', (e) => {
      if (isOverlayUi(e.target)) return;
      if (!hitPet(e.clientX, e.clientY)) return;
      e.preventDefault();
      e.stopPropagation();
      if (brain.state.loading) return;      // 发呆中：右键也不出菜单
      if (menuOpen) { closeMenu(); return; }
      openMenu(e.clientX, e.clientY);
    }, true);

    // 点到窗口外面（应用失焦）也关
    if (B && B.onWindowBlur) B.onWindowBlur(() => { if (menuOpen) closeMenu(); });

    window.addEventListener('keydown', (e) => {
      if (!menuOpen) return;
      if (e.key === 'Escape') closeMenu();
    });

    if (DEBUG) {
      // 详情面板默认不显示，鼠标移进来才浮出来，离开 1.8 秒后淡出——不挡模型
      let hudTimer = 0;
      window.addEventListener('pointermove', (e) => {
        const r = canvasEl.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) return;
        hud.classList.add('on');
        clearTimeout(hudTimer);
        hudTimer = setTimeout(() => hud.classList.remove('on'), 1800);
      }, { passive: true });

      app.ticker.add(() => {
        const s = brain.state;
        hud.textContent = [
          `模型 ${iw}×${ih}`,
          `容器 ${stageEl.clientWidth}×${stageEl.clientHeight}`,
          `动作 ${brain.pairRefs.length} 组 / 待机 ${brain.idleRefs.length}`,
          `表情 随机 ${brain.emotionNames.length} / 可选 ${brain.menuEmotions.length}`,
          `心情 ${s.mood}`,
          `手部 ${s.hand || (s.closing && performance.now() < s.closing.until ? '放下中' : '默认')}  表情 ${s.emotion || '-'}`,
          `轴 ${Object.keys(axes).join(',') || '未知'}`,
          `fps ${Math.round(app.ticker.FPS)}`,
        ].join('\n');
      });
      window.__pet = { app, model, brain, manifest, axes, look, menuOpen: () => menuOpen };
      if (window.__blink) {
        window.__pet.blinkNow = window.__blink.trigger;
        window.__pet.blinkState = window.__blink.state;
      }
    }

    // 独立模块（衣橱等）用的最小句柄：生产模式也要有，不能只放在 DEBUG 里
    window.__petCore = { app, model, brain, look };

    /* ---- 预览模式：把每个动作依次循环播出，方便看效果 ---- */
    function buildDemoSteps() {
      const steps = [];
      for (const pair of brain.pairRefs) {
        steps.push([`尾巴抖一抖`, () => brain.wiggleTail(9)]);
        steps.push([`${pair.key} · 打开`, () => brain.setHand(pair.key)]);
        steps.push([`${pair.key} · 关闭`, () => brain.setHand(null)]);
      }
      steps.push(['歪头 wink', () => brain.wink()]);
      steps.push(['抚胸微笑（前倾）', () => brain.fluster()]);
      steps.push(['尾巴抖一抖（大）', () => brain.wiggleTail(12)]);
      steps.push(['随机表情', () => brain.randomEmotion(2600)]);
      steps.push(['发呆（全部复位）', () => { brain.setHand(null); brain.setEmotion && brain.setEmotion(null); }]);
      return steps;
    }

    let demoTimer = 0;
    let demoIndex = 0;
    function runDemo(steps) {
      clearTimeout(demoTimer);
      const [name, fn, dwell] = steps[demoIndex % steps.length];
      try { fn(); } catch (e) { console.warn('[pet] demo step fail', e); }
      labelEl.textContent = `预览 ${demoIndex % steps.length + 1}/${steps.length} · ${name}`;
      labelEl.classList.add('on');
      demoIndex += 1;
      demoTimer = setTimeout(() => runDemo(steps), dwell || 2200);
    }

    if (DEMO) {
      brain.stop();                 // 停掉随机行为，预览时只看剧本
      runDemo(buildDemoSteps());
    }

    // 调试时按数字键可手动触发同一批动作（方便反复看）
    if (DEBUG) {
      const steps = buildDemoSteps();
      window.addEventListener('keydown', (e) => {
        if (e.key >= '1' && e.key <= '9') {
          const i = Number(e.key) - 1;
          if (steps[i]) {
            steps[i][1]();
            labelEl.textContent = steps[i][0];
            labelEl.classList.add('on');
            clearTimeout(demoTimer);
            demoTimer = setTimeout(() => labelEl.classList.remove('on'), 1800);
          }
        } else if (e.key === '0') {
          clearTimeout(demoTimer);
          labelEl.classList.remove('on');
        } else if (e.key.toLowerCase() === 'd') {
          demoIndex = 0;
          runDemo(steps);
        }
      });
    }

    if (B) B.ready({ model: manifest.name, size: [iw, ih], pairs: brain.pairRefs.length, emotions: brain.emotionNames.length });
    console.log('[pet] ready', manifest.name, iw, ih);
  })();
})();
