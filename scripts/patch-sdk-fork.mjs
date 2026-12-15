/**
 * 给 dsh 的 SDK 运行时补上 `session/fork`（DSH 0.3：根包 `buildForkSeed` + `parentSource`）。
 *
 * 为什么要它：双向投机里快车道赢了、但 dsh 那一轮**已经答完**（0.6–0.9 s），
 * 它就永久留在 dsh 的会话历史里 —— 用户听到的却是 qwen 的答案。dsh 的会话日志
 * 是 append-only，没有任何「回退事件」（见 `dsh-session/known-event-types.js`
 * 的全量词表），唯一能让历史变短的公开原语就是 `session/fork`：从某个 seq
 * **切一段前缀**长出一个新会话。把它藏起来（换 id、指针跟随），对上层就是
 * 「单会话内撤回上一轮」。
 *
 * 语义（照抄 `dsh-api-session-controller` 的 `SessionCommandController.fork`）：
 * `atSeq` 是**包含式**切割点；省略则取最近一个完整轮次前缀。切在开口处时会补
 * synthetic fork closers（tool 结果 / step / turn 的收尾）。
 *
 * 为什么不是直接挂 `dsh-api-session-controller` 插件：那个包依赖 workspace、
 * preset、gateway 一整套服务，`--profile sdk` 里没挂，挂上去大概率起不来。
 * 这里只复刻它 fork 那 20 行的核心。
 *
 * DSH 0.3 契约：`buildForkSeed` 从根包 `@deepseek-ai/dsh-session` 导入（子路径
 * `/fork` 已移除），`observeSession` 返回的对象必须在 `finally` 里释放，且
 * `agents.create(...)` 必须携带 `parentSource: { sessionId, endSeq }`。
 *
 * **升级 dsh 之后要重跑一次**（`npm i -g @deepseek-ai/dsh` 会把文件覆盖回去）。
 * 旧 0.2 补丁会在原地升级；`--check` 只有 0.3 判据全部满足才返回 0。
 *
 *   node scripts/patch-sdk-fork.mjs           # 打补丁 / 原地升级到 0.3（幂等）
 *   node scripts/patch-sdk-fork.mjs --check    # 只看 0.3 在不在，退出码 0=在 3=不在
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

const REL = join('node_modules', '@deepseek-ai', 'dsh-sdk-jsonrpc-server', 'lib', 'index.js');
const ANCHOR = '\t\t\tcase "shutdown": return this.shutdown();';
const FORK_CASE = 'case "session/fork"';
/** 旧补丁的 case 块：从 case 行到同缩进的右花括号（兼容 CRLF / LF）。 */
const V1_BLOCK = /^([ \t]*)case "session\/fork"\s*:\s*\{[\s\S]*?^(\1)\}[^\r\n]*/m;

