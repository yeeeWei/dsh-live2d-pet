/**
 * 路径约定：模型与 Cubism Core 都不进仓库，统一放在用户可写的位置。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** DSH_HOME，默认 ~/.dsh */
export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * 模型目录候选（按优先级）：
 *   1. PET_MODEL_DIR 环境变量
 *   2. ~/.dsh/pet-models/DeepSeek（旧版沿用下来的位置）
 *   3. <仓库>/web/model（仅本地开发时的兜底，已被 .gitignore 忽略）
 * 返回第一个真的含 pet.model3.json 的目录；都不存在时返回首选路径，让请求自然 404。
 * @param {string} packageRoot - 仓库根目录。
 */
export function resolveModelDir(packageRoot) {
  const candidates = [
    process.env.PET_MODEL_DIR,
    path.join(dshHome(), 'pet-models', 'DeepSeek'),
    path.join(packageRoot, 'web', 'model'),
  ].filter(Boolean).map((p) => path.resolve(p.replace(/^~(?=$|\/)/, os.homedir())));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'pet.model3.json'))) return dir;
    } catch {
      /* 继续看下一个 */
    }
  }
  return candidates[0] || path.join(dshHome(), 'pet-models', 'DeepSeek');
}

/** Cubism Core 的缓存目录（首次请求时从官方下载到这里）。 */
export function coreCacheDir() {
  return path.join(dshHome(), 'cache', 'dsh-live2d-pet');
}
