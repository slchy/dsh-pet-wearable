import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { DshError, DshSession, type DshErrorKind } from '../src/session.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import type { JsonRpcNotice } from '../src/session/types.ts';
import {
  createFakeSdkHarness,
  type FakeSdk,
  type FakeSdkHarness,
} from './helpers/fake-sdk.ts';

const TURN_TIMEOUT_MS = 120;
const CANCEL_GRACE_MS = 80;
const OLD_SESSION_PROMPT = '旧会话轮';

const wallSetTimeout = globalThis.setTimeout;
const wallClearTimeout = globalThis.clearTimeout;

function nextImmediate(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof wallSetTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = wallSetTimeout(() => { reject(new Error(`测试等待超时：${label}`)); }, 1_500);
      }),
    ]);
  } finally {
    wallClearTimeout(timer);
  }
}

function assertDshError(error: unknown, kind: DshErrorKind): void {
  assert.ok(error instanceof DshError, `期望 DshError，实际为 ${String(error)}`);
  assert.equal(error.kind, kind);
}

/** 相位只住在 `TurnRouter` 里，门面不公开；测试只读它来确认 prompt 回执已到。 */
function turnPhase(session: DshSession): string {
  return (session as unknown as { readonly turnPhase: string }).turnPhase;
}

type CancelMode = 'supported' | 'ignored' | 'unsupported';

interface TimeoutTraceEntry {
  readonly proc: FakeSdk;
  readonly kind: 'prompt' | 'cancel' | 'idle';
  readonly text?: string;
}

/**
 * 超时/取消的共用行为：首轮超时后按宿主能力选择优雅等 idle 还是立即换代，
 * 排队轮必须在正确的进程里独立完成。
 */
