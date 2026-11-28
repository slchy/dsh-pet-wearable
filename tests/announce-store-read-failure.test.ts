/**
 * `AnnounceStore` 读取失败时的持久化安全。
 *
 * 现状：私有 `read()` 捕获 `readFileSync` 的任何错误后返回空数组。于是主文件存在、
 * 但读取因权限/IO（非 ENOENT）失败时，`push()` 会把「空队列 + 新条目」原子替换
 * 回主文件 —— 磁盘上原有的待补播条目被静默丢掉。`commit()` 也拿到同一份假空队列，
 * 不能把读失败误当成「队列里没有可提交的 id」。
 *
 * 本文件只通过公开的 `push()` / `commit()` / `claim()` 固定契约，不读私有方法：
 *
 * 1. 非 ENOENT 读失败时 `push()` 必须返回 0，且不调用 `writeFileSync` / `renameSync`，
 *    主文件逐字节不变；
 * 2. `commit()` 在同样的读失败下不得重写主文件（允许抛错，不允许覆盖）；
 * 3. 故障解除后，正常读取与 `push()` 仍然成功 —— 证明用例不是靠破坏环境通过。
 *
 * 故障注入沿用 `announce-store-handoff.test.ts` 的做法：用 `createRequire` 改 CJS
 * 的 `node:fs` 导出，`syncBuiltinESMExports()` 同步给 ESM，再动态 import 目标模块。
 * 目标模块在加载时绑定到包装后的 `readFileSync`；每个用例前重新安装并同步一次，
 * 因为 `syncBuiltinESMExports()` 建立的是活绑定。用例 / suite 结束都恢复原生 fs
 * 并再次同步，不把包装留给同进程里的其它测试。
 */
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';

import type { AnnounceStore as AnnounceStoreClass } from '../src/announce-store.ts';

const require = createRequire(import.meta.url);

const fsCjs = require('node:fs') as typeof import('node:fs');
const nativeReadFileSync = fsCjs.readFileSync;
const nativeWriteFileSync = fsCjs.writeFileSync;
const nativeRenameSync = fsCjs.renameSync;

interface Faults {
  /** 返回 true = 这次读取已经处理（抛错）；返回 false = 交回真实实现。 */
  read?: (path: string) => boolean;
}

let faults: Faults = {};
let readCalls: string[] = [];
let writeCalls: string[] = [];
let renameCalls: Array<{ readonly from: string; readonly to: string }> = [];

function injectedReadFailure(): NodeJS.ErrnoException {
  const error = new Error('injected: non-ENOENT read failure (EACCES)') as NodeJS.ErrnoException;
  error.code = 'EACCES';
  return error;
}

const readFileSyncWrapper = ((path: unknown, options?: unknown) => {
  const target = String(path);
  readCalls.push(target);
  if (faults.read?.(target) === true) {
    throw injectedReadFailure();
  }
  return nativeReadFileSync(path as never, options as never);
}) as typeof fsCjs.readFileSync;

const writeFileSyncWrapper = ((path: unknown, data: unknown, options?: unknown) => {
  writeCalls.push(String(path));
  nativeWriteFileSync(path as never, data as never, options as never);
}) as typeof fsCjs.writeFileSync;

const renameSyncWrapper = ((from: unknown, to: unknown) => {
  renameCalls.push({ from: String(from), to: String(to) });
  nativeRenameSync(from as never, to as never);
}) as typeof fsCjs.renameSync;

function installFaultWrappers(): void {
  fsCjs.readFileSync = readFileSyncWrapper;
  fsCjs.writeFileSync = writeFileSyncWrapper;
  fsCjs.renameSync = renameSyncWrapper;
  syncBuiltinESMExports();
}

function restoreNativeFs(): void {
  fsCjs.readFileSync = nativeReadFileSync;
  fsCjs.writeFileSync = nativeWriteFileSync;
  fsCjs.renameSync = nativeRenameSync;
  syncBuiltinESMExports();
}

