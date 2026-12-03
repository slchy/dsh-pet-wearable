/**
 * 后台总线相位状态机与取消/拒绝结算（Slice 2 永久回归）。
 *
 * v2 契约（禁止回退）：
 * - 总线只通过 `transitionBusTask` 迁移相位；非法事件必须保留原 phase 引用；
 * - 账本端口是 `BackgroundTaskLedgerV2`：create/start/bindHandoff/recordResult/
 *   rejectCancel 都返回 v2 形状，handoff 在 `attempt.binding` 下；
 * - 播报不再写 `deliveryId` / `AnnounceStore`：`recordResult` 原子返回
 *   `announcement`（独立 `announceId` + `sourceRefs`），总线只把它透传进
 *   `BackgroundTaskReport` 与 lifecycle。
 *
 * 这里用内存 fake 保留原来的精确调用顺序断言（先账本、后投影、再确认），
 * 它模拟的正是 v2 的真实语义，而不是旧 v1 账本。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import { InMemoryAnnouncementOutbox, type PersistedAnnouncement } from '../src/announcement-outbox.ts';
import {
  BackgroundTaskBus,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
  type BackgroundTaskState,
} from '../src/background-task-bus.ts';
import type {
  BackgroundTaskLedgerV2,
  CreateTaskV2Input,
  LedgerV2CommittedListener,
  LedgerV2Event,
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
  PersistedExecutionResult,
  PersistedHandoffBinding,
  RejectCancelV2Outcome,
  RecordResultV2Options,
  RecordResultV2Outcome,
} from '../src/background-task-ledger-v2.ts';
import type { BackgroundTaskReport } from '../src/providers.ts';

// S23 冻结签名。新模块尚未实现时，这些测试也能做类型检查。
type BusActivePhase =
  | { readonly kind: 'running_local' }
  | { readonly kind: 'handed_off'; readonly asyncTargetId: string | null }
  | { readonly kind: 'unknown' };
type BusTaskPhase =
  | { readonly kind: 'queued' }
  | BusActivePhase
  | { readonly kind: 'cancelling'; readonly prior: BusActivePhase }
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'cancelled' };
type BusTaskEvent =
  | { readonly type: 'start' }
  | { readonly type: 'handoff'; readonly asyncTargetId: string | null }
  | { readonly type: 'complete' }
  | { readonly type: 'fail' }
  | { readonly type: 'mark_unknown' }
  | { readonly type: 'cancel_queued' }
  | { readonly type: 'cancel_requested' }
  | { readonly type: 'cancel_confirmed' }
  | { readonly type: 'cancel_rejected' };
interface BusTaskTransition {
  readonly phase: BusTaskPhase;
  readonly accepted: boolean;
}
interface BusStateModule {
  transitionBusTask(phase: BusTaskPhase, event: BusTaskEvent): BusTaskTransition;
  lifecycleStateOf(phase: BusTaskPhase): BackgroundTaskState;
  isTerminalBusPhase(phase: BusTaskPhase): boolean;
}

async function stateExport<K extends keyof BusStateModule>(name: K): Promise<BusStateModule[K]> {
  const url = new URL('../src/background-task-state.ts', import.meta.url);
  let mod: BusStateModule | undefined;
  let importError: unknown;
  try {
    mod = await import(url.href);
  } catch (error) {
    importError = error;
  }
  const exported = mod?.[name];
  const detail = importError instanceof Error ? `（${importError.message}）` : '';
  assert.equal(typeof exported, 'function', `S23 需要 background-task-state.ts 导出 ${name}${detail}`);
  assert.ok(exported);
  return exported;
}

const CHILD = 'fixture-child';
const QUERY = '帮我核对任务进度';
const SUMMARY = '任务进度已经核对';
const REASON = 'user_cancel';

const queued = { kind: 'queued' } as const;
const runningLocal = { kind: 'running_local' } as const;
const handedOff = { kind: 'handed_off', asyncTargetId: CHILD } as const;
const handedOffWithoutTarget = { kind: 'handed_off', asyncTargetId: null } as const;
const unknown = { kind: 'unknown' } as const;
const completed = { kind: 'completed' } as const;
const failed = { kind: 'failed' } as const;
const cancelled = { kind: 'cancelled' } as const;
const activePhases = [runningLocal, handedOff, handedOffWithoutTarget, unknown];

function cancelling(prior: BusActivePhase) {
  return { kind: 'cancelling', prior } as const;
}

test('S23.1 / S23.2 纯迁移遵循冻结表，非法事件保留原 phase 引用', async () => {
  const transition = await stateExport('transitionBusTask');
  const start = { type: 'start' } as const;
  const handoff = { type: 'handoff', asyncTargetId: CHILD } as const;
  const handoffWithoutTarget = { type: 'handoff', asyncTargetId: null } as const;
  const complete = { type: 'complete' } as const;
  const fail = { type: 'fail' } as const;
  const markUnknown = { type: 'mark_unknown' } as const;
  const cancelQueued = { type: 'cancel_queued' } as const;
  const request = { type: 'cancel_requested' } as const;
  const confirm = { type: 'cancel_confirmed' } as const;
  const reject = { type: 'cancel_rejected' } as const;
  const events = [
    start, handoff, handoffWithoutTarget, complete, fail, markUnknown, cancelQueued, request, confirm, reject,
  ];
  type Row = readonly [BusTaskPhase, ReadonlyArray<readonly [BusTaskEvent, BusTaskPhase]>];
  const rows: readonly Row[] = [
    [queued, [[start, runningLocal], [cancelQueued, cancelled]]],
    [runningLocal, [[handoff, handedOff], [handoffWithoutTarget, handedOffWithoutTarget],
      [complete, completed], [fail, failed], [markUnknown, unknown], [request, cancelling(runningLocal)]]],
    [handedOff, [[complete, completed], [fail, failed], [markUnknown, unknown], [request, cancelling(handedOff)]]],
    [handedOffWithoutTarget, [[complete, completed], [fail, failed], [markUnknown, unknown],
      [request, cancelling(handedOffWithoutTarget)]]],
    [unknown, [[complete, completed], [fail, failed], [request, cancelling(unknown)]]],
    ...activePhases.map((prior): Row => [cancelling(prior), [[confirm, cancelled], [reject, prior], [markUnknown, unknown]]]),
    [completed, []],
    [failed, []],
    [cancelled, []],
  ];
  for (const [phase, allowed] of rows) {
    for (const event of events) {
      const next = allowed.find(([allowedEvent]) => allowedEvent === event)?.[1];
      const label = `${JSON.stringify(phase)} + ${JSON.stringify(event)}`;
      const before = structuredClone({ phase, event });
      const result = transition(phase, event);
      assert.deepEqual(result, { phase: next ?? phase, accepted: next !== undefined }, label);
      assert.deepEqual({ phase, event }, before, `${label} 不应修改输入`);
      if (next === undefined) assert.strictEqual(result.phase, phase, label);
    }
  }
});

const lifecycleCases: ReadonlyArray<readonly [BusTaskPhase, BackgroundTaskState, boolean]> = [
  [queued, 'queued', false],
  [runningLocal, 'running', false],
  [handedOff, 'running', false],
  [handedOffWithoutTarget, 'running', false],
  [unknown, 'unknown', false],
  ...activePhases.map((prior) => [cancelling(prior), 'running', false] as const),
  [completed, 'completed', true],
  [failed, 'failed', true],
  [cancelled, 'cancelled', true],
];

test('S23.3 lifecycleStateOf 映射每个 phase，cancelling 对外为 running', async () => {
  const lifecycleStateOf = await stateExport('lifecycleStateOf');
  for (const [phase, state] of lifecycleCases) assert.equal(lifecycleStateOf(phase), state, JSON.stringify(phase));
});

test('S23.3 isTerminalBusPhase 只认 completed、failed、cancelled', async () => {
  const isTerminalBusPhase = await stateExport('isTerminalBusPhase');
  for (const [phase, , terminal] of lifecycleCases) assert.equal(isTerminalBusPhase(phase), terminal, JSON.stringify(phase));
});

test('S23.4 / S26.3 总线通过 transitionBusTask 迁移且移除旧调度标识', () => {
  const source = readFileSync(new URL('../src/background-task-bus.ts', import.meta.url), 'utf8');
  const forbidden = [
    /\basyncPending\b/u, /\bunknownPending\b/u, /\bsilentQueue\b/u, /\bbyTurn\b/u,
    /\bthis\s*\.\s*reportable\b/u, /\bcanMove\b/u, /\bprivate\s+running\b/u,
  ];
  assert.deepEqual({
    forbidden: forbidden.filter((pattern) => pattern.test(source)).map((pattern) => pattern.source),
    callsTransition: /\btransitionBusTask\s*\(/u.test(source),
  }, { forbidden: [], callsTransition: true });
});

type TaskKey = readonly [taskId: string, attemptId: string];

/** 只实现本文件用到的 v2 账本语义；真正的持久化/追加由 ledger-v2 测试覆盖。 */
function fakeLedger(): BackgroundTaskLedgerV2 {
  const tasks = new Map<string, PersistedBackgroundTaskV2>();
  const outbox = new InMemoryAnnouncementOutbox();
  function find(taskId: string, attemptId: string) {
    const task = tasks.get(taskId);
    const attempt = task?.attempts.find((entry) => entry.attemptId === attemptId);
    if (task === undefined || attempt === undefined) throw new Error('fixture attempt missing');
    return { task, attempt };
  }
  function patch(taskId: string, attemptId: string, fields: Partial<PersistedAttemptV2>): void {
    const task = tasks.get(taskId);
    if (task === undefined) return;
    tasks.set(taskId, {
      ...task,
      updatedAtMs: task.updatedAtMs + 1,
      attempts: task.attempts.map((attempt) =>
        attempt.attemptId === attemptId ? { ...attempt, ...fields } : attempt),
    });
  }
  function announcementFor(
    taskId: string,
    attemptId: string,
    result: PersistedExecutionResult,
  ): PersistedAnnouncement | undefined {
    const { task } = find(taskId, attemptId);
    if (task.silent) return undefined;
    // v2：speech 固定来自 result.speech ?? result.summary，独立 announceId 由 Outbox 生成。
    return outbox.enqueue({
      sourceRefs: [{ taskId, attemptId }],
      payload: {
        speech: result.speech ?? result.summary,
        summary: result.summary,
        ...(result.verbatim === undefined ? {} : { verbatim: result.verbatim }),
        ...(result.emotion === undefined ? {} : { emotion: result.emotion }),
        ...(result.query === undefined ? {} : { query: result.query }),
        ...(result.needsConfirm === undefined ? {} : { needsConfirm: result.needsConfirm }),
      },
    });
  }
  function settle(
    taskId: string,
    attemptId: string,
    result: PersistedExecutionResult,
  ): PersistedAnnouncement | undefined {
    const announcement = announcementFor(taskId, attemptId, result);
    patch(taskId, attemptId, {
      state: result.status, cancelRequested: false, deferredResult: undefined, result,
    });
    return announcement;
  }
  function unused(): never { throw new Error('unexpected ledger operation'); }
  const listeners = new Set<LedgerV2CommittedListener>();
  let seq = 1;
  function emitCommitted(event: LedgerV2Event): void {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try { listener([event]); } catch { /* isolate */ }
    }
  }

  return {
    file: 'fixture-ledger.jsonl',
    processEpoch: 'fixture-process',
    get ledgerSeq() { return seq; },
    outbox,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    create(input: CreateTaskV2Input) {
      const index = tasks.size + 1;
      const taskId = `fixture-task-${index}`;
      const attemptId = `fixture-attempt-${index}`;
      tasks.set(taskId, {
        taskId,
        activeAttemptId: attemptId,
        query: input.query,
        source: input.source,
        silent: input.silent,
        createdAtMs: 0,
        updatedAtMs: 0,
        attempts: [{ attemptId, state: 'queued', processEpoch: 'fixture-process' }],
      });
      return { taskId, attemptId };
    },
    start(taskId, attemptId) { patch(taskId, attemptId, { state: 'running' }); },
    bindHandoff(taskId, attemptId, handoff: PersistedHandoffBinding) {
      patch(taskId, attemptId, { binding: handoff });
    },
    requestCancel(taskId, attemptId) {
      const { attempt } = find(taskId, attemptId);
      if (attempt.state !== 'queued' && attempt.state !== 'running' && attempt.state !== 'unknown') return false;
      patch(taskId, attemptId, { cancelRequested: true });
      return true;
    },
    confirmCancelled(taskId, attemptId, reason) {
      patch(taskId, attemptId, { state: 'cancelled', cancelRequested: false });
      const eventSeq = seq;
      seq += 1;
      emitCommitted({
        schema: 2,
        ledgerSeq: eventSeq,
        type: 'attempt.cancelled',
        taskId,
        attemptId,
        processEpoch: 'fixture-process',
        payload: { atMs: 0, ...(reason === undefined ? {} : { reason }) },
      });
    },
    rejectCancel(taskId, attemptId): RejectCancelV2Outcome {
      const { attempt } = find(taskId, attemptId);
      if (attempt.cancelRequested !== true) throw new Error('fixture cancel was not requested');
      const result = attempt.deferredResult;
      if (result === undefined) {
        patch(taskId, attemptId, { cancelRequested: false });
        return { outcome: 'rejected' };
      }
      const announcement = settle(taskId, attemptId, result);
      return {
        outcome: 'rejected',
        result,
        ...(announcement === undefined ? {} : { announcement }),
      };
    },
    markUnknown(taskId, attemptId, reason) {
      patch(taskId, attemptId, { state: 'unknown' });
      const eventSeq = seq;
      seq += 1;
      emitCommitted({
        schema: 2,
        ledgerSeq: eventSeq,
        type: 'attempt.unknown',
        taskId,
        attemptId,
        processEpoch: 'fixture-process',
        payload: { reason, atMs: 0 },
      });
    },
    recordResult(
      taskId: string,
      attemptId: string,
      result: PersistedExecutionResult,
      options?: RecordResultV2Options,
    ): RecordResultV2Outcome {
      const { attempt } = find(taskId, attemptId);
      if (attempt.cancelRequested === true) {
        patch(taskId, attemptId, { deferredResult: result });
        return { outcome: 'deferred' };
      }
      if (options?.enqueue === false) {
        patch(taskId, attemptId, {
          state: result.status, cancelRequested: false, deferredResult: undefined, result,
        });
        return { outcome: 'recorded' };
      }
      const announcement = settle(taskId, attemptId, result);
      return announcement === undefined
        ? { outcome: 'recorded' }
        : { outcome: 'recorded', announcement };
    },
    get: (taskId) => tasks.get(taskId),
    list: () => [...tasks.values()],
    canContinue: () => false,
    markRecoveredUnknown: unused,
    retry: unused,
    prune: unused,
    close() {},
  };
}