async function checkQueuedTimeout(
  t: TestContext,
  cancel: CancelMode,
  slowText: string,
  nextText: string,
  acknowledge = true,
): Promise<void> {
  const trace: TimeoutTraceEntry[] = [];
  const cancelRequests: Array<{ params: unknown; timeoutMs: number | undefined }> = [];
  let forcedStops = 0;
  let oldIdleSent = false;
  let releaseOldIdle: (() => void) | null = null;
  let markFirstPromptReady: (() => void) | undefined;
  const firstPromptReady = new Promise<void>((resolve) => {
    markFirstPromptReady = () => { resolve(); };
  });

  const harness = createFakeSdkHarness(t, {
    prefix: 'dsh-session-d2-',
    sessionOptions: {
      timeoutMs: TURN_TIMEOUT_MS,
      cancelGraceMs: CANCEL_GRACE_MS,
    },
    onRpc: (sdk, rpc) => {
      const sessionId = rpc.params.sessionId;
      if (rpc.method === 'session/cancel') {
        if (sessionId === '__probe__') {
          if (cancel === 'unsupported') {
            sdk.send({ id: rpc.id, error: { code: -32601, message: 'unknown runtime method' } });
          } else {
            sdk.send({ id: rpc.id, result: { accepted: false } });
          }
          return true;
        }
        if (sessionId === undefined) return true;
        trace.push({ proc: sdk, kind: 'cancel' });
        if (cancel === 'supported') {
          sdk.send({ id: rpc.id, result: { accepted: true } });
          releaseOldIdle = () => {
            oldIdleSent = true;
            trace.push({ proc: sdk, kind: 'idle', text: slowText });
            sdk.event(sessionId, 'assistant/message', {
              message: { content: [{ type: 'text', text: '旧轮迟到答复' }] },
            });
            sdk.status(sessionId, 'idle');
          };
        }
        return true;
      }
      if (rpc.method !== 'session/prompt') return false;
      if (sessionId === undefined) return true;
      const text = rpc.params.contentBlocks?.[0]?.text;
      if (text === slowText) {
        trace.push({ proc: sdk, kind: 'prompt', text });
        sdk.status(sessionId, 'running');
        if (acknowledge) sdk.send({ id: rpc.id, result: {} });
        const ready = markFirstPromptReady;
        markFirstPromptReady = undefined;
        ready?.();
        return true;
      }
      if (text === nextText) {
        trace.push({ proc: sdk, kind: 'prompt', text });
        sdk.send({ id: rpc.id, result: {} });
        sdk.start(sessionId, 1);
        sdk.finish(sessionId, { turn: 1, text: `${nextText}答复` });
        return true;
      }
      return false;
    },
  });

  assert.equal(
    await harness.session.probeCancelSupport(1_250),
    cancel !== 'unsupported',
  );

  const rpc = SdkProcess.prototype.rpc;
  t.mock.method(SdkProcess.prototype, 'rpc', function (
    this: SdkProcess,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (method === 'session/cancel' && (params as { sessionId?: string }).sessionId !== '__probe__') {
      cancelRequests.push({ params, timeoutMs });
    }
    return rpc.call(this, method, params, timeoutMs);
  });

  const stop = SdkProcess.prototype.stop;
  t.mock.method(SdkProcess.prototype, 'stop', function (
    this: SdkProcess,
    options?: { readonly force?: boolean },
  ): boolean {
    const stopped = stop.call(this, options);
    if (stopped && options?.force === true) forcedStops += 1;
    return stopped;
  });

  let stopsAtRejection: number | undefined;
  let oldIdleAtRejection = false;

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    const first = harness.session.ask(slowText).catch((error: unknown) => {
      stopsAtRejection = forcedStops;
      oldIdleAtRejection = oldIdleSent;
      throw error;
    });
    const both = Promise.allSettled([first, harness.session.ask(nextText)] as const);

    await within(firstPromptReady, '首轮 prompt');
    await nextImmediate();
    const sessionId = harness.session.currentSessionId;
    assert.ok(sessionId);
    t.mock.timers.tick(TURN_TIMEOUT_MS);
    await nextImmediate();

    const graceful = acknowledge && cancel === 'supported';
    if (graceful || cancel === 'ignored') {
      assert.deepEqual(cancelRequests, [{ params: { sessionId }, timeoutMs: CANCEL_GRACE_MS }]);
    }
    if (graceful) {
      const release = releaseOldIdle as (() => void) | null;
      if (release === null) throw new Error('取消后应能收到旧轮 idle');
      release();
      await nextImmediate();
    }
    if (cancel === 'ignored') {
      t.mock.timers.tick(CANCEL_GRACE_MS - 1);
      await nextImmediate();
      assert.equal(forcedStops, 0, '取消宽限期内仍应等旧轮的 idle');
      assert.equal(stopsAtRejection, undefined, '取消宽限期内首轮仍占用队列');
      t.mock.timers.tick(1);
      await nextImmediate();
      assert.equal(forcedStops, 1, '宽限期用尽后立即回收旧子进程');
    } else if (!graceful) {
      assert.equal(forcedStops, 1, '单轮超时后立即回收旧子进程');
      if (cancel === 'unsupported') assert.equal(cancelRequests.length, 0);
    }

    const [expired, next] = await within(both, '超时轮及排队轮结算');
    assert.ok(expired.status === 'rejected', '首轮应以超时失败');
    assertDshError(expired.reason, 'timeout');
    assert.equal(stopsAtRejection, graceful ? 0 : 1);
    assert.ok(next.status === 'fulfilled', next.status === 'rejected' ? String(next.reason) : undefined);
    assert.equal(next.value.text, `${nextText}答复`);
    assert.equal(next.value.sessionId, sessionId);

    const entries = trace;
    const firstPrompt = entries.find((entry) => entry.kind === 'prompt' && entry.text === slowText);
    const nextPrompt = entries.find((entry) => entry.kind === 'prompt' && entry.text === nextText);
    assert.ok(firstPrompt);
    assert.ok(nextPrompt);
    if (graceful) {
      const cancelIndex = entries.findIndex((entry) => entry.kind === 'cancel');
      const idleIndex = entries.findIndex((entry) => entry.kind === 'idle' && entry.text === slowText);
      assert.ok(cancelIndex > entries.indexOf(firstPrompt));
      assert.ok(idleIndex > cancelIndex && idleIndex < entries.indexOf(nextPrompt));
      assert.equal(oldIdleAtRejection, true);
      assert.equal(nextPrompt.proc, firstPrompt.proc);
    } else {
      assert.notEqual(nextPrompt.proc, firstPrompt.proc);
    }
  } finally {
    t.mock.timers.reset();
  }
}

test('D2-S1 取消后收到旧轮 idle，排队轮在同一子进程独立完成', { timeout: 10_000 }, async (t) => {
  await checkQueuedTimeout(t, 'supported', '慢轮', '新轮');
});

test('D2-S1 取消后没有及时收到 idle，宽限到期后换代再放行排队轮', { timeout: 10_000 }, async (t) => {
  await checkQueuedTimeout(t, 'ignored', '卡死轮', '干净新轮');
});

test('D2-S1 SDK 不支持取消时，单轮超时直接换代', { timeout: 10_000 }, async (t) => {
  await checkQueuedTimeout(t, 'unsupported', '无法取消轮', '换代新轮');
});