function resetObservations(): void {
  faults = {};
  readCalls = [];
  writeCalls = [];
  renameCalls = [];
}

// 必须在动态 import 目标模块之前 patch + sync：模块顶层的 `readFileSync` 名字
// 此时才会绑到包装上。
installFaultWrappers();
const { AnnounceStore } = await import('../src/announce-store.ts');
restoreNativeFs();

type Store = AnnounceStoreClass;

function tempDir(prefix: string): string {
  return fsCjs.mkdtempSync(join(tmpdir(), prefix));
}

function queueFile(dir: string): string {
  return join(dir, 'announce.jsonl');
}

/** 用原生写函数造夹具，不计入被测代码的 write 调用。 */
function writeQueue(file: string, lines: readonly unknown[]): void {
  fsCjs.mkdirSync(dirname(file), { recursive: true });
  nativeWriteFileSync(
    file,
    `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`,
  );
}

function openStore(
  dir: string,
  options: { readonly maxItems?: number; readonly log?: (line: string) => void } = {},
): Store {
  const store = AnnounceStore.open({ file: queueFile(dir), ...options });
  assert.ok(store, '临时目录里的待补播队列应当能打开');
  return store;
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/** 只让主文件的读取失败；文件确实存在，`existsSync` 会把代码带到 `readFileSync`。 */
function failReadsFor(file: string): void {
  faults.read = (path) => samePath(path, file);
}

// 钩子放进 suite：即使有人用 `--experimental-test-isolation=none` 把多个测试
// 文件放进同一个进程，本文件的 fs 包装也只在下面三个用例前后安装 / 拆除。
describe('AnnounceStore 读取失败', () => {
  // `syncBuiltinESMExports()` 是活绑定：文件顶部恢复原生 fs 后，目标模块里的
  // `readFileSync` 也回到原生实现。每个用例开始前重新安装并同步，故障注入才生效。
  beforeEach(() => {
    resetObservations();
    installFaultWrappers();
  });

  // 用例结束恢复原生 CJS 导出并再次同步，别把测试包装留给同进程后续模块。
  afterEach(() => {
    resetObservations();
    restoreNativeFs();
  });

  // suite 结束再兜底一次，并验证 ESM 命名导出确实回到了原生实现。
  after(async () => {
    restoreNativeFs();
    const esmFs = await import('node:fs');
    assert.equal(esmFs.readFileSync, nativeReadFileSync,
      'suite 结束时 readFileSync 的 ESM 绑定必须恢复为原生实现');
    assert.equal(esmFs.writeFileSync, nativeWriteFileSync,
      'suite 结束时 writeFileSync 的 ESM 绑定必须恢复为原生实现');
    assert.equal(esmFs.renameSync, nativeRenameSync,
      'suite 结束时 renameSync 的 ESM 绑定必须恢复为原生实现');
  });

  // -------------------------------------------------------------- 读失败 → push

  test('非 ENOENT 读失败：push 返回 0，write/rename 都不调用，旧主文件逐字节不变', () => {
    const dir = tempDir('announce-read-fail-push-');
    try {
      const file = queueFile(dir);
      writeQueue(file, [
        { id: 'keep-1', t: 1, text: '旧的一条', emotion: 'calm', taskId: 'bg-old-1' },
        { id: 'keep-2', t: 2, text: '旧的第二条' },
      ]);
      const store = openStore(dir);
      const before = nativeReadFileSync(file);

      failReadsFor(file);

      const pushResult = store.push('读失败时新增的一条', 'happy', 'bg-new');

      const after = nativeReadFileSync(file);
      const observed = {
        pushResult,
        readReachedMainFile: readCalls.some((path) => samePath(path, file)),
        writeCalls: writeCalls.length,
        renameCalls: renameCalls.length,
        bytesUnchanged: after.equals(before),
      };
      assert.deepEqual(observed, {
        pushResult: 0,
        readReachedMainFile: true,
        writeCalls: 0,
        renameCalls: 0,
        bytesUnchanged: true,
      }, '读失败不能被当成空队列；push 必须失败返回 0，旧主文件不得被只含新条的队列覆盖');

      // 故障解除后旧条目必须还在 —— 当前实现走到这里时已经把它们覆盖掉了。
      faults = {};
      assert.deepEqual(
        store.claim().map((entry) => entry.text),
        ['旧的一条', '旧的第二条'],
        '读失败期间的 push 不能让已持久化的条目消失',
      );
    } finally {
      resetObservations();
      fsCjs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------- 读失败 → commit

  test('非 ENOENT 读失败：commit 不把空读当空队列，不写盘、不覆盖', () => {
    const dir = tempDir('announce-read-fail-commit-');
    try {
      const file = queueFile(dir);
      writeQueue(file, [
        { id: 'keep-1', t: 1, text: '第一条' },
        { id: 'keep-2', t: 2, text: '第二条' },
      ]);
      const store = openStore(dir);
      const before = nativeReadFileSync(file);

      failReadsFor(file);

      // commit 用读失败来拒绝写盘是合理的；这里允许抛错，只禁止把假空队列写回文件。
      let thrown: unknown;
      try {
        store.commit(['keep-1']);
      } catch (error) {
        thrown = error;
      }

      const after = nativeReadFileSync(file);
      const observed = {
        readReachedMainFile: readCalls.some((path) => samePath(path, file)),
        writeCalls: writeCalls.length,
        renameCalls: renameCalls.length,
        bytesUnchanged: after.equals(before),
      };
      assert.equal(observed.readReachedMainFile, true,
        'commit 必须真的读到主文件，故障注入才覆盖了目标路径');
      assert.deepEqual(
        {
          writeCalls: observed.writeCalls,
          renameCalls: observed.renameCalls,
          bytesUnchanged: observed.bytesUnchanged,
        },
        { writeCalls: 0, renameCalls: 0, bytesUnchanged: true },
        thrown === undefined
          ? '读失败时 commit 不能把空读当成「没有要保留的条目」后重写主文件'
          : '读失败时 commit 可以抛错，但不能先重写主文件',
      );

      // 故障解除后未提交的条目应完整保留，commit 的失败不能造成数据丢失。
      faults = {};
      assert.deepEqual(
        store.claim().map((entry) => entry.id),
        ['keep-1', 'keep-2'],
        '读失败时的 commit 不能提前删掉任何条目',
      );
    } finally {
      resetObservations();
      fsCjs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------- 正常对照

  test('对照：故障解除后正常读取与 push 仍然成功', () => {
    const dir = tempDir('announce-read-fail-control-');
    try {
      const file = queueFile(dir);
      writeQueue(file, [
        { id: 'old-1', t: 1, text: '正常读取的旧条目' },
      ]);
      const store = openStore(dir);

      assert.deepEqual(
        store.claim().map((entry) => ({ id: entry.id, text: entry.text })),
        [{ id: 'old-1', text: '正常读取的旧条目' }],
        '没有故障时 claim 必须正常读到旧条目',
      );

      assert.equal(store.push('正常新增的一条', 'happy', 'bg-normal'), 2,
        '没有故障时 push 应返回写入后的积压条数');

      const lines = nativeReadFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as {
          readonly text?: unknown;
          readonly emotion?: unknown;
          readonly taskId?: unknown;
        });
      assert.deepEqual(lines.map((line) => line.text), ['正常读取的旧条目', '正常新增的一条']);
      assert.equal(lines[1]?.emotion, 'happy');
      assert.equal(lines[1]?.taskId, 'bg-normal');
      assert.deepEqual(
        store.claim().map((entry) => entry.text),
        ['正常读取的旧条目', '正常新增的一条'],
        '正常 push 后应能重新读回两条',
      );
    } finally {
      resetObservations();
      fsCjs.rmSync(dir, { recursive: true, force: true });
    }
  });
});