function makeBus(t: TestContext, runner: BackgroundTaskRunner, releaseRunner?: () => void) {
  const ledger = fakeLedger();
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: BackgroundTaskReport[] = [];
  const logs: string[] = [];
  const bus = new BackgroundTaskBus({
    ledger, runner,
    onLifecycle: (event) => { lifecycle.push(event); },
    onReport: (report) => { reports.push(report); },
    log: (line) => { logs.push(line); },
  });
  t.after(async () => {
    bus.dispose();
    releaseRunner?.();
    await flush();
  });
  function dispatch(query = QUERY) {
    const handle = bus.dispatch({ source: 'tool_call', query });
    assert.ok(handle.attemptId, '派发应取得 attemptId');
    const key: TaskKey = [handle.taskId, handle.attemptId];
    return { handle, key };
  }
  function attempt([taskId, attemptId]: TaskKey) {
    return ledger.get(taskId)?.attempts.find((entry) => entry.attemptId === attemptId);
  }
  return { bus, ledger, lifecycle, reports, logs, dispatch, attempt };
}

function localRunner(onAbort?: () => void) {
  let signal: AbortSignal | undefined;
  let release: (() => void) | undefined;
  const runner: BackgroundTaskRunner = {
    execute(req) {
      signal = req.signal;
      return new Promise((resolve) => {
        release = () => { resolve({ text: SUMMARY }); };
        req.signal.addEventListener('abort', () => { onAbort?.(); release?.(); }, { once: true });
      });
    },
  };
  return { runner, release: () => { release?.(); }, get signal() { return signal; } };
}

