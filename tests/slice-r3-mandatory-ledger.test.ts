import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BackgroundTaskBus,
  type BackgroundTaskHandle,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import {
  AnnouncementIdempotencyConflictError,
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
  type PersistedExecutionResult,
} from '../src/background-task-ledger-v2.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { assembleStreamingAgent } from '../src/runtime/pipeline-assembly.ts';
import { silentTts } from '../src/providers.ts';
import type {
  AgentProvider,
  AgentReplyView,
  BackgroundTaskReport,
} from '../src/providers.ts';
import type { HostCancelledEvent } from '../src/session/types.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flushCallbacks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await setImmediate();
  }
}

function taskAttempt(
  ledger: BackgroundTaskLedgerV2,
  ref: { readonly taskId: string; readonly attemptId?: string },
) {
  const attemptId = ref.attemptId;
  assert.ok(attemptId, `task handle ${ref.taskId} must carry a ledger attemptId`);
  const task = ledger.get(ref.taskId);
  assert.ok(task, `ledger must retain task ${ref.taskId}`);
  const attempt = task.attempts.find((item) => item.attemptId === attemptId);
  assert.ok(attempt, `ledger must retain attempt ${ref.taskId}:${attemptId}`);
  return attempt;
}

function executionResult(
  attemptId: string,
  summary: string,
  extra: Partial<Omit<PersistedExecutionResult, 'attemptId' | 'summary'>> = {},
): PersistedExecutionResult {
  return {
    attemptId,
    status: 'completed',
    summary,
    speech: summary,
    ...extra,
  };
}

interface AgentFixture {
  readonly agent: AgentProvider;
  readonly cancelCalls: number[];
  readonly cancelledHandlers: Array<((event: HostCancelledEvent) => void) | null>;
}

function agentFixture(reply: AgentProvider['reply']): AgentFixture {
  const result: AgentFixture = {
    cancelCalls: [],
    cancelledHandlers: [],
    agent: {
      name: 'slice-r3-agent',
      reply(userText, image, note, turn) {
        return reply(userText, image, note, turn);
      },
      cancelTurn(ticket) {
        result.cancelCalls.push(ticket?.no ?? 0);
      },
      setNativeCancelledHandler(handler) {
        result.cancelledHandlers.push(handler);
      },
    },
  };
  return result;
}

function liveInternals(host: LiveOrchestrator): {
  readonly ledger: BackgroundTaskLedgerV2;
  readonly bus: BackgroundTaskBus;
} {
  return host as unknown as {
    readonly ledger: BackgroundTaskLedgerV2;
    readonly bus: BackgroundTaskBus;
  };
}

function sourceText(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativePath, import.meta.url)),
    'utf8',
  );
}

test('R3.1 in-memory ledger initializes without a storage path and accepts an injected clock', () => {
  const generated = new InMemoryBackgroundTaskLedgerV2();
  assert.equal(generated.file, ':memory:');
  assert.ok(generated.processEpoch.length > 0);
  assert.equal(generated.ledgerSeq, 1);

  let now = 41;
  const ledger = new InMemoryBackgroundTaskLedgerV2({
    processEpoch: 'slice-r3-epoch',
    now: () => now,
  });
  const ref = ledger.create({
    taskId: 'clocked-task',
    attemptId: 'clocked-attempt',
    query: '时钟来源',
    source: 'tool_call',
    silent: false,
  });
  assert.deepEqual(ref, { taskId: 'clocked-task', attemptId: 'clocked-attempt' });
  assert.equal(ledger.get(ref.taskId)?.createdAtMs, 41);
  assert.equal(taskAttempt(ledger, ref).processEpoch, 'slice-r3-epoch');
  assert.equal(ledger.ledgerSeq, 2);
  now = 73;
  ledger.start(ref.taskId, ref.attemptId);
  assert.equal(ledger.get(ref.taskId)?.updatedAtMs, 73);
  assert.throws(() => new InMemoryBackgroundTaskLedgerV2({ processEpoch: '' }));
  ledger.close();
  generated.close();
});

