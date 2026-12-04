# dsh-live2d-pet-web

把一份 Live2D 模型做成 **DeepSeek Harness（DSH）网页右下角的桌宠**：会待机、眨眼、跟随鼠标转视线，戳一下有反应，可以拖着走。

和常见的“独立透明窗桌宠”不同，这个版本**渲染在 DSH 页面里**，和聊天界面同层，不会把桌宠窗口提到所有应用最前面。鼠标跟踪也直接来自页面 `pointermove`，比主进程轮询更跟手。

> 这是原 `dsh-live2d-pet`（Electron 独立窗版）的网页同层重制版。旧版保持不动，本仓库是新的开源实现。

---

## 功能

| 功能 | 说明 |
|---|---|
| 待机循环 | 呼吸、重心摇摆、随机小动作、随机表情 |
| 眨眼 | 自带随机眨眼与双眨，切换表情时用眨眼遮跳变 |
| 视线跟随 | 眼先动、头弹簧跟随、身体带一点；鼠标停住会走神扫视 |
| 戳一戳 | 单击模型随机触发表情 / 手部姿势 / wink / 点头 / 发呆等 |
| 拖拽 | 左键按住可把桌宠拖到页面任意位置（会记住位置） |
| 右键菜单 | 随机表情、手部姿势、动作、尺寸四组选项 |
| 尺寸调节 | 70% / 100% / 140% / 190%，选择会记在浏览器本地 |

**已裁掉**：换装、托盘、多实例、鼠标穿透、铁盆小剧、独立 Electron 窗口。

---

## 快速开始

### 1. 准备模型

本仓库**不附带 Live2D 模型**（版权原因）。请把整理好的模型目录放到：

```bash
~/.dsh/pet-models/DeepSeek
```

目录里至少要有 `pet.model3.json` 和 `pet.manifest.json`。也可以用环境变量指定别的位置：

```bash
export PET_MODEL_DIR=/path/to/your/model
```

> 模型目录的整理方式与原 `dsh-live2d-pet` 相同；如果你手上是原始 VTS 模型，需要先转换成
> Cubism Web 运行时能读的 `pet.model3.json` 形态。

### 2. 本地预览（不用装 DSH）

```bash
npm run preview
# 打开 http://localhost:5177
```

预览页模拟了一个带输入框的对话界面，桌宠会挂在右下角。

Cubism Core **不需要手动准备**：页面第一次请求 `live2dcubismcore.min.js` 时，宿主会自动从官方 CDN 下载并缓存到 `~/.dsh/cache/dsh-live2d-pet/`。如果想提前下好，可以执行：

```bash
npm run setup
```

### 3. 装进 DSH

```bash
dsh plugin --profile web add link:/绝对路径/dsh-live2d-pet-web
```

然后**重启 `dsh web`**（运行中的进程不会重读插件列表）。刷新页面后，右下角就会出现桌宠。

> 如果页面提示“没有找到 Live2D 模型”，检查第 1 步的模型目录，或设置 `PET_MODEL_DIR` 后重启。

---

## 交互说明

| 操作 | 效果 |
|---|---|
| 鼠标在页面里移动 | 视线跟随，头会稍微转过来 |
| 左键拖拽 | 移动桌宠位置 |
| 单击模型 | 戳一下：随机表情 / 动作 / wink / 点头 / 发呆 |
| 右键模型 | 打开动作菜单（随机表情、手部姿势、动作、尺寸） |
| `Esc` | 关闭菜单 |
| 点击菜单外 | 关闭菜单 |

---

## 项目结构

```
dsh-live2d-pet-web/
├── index.js                 # 宿主半侧：注册模型/Core/静态路由 + 向 DSH 页面注入 app.js
├── lib/
│   ├── serve.js             # 只读静态文件服务（路径越权校验 + MIME）
│   ├── paths.js             # 模型目录与 Core 缓存目录的约定
│   └── cubism-core.js       # Core 首次请求时从官方下载并缓存
├── cordis.patch.yml         # DSH bundle 挂载声明
├── web/
│   ├── app.js               # 浏览器侧入口：建覆盖层、按序加载资源、等待对话页
│   ├── bridge.js            # 用页面 pointer 事件重做旧版 Electron preload 的接口
│   ├── pet.js               # 渲染 + 行为层（模型、眨眼、视线、动作状态机）
│   ├── style.css            # 覆盖层与菜单样式（全部收敛在 #dsh-live2d-pet-root 下）
│   └── vendor/              # pixi / pixi-live2d-display（MIT）
└── scripts/
    ├── fetch-cubism-core.mjs  # 可选：提前下载 Cubism Core
    └── preview-server.mjs     # 本地预览服务器
```

模型不在仓库里：宿主默认从 `~/.dsh/pet-models/DeepSeek` 读取，`web/model/` 仅作为本地开发兜底且已被忽略。

### 工作原理（三句话）

1. 宿主插件把 `web/` 挂到 `/dsh-live2d-pet/*`，并在 DSH 页面 `</body>` 前注入 `app.js`。
2. `app.js` 在页面里建一个铺满视口、`pointer-events: none` 的覆盖层，只有宠物容器和菜单接收点击。
3. `bridge.js` 把页面光标位置换算成宠物容器内坐标，`pet.js` 用原来的行为层驱动视线与表情。

---

## 开发

```bash
npm run preview     # 本地预览
node --check web/pet.js
```

调试：打开 `http://localhost:5177/?petDebug=1`，宠物容器里会显示参数 HUD，控制台可用 `window.__pet` 检查状态。

---

## 发布到 GitHub（新手版）

先在 GitHub 网页上新建一个**空仓库**（不要勾选 README / .gitignore / License），然后在本地执行：

```bash
cd /Users/weijiarui/Documents/deepseek-harness/default-workspace/dsh-live2d-pet-web
git init
git add .
git commit -m "feat: initial web overlay version"
git branch -M main
git remote add origin https://github.com/<你的用户名>/dsh-live2d-pet-web.git
git push -u origin main
```

几个容易踩的点：

- `web/vendor/live2dcubismcore.min.js` 与 `web/model/` 都已被忽略，不会推上去。
- 模型请放在 `~/.dsh/pet-models/DeepSeek`（或设置 `PET_MODEL_DIR`），不要把模型文件提交进仓库。
- 如果推送要求登录，用 GitHub 的 Personal Access Token 或 `gh auth login`，不要用账号密码。

---

## 已知限制

- 只针对内置这一套模型调过行为参数；换模型需要重新标定，暂未提供换模型 UI。
- 模型与 Cubism Core 都不在仓库里：模型需自备，Core 首次请求时自动下载（需联网）。
- 需要浏览器支持 WebGL；极老设备可能加载失败。
- 目前主要在 Web 版 DSH 验证；桌面端走的是另一条注入通道，未做完整回归。
- 桌宠与页面同层，会盖住右下角一小块区域；拖到别处即可避开。

---

## 授权

- **代码**：MIT，见 [LICENSE](LICENSE)。
- **模型**：本仓库**不包含**模型文件；代码不覆盖模型版权，使用时请遵守原作者的授权与署名要求（见 [NOTICE.md](NOTICE.md)）。
- **Live2D Cubism Core**：专有运行时，不随仓库分发，首次运行时从官方地址下载；使用需遵守 Live2D 的 SDK 许可。
