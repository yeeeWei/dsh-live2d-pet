# 第三方资源与授权说明

## 1. Live2D 模型

- 本仓库**不包含、也不分发**任何 Live2D 模型文件。
- 默认读取位置：`~/.dsh/pet-models/DeepSeek`（可用 `PET_MODEL_DIR` 覆盖）。
- 请自行取得模型并遵守原作者的授权条款。若你使用的是「DeepSeek 免费公皮」：
  - 原画：神宫凉子
  - Live2D 建模：霓虹猫_NeonNeko
  - 公开使用（直播、视频等）时请保留以上署名。
- 模型版权归原作者所有，本仓库的 MIT 许可证不适用于模型。

## 2. Live2D Cubism Core（`live2dcubismcore.min.js`）

- 该文件是 Live2D 的专有运行时，**不随本仓库分发**（已写入 `.gitignore`）。
- 页面第一次请求它时，宿主会自动从官方地址下载并缓存到 `$DSH_HOME/cache/dsh-live2d-pet/`：
  <https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js>
- 版权与使用许可归 Live2D Inc. 所有，请遵守其 SDK 许可条款。

## 3. 开源库

- [pixi.js](https://github.com/pixijs/pixijs) — MIT
- [pixi-live2d-display](https://github.com/guansss/pixi-live2d-display)（`cubism4.min.js`）— MIT

以上库的完整许可文本见各自仓库或文件头。