/** 补丁体：只多一个 case。切点用显式 `atSeq`（客户端算好），不猜。 */
const PATCH = `\t\t\tcase "session/fork": {
\t\t\t\tconst forkSource = params?.sessionId;
\t\t\t\tif (typeof forkSource !== "string" || forkSource.length === 0) throw new TypeError("session/fork requires a non-empty sessionId string");
\t\t\t\tconst forkAt = params?.atSeq;
\t\t\t\tif (forkAt !== undefined && !(Number.isSafeInteger(forkAt) && forkAt >= 0)) throw new TypeError("session/fork atSeq must be a non-negative safe integer");
\t\t\t\tconst forkQuery = this.ctx.get("sessionQuery");
\t\t\t\tif (forkQuery === undefined) throw new Error("session/fork unavailable: sessionQuery service is not mounted");
\t\t\t\tconst forkObserved = await forkQuery.observeSession(forkSource);
\t\t\t\ttry {
\t\t\t\t\tconst forkEvents = forkObserved.events;
\t\t\t\t\tconst forkLast = Array.isArray(forkEvents) && forkEvents.length > 0 ? forkEvents[forkEvents.length - 1]?.seq : undefined;
\t\t\t\t\tconst forkBoundary = forkAt === undefined ? forkLast : forkAt;
\t\t\t\t\tif (forkBoundary === undefined || forkEvents[forkBoundary]?.seq !== forkBoundary) throw new Error(\`session/fork: event \${String(forkBoundary)} does not exist in session "\${forkSource}" (last seq: \${String(forkLast ?? "none")})\`);
\t\t\t\t\tconst { buildForkSeed } = await import("@deepseek-ai/dsh-session");
\t\t\t\t\tconst forkSeed = buildForkSeed(forkEvents, forkBoundary);
\t\t\t\t\tconst forkChild = \`session-\${globalThis.crypto.randomUUID()}\`;
\t\t\t\t\tconst forked = await this.ctx.agents.create({
\t\t\t\t\t\tsessionId: forkChild,
\t\t\t\t\t\tparentSource: { sessionId: forkObserved.header.id, endSeq: forkBoundary },
\t\t\t\t\t\tseed: forkSeed,
\t\t\t\t\t\tinheritedEventCount: forkBoundary + 1,
\t\t\t\t\t\tmeta: {
\t\t\t\t\t\t\t...(forkObserved.header.cwd === undefined ? {} : { cwd: forkObserved.header.cwd }),
\t\t\t\t\t\t\tparentSession: forkObserved.header.id,
\t\t\t\t\t\t\tisSeeded: true
\t\t\t\t\t\t},
\t\t\t\t\t\tagentOptions: { provider: this.provider, model: this.model }
\t\t\t\t\t});
\t\t\t\t\tthis.sessions.set(forkChild, { handle: forked, failure: void 0, disposal: void 0 });
\t\t\t\t\treturn { sessionId: forkChild };
\t\t\t\t} finally {
\t\t\t\t\ttry {
\t\t\t\t\t\tif (typeof forkObserved?.[Symbol.dispose] === "function") forkObserved[Symbol.dispose]();
\t\t\t\t\t\telse forkObserved?.dispose?.();
\t\t\t\t\t} catch {}
\t\t\t\t}
\t\t\t}
`;

/** 0.3 判据：case 块内必须同时包含根包导入、parentSource、dispose 与 disposal。 */
function isV3(source) {
  const match = V1_BLOCK.exec(source);
  if (match === null) return false;
  const block = match[0];
  return block.includes('parentSource')
    && /(?:import\s*\(|from\s*)(['"])@deepseek-ai\/dsh-session\1/.test(block)
    && !block.includes('@deepseek-ai/dsh-session/')
    && block.includes('Symbol.dispose')
    && block.includes('disposal:');
}

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 50;

/** 短暂同步等待，避免忙旋（锁只覆盖读取 → 写入这一小段）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 用 `${target}.patch.lock` 排他锁串行化补丁写入，覆盖读取 → 判定 → 变换 → 临时文件 → rename。
 * 与 patch-sdk-cancel.mjs 共用同一锁路径，防止并发修改同一 index.js 时互相覆盖。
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
  console.log(v3 ? `回溯能力（0.3）：在（${target}）` : `回溯能力（0.3）：不在（${target}）`);
  process.exit(v3 ? 0 : 3);
}

function applyPatch() {
  const src = readFileSync(target, 'utf8');
  const v3 = isV3(src);

  if (v3) {
    console.log(`已经打过 0.3 补丁，不动：${target}`);
    return 0;
  }

  const hasForkCase = src.includes(FORK_CASE);
  if (!hasForkCase && !src.includes(ANCHOR)) {
    console.error(`锚点没找到（dsh 版本变了？）：${ANCHOR}`);
    console.error('先人工确认这份文件里的 switch 结构，再改本脚本的 ANCHOR。');
    return 2;
  }

  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const patch = PATCH.split('\n').join(nl);
  let next;
  let mode;
  if (hasForkCase) {
    const match = V1_BLOCK.exec(src);
    if (match === null) {
      console.error('找到旧的 session/fork，但没认出完整的 case 块，拒绝改动。');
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

  if (!existsSync(`${target}.fork.orig`)) {
    writeFileAtomically(`${target}.fork.orig`, src);
  }
  writeFileAtomically(target, next);
  console.log(mode === 'upgraded' ? `旧 0.2 补丁已原地升级到 0.3：${target}` : `0.3 补丁已打：${target}`);
  console.log(`原文件备份在 ${target}.fork.orig（dsh 升级时会被一起覆盖，无所谓）`);
  console.log('要让常驻的 dsh 子进程用上，需要重启 miai-harness。');
  return 0;
}

process.exitCode = withTargetLock(target, applyPatch);
