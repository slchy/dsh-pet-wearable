import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextImmediate } from 'node:timers/promises';

import { DshError, DshSession } from '../src/session.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { JsonRpcNotice } from '../src/session/types.ts';

const TURN_TIMEOUT_MS = 120;
const CANCEL_GRACE_MS = 80;
const MAIN_SESSION = 'main-session';
const wallSetTimeout = globalThis.setTimeout;
const wallClearTimeout = globalThis.clearTimeout;

class FakeProc extends EventEmitter implements DshChild {
  readonly stdin = null;
  readonly stdout = new EventEmitter();
  readonly stderr = null;

  kill(): boolean {
    return true;
  }
}

function notice(text: string): JsonRpcNotice {
  return { method: 'session.event', params: { text } };
}

function ndjson(note: JsonRpcNotice): Buffer {
  return Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...note })}\n`, 'utf8');
}

test('SdkProcess 逐代解码 stdout，完整还原跨块 UTF-8 并丢弃未换行残帧', { timeout: 10_000 }, () => {
  const received: JsonRpcNotice[] = [];
  const sdk = new SdkProcess({
    program: 'dsh',
    workDir: process.cwd(),
    timeoutMs: TURN_TIMEOUT_MS,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    log: () => {},
    host: {
      requestStop: () => {},
      clearTurns: () => {},
      onGenerationClosed: () => {},
      ensureLive: () => Promise.resolve(),
      livePort: () => null,
      onForkProbed: () => {},
      collectSuperseded: () => {},
      handleLine: (note) => { received.push(note); },
    },
  });
  const old = new FakeProc();
  const neu = new FakeProc();

  sdk.arm(old);
  const oldLine = ndjson(notice('旧代残帧'));
  const oldCharacterOffset = oldLine.indexOf(Buffer.from('旧', 'utf8'));
  old.stdout.emit('data', oldLine.subarray(0, oldCharacterOffset + 2));

  sdk.arm(neu);
  const first = notice('新进程首行你好世界🎉');
  neu.stdout.emit('data', ndjson(first));
  old.emit('close', 0);
  assert.deepEqual(received.splice(0), [first]);

  const expected: JsonRpcNotice[] = [];
  for (const [character, leadingBytes] of [['你', 1], ['好', 2], ['🎉', 1], ['🎉', 2], ['🎉', 3]] as const) {
    const note = notice(`你好世界🎉 ${character} ${leadingBytes}`);
    expected.push(note);
    const line = ndjson(note);
    const boundary = line.indexOf(Buffer.from(character, 'utf8')) + leadingBytes;
    neu.stdout.emit('data', line.subarray(0, boundary));
    neu.stdout.emit('data', line.subarray(boundary));
  }

  neu.stdout.emit('data', ndjson(notice('未换行的完整 JSON')).subarray(0, -1));
  neu.emit('close', 0);
  assert.deepEqual(received, expected, '跨块文本必须逐字还原，且关闭时不得补派未换行帧');
});

function routerWithDetachedTurn(): TurnRouter {
  const router = new TurnRouter();
  void router.armForeground(null, 'A');
  router.noteTurnStart(1);
  router.detachTurn(undefined, true);
  router.finishForeground();
  router.prepareIncomingPrompt();
  return router;
}

test('TurnRouter 只吞一次旧放手轮的 idle，下一条主会话 idle 才结算', { timeout: 10_000 }, async () => {
  const router = routerWithDetachedTurn();
  let foregroundSettled = false;
  void router.armForeground(null, 'B').then(() => { foregroundSettled = true; });
  router.markAwaitingIdle();
  router.noteTurnEnd(1, undefined, false);

  const foreign = router.consumeStatusOutcome('idle', 'other-session', MAIN_SESSION);
  const old = router.consumeStatusOutcome('idle', MAIN_SESSION, MAIN_SESSION);
  const tailAfterOld = router.view().tailSwallow;
  await Promise.resolve();
  const settledAfterOld = foregroundSettled;

  const current = router.consumeStatusOutcome('idle', MAIN_SESSION, MAIN_SESSION);
  await Promise.resolve();

  assert.deepEqual(
    { foreign, old, tailAfterOld, settledAfterOld, current, foregroundSettled },
    {
      foreign: { effects: [], swallowed: false, settledIdle: false },
      old: { effects: [], swallowed: true, settledIdle: false },
      tailAfterOld: null,
      settledAfterOld: false,
      current: { effects: [], swallowed: false, settledIdle: true },
      foregroundSettled: true,
    },
  );
});

test('TurnRouter 在放手租约重叠时处理 idle，但不确认 SDK 空闲', { timeout: 10_000 }, async () => {
  const router = routerWithDetachedTurn();
  let foregroundReleased = false;
  void router.armForeground(null, 'B').then(() => { foregroundReleased = true; });
  router.markAwaitingIdle();

  const outcome = router.consumeStatusOutcome('idle', MAIN_SESSION, MAIN_SESSION);
  await Promise.resolve();

  assert.deepEqual(outcome, { effects: [], swallowed: false, settledIdle: false });
  assert.equal(foregroundReleased, true);
  assert.equal(router.view().detachedLease?.turnNo, 1);
});

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof wallSetTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = wallSetTimeout(() => reject(new Error(`测试等待超时（${label}）`)), 1_500);
      }),
    ]);
  } finally {
    wallClearTimeout(timer);
  }
}

const FAKE_SDK = String.raw`
import { createInterface } from 'node:readline';