test('R3.1 in-memory ledger creates no task file or lock file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'slice-r3-memory-'));
  const originalDirectory = process.cwd();
  try {
    process.chdir(directory);
    const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'no-file-epoch', now: () => 12 });
    const ref = ledger.create({
      taskId: 'no-file-task',
      attemptId: 'no-file-attempt',
      query: '纯内存任务',
      source: 'tool_call',
      silent: false,
    });
    ledger.start(ref.taskId, ref.attemptId);
    ledger.recordResult(ref.taskId, ref.attemptId, executionResult(ref.attemptId, '纯内存结果'));
    ledger.close();
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    process.chdir(originalDirectory);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('R3.1 result commits and outbox enqueue share one ledger sequence range', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'atomic-epoch', now: () => 10 });
  const ref = ledger.create({
    taskId: 'atomic-task',
    attemptId: 'atomic-attempt',
    query: '原子结果',
    source: 'tool_call',
    silent: false,
  });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'job',
    asyncTargetId: 'atomic-target',
    delegated: true,
  });
  assert.equal(ledger.ledgerSeq, 4);

  const recorded = ledger.recordResult(
    ref.taskId,
    ref.attemptId,
    executionResult(ref.attemptId, '原子播报', { emotion: '开心', canonicalUser: '原始问题' }),
    { idempotencyKey: 'atomic-announcement' },
  );
  assert.equal(recorded.outcome, 'recorded');
  assert.ok(recorded.announcement);
  assert.equal(ledger.ledgerSeq, 6, 'result and enqueue must each advance the shared sequence once');
  assert.deepEqual(ledger.outbox.listPending(), [recorded.announcement]);
  assert.deepEqual(recorded.announcement?.sourceRefs, [ref]);

  const replay = ledger.outbox.enqueue({
    sourceRefs: [ref],
    payload: { speech: '重放文本' },
    idempotencyKey: 'atomic-announcement',
    atMs: 11,
  });
  assert.equal(replay.announceId, recorded.announcement.announceId);
  assert.deepEqual(replay, recorded.announcement);
  assert.equal(ledger.ledgerSeq, 6, 'idempotent replay must not append a second record');
  assert.throws(
    () => ledger.outbox.enqueue({
      sourceRefs: [{ taskId: 'other-task', attemptId: 'other-attempt' }],
      payload: { speech: '冲突来源' },
      idempotencyKey: 'atomic-announcement',
      atMs: 12,
    }),
    AnnouncementIdempotencyConflictError,
  );

  const silent = ledger.create({
    taskId: 'no-enqueue-task',
    attemptId: 'no-enqueue-attempt',
    query: '只记录执行结果',
    source: 'tool_call',
    silent: false,
    atMs: 13,
  });
  ledger.start(silent.taskId, silent.attemptId, 14);
  const beforeNoEnqueue = ledger.ledgerSeq;
  const noEnqueueResult = ledger.recordResult(
    silent.taskId,
    silent.attemptId,
    executionResult(silent.attemptId, '不进入播报队列'),
    { enqueue: false, atMs: 15 },
  );
  assert.deepEqual(noEnqueueResult, { outcome: 'recorded' });
  assert.equal(ledger.ledgerSeq, beforeNoEnqueue + 1);
  assert.equal(ledger.outbox.listAll().length, 1);
  ledger.close();
});

test('R3.1 pending cancellation defers results until atomic reject or confirmed cancellation', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'cancel-epoch', now: () => 20 });
  const rejected = ledger.create({
    taskId: 'reject-cancel-task',
    attemptId: 'reject-cancel-attempt',
    query: '取消竞态',
    source: 'tool_call',
    silent: false,
  });
  ledger.start(rejected.taskId, rejected.attemptId);
  assert.equal(ledger.requestCancel(rejected.taskId, rejected.attemptId, 'user requested'), true);
  const beforeDeferred = ledger.ledgerSeq;
  assert.deepEqual(
    ledger.recordResult(
      rejected.taskId,
      rejected.attemptId,
      executionResult(rejected.attemptId, '取消期间完成'),
    ),
    { outcome: 'deferred' },
  );
  assert.equal(ledger.ledgerSeq, beforeDeferred + 1);
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.equal(taskAttempt(ledger, rejected).deferredResult?.summary, '取消期间完成');

  const beforeReject = ledger.ledgerSeq;
  const rejection = ledger.rejectCancel(rejected.taskId, rejected.attemptId, 'work already finished');
  assert.equal(rejection.outcome, 'rejected');
  assert.equal(rejection.result?.summary, '取消期间完成');
  assert.ok(rejection.announcement);
  assert.equal(ledger.ledgerSeq, beforeReject + 2, 'cancel rejection and its announcement are atomic');
  assert.equal(taskAttempt(ledger, rejected).state, 'completed');
  assert.deepEqual(ledger.outbox.listPending(), [rejection.announcement]);

  const confirmed = ledger.create({
    taskId: 'confirm-cancel-task',
    attemptId: 'confirm-cancel-attempt',
    query: '确认取消',
    source: 'early_rule',
    silent: false,
  });
  ledger.start(confirmed.taskId, confirmed.attemptId);
  assert.equal(ledger.requestCancel(confirmed.taskId, confirmed.attemptId, 'cancel accepted'), true);
  ledger.confirmCancelled(confirmed.taskId, confirmed.attemptId, 'host confirmed');
  assert.equal(taskAttempt(ledger, confirmed).state, 'cancelled');
  assert.equal(ledger.get(confirmed.taskId)?.attempts[0]?.cancelRequested, undefined);
  assert.equal(ledger.outbox.listAll().length, 1);
  ledger.close();
});