test('D2-S1 prompt RPC 超时直接回收子进程，随后放行排队轮', { timeout: 10_000 }, async (t) => {
  await checkQueuedTimeout(t, 'supported', '无回执轮', '回执新轮', false);
});

test('D2-S2 恢复会话失败后，旧会话的切点和撤回结果不进入新会话', { timeout: 10_000 }, async (t) => {
  const oldTicket = { no: asTurnNo(1), gen: asTurnGen(1) };
  const logs: string[] = [];
  const trace: Array<{
    readonly method: string;
    readonly sessionId?: string;
    readonly text?: string;
    readonly proc: FakeSdk;
  }> = [];

  const harness: FakeSdkHarness = createFakeSdkHarness(t, {
    prefix: 'dsh-session-d2-',
    sessionOptions: {
      timeoutMs: TURN_TIMEOUT_MS,
      cancelGraceMs: CANCEL_GRACE_MS,
      log: (line) => { logs.push(line); },
    },
    onRpc: (sdk, rpc) => {
      const sessionId = rpc.params.sessionId;
      if (rpc.method === 'session/resume') {
        trace.push({
          method: 'session/resume',
          ...(sessionId === undefined ? {} : { sessionId }),
          proc: sdk,
        });
        return false;
      }
      if (rpc.method === 'session/fork') {
        trace.push({
          method: 'session/fork',
          ...(sessionId === undefined ? {} : { sessionId }),
          proc: sdk,
        });
        return false;
      }
      if (rpc.method !== 'session/prompt') return false;
      const text = rpc.params.contentBlocks?.[0]?.text;
      trace.push({
        method: 'session/prompt',
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(text === undefined ? {} : { text }),
        proc: sdk,
      });
      if (text !== OLD_SESSION_PROMPT || sessionId === undefined) return false;
      sdk.send({ id: rpc.id, result: {} });
      sdk.event(sessionId, 'agent/inbox/spliced', { inserted: [{ id: 'old-inbox' }] });
      sdk.start(sessionId, 1);
      sdk.finish(sessionId, { turn: 1, text: `${OLD_SESSION_PROMPT}答复` });
      return true;
    },
  });
  harness.plans.set('恢复后首轮', { turn: 1, text: '恢复后首轮答复' });
  harness.plans.set('恢复后再问', { turn: 1, text: '恢复后再问答复' });

  const old = await within(harness.session.ask(OLD_SESSION_PROMPT, undefined, { ticket: oldTicket }), '旧会话答复');
  assert.equal(old.text, `${OLD_SESSION_PROMPT}答复`);
  const oldSessionId = old.sessionId;
  assert.ok(oldSessionId);
  harness.resumeFailures.add(oldSessionId);

  harness.session.rollbackTurn(oldTicket);
  assert.ok(
    logs.some((line) => line.includes('记下切点')),
    `旧会话的撤回切点必须真的记下：${logs.join('\n')}`,
  );
  harness.session.stop();

  const fresh = await within(harness.session.ask('恢复后首轮'), '新会话答复');
  assert.equal(fresh.text, '恢复后首轮答复');
  const freshSessionId = fresh.sessionId;
  assert.ok(freshSessionId);
  assert.notEqual(freshSessionId, oldSessionId);
  assert.equal(harness.session.currentSessionId, freshSessionId);
  const outcome = harness.session.takeRollbackOutcome();

  harness.session.rollbackTurn(oldTicket);
  const followup = await within(harness.session.ask('恢复后再问'), '新会话后续答复');
  assert.equal(followup.text, '恢复后再问答复');
  assert.equal(followup.sessionId, freshSessionId);

  const entries = trace;
  const resume = entries.find((entry) => entry.method === 'session/resume');
  assert.ok(resume);
  assert.equal(resume.sessionId, oldSessionId);
  assert.ok(entries.some((entry) => entry.method === 'session/prompt'
    && entry.text === '恢复后首轮'
    && entry.sessionId === freshSessionId
    && entry.proc === resume.proc));
  assert.equal(entries.filter((entry) => entry.method === 'session/fork'
    && entry.sessionId !== '__probe__').length, 0);
  assert.equal(outcome, 'none');
  assert.equal(harness.session.takeRollbackOutcome(), 'none');
});

