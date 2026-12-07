/**
 * 把仓库里的 profile patch 装到本机 dsh 的 sdk profile 永久层。
 *
 * 人设提示词现在只存在 `mcp/profile.cordis.yml` 里 —— 本地不装这份 patch，
 * 跑起来就是一个**没有任何人设**的通用 agent，调试时看到的行为和线上完全不同。
 * 同一目录还要装 `mcp/mcp-subagent-guard.mjs`，否则 profile 里挂载的
 * `mcp-subagent-guard` 插件会因模块缺失而加载失败。
 *
 * 服务器上由 `scripts/deploy_cloud.py` / `scripts/remote-deploy.sh` 自动安装，
 * 本地开发跑一次这个即可。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function writeFileAtomically(dst, bytes) {
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, dst);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * 校验源文件齐全后，先原子落盘守卫插件再原子更新 `cordis.patch.yml`，
 * 避免中途失败留下指向缺失或旧版插件的半成品 profile。
 */
export function installProfilePatch(options = {}) {
  const profileSrc = options.profileSrc ?? fileURLToPath(new URL('../mcp/profile.cordis.yml', import.meta.url));
  const guardSrc = options.guardSrc ?? fileURLToPath(new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url));
  const dshHome = options.dshHome ?? (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'));

  for (const src of [profileSrc, guardSrc]) {
    if (!existsSync(src)) {
      throw new Error(`找不到 ${src}`);
    }
  }

  const guardBytes = readFileSync(guardSrc);
  const profileBytes = readFileSync(profileSrc);
  const sdkProfileDir = join(dshHome, 'profiles', 'sdk');
  const guardDst = join(sdkProfileDir, 'mcp-subagent-guard.mjs');
  const profileDst = join(sdkProfileDir, 'cordis.patch.yml');

  mkdirSync(sdkProfileDir, { recursive: true });
  // 先写守卫模块再切换 cordis.patch.yml，确保 profile 不会引用到不存在的插件文件。
  writeFileAtomically(guardDst, guardBytes);
  writeFileAtomically(profileDst, profileBytes);

  return { profileDst, guardDst };
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const { profileDst, guardDst } = installProfilePatch();
    console.log(`profile patch 已安装：${profileDst}`);
    console.log(`MCP 子代理守卫已安装：${guardDst}`);
    console.log('人设提示词与主对话 MCP 守卫随之生效；改 mcp/ 下这两份文件后要重跑一次这个脚本。');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
