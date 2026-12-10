/**
 * 评测沙盒与 CLI / Web 共用 `buildVoiceRuntimeConfig`，不再自抄一套默认值；
 * 同时验证评测沙盒的 Ledger v2 / Outbox 隔离接线、真实模块可加载性，以及
 * tau2 / replay 启动脚本对 `MIAI_TASK_LEDGER_FILE` 的隔离。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const serverFile = fileURLToPath(new URL('./server.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

function runEvalServer(outDir: string, ...args: readonly string[]): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', serverFile, '--pipeline', 'cascade', '--out-dir', outDir, ...args],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    },
  );
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

function lockFile(outDir: string): string {
  return join(outDir, 'background-tasks.jsonl.lock');
}

test('S20 评测沙盒调用同一份配置并按 Ledger v2 / Outbox 隔离装配', () => {
  const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');

  assert.match(server, /buildVoiceRuntimeConfig\(/u);
  const configCall = server.match(/buildVoiceRuntimeConfig\(\s*\{[\s\S]*?\n\s*\}\);/u)?.[0] ?? '';
  assert.notEqual(configCall, '');
  assert.match(configCall, /overrides:\s*\{/u);
  for (const key of ['idleTimeoutMs', 'archiveMaxMb', 'archiveKeep', 'photoTimeoutMs']) {
    assert.match(configCall, new RegExp(`\\b${key}\\s*:`, 'u'));
  }
  assert.equal(/-46/u.test(server), false);
  assert.equal(/MIC_GAIN',\s*2/u.test(server), false);

  // S20.1：彻底清除已删除的 AnnounceStore / MIAI_ANNOUNCE_FILE 引用。
  assert.equal(/announce-store\.ts/u.test(server), false);
  assert.equal(/announceStore/iu.test(server), false);
  assert.equal(/DEFAULT_ANNOUNCE_MAX/u.test(server), false);
  assert.equal(/MIAI_ANNOUNCE_FILE/u.test(server), false);

  // S20.2：数据、单写者锁与播报 Outbox 全部隔离在 outDir 内并穿透到全部入口。
  assert.match(server, /const\s+ledgerFile\s*=\s*join\(outDir,\s*'background-tasks\.jsonl'\)/u);
  assert.match(server, /FileBackgroundTaskLedgerV2\.open\(\{\s*file:\s*ledgerFile\s*\}\)/u);
  assert.match(server, /MIAI_TASK_LEDGER_FILE:\s*ledgerFile/u);
  assert.match(server, /new VoiceAgent\([^)]*ledger\.outbox\)/u);
  assert.match(server, /assembleStreamingAgent\s*\(\{[\s\S]*?\bledger\b[\s\S]*?\boutbox:\s*ledger\.outbox\b/u);
  assert.match(server, /runVoiceServer\s*\(\{[\s\S]*?\boutbox:\s*streaming\.outbox\b/u);
  assert.match(server, /onAnnounceOutcome/u);
  assert.match(server, /onAnnounceDropped/u);
  assert.match(server, /onAnnounceFailed/u);

  // S20.3：退出清理路径释放单写者锁，并在 SIGINT / SIGTERM 与正常退出时实际调用 cleanup()。
  assert.match(server, /const\s+cleanup\s*=\s*async[\s\S]*?ledger\.close\(\)/u);
  assert.match(server, /process\.on\('SIGINT',\s*\(\)\s*=>\s*\{\s*void cleanup\(\)/u);
  assert.match(server, /process\.on\('SIGTERM',\s*\(\)\s*=>\s*\{\s*void cleanup\(\)/u);
  assert.match(server, /await\s+cleanup\(\);/u);
  assert.match(server, /isMainModule/u);
});

test('S20.4 server 模块可真实动态加载，main() 由 isMainModule 守卫', async () => {
  const serverModule = await import('./server.ts');

  assert.equal(typeof serverModule.createRecordingStubDsh, 'function');
});

test('S20.5 --stt noop 启动早退非零退出且不残留 background-tasks.jsonl.lock', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'miai-eval-early-exit-'));
  try {
    const run = runEvalServer(outDir, '--stt', 'noop');

    assert.equal(run.status, 1, run.output);
    assert.equal(existsSync(lockFile(outDir)), false);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S20.6 同一 outDir 连续早退不会因残留锁报 EEXIST', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'miai-eval-repeat-exit-'));
  try {
    const first = runEvalServer(outDir, '--stt', 'noop');
    assert.equal(first.status, 1, first.output);
    assert.equal(existsSync(lockFile(outDir)), false);

    const second = runEvalServer(outDir, '--stt', 'canned', '--tts', 'noop');
    assert.equal(second.status, 1, second.output);
    assert.doesNotMatch(second.output, /EEXIST|cannot acquire .*background-tasks\.jsonl\.lock/u);
    assert.equal(existsSync(lockFile(outDir)), false);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S21 bench 启动脚本显式隔离 MIAI_TASK_LEDGER_FILE 且不再依赖已废弃的 MIAI_ANNOUNCE_FILE', () => {
  const tau2Source = readFileSync(new URL('../tau2/run_voice.py', import.meta.url), 'utf8');
  const replaySource = readFileSync(new URL('../replay/run.py', import.meta.url), 'utf8');

  assert.match(tau2Source, /MIAI_TASK_LEDGER_FILE/u);
  assert.match(tau2Source, /["']MIAI_TASK_LEDGER_FILE["']\s*:\s*["']["']/u);
  assert.doesNotMatch(tau2Source, /MIAI_ANNOUNCE_FILE/u);
  assert.match(replaySource, /export\s+MIAI_TASK_LEDGER_FILE\s*=\s*;/u);
  assert.doesNotMatch(replaySource, /MIAI_ANNOUNCE_FILE/u);
});