test('R3.1 unknown recovery, retry descriptors, continuation filters, and pruning follow the task state', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'state-epoch', now: () => 30 });
  const ref = ledger.create({
    taskId: 'continuable-task',
    attemptId: 'first-attempt',
    query: '续作问题',
    source: 'tool_call',
    silent: false,
    dshSessionId: 'main-session',
  });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: 'child-target',
    delegated: true,
    childId: 'child-id',
    childLabel: 'researcher',
    childCreatedAt: 29,
    parentSessionId: 'parent-session',
    dshSessionId: 'dsh-session',
    toolCallId: 'tool-call-id',
  });
  ledger.markUnknown(ref.taskId, ref.attemptId, 'wait expired');
  assert.equal(taskAttempt(ledger, ref).state, 'unknown');
  assert.equal(ledger.canContinue(ref.taskId), true);
  assert.deepEqual(ledger.list({ state: 'unknown' }).map((task) => task.taskId), [ref.taskId]);
  assert.deepEqual(ledger.list({ canContinue: true }).map((task) => task.taskId), [ref.taskId]);
  assert.deepEqual(ledger.list({ state: 'completed' }), []);
  assert.deepEqual(ledger.markRecoveredUnknown(), []);

  const retry = ledger.retry(ref.taskId, 'user retry');
  const task = ledger.get(ref.taskId);
  assert.ok(task);
  assert.equal(task.activeAttemptId, retry.attemptId);
  assert.notEqual(retry.attemptId, ref.attemptId);
  const previous = task.attempts.find((attempt) => attempt.attemptId === ref.attemptId);
  const current = task.attempts.find((attempt) => attempt.attemptId === retry.attemptId);
  assert.equal(previous?.supersededBy, retry.attemptId);
  assert.deepEqual(current?.binding, {
    kind: 'continuable_subagent',
    asyncTargetId: 'child-target',
    delegated: false,
    childId: 'child-id',
    childLabel: 'researcher',
    childCreatedAt: 29,
    parentSessionId: 'parent-session',
    dshSessionId: 'dsh-session',
    toolCallId: 'tool-call-id',
  });
  assert.equal(current?.state, 'queued');
  assert.equal(ledger.canContinue(ref.taskId), false);
  assert.deepEqual(ledger.list({ state: 'queued' }).map((entry) => entry.activeAttemptId), [retry.attemptId]);

  const pruned = ledger.create({
    taskId: 'pruned-task',
    attemptId: 'pruned-attempt',
    query: '完成后清理',
    source: 'tool_call',
    silent: true,
  });
  ledger.start(pruned.taskId, pruned.attemptId);
  ledger.recordResult(pruned.taskId, pruned.attemptId, executionResult(pruned.attemptId, 'done'));
  ledger.prune(pruned.taskId, 'retention');
  assert.equal(ledger.get(pruned.taskId), undefined);
  assert.equal(ledger.list().some((entry) => entry.taskId === pruned.taskId), false);
  ledger.close();
});