const runHandoff: BackgroundTaskRunner['execute'] = async () => ({
  text: '', asyncDispatched: true, asyncKind: 'continuable_subagent', asyncTargetId: CHILD, asyncChildId: CHILD,
});

function sendResult(bus: BackgroundTaskBus, [taskId, attemptId]: TaskKey, target = CHILD) {
  bus.ingestExternalAnnouncement(
    `【TASK_RESULT】\ntaskId=${taskId}\nattemptId=${attemptId}\nchildId=${CHILD}\nbody=${SUMMARY}`,
    undefined, undefined, target,
  );
}

function identityOf(value: {
  readonly taskId: string;
  readonly attemptId?: string;
  readonly announceId?: string;
}) {
  return [value.taskId, value.attemptId, value.announceId];
}

test('S23.5.1 requestCancel 返回 false 后保留原任务且不拒绝、不确认', async (t) => {
  const local = localRunner();
  const { bus, ledger, lifecycle, logs, dispatch } = makeBus(t, local.runner, local.release);
  const request = t.mock.method(ledger, 'requestCancel', () => false);
  const reject = t.mock.method(ledger, 'rejectCancel');
  const confirm = t.mock.method(ledger, 'confirmCancelled');
  const { handle, key } = dispatch();
  await flush();
  assert.ok(local.signal, 'runner 应正在运行');
  const before = logs.length;

  assert.equal(bus.cancelAll(REASON), false);

  assert.deepEqual(request.mock.calls.map((call) => call.arguments), [[...key, REASON]]);
  assert.equal(reject.mock.callCount(), 0, '账本未接受取消，不应调用 rejectCancel');
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal(local.signal.aborted, false);
  assert.equal(handle.state(), 'running');
  assert.deepEqual(lifecycle.map((event) => event.type), ['queued', 'running']);
  assert.ok(logs.length > before, '取消未被接受应留下审计');
});

