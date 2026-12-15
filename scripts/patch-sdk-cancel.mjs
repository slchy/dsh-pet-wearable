/**
 * 给 dsh 的 SDK 运行时补上 `session/cancel`（v3 / DSH 0.3：主轮 + 定向子代理 / 后台作业）。
 *
 * 底座的取消能力一直是现成的（`agent.cancel({kind:'user'},{keepInbox:true})`），
 * 只是 `dsh-sdk-jsonrpc-server` 的 `handleRequest` 是个硬编码 switch，没把它放进来。
 * 上游也没打算放：最新的 `@deepseek-ai/dsh-sdk-jsonrpc-server@0.0.1-rc.5` 里
 * `cancel` 出现 0 次。所以只能在落地的这份文件上补这一段。
 *
 * **升级 dsh 之后要重跑一次**（`npm i -g @deepseek-ai/dsh` 会把文件覆盖回去）。
 * 靠 `--check` 一眼看出还在不在：harness 启动时也会打一行「取消能力」探针。
 * 老版本只补了主轮取消（v1）；v2 额外接受 `childIds` / `jobIds`；v3（DSH 0.3）
 * 严格用祖先权限 `subagents.interrupt(childId, { kind: "ancestor", agent: rec.handle.agent })`
 * 定向中断子代理（跨父会话由 DSH 0.3 的 AncestorAuthority 拒绝），不再使用
 * 旧版的 `parentSessionId` 与 `interruptByUser`，并保留 `jobs.kill` / `jobController.kill` 两条作业取消路径。
 * `--check` 只有 v3 判据全部满足才算「在」，遇到 v1/v2 会退出 3，重跑本脚本即原地升级。
 *
 * 补丁丢了不会坏事，只会退化成「取消不了」：客户端收到 `-32603` 记一行日志，
 * 2000 ms 兜底唤醒在途那一轮（见 `src/session.ts` 的 `cancelTurn`）。
 *
 *   node scripts/patch-sdk-cancel.mjs          # 打补丁 / 原地升级到 v3（幂等）
 *   node scripts/patch-sdk-cancel.mjs --check   # 只看 v3 在不在，退出码 0=在 3=不在
 */
import { execSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
} from 'node:fs';
import { join } from 'node:path';

const REL = 'node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server/lib/index.js';
const ANCHOR = '\t\t\tcase "shutdown": return this.shutdown();';
const CANCEL_CASE = 'case "session/cancel"';
/** v1 的 case 块：从 case 行到同缩进的右花括号（兼容 CRLF / LF）。 */
const V1_BLOCK = /^([ \t]*)case "session\/cancel"\s*:\s*\{[\s\S]*?^(\1)\}[^\r\n]*/m;

/**
 * 补丁体 v3：参数校验 → 查会话 → 主轮取消（可选）→ 定向中断子代理 / 后台作业。
 * 老参数 `{ sessionId }` 行为不变（`cancelMain` 缺省 true，仍只取消主轮）。
 * 子代理严格走 DSH 0.3 祖先权限：`subagents.interrupt(childId, { kind: "ancestor", agent: rec.handle.agent })`。
 * 每个目标单独 try/catch：一个失败（含未知/跨父会话抛错）不阻断其余目标，只把真正成功的记进返回数组。
 */
const PATCH = `\t\t\tcase "session/cancel": {
\t\t\t\tconst sessionId = params?.sessionId;
\t\t\t\tif (typeof sessionId !== "string" || sessionId.length === 0) throw new TypeError("session/cancel requires a non-empty sessionId string");
\t\t\t\tconst rec = this.sessions.get(sessionId);
\t\t\t\tif (rec === undefined) return { accepted: false };
\t\t\t\tthis.assertLiveAgent(rec, sessionId);
\t\t\t\tif (params?.cancelMain !== false) rec.handle.agent.cancel({ kind: "user" }, { keepInbox: true });
\t\t\t\tconst interruptedChildren = [];
\t\t\t\tif (Array.isArray(params?.childIds)) {
\t\t\t\t\tconst subagents = this.ctx?.get?.("subagents");
\t\t\t\t\tconst ancestor = rec?.handle?.agent;
\t\t\t\t\tif (ancestor !== undefined && subagents !== undefined && typeof subagents?.interrupt === "function") {
\t\t\t\t\t\tfor (const childId of params.childIds) {
\t\t\t\t\t\t\tif (typeof childId !== "string" || childId.length === 0) continue;
\t\t\t\t\t\t\ttry {
\t\t\t\t\t\t\t\tawait subagents.interrupt(childId, { kind: "ancestor", agent: rec.handle.agent });
\t\t\t\t\t\t\t\tinterruptedChildren.push(childId);
\t\t\t\t\t\t\t} catch {}
\t\t\t\t\t\t}
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\tconst killedJobs = [];
\t\t\t\tif (Array.isArray(params?.jobIds)) {
\t\t\t\t\tconst jobs = this.ctx?.get?.("jobs");
\t\t\t\t\tconst jobController = this.ctx?.get?.("jobController");
\t\t\t\t\tfor (const jobId of params.jobIds) {
\t\t\t\t\t\tif (typeof jobId !== "string" || jobId.length === 0) continue;
\t\t\t\t\t\ttry {
\t\t\t\t\t\t\tif (jobs && typeof jobs.kill === "function") {
\t\t\t\t\t\t\t\tawait jobs.kill(jobId, sessionId, "cancelled by user");
\t\t\t\t\t\t\t\tkilledJobs.push(jobId);
\t\t\t\t\t\t\t} else if (jobController && typeof jobController.kill === "function") {
\t\t\t\t\t\t\t\tawait jobController.kill({ sessionId, jobId });
\t\t\t\t\t\t\t\tkilledJobs.push(jobId);
\t\t\t\t\t\t\t}
\t\t\t\t\t\t} catch {}
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\treturn { accepted: true, interruptedChildren, killedJobs };
\t\t\t}
`;

