import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { DshError, DshSession, type DshErrorKind } from '../src/session.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import type { JsonRpcNotice } from '../src/session/types.ts';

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

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  await within(
    (async () => {
      while (!predicate()) {
        await new Promise<void>((resolve) => { wallSetTimeout(resolve, 5); });
      }
    })(),
    label,
  );
}

function assertDshError(error: unknown, kind: DshErrorKind): void {
  assert.ok(error instanceof DshError, `期望 DshError，实际为 ${String(error)}`);
  assert.equal(error.kind, kind);
}

/** 相位只住在 `TurnRouter` 里，门面不公开；测试只读它来确认 prompt 回执已到。 */
function turnPhase(session: DshSession): string {
  return (session as unknown as { readonly turnPhase: string }).turnPhase;
}

interface FakeSdkOptions {
  readonly cancel: 'supported' | 'ignored' | 'unsupported';
  readonly slow?: {
    readonly text: string;
    readonly acknowledge: boolean;
  };
  readonly rejectResume?: boolean;
}

interface TraceEntry {
  readonly pid: number;
  readonly method: string;
  readonly sessionId?: string;
  readonly text?: string;
}

async function withFakeSdk(
  options: FakeSdkOptions,
  run: (
    session: DshSession,
    trace: () => TraceEntry[],
    logs: () => readonly string[],
  ) => Promise<void>,
  timeoutMs = TURN_TIMEOUT_MS,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-session-d2-'));
  const logs: string[] = [];
  let session: DshSession | undefined;
  try {
    const traceFile = join(dir, 'trace.jsonl');
    writeFileSync(traceFile, '');
    writeFileSync(join(dir, 'fake-sdk.mjs'), `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const options = ${JSON.stringify(options)};
const traceFile = ${JSON.stringify(traceFile)};
const oldSessionPrompt = ${JSON.stringify(OLD_SESSION_PROMPT)};
const lateDelayMs = ${TURN_TIMEOUT_MS + CANCEL_GRACE_MS + 40};

const trace = (entry) => appendFileSync(
  traceFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n',
);
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
const reply = (id, result = {}) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });
const event = (sessionId, type, data, seq) => {
  send({ method: 'session.event', params: { sessionId, event: { type, seq, data } } });
};
const idle = ({ sessionId, text }) => {
  trace({ method: 'idle', sessionId, text });
  send({ method: 'session.status', params: { sessionId, status: 'idle' } });
};
const assistant = (sessionId, text) => {
  event(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text }] } });
};

let stalled;
let waitingAnswer;

function answer(prompt) {
  const { sessionId, text } = prompt;
  if (text === oldSessionPrompt) {
    event(sessionId, 'agent/inbox/spliced', { inserted: [{ id: 'old-inbox' }] }, 101);
    event(sessionId, 'turn/start', { turn: 1 }, 102);
  }
  assistant(sessionId, text + '答复');
  if (text === oldSessionPrompt) {
    event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, 104);
  }
  idle(prompt);
}

function finishStalled() {
  const old = stalled;
  if (old === undefined) return;
  stalled = undefined;
  assistant(old.sessionId, '旧轮迟到答复');
  idle(old);
  const next = waitingAnswer;
  waitingAnswer = undefined;
  if (next !== undefined) setTimeout(() => answer(next), 15);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('close', () => process.exit(0));
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'shutdown') {
    process.exit(0);
  }

  const sessionId = params?.sessionId;
  const text = params?.contentBlocks?.[0]?.text;
  trace({ method, sessionId, text });

  switch (method) {
    case 'initialize':
      reply(id);
      break;
    case 'session/cancel':
      if (options.cancel === 'unsupported') {
        fail(id, -32601, 'unknown runtime method');
      } else if (sessionId === '__probe__') {
        reply(id, { accepted: false });
      } else if (options.cancel === 'supported') {
        reply(id, { accepted: true });
        setTimeout(finishStalled, 15);
      }
      break;
    case 'session/fork':
      if (sessionId === '__probe__') reply(id);
      else fail(id, -32000, 'fork rejected');
      break;
    case 'session/resume':
      if (options.rejectResume) fail(id, -32000, 'session no longer exists');
      else reply(id);
      break;
    case 'session/prompt': {
      const prompt = { sessionId, text };
      if (text === options.slow?.text) {
        stalled = prompt;
        if (options.slow.acknowledge) reply(id);
        send({ method: 'session.status', params: { sessionId, status: 'running' } });
        if (options.cancel === 'ignored') setTimeout(finishStalled, lateDelayMs);
        break;
      }
      reply(id);
      if (stalled !== undefined && options.cancel !== 'unsupported') waitingAnswer = prompt;
      else answer(prompt);
      break;
    }
    default:
      fail(id, -32601, 'unknown runtime method');
  }
});
`);

    let program: string;
    if (process.platform === 'win32') {
      const node = process.execPath.replaceAll('%', '%%');
      writeFileSync(join(dir, 'fake-sdk.cmd'), `@echo off\r\n"${node}" "%~dp0fake-sdk.mjs"\r\n`);
      program = '.\\fake-sdk.cmd';
    } else {
      const node = `'${process.execPath.replaceAll("'", "'\\''")}'`;
      program = join(dir, 'fake-sdk');
      writeFileSync(program, `#!/bin/sh\nexec ${node} ./fake-sdk.mjs\n`, { mode: 0o755 });
    }

    session = new DshSession({
      program,
      workDir: dir,
      sessionFile: join(dir, 'session.json'),
      mode: 'sdk',
      timeoutMs,
      cancelGraceMs: CANCEL_GRACE_MS,
      log: (line) => { logs.push(line); },
    });
    await run(
      session,
      () => readFileSync(traceFile, 'utf8').split('\n').slice(0, -1)
        .map((line) => JSON.parse(line) as TraceEntry),
      () => logs.slice(),
    );
  } finally {
    try {
      session?.stop();
      const relay = (session as unknown as {
        liveRelay?: { close(): void } | null;
      } | undefined)?.liveRelay;
      relay?.close();
      await nextImmediate();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 });
      } catch {
        // Windows 子进程退出瞬间 cwd 句柄可能尚未完全释放
      }
    }
  }
}