test('S23.5.3 / R3-H6 本地 runner 同步 abort 后才写确认，再发 cancelled', async (t) => {
  const trace: unknown[] = [];
  const local = localRunner(() => { trace.push('abort'); });
  const { bus, ledger, lifecycle, reports, dispatch } = makeBus(t, local.runner, local.release);
  const request = ledger.requestCancel;
  const confirm = ledger.confirmCancelled;
  t.mock.method(ledger, 'requestCancel', (...args: Parameters<typeof request>) => {
    trace.push(['request', ...args]);
    return request(...args);
  });
  t.mock.method(ledger, 'confirmCancelled', (...key: Parameters<typeof confirm>) => {
    trace.push(['confirm', ...key, local.signal?.aborted, lifecycle.map((event) => event.type)]);
    confirm(...key);
  });
  const { handle, key } = dispatch();
  await flush();
  assert.ok(local.signal, 'runner 应正在运行');

  assert.equal(bus.cancelAll(REASON), true);

  assert.deepEqual(trace, [
    ['request', ...key, REASON], 'abort', ['confirm', ...key, REASON, true, ['queued', 'running']],
  ]);
  assert.equal(handle.state(), 'cancelled');
  assert.deepEqual(lifecycle.map((event) => event.type), ['queued', 'running', 'cancelled']);
  const last = lifecycle.at(-1);
  assert.ok(last);
  assert.deepEqual(identityOf(last), [...key, undefined]);
  await flush();
  assert.deepEqual(reports, [], 'runner 在 abort 后返回的结果不得播报');
});