test('R3.1 outbox delivery transitions preserve identity, coverage, and pending dismissal', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'delivery-epoch', now: () => 40 });
  const firstRef = { taskId: 'source-one', attemptId: 'attempt-one' };
  const secondRef = { taskId: 'source-two', attemptId: 'attempt-two' };
  const spoken = ledger.outbox.enqueue({
    sourceRefs: [firstRef],
    payload: { speech: '可重播结果' },
    idempotencyKey: 'delivery-spoken',
    atMs: 40,
  });
  const interrupted = ledger.outbox.recordAttempt(
    spoken.announceId,
    { kind: 'interrupted', progress: 'early', spokenText: '可' },
    41,
  );
  assert.equal(interrupted.status, 'pending');
  assert.equal(interrupted.attempts[0]?.outcome.kind, 'interrupted');
  const delivered = ledger.outbox.recordAttempt(
    spoken.announceId,
    { kind: 'spoken', spokenText: '可重播结果' },
    42,
  );
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.attempts[1]?.outcome.kind, 'spoken');

  const covered = ledger.outbox.enqueue({
    sourceRefs: [firstRef, secondRef],
    payload: { speech: '前台已经覆盖' },
    atMs: 43,
  });
  assert.equal(ledger.outbox.markSourceCovered(firstRef, 'one foreground result', 44).length, 1);
  assert.equal(ledger.outbox.get(covered.announceId)?.status, 'pending');
  const fullyCovered = ledger.outbox.markSourceCovered(secondRef, 'all sources covered', 45);
  assert.equal(fullyCovered.length, 1);
  assert.equal(ledger.outbox.get(covered.announceId)?.status, 'delivered');

  const dismissedByAttempt = ledger.outbox.enqueue({
    sourceRefs: [secondRef],
    payload: { speech: '手动放弃' },
    atMs: 46,
  });
  const dismissed = ledger.outbox.recordAttempt(
    dismissedByAttempt.announceId,
    { kind: 'dismissed', reason: 'superseded' },
    47,
  );
  assert.equal(dismissed.status, 'dismissed');
  assert.equal(dismissed.attempts[0]?.outcome.kind, 'dismissed');

  const filtered = ledger.outbox.enqueue({
    sourceRefs: [{ taskId: 'dismiss-filter-task', attemptId: 'filter-attempt' }],
    payload: { speech: '按任务撤回' },
    atMs: 48,
  });
  const dismissedPending = ledger.outbox.dismissPending('replaced', { taskId: 'dismiss-filter-task' }, 49);
  assert.deepEqual(dismissedPending.map((item) => item.announceId), [filtered.announceId]);
  assert.equal(ledger.outbox.get(filtered.announceId)?.status, 'dismissed');
  ledger.close();
});

test('R3.1 close is idempotent, blocks every mutation synchronously, and leaves reads available', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'closed-epoch', now: () => 50 });
  const ref = ledger.create({
    taskId: 'closed-task',
    attemptId: 'closed-attempt',
    query: '关闭后读取',
    source: 'tool_call',
    silent: false,
  });
  ledger.start(ref.taskId, ref.attemptId);
  const result = ledger.recordResult(ref.taskId, ref.attemptId, executionResult(ref.attemptId, '保留的公告'));
  assert.equal(result.outcome, 'recorded');
  assert.ok(result.announcement);
  const announceId = result.announcement.announceId;
  const ledgerSeq = ledger.ledgerSeq;
  ledger.close();
  ledger.close();

  const mutations: Array<() => unknown> = [
    () => ledger.create({ query: 'x', source: 'tool_call', silent: true }),
    () => ledger.start(ref.taskId, ref.attemptId),
    () => ledger.bindHandoff(ref.taskId, ref.attemptId, {
      kind: 'job', asyncTargetId: 'closed-target', delegated: false,
    }),
    () => ledger.recordResult(ref.taskId, ref.attemptId, executionResult(ref.attemptId, 'x')),
    () => ledger.markUnknown(ref.taskId, ref.attemptId, 'x'),
    () => ledger.markRecoveredUnknown(),
    () => ledger.requestCancel(ref.taskId, ref.attemptId, 'x'),
    () => ledger.rejectCancel(ref.taskId, ref.attemptId, 'x'),
    () => ledger.confirmCancelled(ref.taskId, ref.attemptId),
    () => ledger.retry(ref.taskId, 'x'),
    () => ledger.prune(ref.taskId),
    () => ledger.outbox.enqueue({ payload: { speech: 'x' } }),
    () => ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }),
    () => ledger.outbox.markSourceCovered(ref),
    () => ledger.outbox.dismissPending('x'),
  ];
  for (const mutation of mutations) {
    assert.throws(mutation, /ledger is closed/);
  }
  assert.equal(ledger.ledgerSeq, ledgerSeq);
  assert.equal(ledger.get(ref.taskId)?.activeAttemptId, ref.attemptId);
  assert.deepEqual(ledger.list({ state: 'completed' }).map((task) => task.taskId), [ref.taskId]);
  assert.equal(ledger.outbox.get(announceId)?.status, 'pending');
  assert.equal(ledger.outbox.listAll().length, 1);
});