async function checkQueuedTimeout(
  t: TestContext,
  cancel: FakeSdkOptions['cancel'],
  slowText: string,
  nextText: string,
  acknowledge = true,
): Promise<void> {
  await withFakeSdk({ cancel, slow: { text: slowText, acknowledge } }, async (session, trace) => {
    assert.equal(await session.probeCancelSupport(1_250), cancel !== 'unsupported');

    let markPromptReady: (() => void) | undefined;
    const firstPromptReady = new Promise<void>((resolve) => {
      markPromptReady = () => { resolve(); };
    });

    const cancelRequests: Array<{ params: unknown; timeoutMs: number | undefined }> = [];
    const rpc = SdkProcess.prototype.rpc;
    t.mock.method(SdkProcess.prototype, 'rpc', function (
      this: SdkProcess,
      method: string,
      params: unknown,
      timeoutMs?: number,
    ): Promise<unknown> {
      const call = rpc.call(this, method, params, timeoutMs);
      if (method === 'session/cancel' && (params as { sessionId?: string }).sessionId !== '__probe__') {
        cancelRequests.push({ params, timeoutMs });
      }
      const ready = markPromptReady;
      if (method === 'session/prompt' && ready !== undefined) {
        markPromptReady = undefined;
        if (acknowledge) void call.then(ready, ready);
        else ready();
      }
      return call;
    });

    let forcedStops = 0;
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
      const first = session.ask(slowText).catch((error: unknown) => {
        stopsAtRejection = forcedStops;
        oldIdleAtRejection = trace().some((entry) => entry.method === 'idle' && entry.text === slowText);
        throw error;
      });
      const both = Promise.allSettled([first, session.ask(nextText)] as const);

      await within(firstPromptReady, '首轮 prompt');
      if (!acknowledge) {
        // 无回执分支里 ready() 在父进程写出 stdin 即触发；等假 SDK 子进程实际读入并落盘后再推进超时，
        // 避免高负载下在子进程写 trace 前就强制回收。
        await waitUntil(
          () => trace().some((entry) => entry.method === 'session/prompt' && entry.text === slowText),
          '首轮 prompt 落盘',
        );
      }
      // 让 prompt 回执的继续执行先注册等待 idle 的计时器。
      await nextImmediate();
      const sessionId = session.currentSessionId;
      assert.ok(sessionId);
      t.mock.timers.tick(TURN_TIMEOUT_MS);
      await nextImmediate();

      const graceful = acknowledge && cancel === 'supported';
      if (graceful || cancel === 'ignored') {
        assert.deepEqual(cancelRequests, [{ params: { sessionId }, timeoutMs: CANCEL_GRACE_MS }]);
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
        if (cancel === 'unsupported') assert.deepEqual(cancelRequests, []);
      }

      const [expired, next] = await within(both, '超时轮及排队轮结算');
      assert.ok(expired.status === 'rejected', '首轮应以超时失败');
      assertDshError(expired.reason, 'timeout');
      assert.equal(stopsAtRejection, graceful ? 0 : 1);
      assert.ok(next.status === 'fulfilled', next.status === 'rejected' ? String(next.reason) : undefined);
      assert.equal(next.value.text, `${nextText}答复`);
      assert.equal(next.value.sessionId, sessionId);

      const entries = trace();
      const firstPrompt = entries.find((entry) => entry.method === 'session/prompt' && entry.text === slowText);
      const nextPrompt = entries.find((entry) => entry.method === 'session/prompt' && entry.text === nextText);
      assert.ok(firstPrompt);
      assert.ok(nextPrompt);
      if (graceful) {
        const cancelIndex = entries.findIndex((entry) => entry.method === 'session/cancel'
          && entry.sessionId === sessionId && entry.pid === firstPrompt.pid);
        const idleIndex = entries.findIndex((entry) => entry.method === 'idle'
          && entry.text === slowText && entry.pid === firstPrompt.pid);
        assert.ok(cancelIndex > entries.indexOf(firstPrompt));
        assert.ok(idleIndex > cancelIndex && idleIndex < entries.indexOf(nextPrompt));
        assert.equal(oldIdleAtRejection, true);
        assert.equal(nextPrompt.pid, firstPrompt.pid);
      } else {
        assert.notEqual(nextPrompt.pid, firstPrompt.pid);
      }
    } finally {
      t.mock.timers.reset();
    }
  });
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

