/**
 * 全量测试并行跑时的隔离契约：子进程 stdout 里的普通行，不能被 parent runner
 * 当成 v8 序列化帧。
 *
 * 现场（2026-11-28，Node 22.23.2 / 24.18.1）：`voice-mic` 与
 * `voice-session-e2e` 偶发 `Unable to deserialize cloned data due to invalid or
 * unsupported version.`。复现后确认不是端口 / 临时文件 / 产品逻辑：
 * `--test-concurrency=1` 仍复现，同一文件用
 * `--experimental-test-isolation=none` 则全绿；错栈整段在
 * `node:internal/test_runner/runner` 的 `FileTest.parseMessage` 里。
 *
 * 根因是 runner 的帧边界：一个 stdout chunk 里「完整帧 + 紧随其后的普通
 * console 行」被合并时，parent 在解析完帧后不再重新找 v8 头，直接把普通行
 * 当作下一帧读长度 / 反序列化。真实故障是否触发取决于 pipe 的分块时机，
 * 所以现场是偶发；这里把「帧后带普通行」这个 chunk 形状做成确定性注入，
 * 只验证 runner 的边界契约，不冒充产品行为。Node 24.22.3 已修复。
 *
 * 因此这里做一次运行时能力检查：Node < 24.22.3 时整条测试以明确原因 skip，
 * 因为红的是 runner 的帧边界，不是产品；Node >= 24.22.3 时原样执行下面
 * 全部对照与注入断言，不放宽任何帧断言。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const TARGET = 'Unable to deserialize cloned data due to invalid or unsupported version.';
const MARKER = '帧后的普通 stdout 行';

type Version = readonly [major: number, minor: number, patch: number];

// Node test runner 在这里修复了 stdout 帧边界；更早的版本上本契约必红。
const RUNNER_FRAME_FIXED_IN: Version = [24, 22, 3];

function atLeast(version: string, floor: Version): boolean {
  const [major = 0, minor = 0, patch = 0] = version
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  const [floorMajor, floorMinor, floorPatch] = floor;
  if (major !== floorMajor) return major > floorMajor;
  if (minor !== floorMinor) return minor > floorMinor;
  return patch >= floorPatch;
}

const RUNNER_FRAME_FIXED = atLeast(process.versions.node, RUNNER_FRAME_FIXED_IN);
const SKIP_REASON =
  `Node ${process.versions.node} < 24.22.3：已知 Node test runner stdout 帧边界缺陷`
  + '（同一 chunk 里帧后的普通行被当成 v8 序列化帧反序列化），'
  + '修复在 runner 而非本产品，不是产品跳过；'
  + '升级到 Node >= 24.22.3 后本契约会完整执行全部对照与注入断言。';

interface RunResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runFixture(fixture: string, preload: string | null): RunResult {
  const env = { ...process.env };
  // 外层测试自己就是 child-v8；不摘掉会让嵌套 runner 也走 child 的 v8 reporter。
  delete env.NODE_TEST_CONTEXT;
  // 不让宿主已有的 --require / --test 选项混进这一场最小复现。
  delete env.NODE_OPTIONS;
  const args = [
    ...(preload === null ? [] : ['--require', preload]),
    '--test',
    '--test-reporter=tap',
    fixture,
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 15_000,
    env,
  });
  assert.equal(result.error, undefined, result.error?.message);
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

test('test runner：帧后的普通 stdout 行不得被当成下一帧', {
  timeout: 20_000,
  skip: RUNNER_FRAME_FIXED ? false : SKIP_REASON,
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-runner-frame-'));
  try {
    const fixture = join(dir, 'fixture.test.mjs');
    const preload = join(dir, 'inject-after-frame.cjs');
    writeFileSync(fixture, [
      "import { test } from 'node:test';",
      "test('one', () => {});",
      "test('two', () => {});",
      '',
    ].join('\n'), 'utf8');
    writeFileSync(preload, [
      "if (process.env.NODE_TEST_CONTEXT === 'child-v8') {",
      '  const write = process.stdout.write.bind(process.stdout);',
      '  let injected = false;',
      '  process.stdout.write = function (chunk, encoding, callback) {',
      '    if (!injected && Buffer.isBuffer(chunk) && chunk.length > 8 &&',
      '        chunk[0] === 0xff && chunk[1] === 0x0f) {',
      '      injected = true;',
      '      // 真实日志就是「两个空格 + 中文」开头；bytes[2..5] 的最高位为 1。',
      '      // Node 22 的 runner 用有符号 32 位读帧长，负数会让它误以为帧已到齐，',
      '      // 于是把这一行当 v8 帧反序列化。换 ASCII 行会得到正数长度，旧 runner',
      '      // 只会继续等更多数据，测不出缺陷。',
      '      const line = Buffer.from("  开麦    ' + MARKER + '\\\\n");',
      '      return write(Buffer.concat([chunk, line]), encoding, callback);',
      '    }',
      '    return write(chunk, encoding, callback);',
      '  };',
      '}',
      '',
    ].join('\n'), 'utf8');

    // 先跑一次不注入的对照：fixture 本身必须是绿的，避免把测试脚手架坏了当成 RED。
    const control = runFixture(fixture, null);
    assert.equal(
      control.status,
      0,
      `fixture 对照失败：status=${control.status}\n${control.stdout}\n${control.stderr}`,
    );
    assert.ok(
      !control.stdout.includes(TARGET) && !control.stderr.includes(TARGET),
      `fixture 对照不该出现 runner 帧错误：\n${control.stdout}\n${control.stderr}`,
    );
    assert.ok(
      !control.stdout.includes(MARKER) && !control.stderr.includes(MARKER),
      '对照跑不该有注入行：注入脚本被错误地加载了',
    );

    // 再跑注入版：真实故障里 pipe 把「帧 + console.log」放进同一个 chunk。
    const injected = runFixture(fixture, preload);
    const output = `${injected.stdout}\n${injected.stderr}`;
    // 先确认注入真的到了子 runner 的 stdout；否则下面的绿是「没测到」，不是「没缺陷」。
    assert.ok(
      output.includes(MARKER),
      `注入行没有出现在 nested runner 的 stdout 里，契约测试没生效：\n${output}`,
    );
    assert.equal(
      injected.status,
      0,
      'Node test runner 把同一个 chunk 里帧后的普通 stdout 当成了 v8 帧；'
        + '这是 runner 的帧边界缺陷（升级 Node，或临时用 '
        + '--experimental-test-isolation=none），不是业务测试失败。\n'
        + output,
    );
    assert.ok(!output.includes(TARGET), `仍是 runner 帧错误：\n${output}`);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // 临时目录清不掉不改变结论；不让清理失败把契约测试染红。
    }
  }
});