test('R3.1 file ledger shares the in-memory state machine through inheritance', () => {
  const directory = mkdtempSync(join(tmpdir(), 'slice-r3-ledger-'));
  const file = join(directory, 'ledger.jsonl');
  let opened: FileBackgroundTaskLedgerV2 | undefined;
  try {
    opened = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'previous-file-epoch' });
    const ref = opened.create({
      taskId: 'recovered-file-task',
      attemptId: 'recovered-file-attempt',
      query: '进程切换恢复',
      source: 'tool_call',
      silent: false,
    });
    opened.start(ref.taskId, ref.attemptId);
    opened.close();
    opened = undefined;

    opened = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'current-file-epoch' });
    assert.ok(opened instanceof InMemoryBackgroundTaskLedgerV2);
    assert.deepEqual(opened.markRecoveredUnknown(), [ref]);
    assert.equal(taskAttempt(opened, ref).state, 'unknown');
  } finally {
    try {
      opened?.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('R3.2 dispatch and adoption persist real identities before their lifecycle advances', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      async execute() {
        return { text: '完成', speech: '完成' };
      },
    },
    onReport: () => {},
    onLifecycle: (event) => lifecycle.push(event),
    clock,
    now: () => clock.now(),
    log: () => {},
  });
  try {
    const dispatched = bus.dispatch({ source: 'tool_call', query: '派单任务', turnNo: 1 });
    assert.equal(dispatched.accepted, true);
    assert.ok(dispatched.attemptId);
    assert.equal(taskAttempt(ledger, dispatched).attemptId, dispatched.attemptId);
    await clock.drain();
    assert.equal(taskAttempt(ledger, dispatched).state, 'completed');

    const adopted = bus.adoptDispatched(
      { source: 'tool_call', query: '外部移交任务', turnNo: 2 },
      { asyncTargetId: 'adopted-target', asyncKind: 'job' },
    );
    assert.equal(adopted.accepted, true);
    assert.ok(adopted.attemptId);
    assert.equal(taskAttempt(ledger, adopted).state, 'running');
    assert.deepEqual(taskAttempt(ledger, adopted).binding, {
      kind: 'job', asyncTargetId: 'adopted-target', delegated: true,
    });
    assert.ok(lifecycle.some((event) => event.type === 'running' && event.attemptId === adopted.attemptId));
  } finally {
    bus.dispose();
    ledger.close();
  }
});

test('R3.2 async timeout becomes unknown and a strictly matched late result is announced once', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      async execute() {
        return {
          text: '[ASYNC]',
          speech: '',
          asyncDispatched: true,
          asyncTargetId: 'late-target',
          asyncKind: 'job',
        };
      },
    },
    onReport: (report) => reports.push(report),
    onLifecycle: (event) => lifecycle.push(event),
    clock,
    now: () => clock.now(),
    asyncTimeoutMs: 60,
    log: () => {},
  });
  try {
    const handle = bus.dispatch({ source: 'tool_call', query: '迟到结果', turnNo: 3 });
    assert.ok(handle.attemptId);
    await clock.drain();
    assert.equal(taskAttempt(ledger, handle).state, 'running');
    assert.equal(taskAttempt(ledger, handle).binding?.asyncTargetId, 'late-target');

    await clock.runUntil(60);
    assert.equal(taskAttempt(ledger, handle).state, 'unknown');
    assert.equal(handle.state(), 'unknown');
    assert.equal(lifecycle.filter((event) => event.type === 'unknown').length, 1);
    assert.equal(lifecycle.some((event) => event.type === 'failed'), false);
    assert.equal(reports.length, 0);
    assert.equal(ledger.outbox.listAll().some((item) => item.payload.speech.includes('没跑成')), false);

    const callback = {
      taskId: handle.taskId,
      attemptId: handle.attemptId,
      targetId: 'late-target',
      status: 'completed' as const,
    };
    bus.ingestExternalAnnouncement('迟到但匹配的正文', undefined, undefined, 'late-target', callback);
    bus.ingestExternalAnnouncement('迟到但匹配的正文', undefined, undefined, 'late-target', callback);
    assert.equal(taskAttempt(ledger, handle).state, 'completed');
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.attemptId, handle.attemptId);
    assert.ok(reports[0]?.announceId);
    assert.equal(ledger.outbox.listAll().length, 1);
  } finally {
    bus.dispose();
    ledger.close();
  }
});