test('D2-S2 恢复会话失败后，旧会话的切点和撤回结果不进入新会话', { timeout: 10_000 }, async () => {
  await withFakeSdk({ cancel: 'supported', rejectResume: true }, async (session, trace) => {
    const oldTicket = { no: asTurnNo(1), gen: asTurnGen(1) };
    const old = await within(session.ask(OLD_SESSION_PROMPT, undefined, { ticket: oldTicket }), '旧会话答复');
    assert.equal(old.text, `${OLD_SESSION_PROMPT}答复`);
    assert.ok(old.sessionId);

    session.rollbackTurn(oldTicket);
    session.stop();

    const fresh = await within(session.ask('恢复后首轮'), '新会话答复');
    assert.equal(fresh.text, '恢复后首轮答复');
    assert.ok(fresh.sessionId);
    assert.notEqual(fresh.sessionId, old.sessionId);
    assert.equal(session.currentSessionId, fresh.sessionId);
    const outcome = session.takeRollbackOutcome();

    session.rollbackTurn(oldTicket);
    const followup = await within(session.ask('恢复后再问'), '新会话后续答复');
    assert.equal(followup.text, '恢复后再问答复');
    assert.equal(followup.sessionId, fresh.sessionId);

    const entries = trace();
    const resume = entries.find((entry) => entry.method === 'session/resume');
    assert.ok(resume);
    assert.equal(resume.sessionId, old.sessionId);
    assert.ok(entries.some((entry) => entry.method === 'session/prompt'
      && entry.text === '恢复后首轮' && entry.sessionId === fresh.sessionId && entry.pid === resume.pid));
    assert.deepEqual(entries.filter((entry) => entry.method === 'session/fork'
      && entry.sessionId !== '__probe__'), []);
    assert.equal(outcome, 'none');
    assert.equal(session.takeRollbackOutcome(), 'none');
  });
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

  assert.deepEqual(afterStop, []);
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
  await withFakeSdk(
    { cancel: 'unsupported', slow: { text: '慢轮', acknowledge: true } },
    async (session, trace, logs) => {
      assert.equal(await session.probeCancelSupport(1_250), false);
      const ticket = { no: asTurnNo(1), gen: asTurnGen(0) } as const;

      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
      try {
        const outcome: { settled: boolean } = { settled: false };
        const ask = session.ask('慢轮', undefined, { ticket }).then(
          (result) => { outcome.settled = true; return result; },
          () => { outcome.settled = true; return null; },
        );
        await waitUntil(() => turnPhase(session) === 'awaiting_idle', '慢轮进入 awaiting_idle');

        session.cancelTurn(ticket);
        assert.ok(
          logs().some((line) => line.includes('宿主没有 session/cancel')),
          '必须走到「宿主不支持取消」的早退分支',
        );
        assert.equal(turnPhase(session), 'awaiting_idle', '不支持取消时不得改动轮次相位');

        // 给可能发出的 session/cancel 一个落盘窗口：不支持的宿主上一条都不该出现。
        await new Promise<void>((resolve) => { wallSetTimeout(resolve, 50); });
        assert.deepEqual(
          trace().filter((entry) => entry.method === 'session/cancel'
            && entry.sessionId !== '__probe__'),
          [],
        );

        // 取消宽限是 CANCEL_GRACE_MS=2000：不支持取消时 releaseGrace 根本不该被注册。
        t.mock.timers.tick(2_500);
        await nextImmediate();
        await nextImmediate();
        assert.equal(outcome.settled, false, '不支持取消时不得用 releaseGrace 提前放行在途轮');

        session.stop();
        await within(ask, '不支持取消的在途轮收尾');
        assert.equal(outcome.settled, true, 'stop() 之后在途轮必须收尾');
      } finally {
        t.mock.timers.reset();
      }
    },
    10_000,
  );
});