/**
 * v3 判据：必须在 `case "session/cancel"` 块内同时包含：
 * - `kind: ancestor`（兼容单双引号）与 `rec.handle.agent`
 * - `jobs.kill` 与 `jobController.kill` 两条作业取消路径
 * 且不得残留旧版的 `parentSessionId` / `interruptByUser`。
 */
function isV3(source) {
  const match = V1_BLOCK.exec(source);
  if (match === null) return false;
  // 先剔除注释，防止注释中的标记掩盖实际仍走旧版实现的代码。
  const block = match[0].replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '');
  return /subagents\.interrupt\s*\([\s\S]*?kind:\s*(['"])ancestor\1/.test(block)
    && block.includes('rec.handle.agent')
    && block.includes('jobs.kill')
    && block.includes('jobController.kill')
    && !block.includes('parentSessionId')
    && !block.includes('interruptByUser');
}

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 50;

/** 短暂同步等待，避免忙旋（锁只覆盖读取 → 写入这一小段）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 用 `${target}.patch.lock` 排他锁串行化补丁写入，覆盖读取 → 判定 → 变换 → 临时文件 → rename。
 * 与 patch-sdk-fork.mjs 共用同一锁路径，防止并发修改同一 index.js 时互相覆盖。
 * 超时不强拆他人锁文件（fail-closed），避免陈旧锁判定竞态误删并发持有者的锁。
 */
function withTargetLock(targetPath, fn) {
  const lockPath = `${targetPath}.patch.lock`;
  const startedAt = Date.now();
  let fd;
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx');
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (Date.now() - startedAt > LOCK_TIMEOUT_MS) {
        throw new Error(`等待补丁锁超时（如确认无并发补丁进程，请手动删除后重试）：${lockPath}`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // 锁文件清理失败不掩盖原始错误
      }
    }
  }
}

function writeFileAtomically(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 清理临时文件失败不影响向上抛出原始错误
    }
    throw error;
  }
}

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const explicit = args.find((a) => !a.startsWith('--'));

function candidates() {
  if (explicit) {
    return [explicit];
  }
  const roots = [];
  try {
    roots.push(execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    // npm 不在 PATH 上就走下面的猜测
  }
  roots.push('/usr/local/lib/node_modules', '/usr/lib/node_modules');
  if (process.env['APPDATA']) {
    roots.push(join(process.env['APPDATA'], 'npm', 'node_modules'));
  }
  return roots.filter(Boolean).map((root) => join(root, '@deepseek-ai', 'dsh', REL));
}

const target = candidates().find((p) => existsSync(p));
if (target === undefined) {
  console.error('找不到 dsh-sdk-jsonrpc-server 的 lib/index.js，可用参数直接指定路径');
  process.exit(1);
}

if (checkOnly) {
  const src = readFileSync(target, 'utf8');
  const v3 = isV3(src);
  console.log(v3 ? `取消能力（v3 定向取消）：在（${target}）` : `取消能力（v3 定向取消）：不在（${target}）`);
  process.exit(v3 ? 0 : 3);
}

function applyPatch() {
  const src = readFileSync(target, 'utf8');
  const v3 = isV3(src);

  if (v3) {
    console.log(`已经打过 v3 补丁，不动：${target}`);
    return 0;
  }

  const hasCancelCase = src.includes(CANCEL_CASE);
  if (!hasCancelCase && !src.includes(ANCHOR)) {
    console.error(`锚点没找到（dsh 版本变了？）：${ANCHOR}`);
    console.error('先人工确认这份文件里的 switch 结构，再改本脚本的 ANCHOR。');
    return 2;
  }

  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const patch = PATCH.split('\n').join(nl);
  let next;
  let mode;
  if (hasCancelCase) {
    const match = V1_BLOCK.exec(src);
    if (match === null) {
      console.error('找到旧的 session/cancel，但没认出完整的 case 块，拒绝改动。');
      console.error(`请人工检查 ${target} 后重跑。`);
      return 2;
    }
    // 补丁体自带尾换行，替换时去掉，避免在 case 与下一行之间多出空行。
    const replacement = patch.endsWith(nl) ? patch.slice(0, -nl.length) : patch;
    next = src.slice(0, match.index) + replacement + src.slice(match.index + match[0].length);
    mode = 'upgraded';
  } else {
    next = src.replace(ANCHOR, () => patch + ANCHOR);
    mode = 'inserted';
  }

  if (!existsSync(`${target}.orig`)) {
    writeFileAtomically(`${target}.orig`, src);
  }
  writeFileAtomically(target, next);
  console.log(mode === 'upgraded' ? `旧补丁已原地升级到 v3：${target}` : `v3 补丁已打：${target}`);
  console.log(`原文件备份在 ${target}.orig（dsh 升级时会被一起覆盖，无所谓）`);
  console.log('要让常驻的 dsh 子进程用上，需要重启 miai-harness。');
  return 0;
}

process.exitCode = withTargetLock(target, applyPatch);
