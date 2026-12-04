/**
 * 给 dsh 的 SDK 运行时补上 `session/cancel`（v2：主轮 + 定向子代理 / 后台作业）。
 *
 * 底座的取消能力一直是现成的（`agent.cancel({kind:'user'},{keepInbox:true})`），
 * 只是 `dsh-sdk-jsonrpc-server` 的 `handleRequest` 是个硬编码 switch，没把它放进来。
 * 上游也没打算放：最新的 `@deepseek-ai/dsh-sdk-jsonrpc-server@0.0.1-rc.5` 里
 * `cancel` 出现 0 次。所以只能在落地的这份文件上补这一段。
 *
 * **升级 dsh 之后要重跑一次**（`npm i -g @deepseek-ai/dsh` 会把文件覆盖回去）。
 * 靠 `--check` 一眼看出还在不在：harness 启动时也会打一行「取消能力」探针。
 * 老版本只补了主轮取消（v1）；v2 额外接受 `childIds` / `jobIds`。
 * `--check` 只有 v2 才算「在」，遇到 v1 会退出 3，重跑本脚本即原地升级。
 *
 * 补丁丢了不会坏事，只会退化成「取消不了」：客户端收到 `-32603` 记一行日志，
 * 2000 ms 兜底唤醒在途那一轮（见 `src/session.ts` 的 `cancelTurn`）。
 *
 *   node scripts/patch-sdk-cancel.mjs          # 打补丁 / 原地升级到 v2（幂等）
 *   node scripts/patch-sdk-cancel.mjs --check   # 只看 v2 在不在，退出码 0=在 3=不在
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, copyFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const REL = 'node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server/lib/index.js';
const ANCHOR = '\t\t\tcase "shutdown": return this.shutdown();';
const CANCEL_CASE = 'case "session/cancel"';
/** v1 的 case 块：从 case 行到同缩进的右花括号（兼容 CRLF / LF）。 */
const V1_BLOCK = /^([ \t]*)case "session\/cancel"\s*:\s*\{[\s\S]*?^(\1)\}[^\r\n]*/m;

/**
 * 补丁体 v2：参数校验 → 查会话 → 主轮取消（可选）→ 定向中断子代理 / 后台作业。
 * 老参数 `{ sessionId }` 行为不变（`cancelMain` 缺省 true，仍只取消主轮）。
 * 每个目标单独 try/catch：一个失败不阻断其余目标，只把真正成功的记进返回数组。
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
\t\t\t\t\tfor (const childId of params.childIds) {
\t\t\t\t\t\tif (typeof childId !== "string" || childId.length === 0) continue;
\t\t\t\t\t\ttry {
\t\t\t\t\t\t\tif (subagents && typeof subagents.interrupt === "function") {
\t\t\t\t\t\t\t\tawait subagents.interrupt(childId, { kind: "user", parentSessionId: sessionId });
\t\t\t\t\t\t\t\tinterruptedChildren.push(childId);
\t\t\t\t\t\t\t}
\t\t\t\t\t\t} catch {}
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

/** v2 判据：必须在 `case "session/cancel"` 块内同时包含子代理与作业定向取消标记。 */
function isV2(source) {
  const match = V1_BLOCK.exec(source);
  if (match === null) return false;
  const block = match[0];
  return block.includes('childIds')
    && block.includes('interruptedChildren')
    && block.includes('killedJobs');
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

const src = readFileSync(target, 'utf8');
const v2 = isV2(src);

if (checkOnly) {
  console.log(v2 ? `取消能力（v2 定向取消）：在（${target}）` : `取消能力（v2 定向取消）：不在（${target}）`);
  process.exit(v2 ? 0 : 3);
}

if (v2) {
  console.log(`已经打过 v2 补丁，不动：${target}`);
  process.exit(0);
}

const hasCancelCase = src.includes(CANCEL_CASE);
if (!hasCancelCase && !src.includes(ANCHOR)) {
  console.error(`锚点没找到（dsh 版本变了？）：${ANCHOR}`);
  console.error('先人工确认这份文件里的 switch 结构，再改本脚本的 ANCHOR。');
  process.exit(2);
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
    process.exit(2);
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
  copyFileSync(target, `${target}.orig`);
}
const tmp = `${target}.tmp-${process.pid}`;
try {
  writeFileSync(tmp, next, 'utf8');
  renameSync(tmp, target);
} catch (error) {
  try {
    unlinkSync(tmp);
  } catch {
    // 清理临时文件失败不影响向上抛出原始错误
  }
  throw error;
}
console.log(mode === 'upgraded' ? `旧 v1 补丁已原地升级到 v2：${target}` : `v2 补丁已打：${target}`);
console.log(`原文件备份在 ${target}.orig（dsh 升级时会被一起覆盖，无所谓）`);
console.log('要让常驻的 dsh 子进程用上，需要重启 miai-harness。');
