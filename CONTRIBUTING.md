# 贡献指南

## 维护者：首次发布

仓库首次发布时，先在 GitHub 网页上新建一个**空仓库**（不要勾选 README / .gitignore / License），然后在本地项目目录执行：

```bash
git init
git add .
git commit -m "feat: initial web overlay version"
git branch -M main
git remote add origin https://github.com/<用户名>/<仓库名>.git
git push -u origin main
```

几个容易踩的点：

- `web/vendor/live2dcubismcore.min.js` 与 `web/model/` 都已被忽略，不会推上去。
- 模型请放在 `~/.dsh/pet-models/DeepSeek`（或设置 `PET_MODEL_DIR`），不要把模型文件提交进仓库。
- 如果推送要求登录，用 GitHub 的 Personal Access Token 或 `gh auth login`，不要用账号密码。

> 仓库发布之后，日常改动不需要再执行这一节。

## 日常提交

```bash
git status
git diff
git add .
git commit -m "fix: 简要说明改了什么"
git push
```

提交前确认 `git status` 里没有模型文件、Cubism Core、`node_modules`、`.DS_Store` 或任何密钥。