for (const markFails of [false, true]) {
  test(`S23.5.3 / R3-H6 本地确认失败（markUnknown ${markFails ? '失败保运行投影' : '成功转 unknown'}）`, async (t) => {
    const local = localRunner();
    const { bus, ledger, lifecycle, reports, dispatch, attempt } = makeBus(t, local.runner, local.release);
    const confirm = t.mock.method(ledger, 'confirmCancelled', () => { throw new Error('fixture confirm failed'); });
    const markUnknown = ledger.markUnknown;
    const marks = t.mock.method(ledger, 'markUnknown', (...args: Parameters<typeof markUnknown>) => {
      if (markFails) throw new Error('fixture markUnknown failed');
      markUnknown(...args);
    });
    const { handle, key } = dispatch();
    await flush();
    assert.ok(local.signal, 'runner 应正在运行');

    assert.equal(bus.cancelAll(REASON), false);

    assert.deepEqual(confirm.mock.calls.map((call) => call.arguments), [[...key, REASON]]);
    assert.deepEqual({
      aborted: local.signal.aborted,
      marks: marks.mock.calls.map((call) => call.arguments.slice(0, 2)),
      state: handle.state(),
      events: lifecycle.map((event) => event.type),
      ledgerState: attempt(key)?.state,
    }, {
      aborted: true,
      marks: [[...key]],
      state: markFails ? 'running' : 'unknown',
      events: markFails ? ['queued', 'running'] : ['queued', 'running', 'unknown'],
      ledgerState: markFails ? 'running' : 'unknown',
    });
    await flush();
    assert.deepEqual(reports, []);
  });
}