test('R3.2 disposing an in-flight bus preserves its running attempt and absorbs late completion', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const completion = deferred<Awaited<ReturnType<BackgroundTaskRunner['execute']>>>();
  const entered = deferred<void>();
  let executionSignal: AbortSignal | undefined;
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      execute(request) {
        executionSignal = request.signal;
        entered.resolve();
        return completion.promise;
      },
    },
    onReport: (report) => reports.push(report),
    onLifecycle: (event) => lifecycle.push(event),
    clock,
    now: () => clock.now(),
    log: () => {},
  });

  const handle = bus.dispatch({ source: 'tool_call', query: '释放中的执行', turnNo: 4 });
  assert.ok(handle.attemptId);
  await entered.promise;
  await clock.drain();
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  const beforeDispose = ledger.ledgerSeq;

  bus.dispose();
  assert.equal(executionSignal?.aborted, false);
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  completion.resolve({ text: '迟到完成', speech: '迟到完成' });
  await flushCallbacks();

  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  assert.deepEqual(reports, []);
  assert.equal(lifecycle.some((event) => event.type === 'completed' || event.type === 'failed'), false);
  assert.deepEqual(ledger.outbox.listAll(), []);
  ledger.close();
});

test('R3.3 an orchestrator without an injected ledger shares its ledger outbox and supports retry and native cancellation', async () => {
  let replyCount = 0;
  const fixture = agentFixture(async (text): Promise<AgentReplyView> => {
    replyCount += 1;
    if (text === '需要重试' && replyCount === 2) throw new Error('temporary failure');
    return { text: `答复 ${text}`, speech: `答复 ${text}` };
  });
  const host = new LiveOrchestrator({ inner: fixture.agent, log: () => {} });
  const { ledger, bus } = liveInternals(host);
  const reports: BackgroundTaskReport[] = [];
  host.setTaskReporter((report) => reports.push(report));
  try {
    assert.ok(ledger instanceof InMemoryBackgroundTaskLedgerV2);
    assert.equal(host.outbox, ledger.outbox);
    assert.equal(typeof host.retryBackgroundTask, 'function');
    assert.equal(typeof fixture.cancelledHandlers.at(-1), 'function');

    const announced = bus.dispatch({ source: 'tool_call', query: '生成待播结果' });
    assert.ok(announced.attemptId);
    await flushCallbacks();
    const report = reports.find((item) => item.taskId === announced.taskId);
    assert.ok(report?.attemptId);
    assert.ok(report?.announceId);
    assert.equal(report.attemptId, announced.attemptId);
    assert.equal(ledger.outbox.get(report.announceId)?.status, 'pending');

    const failed = bus.dispatch({ source: 'tool_call', query: '需要重试' });
    assert.ok(failed.attemptId);
    await flushCallbacks();
    assert.equal(taskAttempt(ledger, failed).state, 'failed');
    const retry = await host.retryBackgroundTask?.(failed.taskId, 'explicit retry');
    assert.equal(retry?.outcome, 'dispatched');
    assert.ok(retry?.attemptId);
    await flushCallbacks();
    assert.equal(ledger.get(failed.taskId)?.activeAttemptId, retry?.attemptId);
    assert.equal(taskAttempt(ledger, { taskId: failed.taskId, attemptId: retry?.attemptId ?? '' }).state, 'completed');

    const adopted = bus.adoptDispatched(
      { source: 'tool_call', query: '原生取消' },
      { asyncTargetId: 'native-cancel-target', asyncKind: 'job' },
    );
    const cancelHandler = fixture.cancelledHandlers.at(-1);
    assert.ok(cancelHandler);
    cancelHandler({ targetId: 'native-cancel-target', kind: 'job', reason: 'host cancelled' });
    assert.equal(taskAttempt(ledger, adopted).state, 'cancelled');
    assert.equal(adopted.state(), 'cancelled');
  } finally {
    host.dispose();
  }
  assert.equal(fixture.cancelledHandlers.at(-1), null);
});

