/**
 * `env-store` 的失败路径契约。
 *
 * 当前实现应呈现 RED：
 * - 非 ENOENT 读错误被吞成空配置，随后仍会写目标；
 * - 临时写 / rename 失败后回退 `writeFileSync(target)`，旧文件被直接覆盖；
 * - 失败路径不清理临时文件，临时文件里可能残留密钥。
 *
 * 故障注入用 Node 自带的 `syncBuiltinESMExports()`：只在本测试进程内替换
 * `node:fs` 的 `readFileSync` / `writeFileSync` / `renameSync`，不要求业务代码
 * 增加测试专用参数，也不改任何生产签名。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  parseDotEnvText,
  readDotEnvFile,
  upsertDotEnvFile,
} from '../src/env-store.ts';

// 先抓原始函数：syncBuiltinESMExports() 也会更新本测试文件里对 node:fs 的命名导入，
// 所以断言、清理和故障包装内部一律走这些固定引用。
const realFs = {
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
  chmodSync: fs.chmodSync,
  statSync: fs.statSync,
  readdirSync: fs.readdirSync,
  mkdtempSync: fs.mkdtempSync,
  rmSync: fs.rmSync,
};

// Windows 只能可靠表达只读位（0o444 / 0o666），完整 POSIX mode 断言只在非 Windows 上做；
// 只读位另由“失败时保留旧文件只读位”用例覆盖。
const canCheckPosixMode = process.platform !== 'win32';

interface WriteCall {
  path: string;
}

interface RenameCall {
  from: string;
  to: string;
}

type FsFaults = Partial<Pick<typeof fs, 'readFileSync' | 'writeFileSync' | 'renameSync'>>;

function installFaults(faults: FsFaults): () => void {
  const originals: FsFaults = {
    readFileSync: fs.readFileSync,
    writeFileSync: fs.writeFileSync,
    renameSync: fs.renameSync,
  };
  Object.assign(fs, faults);
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  };
}

function makeTempDir(label: string): string {
  return realFs.mkdtempSync(join(tmpdir(), `dsh-env-store-${label}-`));
}

function seedEnv(dir: string, text: string, mode = 0o640): string {
  const file = join(dir, '.env');
  realFs.writeFileSync(file, text, 'utf8');
  if (canCheckPosixMode) realFs.chmodSync(file, mode);
  return file;
}

function filesIn(dir: string): string[] {
  return realFs.readdirSync(dir, 'utf8').sort();
}

function modeOf(file: string): number {
  return realFs.statSync(file).mode & 0o777;
}

function fsFailure(
  code: string,
  reason: string,
  path: string,
  syscall = 'open',
): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${reason}, ${syscall} '${path}'`), {
    code,
    errno: -1,
    syscall,
    path,
  });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function errorLeaks(error: unknown, secret: string): boolean {
  const parts = [String(error)];
  if (typeof error === 'object' && error !== null) {
    try {
      parts.push(JSON.stringify(error, Object.getOwnPropertyNames(error)));
    } catch {
      // 序列化失败不影响 String(error) 的检查。
    }
  }
  return parts.join(' ').includes(secret);
}

function filesContaining(dir: string, secret: string): string[] {
  const hits: string[] = [];
  for (const name of filesIn(dir)) {
    const path = join(dir, name);
    if (!realFs.statSync(path).isFile()) continue;
    if (realFs.readFileSync(path, 'utf8').includes(secret)) hits.push(name);
  }
  return hits;
}

function trackedWrite(
  calls: WriteCall[],
  onWrite?: (
    call: WriteCall,
    args: Parameters<typeof fs.writeFileSync>,
  ) => 'write' | 'skip',
): typeof fs.writeFileSync {
  return ((...args: Parameters<typeof fs.writeFileSync>) => {
    const call: WriteCall = { path: String(args[0]) };
    calls.push(call);
    if (onWrite?.(call, args) === 'skip') return;
    return realFs.writeFileSync(...args);
  }) as typeof fs.writeFileSync;
}

function trackedRename(
  calls: RenameCall[],
  onRename?: (
    call: RenameCall,
    args: Parameters<typeof fs.renameSync>,
  ) => 'rename' | 'skip',
): typeof fs.renameSync {
  return ((...args: Parameters<typeof fs.renameSync>) => {
    const call: RenameCall = { from: String(args[0]), to: String(args[1]) };
    calls.push(call);
    if (onRename?.(call, args) === 'skip') return;
    return realFs.renameSync(...args);
  }) as typeof fs.renameSync;
}

function assertNoViolations(violations: readonly string[]): void {
  if (violations.length > 0) {
    assert.fail(`契约未满足：\n- ${violations.join('\n- ')}`);
  }
}

test('readDotEnvFile：非 ENOENT 读错误必须冒泡，不能伪装成空配置', () => {
  const dir = makeTempDir('read-fault');
  const file = seedEnv(dir, 'UNRELATED_VAR=keep-read\nDASHSCOPE_API_KEY=old-read\n');
  const restore = installFaults({
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === file) {
        throw fsFailure('EACCES', 'simulated read denial', file);
      }
      return realFs.readFileSync(...args);
    }) as typeof fs.readFileSync,
  });
  try {
    const violations: string[] = [];
    let failure: unknown;
    try {
      readDotEnvFile(file);
    } catch (error) {
      failure = error;
    }
    if (failure === undefined) {
      violations.push('readDotEnvFile 返回了空配置而没有抛错');
    } else if (errorCode(failure) !== 'EACCES') {
      violations.push(
        `readDotEnvFile 抛出的错误码是 ${errorCode(failure) ?? '<none>'}，期望 EACCES`,
      );
    }
    assertNoViolations(violations);
  } finally {
    restore();
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertDotEnvFile：非 ENOENT 读错误必须中止，目标字节/权限保持且零写入', () => {
  const dir = makeTempDir('read-fault-upsert');
  const original = [
    '# 用户注释',
    'UNRELATED_VAR=keep-read-upsert',
    'DASHSCOPE_API_KEY=old-read-upsert',
    '',
  ].join('\n');
  const file = seedEnv(dir, original);
  const writes: WriteCall[] = [];
  const renames: RenameCall[] = [];
  const restore = installFaults({
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === file) {
        throw fsFailure('EACCES', 'simulated read denial', file);
      }
      return realFs.readFileSync(...args);
    }) as typeof fs.readFileSync,
    writeFileSync: trackedWrite(writes),
    renameSync: trackedRename(renames),
  });
  try {
    const violations: string[] = [];
    let failure: unknown;
    try {
      upsertDotEnvFile(file, { DASHSCOPE_API_KEY: 'new-read-upsert' });
    } catch (error) {
      failure = error;
    }

    if (failure === undefined) {
      violations.push('upsertDotEnvFile 没有中止');
    } else if (errorCode(failure) !== 'EACCES') {
      violations.push(
        `upsertDotEnvFile 抛出的错误码是 ${errorCode(failure) ?? '<none>'}，期望 EACCES`,
      );
    }
    if (realFs.readFileSync(file, 'utf8') !== original) {
      violations.push('目标 .env 被改写');
    }
    if (canCheckPosixMode && modeOf(file) !== 0o640) {
      violations.push(`目标 .env 权限从 0640 变成 0${modeOf(file).toString(8)}`);
    }
    if (writes.length > 0) {
      violations.push(
        `读失败后仍调用 writeFileSync ${writes.length} 次：${writes.map((call) => call.path).join(', ')}`,
      );
    }
    if (renames.length > 0) {
      violations.push(`读失败后仍调用 renameSync ${renames.length} 次`);
    }
    assertNoViolations(violations);
  } finally {
    restore();
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('临时写失败：抛错，旧文件字节/权限保持，不回退写目标', () => {
  const dir = makeTempDir('tmp-write-fault');
  const original = [
    '# 保留注释',
    'UNRELATED_VAR=keep-tmp-write',
    'DASHSCOPE_API_KEY=old-tmp-write',
    '',
  ].join('\n');
  const file = seedEnv(dir, original);
  const secret = 'test-only-temp-write-canary-0001';
  const writes: WriteCall[] = [];
  const restore = installFaults({
    writeFileSync: trackedWrite(writes, (call) => {
      if (call.path !== file) {
        throw fsFailure('EACCES', 'simulated temporary write denial', call.path);
      }
      return 'write';
    }),
  });
  try {
    const violations: string[] = [];
    let failure: unknown;
    try {
      upsertDotEnvFile(file, { DASHSCOPE_API_KEY: secret });
    } catch (error) {
      failure = error;
    }

    if (failure === undefined) {
      violations.push('临时写失败没有向上抛错');
    } else if (errorCode(failure) !== 'EACCES') {
      violations.push(
        `临时写失败抛出的错误码是 ${errorCode(failure) ?? '<none>'}，期望 EACCES`,
      );
    }
    if (realFs.readFileSync(file, 'utf8') !== original) {
      violations.push('临时写失败后旧文件被直接覆盖');
    }
    if (canCheckPosixMode && modeOf(file) !== 0o640) {
      violations.push(`旧文件权限从 0640 变成 0${modeOf(file).toString(8)}`);
    }
    if (writes.some((call) => call.path === file)) {
      violations.push('失败后回退写入了目标 .env');
    }
    const leftovers = filesIn(dir).filter((name) => name !== '.env');
    if (leftovers.length > 0) {
      violations.push(`留下了临时文件：${leftovers.join(', ')}`);
    }
    if (failure !== undefined && errorLeaks(failure, secret)) {
      violations.push('错误对象泄露了密钥');
    }
    assertNoViolations(violations);
  } finally {
    restore();
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rename 失败：抛错，旧文件字节/权限保持，不回退写目标且清理临时文件', () => {
  const dir = makeTempDir('rename-fault');
  const original = [
    '# 保留注释',
    'UNRELATED_VAR=keep-rename',
    'DASHSCOPE_API_KEY=old-rename',
    '',
  ].join('\n');
  const file = seedEnv(dir, original);
  const secret = 'test-only-rename-canary-0003';
  const writes: WriteCall[] = [];
  const renames: RenameCall[] = [];
  const restore = installFaults({
    writeFileSync: trackedWrite(writes),
    renameSync: trackedRename(renames, (call) => {
      throw fsFailure('EPERM', 'simulated rename denial', call.to, 'rename');
    }),
  });
  try {
    const violations: string[] = [];
    let failure: unknown;
    try {
      upsertDotEnvFile(file, { DASHSCOPE_API_KEY: secret });
    } catch (error) {
      failure = error;
    }

    if (failure === undefined) {
      violations.push('rename 失败没有向上抛错');
    } else if (errorCode(failure) !== 'EPERM') {
      violations.push(
        `rename 失败抛出的错误码是 ${errorCode(failure) ?? '<none>'}，期望 EPERM`,
      );
    }
    if (realFs.readFileSync(file, 'utf8') !== original) {
      violations.push('rename 失败后旧文件被直接覆盖');
    }
    if (canCheckPosixMode && modeOf(file) !== 0o640) {
      violations.push(`旧文件权限从 0640 变成 0${modeOf(file).toString(8)}`);
    }
    if (writes.some((call) => call.path === file)) {
      violations.push('失败后回退写入了目标 .env');
    }
    const leftovers = filesIn(dir).filter((name) => name !== '.env');
    if (leftovers.length > 0) {
      violations.push(`留下了临时文件：${leftovers.join(', ')}`);
    }
    if (failure !== undefined && errorLeaks(failure, secret)) {
      violations.push('错误对象泄露了密钥');
    }
    assertNoViolations(violations);
  } finally {
    restore();
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('失败时保留旧文件只读位：不回退写目标', () => {
  const dir = makeTempDir('mode-preserve');
  const original = [
    '# 权限注释',
    'UNRELATED_VAR=keep-mode',
    'DASHSCOPE_API_KEY=old-mode',
    '',
  ].join('\n');
  const file = join(dir, '.env');
  realFs.writeFileSync(file, original, 'utf8');
  // 0o444 在 POSIX 是只读 mode，在 Windows 是只读属性；两者都能被 stat 读回。
  realFs.chmodSync(file, 0o444);
  const secret = 'test-only-mode-canary-0006';
  const writes: WriteCall[] = [];
  const renames: RenameCall[] = [];
  const restore = installFaults({
    writeFileSync: trackedWrite(writes),
    renameSync: trackedRename(renames, (call) => {
      throw fsFailure('EPERM', 'simulated rename denial', call.to, 'rename');
    }),
  });
  try {
    const violations: string[] = [];
    let failure: unknown;
    try {
      upsertDotEnvFile(file, { DASHSCOPE_API_KEY: secret });
    } catch (error) {
      failure = error;
    }

    if (failure === undefined) {
      violations.push('rename 失败没有向上抛错');
    } else if (errorCode(failure) !== 'EPERM') {
      // 非 root 的 POSIX 上，旧实现会在回退写只读文件时抛 EACCES；这同样是违约。
      violations.push(
        `rename 失败抛出的错误码是 ${errorCode(failure) ?? '<none>'}，期望 EPERM`,
      );
    }
    if (realFs.readFileSync(file, 'utf8') !== original) {
      violations.push('旧文件字节被改写');
    }
    const mode = realFs.statSync(file).mode & 0o777;
    if (mode !== 0o444) {
      violations.push(`旧文件只读位从 0444 变成 0${mode.toString(8)}`);
    }
    if (writes.some((call) => call.path === file)) {
      violations.push('失败后回退尝试写目标 .env');
    }
    const leftovers = filesIn(dir).filter((name) => name !== '.env');
    if (leftovers.length > 0) {
      violations.push(`留下了临时文件：${leftovers.join(', ')}`);
    }
    if (failure !== undefined && errorLeaks(failure, secret)) {
      violations.push('错误对象泄露了密钥');
    }
    assertNoViolations(violations);
  } finally {
    restore();
    try {
      realFs.chmodSync(file, 0o666);
    } catch {
      // 文件可能已被清理；恢复可写只是为了 Windows 上 rmSync 能删掉只读文件。
    }
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('失败临时文件：可清理且不在磁盘/错误中泄密', () => {
  const dir = makeTempDir('tmp-cleanup');
  const original = [
    '# 保留注释',
    'UNRELATED_VAR=keep-cleanup',
    'DASHSCOPE_API_KEY=old-cleanup',
    '',
  ].join('\n');
  const file = seedEnv(dir, original);
  const secret = 'test-only-cleanup-canary-0004';
  const writes: WriteCall[] = [];
  const restore = installFaults({
    writeFileSync: trackedWrite(writes, (call, args) => {
      if (call.path === file) return 'write';
      // 模拟“临时文件已经写入一部分（含密钥）后失败”。
      realFs.writeFileSync(...args);
      throw fsFailure('EIO', 'simulated partial temporary write failure', call.path);
    }),
  });
  try {
    const violations: string[] = [];
    let failure: unknown;
    try {
      upsertDotEnvFile(file, { DASHSCOPE_API_KEY: secret });
    } catch (error) {
      failure = error;
    }

    if (failure === undefined) {
      violations.push('部分写入失败没有向上抛错');
    } else if (errorCode(failure) !== 'EIO') {
      violations.push(
        `部分写入失败抛出的错误码是 ${errorCode(failure) ?? '<none>'}，期望 EIO`,
      );
    }
    if (realFs.readFileSync(file, 'utf8') !== original) {
      violations.push('失败后目标 .env 被直接覆盖');
    }
    if (writes.some((call) => call.path === file)) {
      violations.push('失败后回退写入了目标 .env');
    }
    const leftovers = filesIn(dir).filter((name) => name !== '.env');
    if (leftovers.length > 0) {
      violations.push(`留下了临时文件：${leftovers.join(', ')}`);
    }
    const leakedFiles = filesContaining(dir, secret);
    if (leakedFiles.length > 0) {
      violations.push(`磁盘上仍有包含密钥的文件：${leakedFiles.join(', ')}`);
    }
    if (failure !== undefined && errorLeaks(failure, secret)) {
      violations.push('错误对象泄露了密钥');
    }
    assertNoViolations(violations);
  } finally {
    restore();
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ENOENT 新建：创建 0600 文件且不残留临时文件', () => {
  const dir = makeTempDir('create');
  const file = join(dir, '.env');
  try {
    assert.deepEqual(readDotEnvFile(file), {});
    const secret = 'test-only-create-canary-0005';
    upsertDotEnvFile(file, {
      DASHSCOPE_API_KEY: secret,
      VOICE_MODE: 'default',
      LIVE_API_KEY: 'test only value with space',
    });

    const text = realFs.readFileSync(file, 'utf8');
    assert.deepEqual(parseDotEnvText(text), {
      DASHSCOPE_API_KEY: secret,
      VOICE_MODE: 'default',
      LIVE_API_KEY: 'test only value with space',
    });
    assert.match(text, /^LIVE_API_KEY="test only value with space"$/mu);
    if (canCheckPosixMode) {
      assert.equal(modeOf(file), 0o600, '新建 .env 权限应为 0600');
    }
    assert.deepEqual(filesIn(dir), ['.env']);
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('正常 upsert：保留注释与无关键，仅替换/追加目标键', () => {
  const dir = makeTempDir('normal-upsert');
  const initial = [
    '# 顶部注释',
    'UNRELATED_VAR=keep-normal',
    'DASHSCOPE_API_KEY=old-normal',
    '# 底部注释',
    '',
  ].join('\n');
  const file = seedEnv(dir, initial);
  try {
    upsertDotEnvFile(file, {
      DASHSCOPE_API_KEY: 'new-normal',
      VOICE_MODE: 'default',
    });

    const text = realFs.readFileSync(file, 'utf8');
    assert.match(text, /^# 顶部注释$/mu);
    assert.match(text, /^# 底部注释$/mu);
    assert.match(text, /^UNRELATED_VAR=keep-normal$/mu);
    assert.match(text, /^DASHSCOPE_API_KEY=new-normal$/mu);
    assert.equal(text.includes('DASHSCOPE_API_KEY=old-normal'), false);
    assert.equal(text.match(/^DASHSCOPE_API_KEY=/gmu)?.length, 1);
    assert.deepEqual(parseDotEnvText(text), {
      UNRELATED_VAR: 'keep-normal',
      DASHSCOPE_API_KEY: 'new-normal',
      VOICE_MODE: 'default',
    });
    assert.deepEqual(filesIn(dir), ['.env']);
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});