for (const unsupported of [true, false]) {
  const reason = unsupported ? 'cancel_not_supported' : 'cancel_refused_by_host';
  test(`S23.5.4 / R3-H6 已移交任务记录 ${reason} 并继续等原回调`, async (t) => {
    const runner: BackgroundTaskRunner = { execute: runHandoff };
    if (!unsupported) runner.cancelRunning = () => { throw new Error('fixture host refused'); };
    const { bus, ledger, lifecycle, reports, dispatch, attempt } = makeBus(t, runner);
    const request = t.mock.method(ledger, 'requestCancel');
    const reject = t.mock.method(ledger, 'rejectCancel');
    const confirm = t.mock.method(ledger, 'confirmCancelled');
    const { handle, key } = dispatch();
    await flush();
    assert.equal(attempt(key)?.binding?.asyncTargetId, CHILD, '应先完成 handoff');

    const cancelled = bus.cancelAll(REASON);

    assert.deepEqual(request.mock.calls.map((call) => call.arguments), [[...key, REASON]]);
    assert.deepEqual({
      cancelled,
      rejections: reject.mock.calls.map((call) => call.arguments),
      confirms: confirm.mock.callCount(),
      events: lifecycle.map((event) => event.type),
    }, { cancelled: false, rejections: [[...key, reason]], confirms: 0, events: ['queued', 'running'] });
    assert.equal(handle.state(), 'running');
    sendResult(bus, key);
    assert.equal(handle.state(), 'completed');
    const announcement = ledger.outbox.listAll()[0];
    assert.ok(announcement);
    assert.deepEqual(reports.map(identityOf), [[...key, announcement.announceId]]);
  });
}

test('S23.5.4 / R3-H6 宿主正常返回时整批只调用一次，逐项确认后发 cancelled', async (t) => {
  const trace: unknown[] = [];
  const { bus, ledger, lifecycle, dispatch, attempt } = makeBus(t, {
    execute: runHandoff,
    cancelRunning(reason) { trace.push(['host', reason]); },
  });
  const confirm = ledger.confirmCancelled;
  t.mock.method(ledger, 'confirmCancelled', (taskId: string, attemptId: string) => {
    trace.push(['confirm', taskId, attemptId, lifecycle.some((event) =>
      event.type === 'cancelled' && event.taskId === taskId)]);
    confirm(taskId, attemptId);
  });
  const first = dispatch();
  const second = dispatch('核对另一条任务');
  await flush();
  for (const { key } of [first, second]) assert.equal(attempt(key)?.binding?.asyncTargetId, CHILD, '应先完成 handoff');

  assert.equal(bus.cancelAll(REASON), true);

  assert.deepEqual(trace, [['host', REASON], ['confirm', ...first.key, false], ['confirm', ...second.key, false]]);
  assert.deepEqual(lifecycle.filter((event) => event.type === 'cancelled').map((event) => [event.taskId, event.attemptId]),
    [first.key, second.key]);
  assert.deepEqual([first.handle.state(), second.handle.state()], ['cancelled', 'cancelled']);
});