class FakeProc extends EventEmitter {
  readonly writesAndKills: string[] = [];
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = {
    writable: true,
    write: (chunk: string): void => {
      const request = JSON.parse(chunk) as { method: string };
      this.writesAndKills.push(request.method);
    },
    end: (_data: string, _encoding: 'utf8'): void => {},
    on: (_event: 'error', _listener: () => void): void => {},
  };

  kill(): boolean {
    this.writesAndKills.push('kill');
    return true;
  }

  emitStdout(chunk: string): void {
    this.stdout.emit('data', Buffer.from(chunk, 'utf8'));
  }
}

function arm(sdk: SdkProcess, proc: FakeProc): void {
  sdk.arm(proc as unknown as DshChild);
}

function fakeTransport(notices: JsonRpcNotice[] = []): SdkProcess {
  return new SdkProcess({
    program: 'dsh',
    workDir: tmpdir(),
    timeoutMs: TURN_TIMEOUT_MS,
    killAfter: 80,
    provider: 'p',
    model: 'm',
    log: () => {},
    host: {
      requestStop: () => {},
      clearTurns: () => {},
      onGenerationClosed: () => {},
      ensureLive: () => Promise.resolve(),
      livePort: () => null,
      onForkProbed: () => {},
      collectSuperseded: () => {},
      handleLine: (note) => { notices.push(note); },
    },
  });
}

function eventNotice(sessionId: string): JsonRpcNotice {
  return { method: 'session.event', params: { sessionId, event: { type: 'turn/start' } } };
}

function lineFor(notice: JsonRpcNotice): string {
  return `${JSON.stringify({ jsonrpc: '2.0', ...notice })}\n`;
}

test('D2-S3 stop 后及新代启动后，旧进程迟到 stdout 不交给 host', { timeout: 10_000 }, () => {
  const notices: JsonRpcNotice[] = [];
  const sdk = fakeTransport(notices);
  const old = new FakeProc();
  const neu = new FakeProc();
  const fresh = eventNotice('session-fresh');

  arm(sdk, old);
  assert.equal(sdk.stop(), true);
  old.emitStdout(lineFor(eventNotice('session-stopped')));
  const afterStop = notices.slice();

  arm(sdk, neu);
  old.emitStdout(lineFor(eventNotice('session-retired')));
  neu.emitStdout(lineFor(fresh));

  assert.equal(afterStop.length, 0);
  assert.deepEqual(notices, [fresh]);
});

test('D2-S3 新代首行可以解析，旧代未完成的 JSON 行不跨代', { timeout: 10_000 }, () => {
  const notices: JsonRpcNotice[] = [];
  const sdk = fakeTransport(notices);
  const old = new FakeProc();
  const neu = new FakeProc();
  const replacement = new FakeProc();
  const first = eventNotice('session-after-stop');
  const second = eventNotice('session-after-arm');
  const partial = lineFor(eventNotice('session-partial')).slice(0, -10);

  arm(sdk, old);
  old.emitStdout(partial);
  assert.equal(sdk.stop(), true);

  arm(sdk, neu);
  neu.emitStdout(lineFor(first));
  neu.emitStdout(partial);

  arm(sdk, replacement);
  replacement.emitStdout(lineFor(second));

  assert.deepEqual(notices, [first, second]);
});

test('D2-S3 force stop 同步写入 shutdown 并调用 kill，立即拒绝全部在途 RPC', { timeout: 10_000 }, async () => {
  const sdk = fakeTransport();
  const proc = new FakeProc();
  arm(sdk, proc);

  const errors: unknown[] = [];
  for (const method of ['session/prompt', 'session/cancel']) {
    void sdk.rpc(method, {}).catch((error: unknown) => { errors.push(error); });
  }

  try {
    assert.equal(sdk.stop({ force: true }), true);
    assert.deepEqual(proc.writesAndKills, ['session/prompt', 'session/cancel', 'shutdown', 'kill']);
    await Promise.resolve();
    assert.equal(errors.length, 2);
    for (const error of errors) assertDshError(error, 'disconnected');
  } finally {
    proc.emit('close', null);
  }
});