const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const reply = (id, result = {}) => send({ id, result });
const fail = (id, message) => send({ id, error: { code: -32000, message } });
const event = (sessionId, type, data) => {
  send({ method: 'session.event', params: { sessionId, event: { type, data } } });
};
const assistant = (sessionId, turn, text) => {
  event(sessionId, 'assistant/message', { turn, message: { content: [{ type: 'text', text }] } });
};
const idle = (sessionId) => {
  send({ method: 'session.status', params: { sessionId, status: 'idle' } });
};

let aStarted = false;
let awaitingAStart;
let bSessionId;
let recoveringB = false;
let sentOldIdle = false;

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('close', () => process.exit(0));
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const sessionId = params?.sessionId;

  switch (method) {
    case 'shutdown':
      process.exit(0);
      break;
    case 'initialize':
    case 'session/fork':
    case 'session/resume':
      reply(id);
      break;
    case 'session/cancel':
      if (sessionId === '__probe__') {
        reply(id, { accepted: false });
      } else if (bSessionId !== undefined && sessionId === bSessionId) {
        recoveringB = true;
        reply(id, { accepted: true });
      } else {
        fail(id, 'unexpected cancellation');
      }
      break;
    case 'session/prompt': {
      const text = params.contentBlocks?.[0]?.text;
      if (text === 'A') {
        event(sessionId, 'turn/start', { turn: 1 });
        reply(id);
        aStarted = true;
        if (awaitingAStart !== undefined) reply(awaitingAStart);
      } else if (text === 'B') {
        bSessionId = sessionId;
        reply(id);
        assistant(sessionId, 1, 'A 答复');
        event(sessionId, 'turn/end', { turn: 1 });
      } else if (text === 'C') {
        reply(id);
        event(sessionId, 'turn/start', { turn: 3 });
        assistant(sessionId, 3, 'C 答复 ' + process.pid);
        event(sessionId, 'turn/end', { turn: 3 });
        idle(sessionId);
      } else {
        fail(id, 'unexpected prompt');
      }
      break;
    }
    case 'fixture/after-a-start':
      if (aStarted) reply(id);
      else awaitingAStart = id;
      break;
    case 'fixture/old-idle':
      if (!recoveringB || sentOldIdle) {
        fail(id, 'unexpected old idle');
        break;
      }
      sentOldIdle = true;
      idle(bSessionId);
      reply(id);
      break;
    case 'fixture/current-idle':
      if (!sentOldIdle) {
        fail(id, 'old idle must arrive first');
        break;
      }
      idle(bSessionId);
      reply(id);
      break;
    default:
      fail(id, 'unexpected method ' + method);
  }
});
`;

interface SdkRun {
  readonly sdk: SdkProcess;
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
}

async function exerciseGrace(t: TestContext, sendCurrentIdle: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sdk-idle-'));
  const script = join(dir, 'fake-sdk.mjs');
  const runs: SdkRun[] = [];
  let session: DshSession | undefined;
  let disposing = false;
  let forcedStops = 0;

  try {
    writeFileSync(script, FAKE_SDK);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(SdkProcess.prototype, 'spawnProgram', function (
      this: SdkProcess,
      args: readonly string[],
      livePort: number | null = null,
    ): DshChild {
      if (disposing) throw new Error('测试正在清理子进程');
      const child = spawn(process.execPath, [script, ...args], {
        cwd: dir,
        env: livePort === null
          ? process.env
          : { ...process.env, VOICE_LIVE_PORT: String(livePort) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()); });
      runs.push({ sdk: this, child, closed });
      return child as unknown as DshChild;
    });

    const stop = SdkProcess.prototype.stop;
    t.mock.method(SdkProcess.prototype, 'stop', function (
      this: SdkProcess,
      options?: { readonly force?: boolean },
    ): boolean {
      if (options?.force === true) forcedStops += 1;
      return stop.call(this, options);
    });

    const active = new DshSession({
      program: process.execPath,
      workDir: dir,
      sessionFile: join(dir, 'session.json'),
      mode: 'sdk',
      timeoutMs: TURN_TIMEOUT_MS,
      cancelGraceMs: CANCEL_GRACE_MS,
    });
    session = active;
    assert.equal(await within(active.probeCancelSupport(), '探测取消支持'), true);
    const first = runs[0];
    assert.ok(first);
    const oldPid = first.child.pid;
    assert.ok(oldPid !== undefined);

    const a = active.ask('A');
    void a.catch(() => {});
    await within(first.sdk.rpc('fixture/after-a-start', {}), '收到 A 的 turn/start');
    active.detachTurn();
    assert.equal((await within(a, '放手 A')).detached, true);

    const detachedAnswer = new Promise<void>((resolve) => {
      active.onDetachedAnswer = () => { resolve(); };
    });
    let bSettled = false;
    const b = active.ask('B').then(
      () => { bSettled = true; return undefined; },
      (error: unknown) => { bSettled = true; return error; },
    );
    await within(detachedAnswer, 'B 回执之后结清 A 的租约');

    const c = active.ask('C');
    void c.catch(() => {});
    t.mock.timers.tick(TURN_TIMEOUT_MS);
    await nextImmediate();

    // 子进程在同一 stdout 流写完旧 idle 后才回送这条 RPC 的应答。
    await within(first.sdk.rpc('fixture/old-idle', {}), '宽限期内收到 A 的 idle');
    t.mock.timers.tick(CANCEL_GRACE_MS - 1);
    await nextImmediate();
    const beforeDeadline = { bSettled, forcedStops };

    if (sendCurrentIdle) {
      assert.deepEqual(beforeDeadline, { bSettled: false, forcedStops: 0 });
      await within(first.sdk.rpc('fixture/current-idle', {}), '宽限期内收到 B 的 idle');
    } else {
      t.mock.timers.tick(1);
    }

    const error = await within(b, 'B 超时结算');
    assert.ok(error instanceof DshError);
    assert.equal(error.kind, 'timeout');

    const answer = await within(c, '排队的 C 获得答复');
    const last = runs[runs.length - 1];
    assert.ok(last);
    const nextPid = last.child.pid;
    assert.ok(nextPid !== undefined);
    assert.equal(answer.text, `C 答复 ${nextPid}`);
    if (!sendCurrentIdle && forcedStops > 0) {
      await within(first.closed, '旧 SDK 子进程退出');
    }
    return { beforeDeadline, forcedStops, reusedProcess: nextPid === oldPid };
  } finally {
    disposing = true;
    t.mock.timers.reset();
    try {
      session?.stop();
      const liveRelay = (session as unknown as {
        readonly liveRelay: { close(): void } | null;
      } | undefined)?.liveRelay;
      liveRelay?.close();
      for (const { child } of runs) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
      await within(Promise.all(runs.map(({ closed }) => closed)), '关闭假 SDK 子进程');
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 });
      } catch {
        // Windows 可能仍在释放子进程的工作目录句柄。
      }
    }
  }
}

test('DshSession 宽限期内只有旧轮 idle 时按代次强制停止，C 在新进程完成', { timeout: 10_000 }, async (t) => {
  assert.deepEqual(await exerciseGrace(t, false), {
    beforeDeadline: { bSettled: false, forcedStops: 0 },
    forcedStops: 1,
    reusedProcess: false,
  });
});

test('DshSession 吞掉旧轮 idle 后继续等待 B 的 idle，C 复用原进程', { timeout: 10_000 }, async (t) => {
  const { forcedStops, reusedProcess } = await exerciseGrace(t, true);
  assert.equal(forcedStops, 0);
  assert.equal(reusedProcess, true);
});