test('R3.3 orchestrator disposal does not cancel a reply already executing', async () => {
  const reply = deferred<AgentReplyView>();
  const entered = deferred<void>();
  const fixture = agentFixture(() => {
    entered.resolve();
    return reply.promise;
  });
  const host = new LiveOrchestrator({ inner: fixture.agent, log: () => {} });
  const { ledger, bus } = liveInternals(host);
  const handle = bus.dispatch({ source: 'tool_call', query: '已进入回复' });
  assert.ok(handle.attemptId);
  await entered.promise;
  await flushCallbacks();
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  const beforeDispose = ledger.ledgerSeq;

  host.dispose();
  assert.deepEqual(fixture.cancelCalls, []);
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  reply.resolve({ text: '释放后的迟到答复', speech: '释放后的迟到答复' });
  await flushCallbacks();
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('R3.4 streaming assembly keeps its default live ledger and outbox on one instance', async () => {
  const fixture = agentFixture(async (text) => ({ text, speech: text }));
  const pipeline = assembleStreamingAgent({
    plan: {
      mode: 'live',
      useOmniPlayback: true,
      useOmniProbeOnly: false,
      useCascadeFastLane: false,
      cascadeKey: '',
      explicit: true,
      notes: [],
    },
    env: { LIVE_API_KEY: 'fixture-key', VOICE_REFINE_ASR_CORPUS: '0' },
    dshAgent: fixture.agent,
    tts: silentTts(24_000),
    activity: { last: 0, inflight: 0 },
    memory: () => '',
    taskStatus: () => '',
    audit: () => {},
    speculate: false,
    refineAsr: null,
    log: () => {},
  });
  try {
    const internals = pipeline.agent as unknown as {
      readonly ledger: BackgroundTaskLedgerV2;
      readonly bus: BackgroundTaskBus;
    };
    assert.ok(internals.ledger instanceof InMemoryBackgroundTaskLedgerV2);
    assert.equal(pipeline.outbox, internals.ledger.outbox);
    const handle = internals.bus.dispatch({ source: 'tool_call', query: '装配结果' });
    assert.ok(handle.attemptId);
    await flushCallbacks();
    assert.equal(pipeline.outbox.listPending().length, 1);
  } finally {
    pipeline.dispose();
  }
});

test('R3.4 source contracts make the ledger mandatory and remove the legacy bus path', () => {
  const busSource = sourceText('../src/background-task-bus.ts');
  const options = busSource.match(/export interface BackgroundTaskBusOptions\s*\{([\s\S]*?)\n\}/u);
  assert.ok(options, 'BackgroundTaskBusOptions must remain an inspectable interface');
  assert.match(options[1] ?? '', /readonly ledger:\s*BackgroundTaskLedgerV2;/u);
  assert.doesNotMatch(options[1] ?? '', /readonly ledger\?\s*:/u);

  for (const retired of [
    'stopTasksLegacy',
    'enqueueLegacyAnnouncement',
    'expiredAsyncTargets',
    'MAX_EXPIRED_ASYNC_TARGETS',
    "kind: 'legacy'",
    'settleByTarget',
    'takeMatchingAsyncPending',
    'trimUnknownTasks',
  ]) {
    assert.equal(busSource.includes(retired), false, `background-task-bus.ts retains ${retired}`);
  }

  const liveSource = sourceText('../src/pipelines/live-orchestrator.ts');
  assert.doesNotMatch(liveSource, /this\.ledger\s*===\s*null/u);
  assert.doesNotMatch(liveSource, /this\.ledger\s*!==\s*null/u);

  const mainSource = sourceText('../src/main.ts');
  assert.match(mainSource, /InMemoryBackgroundTaskLedgerV2/u);
  const ledgerBranchStart = mainSource.indexOf("const ledgerFile = process.env['MIAI_TASK_LEDGER_FILE'];");
  const outboxStart = mainSource.indexOf('const outbox: AnnouncementOutbox', ledgerBranchStart);
  assert.ok(ledgerBranchStart >= 0 && outboxStart > ledgerBranchStart);
  const ledgerBranch = mainSource.slice(ledgerBranchStart, outboxStart);
  assert.match(ledgerBranch, /taskLedger\s*=\s*new InMemoryBackgroundTaskLedgerV2\s*\(/u);
  assert.doesNotMatch(ledgerBranch, /taskLedger\s*=\s*null/u);
  assert.doesNotMatch(ledgerBranch, /new InMemoryAnnouncementOutbox\s*\(/u);
  assert.match(mainSource.slice(outboxStart), /taskLedger\.outbox/u);
});