test('D2-S5 session/cancel 返回 accepted:false 时记录未接受取消', { timeout: 10_000 }, async (t) => {
  await withFakeSdk(
    { cancel: 'supported', slow: { text: '待取消轮', acknowledge: true } },
    async (session, _trace, logs) => {
      assert.equal(await session.probeCancelSupport(1_250), true);
      const ticket = { no: asTurnNo(2), gen: asTurnGen(0) } as const;

      const outcome: { settled: boolean } = { settled: false };
      const ask = session.ask('待取消轮', undefined, { ticket }).then(
        (result) => { outcome.settled = true; return result; },
        () => { outcome.settled = true; return null; },
      );
      await waitUntil(() => turnPhase(session) === 'awaiting_idle', '待取消轮进入 awaiting_idle');

      let cancelCalls = 0;
      const rpc = SdkProcess.prototype.rpc;
      t.mock.method(SdkProcess.prototype, 'rpc', function (
        this: SdkProcess,
        method: string,
        params: unknown,
        timeoutMs?: number,
      ): Promise<unknown> {
        if (method === 'session/cancel' && (params as { sessionId?: string }).sessionId !== '__probe__') {
          cancelCalls += 1;
          return Promise.resolve({ accepted: false });
        }
        return rpc.call(this, method, params, timeoutMs);
      });

      session.cancelTurn(ticket);
      await nextImmediate();
      await nextImmediate();

      assert.equal(cancelCalls, 1);
      const lines = logs();
      assert.ok(
        lines.some((line) => /未接受|未取消/.test(line)),
        `accepted:false 必须说明宿主未接受取消：${lines.join('\n')}`,
      );
      assert.ok(
        !lines.some((line) => line.includes('已请求取消')),
        'accepted:false 不得误记「已请求取消」',
      );

      session.stop();
      await within(ask, '取消被拒后的在途轮收尾');
      assert.equal(outcome.settled, true, '取消被拒后 stop() 必须让在途轮收尾');
    },
    10_000,
  );
});