for (const status of ['completed', 'failed'] as const) {
  test(`S23.5.5 / R3-H7 rejectCancel 返回 ${status} 后立即按 announceId 汇报`, async (t) => {
    let deferResult: (() => void) | undefined;
    const { bus, ledger, lifecycle, reports, dispatch, attempt } = makeBus(t, {
      execute: runHandoff,
      cancelRunning() {
        deferResult?.();
        throw new Error('fixture host refused');
      },
    });
    const reject = t.mock.method(ledger, 'rejectCancel');
    const { handle, key } = dispatch();
    let deferred: unknown;
    deferResult = () => {
      deferred = ledger.recordResult(...key, { attemptId: key[1], status, summary: SUMMARY });
    };
    await flush();
    assert.equal(attempt(key)?.binding?.asyncTargetId, CHILD, '应先完成 handoff');

    assert.equal(bus.cancelAll(REASON), false);

    assert.deepEqual(deferred, { outcome: 'deferred' }, '宿主拒绝前应已有暂存结果');
    const rejection = reject.mock.calls[0]?.result;
    assert.equal(rejection?.result?.status, status);
    const rejectionAnnouncement = rejection?.announcement;
    assert.ok(rejectionAnnouncement, 'rejectCancel 必须原子生成待播条目');
    assert.deepEqual(reports.map(identityOf), [[...key, rejectionAnnouncement.announceId]]);
    assert.equal(handle.state(), status);
    assert.deepEqual(lifecycle.map((event) => event.type), ['queued', 'running', status]);
    const last = lifecycle.at(-1);
    assert.ok(last?.type === 'completed' || last?.type === 'failed');
    assert.deepEqual(identityOf(last).slice(0, 2), key);
    assert.deepEqual(last.report, reports[0]);
  });
}

test('S23.5.7 确认中的匹配回调只暂存，重入取消跳过 cancelling 任务', async (t) => {
  const { bus, ledger, lifecycle, reports, dispatch, attempt } = makeBus(t, {
    execute: runHandoff,
    cancelRunning() {},
  });
  const request = t.mock.method(ledger, 'requestCancel');
  const record = t.mock.method(ledger, 'recordResult');
  const { handle, key } = dispatch();
  const confirm = ledger.confirmCancelled;
  let entered = false;
  let duringConfirm: unknown;
  const confirmations = t.mock.method(ledger, 'confirmCancelled', (...identity: Parameters<typeof confirm>) => {
    if (entered) return;
    entered = true;
    sendResult(bus, key, 'unrelated-child');
    sendResult(bus, key);
    duringConfirm = {
      state: handle.state(), reports: reports.length, events: lifecycle.map((event) => event.type),
      deferred: attempt(key)?.deferredResult?.summary,
    };
    bus.cancelAll('reentrant_cancel');
    confirm(...identity);
  });
  await flush();
  assert.equal(attempt(key)?.binding?.asyncTargetId, CHILD, '应先完成 handoff');

  const cancelled = bus.cancelAll(REASON);

  assert.deepEqual(duringConfirm, { state: 'running', reports: 0, events: ['queued', 'running'], deferred: SUMMARY });
  assert.deepEqual(record.mock.calls.map((call) => call.arguments.slice(0, 2)), [[...key]]);
  assert.deepEqual(record.mock.calls.map((call) => call.result), [{ outcome: 'deferred' }]);
  assert.deepEqual(request.mock.calls.map((call) => call.arguments), [[...key, REASON]],
    'cancelling 已有取消意图，重入时不应再次请求');
  assert.deepEqual(confirmations.mock.calls.map((call) => call.arguments), [[...key, REASON]]);
  assert.equal(cancelled, true);
  assert.equal(handle.state(), 'cancelled');
  assert.deepEqual(lifecycle.map((event) => event.type), ['queued', 'running', 'cancelled']);
  assert.deepEqual(reports, []);
});

// 覆盖矩阵（v2：handoff 在 attempt.binding，播报身份是 announceId）
// S23.1–S23.2 → 纯迁移合法/非法组合、拒绝引用、prior 恢复
// S23.3 → 生命周期映射、终态谓词
// S23.4 / S26.3 → 唯一的源码文本检查，覆盖旧标识和 transitionBusTask 调用
// S23.5.1 / R3-H7 → requestCancel 为 false 时不调用 rejectCancel 或 confirmCancelled
// S23.5.3 / R3-H6 → abort、确认、lifecycle 的顺序，确认失败后写 unknown
// S23.5.4 / R3-H6 → 宿主缺能力、接受、明确拒绝
// S23.5.5 / R3-H7 → rejectCancel 回收完成/失败结果并带 announceId 汇报
// S23.5.7 → 确认期间的匹配回调只暂存，重入取消不重复请求