test('D2-S4 宿主不支持 session/cancel 时 cancelTurn 早退，不提前释放在途轮', { timeout: 10_000 }, async (t) => {
  const logs: string[] = [];
  let markPromptStarted: (() => void) | undefined;
  const promptStarted = new Promise<void>((resolve) => {
    markPromptStarted = () => { resolve(); };
  });
  const harness = createFakeSdkHarness(t, {
    prefix: 'dsh-session-d2-',
    sessionOptions: {
      timeoutMs: 10_000,
      log: (line) => { logs.push(line); },
    },
    onRpc: (sdk, rpc) => {
      const sessionId = rpc.params.sessionId;
      if (rpc.method === 'session/cancel' && sessionId === '__probe__') {
        sdk.send({ id: rpc.id, error: { code: -32601, message: 'unknown runtime method' } });
        return true;
      }
      if (rpc.method !== 'session/prompt') return false;
      if (sessionId === undefined) return true;
      if (rpc.params.contentBlocks?.[0]?.text !== '慢轮') return false;
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      const ready = markPromptStarted;
      markPromptStarted = undefined;
      ready?.();
      return true;
    },
  });

  assert.equal(await harness.session.probeCancelSupport(1_250), false);
  const ticket = { no: asTurnNo(1), gen: asTurnGen(0) } as const;

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    const outcome: { settled: boolean } = { settled: false };
    const ask = harness.session.ask('慢轮', undefined, { ticket }).then(
      (result) => { outcome.settled = true; return result; },
      () => { outcome.settled = true; return null; },
    );

    await promptStarted;
    await nextImmediate();
    assert.equal(turnPhase(harness.session), 'awaiting_idle');

    harness.session.cancelTurn(ticket);
    assert.ok(
      logs.some((line) => line.includes('宿主没有 session/cancel')),
      '必须走到「宿主不支持取消」的早退分支',
    );
    assert.equal(turnPhase(harness.session), 'awaiting_idle', '不支持取消时不得改动轮次相位');

    await nextImmediate();
    await nextImmediate();
    assert.equal(
      harness.records.filter((entry) => entry.method === 'session/cancel'
        && entry.params.sessionId !== '__probe__').length,
      0,
    );

    // 取消宽限是 CANCEL_GRACE_MS=2000：不支持取消时 releaseGrace 根本不该被注册。
    t.mock.timers.tick(2_500);
    await nextImmediate();
    await nextImmediate();
    assert.equal(outcome.settled, false, '不支持取消时不得用 releaseGrace 提前放行在途轮');

    harness.session.stop();
    await within(ask, '不支持取消的在途轮收尾');
    assert.equal(outcome.settled, true, 'stop() 之后在途轮必须收尾');
  } finally {
    t.mock.timers.reset();
  }
});

test('D2-S5 session/cancel 返回 accepted:false 时记录未接受取消', { timeout: 10_000 }, async (t) => {
  const logs: string[] = [];
  let cancelCalls = 0;
  let markPromptStarted: (() => void) | undefined;
  const promptStarted = new Promise<void>((resolve) => {
    markPromptStarted = () => { resolve(); };
  });
  const harness = createFakeSdkHarness(t, {
    prefix: 'dsh-session-d2-',
    sessionOptions: {
      timeoutMs: 10_000,
      log: (line) => { logs.push(line); },
    },
    onRpc: (sdk, rpc) => {
      const sessionId = rpc.params.sessionId;
      if (rpc.method === 'session/cancel' && sessionId !== '__probe__') {
        cancelCalls += 1;
        sdk.send({ id: rpc.id, result: { accepted: false } });
        return true;
      }
      if (rpc.method !== 'session/prompt') return false;
      if (sessionId === undefined) return true;
      if (rpc.params.contentBlocks?.[0]?.text !== '待取消轮') return false;
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      const ready = markPromptStarted;
      markPromptStarted = undefined;
      ready?.();
      return true;
    },
  });

  assert.equal(await harness.session.probeCancelSupport(1_250), true);
  const ticket = { no: asTurnNo(2), gen: asTurnGen(0) } as const;

  const outcome: { settled: boolean } = { settled: false };
  const ask = harness.session.ask('待取消轮', undefined, { ticket }).then(
    (result) => { outcome.settled = true; return result; },
    () => { outcome.settled = true; return null; },
  );
  await promptStarted;
  await nextImmediate();
  assert.equal(turnPhase(harness.session), 'awaiting_idle');

  harness.session.cancelTurn(ticket);
  await nextImmediate();
  await nextImmediate();

  assert.equal(cancelCalls, 1);
  assert.ok(
    logs.some((line) => /未接受|未取消/.test(line)),
    `accepted:false 必须说明宿主未接受取消：${logs.join('\n')}`,
  );
  assert.ok(
    !logs.some((line) => line.includes('已请求取消')),
    'accepted:false 不得误记「已请求取消」',
  );

  harness.session.stop();
  await within(ask, '取消被拒后的在途轮收尾');
  assert.equal(outcome.settled, true, '取消被拒后 stop() 必须让在途轮收尾');
});
