import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';

import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import type { BackgroundTaskLifecycleEvent } from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import type {
  BackgroundTaskLedgerV2,
  LedgerV2CommittedListener,
  LedgerV2Event,
  LedgerV2Io,
  PersistedHandoffBinding,
} from '../src/background-task-ledger-v2.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type { LiveSessionState } from '../src/pipelines/live-session-store.ts';
import type { AgentProvider } from '../src/providers.ts';
import type { HostCancelledEvent } from '../src/session/types.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';

function createMemoryLedger(): InMemoryBackgroundTaskLedgerV2 {
  return new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-r4', now: () => 100 });
}

function createFileLedger(directory: string, io?: LedgerV2Io): FileBackgroundTaskLedgerV2 {
  return FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
    processEpoch: 'epoch-r4',
    now: () => 100,
    autoCompact: { enabled: false },
    ...(io === undefined ? {} : { io }),
  });
}

function observeCommittedState(ledger: BackgroundTaskLedgerV2): LedgerV2Event[][] {
  const batches: LedgerV2Event[][] = [];
  ledger.subscribe((events) => {
    assert.ok(events.length > 0);
    const seqs = events.map((event) => event.ledgerSeq);
    assert.deepEqual(seqs, [...seqs].sort((left, right) => left - right));
    assert.equal(ledger.ledgerSeq, (seqs.at(-1) ?? 0) + 1);
    for (const event of events) {
      if (event.taskId === undefined || event.attemptId === undefined) continue;
      const task = ledger.get(event.taskId);
      assert.ok(task, `committed task ${event.taskId} is visible in the callback`);
      const attempt = task.attempts.find((entry) => entry.attemptId === event.attemptId);
      assert.ok(attempt, `committed attempt ${event.attemptId} is visible in the callback`);
      if (event.type === 'task.created') assert.equal(attempt.state, 'queued');
      if (event.type === 'attempt.started' || event.type === 'attempt.handoff') {
        assert.equal(attempt.state, 'running');
      }
      if (event.type === 'attempt.cancel_requested') assert.equal(attempt.cancelRequested, true);
      if (event.type === 'attempt.result') assert.equal(attempt.state, 'completed');
      if (event.type === 'attempt.unknown') assert.equal(attempt.state, 'unknown');
      if (event.type === 'attempt.cancelled') assert.equal(attempt.state, 'cancelled');
      if (event.type === 'attempt.retry_started') {
        assert.equal(task.activeAttemptId, event.attemptId);
        assert.equal(attempt.state, 'queued');
      }
    }
    batches.push([...events]);
  });
  return batches;
}

function assertLatestBatch(
  batches: readonly LedgerV2Event[][],
  previousLength: number,
  types: readonly LedgerV2Event['type'][],
): void {
  assert.equal(batches.length, previousLength + 1, 'each committed write synchronously emits one batch');
  const latest = batches.at(-1);
  assert.ok(latest);
  assert.deepEqual(latest.map((event) => event.type), types);
}

function ledgerProxy(
  ledger: BackgroundTaskLedgerV2,
  overrides: Partial<Record<keyof BackgroundTaskLedgerV2, unknown>> = {},
): BackgroundTaskLedgerV2 {
  return new Proxy(ledger, {
    get(target, property) {
      if (property in overrides) return overrides[property as keyof BackgroundTaskLedgerV2];
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function settleWorker(): Promise<void> {
  await nextTurn();
  await nextTurn();
}

function createContinuableUnknown(
  ledger: BackgroundTaskLedgerV2,
  taskId: string,
  childId: string,
): { readonly taskId: string; readonly attemptId: string } {
  const binding: PersistedHandoffBinding = {
    kind: 'continuable_subagent',
    asyncTargetId: childId,
    delegated: true,
    childId,
    parentSessionId: `parent-${taskId}`,
    dshSessionId: `session-${taskId}`,
  };
  const ref = ledger.create({
    taskId,
    attemptId: `${taskId}-attempt-1`,
    query: `query-${taskId}`,
    source: 'tool_call',
    silent: false,
  });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, binding);
  ledger.markUnknown(ref.taskId, ref.attemptId, 'executor_lost');
  return ref;
}

function projectedTask(orchestrator: LiveOrchestrator, taskId: string) {
  const state = (orchestrator as unknown as { readonly state: LiveSessionState }).state;
  const task = state.tasks[taskId];
  assert.ok(task, `task ${taskId} has a LiveSessionStore projection`);
  return task;
}

function attachSnapshotLane(orchestrator: LiveOrchestrator, snapshots: string[]): void {
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    canSpeakBackground: () => false,
    enqueueSpeech: () => null,
    updateDynamicContext: (snapshot) => { snapshots.push(snapshot); },
    discard: () => {},
  };
  orchestrator.attachAudioLane(lane);
}

function hostWithContinuation(
  onNativeCancelled: (callback: ((event: HostCancelledEvent) => void) | null) => void,
): AgentProvider {
  return {
    name: 'slice-r4-host',
    reply: async () => ({ text: '', speech: '' }),
    continueSubagent: async () => ({ outcome: 'accepted' }),
    setNativeCancelledHandler: onNativeCancelled,
  };
}

function createLiveResumeFixture(taskId: string, childId: string) {
  const ledger = createMemoryLedger();
  const ref = createContinuableUnknown(ledger, taskId, childId);
  const queued = ledger.create({
    taskId: `${taskId}-dispose`,
    attemptId: `${taskId}-dispose-attempt`,
    query: 'dispose projection',
    source: 'tool_call',
    silent: false,
  });
  const handlers: { nativeCancelled?: (event: HostCancelledEvent) => void } = {};
  const snapshots: string[] = [];
  const counts = { subscriptions: 0, unsubscriptions: 0 };
  let failConfirm = false;
  const shared = ledgerProxy(ledger, {
    subscribe: (listener: LedgerV2CommittedListener) => {
      counts.subscriptions += 1;
      const unsubscribe = ledger.subscribe(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        counts.unsubscriptions += 1;
        unsubscribe();
      };
    },
    confirmCancelled: (targetTaskId: string, attemptId: string, reason?: string, atMs?: number) => {
      if (failConfirm) throw new Error('confirm failed');
      return ledger.confirmCancelled(targetTaskId, attemptId, reason, atMs);
    },
  });
  const inner = hostWithContinuation((callback) => {
    if (callback !== null) handlers.nativeCancelled = callback;
  });
  const orchestrator = new LiveOrchestrator({ inner, ledger: shared });
  assert.equal(orchestrator.seedRecoveredTasks(), 2);
  attachSnapshotLane(orchestrator, snapshots);
  return {
    ledger,
    ref,
    queued,
    handlers,
    snapshots,
    counts,
    orchestrator,
    setFailConfirm(value: boolean) { failConfirm = value; },
  };
}

test('R4.1 in-memory ledger notifies synchronously after every committed transition', () => {
  const ledger = createMemoryLedger();
  const batches = observeCommittedState(ledger);
  const created = ledger.create({ query: 'result', source: 'tool_call', silent: false });
  assertLatestBatch(batches, 0, ['task.created']);

  let previousLength = batches.length;
  ledger.start(created.taskId, created.attemptId);
  assertLatestBatch(batches, previousLength, ['attempt.started']);

  previousLength = batches.length;
  ledger.bindHandoff(created.taskId, created.attemptId, {
    kind: 'job', asyncTargetId: 'job-r4', delegated: true,
  });
  assertLatestBatch(batches, previousLength, ['attempt.handoff']);

  previousLength = batches.length;
  ledger.recordResult(created.taskId, created.attemptId, {
    attemptId: created.attemptId,
    status: 'completed',
    summary: 'complete',
    speech: 'complete',
  });
  assertLatestBatch(batches, previousLength, ['attempt.result', 'announce.enqueued']);
  const resultBatch = batches.at(-1);
  assert.ok(resultBatch);
  assert.equal(resultBatch[1]?.ledgerSeq, (resultBatch[0]?.ledgerSeq ?? 0) + 1);

  const unknown = ledger.create({ query: 'unknown', source: 'tool_call', silent: true });
  ledger.start(unknown.taskId, unknown.attemptId);
  previousLength = batches.length;
  ledger.markUnknown(unknown.taskId, unknown.attemptId, 'external_unknown');
  assertLatestBatch(batches, previousLength, ['attempt.unknown']);

  const cancelled = ledger.create({ query: 'cancel', source: 'tool_call', silent: true });
  ledger.start(cancelled.taskId, cancelled.attemptId);
  previousLength = batches.length;
  assert.equal(ledger.requestCancel(cancelled.taskId, cancelled.attemptId, 'stop'), true);
  assertLatestBatch(batches, previousLength, ['attempt.cancel_requested']);
  previousLength = batches.length;
  ledger.confirmCancelled(cancelled.taskId, cancelled.attemptId, 'stop');
  assertLatestBatch(batches, previousLength, ['attempt.cancelled']);
  previousLength = batches.length;
  const retried = ledger.retry(cancelled.taskId, 'retry');
  assertLatestBatch(batches, previousLength, ['attempt.retry_started']);
  assert.equal(ledger.get(cancelled.taskId)?.activeAttemptId, retried.attemptId);
  ledger.close();
});

test('R4.1 file ledger notifies synchronously after every committed transition', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'slice-r4-ledger-'));
  const ledger = createFileLedger(directory);
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const batches = observeCommittedState(ledger);
  const created = ledger.create({ query: 'result', source: 'tool_call', silent: false });
  assertLatestBatch(batches, 0, ['task.created']);

  let previousLength = batches.length;
  ledger.start(created.taskId, created.attemptId);
  assertLatestBatch(batches, previousLength, ['attempt.started']);
  previousLength = batches.length;
  ledger.bindHandoff(created.taskId, created.attemptId, {
    kind: 'job', asyncTargetId: 'job-file-r4', delegated: true,
  });
  assertLatestBatch(batches, previousLength, ['attempt.handoff']);
  previousLength = batches.length;
  ledger.recordResult(created.taskId, created.attemptId, {
    attemptId: created.attemptId,
    status: 'completed',
    summary: 'complete',
    speech: 'complete',
  });
  assertLatestBatch(batches, previousLength, ['attempt.result', 'announce.enqueued']);

  const unknown = ledger.create({ query: 'unknown', source: 'tool_call', silent: true });
  ledger.start(unknown.taskId, unknown.attemptId);
  previousLength = batches.length;
  ledger.markUnknown(unknown.taskId, unknown.attemptId, 'external_unknown');
  assertLatestBatch(batches, previousLength, ['attempt.unknown']);

  const cancelled = ledger.create({ query: 'cancel', source: 'tool_call', silent: true });
  ledger.start(cancelled.taskId, cancelled.attemptId);
  previousLength = batches.length;
  assert.equal(ledger.requestCancel(cancelled.taskId, cancelled.attemptId, 'stop'), true);
  assertLatestBatch(batches, previousLength, ['attempt.cancel_requested']);
  previousLength = batches.length;
  ledger.confirmCancelled(cancelled.taskId, cancelled.attemptId, 'stop');
  assertLatestBatch(batches, previousLength, ['attempt.cancelled']);
  previousLength = batches.length;
  const retried = ledger.retry(cancelled.taskId, 'retry');
  assertLatestBatch(batches, previousLength, ['attempt.retry_started']);
  assert.equal(ledger.get(cancelled.taskId)?.activeAttemptId, retried.attemptId);
});

test('R4.1 rejected transitions and failed file appends emit no committed events', (t) => {
  const memory = createMemoryLedger();
  const ref = memory.create({ query: 'illegal', source: 'tool_call', silent: true });
  memory.start(ref.taskId, ref.attemptId);
  let illegalNotifications = 0;
  memory.subscribe(() => { illegalNotifications += 1; });
  assert.throws(() => memory.start(ref.taskId, ref.attemptId));
  assert.equal(illegalNotifications, 0);
  memory.close();

  const directory = mkdtempSync(join(tmpdir(), 'slice-r4-ledger-append-'));
  let failAppend = false;
  const append: NonNullable<LedgerV2Io['appendFileSync']> = (path, data, options) => {
    if (failAppend) throw new Error('append failed');
    return appendFileSync(path, data, options);
  };
  const ledger = createFileLedger(directory, { appendFileSync: append });
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const fileRef = ledger.create({ query: 'rollback', source: 'tool_call', silent: true });
  let notifications = 0;
  ledger.subscribe(() => { notifications += 1; });
  const seqBefore = ledger.ledgerSeq;
  const bytesBefore = readFileSync(ledger.file);
  failAppend = true;
  assert.throws(() => ledger.start(fileRef.taskId, fileRef.attemptId), /append failed/u);
  assert.equal(notifications, 0);
  assert.equal(ledger.ledgerSeq, seqBefore);
  assert.equal(ledger.get(fileRef.taskId)?.attempts[0]?.state, 'queued');
  assert.deepEqual(readFileSync(ledger.file), bytesBefore);
});

test('R4.1 listener mutations cannot change another listener batch or ledger views', () => {
  const ledger = createMemoryLedger();
  const secondListener: Array<{ readonly types: string[]; readonly query?: string }> = [];
  ledger.subscribe((events) => {
    const first = events[0];
    if (first?.type !== 'task.created') return;
    try {
      (events as LedgerV2Event[]).push(first);
    } catch {}
    try {
      (first.payload as unknown as { task: { query: string } }).task.query = 'mutated';
    } catch {}
  });
  ledger.subscribe((events) => {
    const first = events[0];
    secondListener.push({
      types: events.map((event) => event.type),
      ...(first?.type === 'task.created'
        ? { query: (first.payload as { readonly task: { readonly query: string } }).task.query }
        : {}),
    });
  });

  const ref = ledger.create({ query: 'original', source: 'tool_call', silent: true });
  assert.deepEqual(secondListener, [{ types: ['task.created'], query: 'original' }]);
  assert.equal(ledger.get(ref.taskId)?.query, 'original');
  ledger.close();
});

test('R4.1 reentrant writes drain after each current subscriber batch in sequence order', () => {
  const ledger = createMemoryLedger();
  const firstSeen: number[] = [];
  const secondSeen: number[] = [];
  const firstTypes: string[] = [];
  const secondTypes: string[] = [];
  ledger.subscribe((events) => {
    for (const event of events) {
      firstSeen.push(event.ledgerSeq);
      firstTypes.push(event.type);
      if (event.type === 'task.created') ledger.start(event.taskId!, event.attemptId!);
      if (event.type === 'attempt.started') {
        ledger.markUnknown(event.taskId!, event.attemptId!, 'nested_unknown');
      }
    }
  });
  ledger.subscribe((events) => {
    for (const event of events) {
      secondSeen.push(event.ledgerSeq);
      secondTypes.push(event.type);
    }
  });

  ledger.create({ query: 'reentrant', source: 'tool_call', silent: true });
  assert.deepEqual(firstTypes, ['task.created', 'attempt.started', 'attempt.unknown']);
  assert.deepEqual(secondTypes, ['task.created', 'attempt.started', 'attempt.unknown']);
  assert.deepEqual(firstSeen, [...firstSeen].sort((left, right) => left - right));
  assert.deepEqual(secondSeen, [...secondSeen].sort((left, right) => left - right));
  assert.deepEqual(secondSeen, firstSeen);
  ledger.close();
});

test('R4.1 listener failures are isolated and later commits still reach remaining listeners', () => {
  const ledger = createMemoryLedger();
  let failingCalls = 0;
  const failedListenerSeqs: number[][] = [];
  const receivedSeqs: number[][] = [];
  const receivedTypes: string[] = [];
  ledger.subscribe((events) => {
    failingCalls += 1;
    failedListenerSeqs.push(events.map((event) => event.ledgerSeq));
    throw new Error('listener failure');
  });
  ledger.subscribe((events) => {
    receivedSeqs.push(events.map((event) => event.ledgerSeq));
    receivedTypes.push(events[0]?.type ?? '');
  });
  const ref = ledger.create({ query: 'isolated', source: 'tool_call', silent: true });
  ledger.start(ref.taskId, ref.attemptId);
  assert.equal(failingCalls, 2);
  assert.deepEqual(receivedTypes, ['task.created', 'attempt.started']);
  assert.deepEqual(receivedSeqs, failedListenerSeqs);
  assert.equal(ledger.get(ref.taskId)?.attempts[0]?.state, 'running');
  ledger.close();
});

test('R4.1 unsubscribe is idempotent, affects queued batches immediately, and close clears listeners', () => {
  const ledger = createMemoryLedger();
  let unsubscribeSecond = () => {};
  let secondCalls = 0;
  let firstCalls = 0;
  ledger.subscribe((events) => {
    firstCalls += 1;
    if (events[0]?.type === 'task.created') {
      unsubscribeSecond();
      unsubscribeSecond();
      ledger.start(events[0].taskId!, events[0].attemptId!);
    }
  });
  unsubscribeSecond = ledger.subscribe(() => { secondCalls += 1; });
  const ref = ledger.create({ query: 'unsubscribe', source: 'tool_call', silent: true });
  assert.equal(secondCalls, 0);
  assert.equal(firstCalls, 2);
  assert.equal(ledger.get(ref.taskId)?.attempts[0]?.state, 'running');

  const countBeforeClose = firstCalls;
  ledger.close();
  assert.throws(() => ledger.create({ query: 'closed', source: 'tool_call', silent: true }));
  assert.equal(firstCalls, countBeforeClose);
  assert.equal(secondCalls, 0);
});

test('R4.1 file compaction does not emit a business event', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'slice-r4-ledger-compact-'));
  const ledger = createFileLedger(directory);
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  ledger.create({ query: 'compact', source: 'tool_call', silent: true });
  const batches: LedgerV2Event[][] = [];
  ledger.subscribe((events) => { batches.push([...events]); });
  const seqBefore = ledger.ledgerSeq;
  ledger.compact({ atMs: 200 });
  assert.deepEqual(batches, []);
  assert.equal(ledger.ledgerSeq, seqBefore + 1);
  const compactedEvents = readFileSync(ledger.file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as LedgerV2Event);
  assert.deepEqual(compactedEvents.map((event) => event.type), ['ledger.snapshot']);
});

test('R4.2 external committed unknown advances a handed-off task and preserves its reason', async (t) => {
  const ledger = createMemoryLedger();
  const clock = new VirtualClock();
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    asyncTimeoutMs: 10,
    runner: {
      async execute() {
        return { text: '', asyncDispatched: true, asyncTargetId: 'external-unknown' };
      },
    },
    onReport: () => {},
    onLifecycle: (event) => { lifecycle.push(event); },
  });
  t.after(() => { bus.dispose(); ledger.close(); });
  const handle = bus.dispatch({ query: 'unknown', source: 'tool_call', turnNo: 11 });
  await settleWorker();
  assert.equal(handle.state(), 'running');
  assert.equal(clock.pending, 1);

  assert.ok(handle.attemptId);
  ledger.markUnknown(handle.taskId, handle.attemptId, 'external_unknown');
  assert.equal(handle.state(), 'unknown');
  assert.equal(clock.pending, 0);
  const unknown = lifecycle.find((event) => event.type === 'unknown');
  assert.ok(unknown?.type === 'unknown');
  assert.equal(unknown.reason, 'external_unknown');
  const replacement = bus.dispatch({ query: 'unknown', source: 'tool_call', turnNo: 11 });
  assert.notEqual(replacement.taskId, handle.taskId);
});

test('R4.2 a failed unknown write leaves local phase and lifecycle unchanged', async (t) => {
  const ledger = createMemoryLedger();
  const clock = new VirtualClock();
  const proxied = ledgerProxy(ledger, {
    markUnknown: () => { throw new Error('unknown append failed'); },
  });
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const bus = new BackgroundTaskBus({
    ledger: proxied,
    clock,
    asyncTimeoutMs: 10,
    runner: {
      async execute() {
        return { text: '', asyncDispatched: true, asyncTargetId: 'timeout-target' };
      },
    },
    onReport: () => {},
    onLifecycle: (event) => { lifecycle.push(event); },
  });
  t.after(() => { bus.dispose(); ledger.close(); });
  const handle = bus.dispatch({ query: 'timeout', source: 'tool_call' });
  await settleWorker();
  const before = handle.state();
  assert.equal(clock.pending, 1);
  await clock.runUntil(10);
  assert.equal(handle.state(), before);
  assert.notEqual(handle.state(), 'unknown');
  assert.equal(lifecycle.some((event) => event.type === 'unknown'), false);
  assert.equal(clock.pending, 0);
});

test('R4.2 committed cancellation converges queued and handed-off local tasks', async (t) => {
  await t.test('queued task', (t) => {
    const ledger = createMemoryLedger();
    const lifecycle: BackgroundTaskLifecycleEvent[] = [];
    const bus = new BackgroundTaskBus({
      ledger,
      runner: { async execute() { return { text: '' }; } },
      onReport: () => {},
      onLifecycle: (event) => { lifecycle.push(event); },
    });
    t.after(() => { bus.dispose(); ledger.close(); });
    const queued = bus.dispatch({ query: 'queued cancel', source: 'tool_call' });
    assert.ok(queued.attemptId);
    ledger.requestCancel(queued.taskId, queued.attemptId, 'external_stop');
    ledger.confirmCancelled(queued.taskId, queued.attemptId, 'external_stop');
    assert.equal(queued.state(), 'cancelled');
    assert.ok(lifecycle.some((event) => event.type === 'cancelled' && event.reason === 'external_stop'));
  });

  await t.test('handed-off task', async (t) => {
    const ledger = createMemoryLedger();
    const lifecycle: BackgroundTaskLifecycleEvent[] = [];
    const clock = new VirtualClock();
    const bus = new BackgroundTaskBus({
      ledger,
      clock,
      asyncTimeoutMs: 10_000,
      runner: {
        async execute() {
          return { text: '', asyncDispatched: true, asyncTargetId: 'handed-cancel' };
        },
      },
      onReport: () => {},
      onLifecycle: (event) => { lifecycle.push(event); },
    });
    t.after(() => { bus.dispose(); ledger.close(); });
    const handed = bus.dispatch({ query: 'handed cancel', source: 'tool_call', turnNo: 22 });
    await settleWorker();
    assert.equal(handed.state(), 'running');
    assert.equal(clock.pending, 1);
    assert.ok(handed.attemptId);
    ledger.requestCancel(handed.taskId, handed.attemptId, 'external_stop');
    ledger.confirmCancelled(handed.taskId, handed.attemptId, 'external_stop');
    assert.equal(handed.state(), 'cancelled');
    assert.equal(clock.pending, 0);
    assert.ok(lifecycle.some((event) => event.type === 'cancelled' && event.reason === 'external_stop'));
    const replacement = bus.dispatch({ query: 'handed cancel again', source: 'tool_call', turnNo: 22 });
    assert.notEqual(replacement.taskId, handed.taskId);
  });
});

test('R4.2 dispose detaches the bus from later ledger commits', (t) => {
  const ledger = createMemoryLedger();
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { return { text: '' }; } },
    onReport: () => {},
    onLifecycle: (event) => { lifecycle.push(event); },
  });
  const unknown = ledger.create({ query: 'disposed unknown', source: 'tool_call', silent: true });
  ledger.start(unknown.taskId, unknown.attemptId);
  const cancelled = ledger.create({ query: 'disposed cancel', source: 'tool_call', silent: true });
  const beforeDispose = lifecycle.length;
  bus.dispose();
  ledger.markUnknown(unknown.taskId, unknown.attemptId, 'after_dispose');
  ledger.requestCancel(cancelled.taskId, cancelled.attemptId, 'after_dispose');
  ledger.confirmCancelled(cancelled.taskId, cancelled.attemptId, 'after_dispose');
  assert.equal(lifecycle.length, beforeDispose);
  ledger.close();
  t.after(() => { bus.dispose(); });
});

test('R4.2 native cancellation resolves an external continuation retry through the shared ledger', async (t) => {
  const observed: Array<{ readonly accepted: boolean; readonly state: string | undefined }> = [];
  for (const failConfirm of [false, true]) {
    const ledger = createMemoryLedger();
    const childId = failConfirm ? 'child-confirm-fails' : 'child-cancel';
    let failWrite = false;
    const proxied = failConfirm
      ? ledgerProxy(ledger, {
        confirmCancelled: (taskId: string, attemptId: string, reason?: string, atMs?: number) => {
          if (failWrite) throw new Error('confirm failed');
          return ledger.confirmCancelled(taskId, attemptId, reason, atMs);
        },
      })
      : ledger;
    const bus = new BackgroundTaskBus({
      ledger: proxied,
      runner: {
        async execute() {
          return {
            text: '',
            asyncDispatched: true,
            asyncTargetId: childId,
            asyncChildId: childId,
            asyncParentSessionId: `parent-${childId}`,
            asyncDshSessionId: `session-${childId}`,
            asyncKind: 'continuable_subagent',
          };
        },
      },
      onReport: () => {},
    });
    t.after(() => { bus.dispose(); ledger.close(); });
    const first = bus.dispatch({ query: `query-${childId}`, source: 'tool_call' });
    await settleWorker();
    assert.equal(first.state(), 'running');
    assert.ok(first.attemptId);
    assert.equal(bus.settleNativeExecution({
      targetId: childId,
      kind: 'continuable_subagent',
      status: 'completed',
      detail: 'attempt one completed',
    }), true);
    assert.equal(ledger.get(first.taskId)?.attempts[0]?.state, 'completed');

    const ref = { taskId: first.taskId, attemptId: first.attemptId };
    const next = ledger.retry(ref.taskId, 'continue');
    ledger.start(next.taskId, next.attemptId);
    const previousBinding = ledger.get(ref.taskId)?.attempts
      .find((attempt) => attempt.attemptId === next.attemptId)?.binding;
    assert.ok(previousBinding);
    ledger.bindHandoff(next.taskId, next.attemptId, {
      ...previousBinding,
      delegated: true,
    });
    assert.equal(ledger.get(ref.taskId)?.attempts.length, 2);
    failWrite = true;
    const event: HostCancelledEvent = {
      targetId: childId,
      kind: 'continuable_subagent',
      reason: 'host_stopped',
    };
    const accepted = bus.cancelNativeExecution(event);
    const active = ledger.get(ref.taskId)?.attempts.find((attempt) => attempt.attemptId === next.attemptId);
    observed.push({ accepted, state: active?.state });
  }
  assert.deepEqual(observed, [
    { accepted: true, state: 'cancelled' },
    { accepted: true, state: 'unknown' },
  ]);
});

test('R4.3 committed retry, start, unknown, and cancellation events update Live projection and Omni snapshots', async (t) => {
  await t.test('continuation retry projection follows committed retry and start events', async (t) => {
    const fixture = createLiveResumeFixture('live-retry', 'child-live-retry');
    t.after(() => { fixture.orchestrator.dispose(); fixture.ledger.close(); });
    const beforeSnapshots = fixture.snapshots.length;
    const retry = await fixture.orchestrator.retryBackgroundTask(fixture.ref.taskId, 'continue');
    assert.equal(retry.outcome, 'continuing');
    assert.equal(fixture.ledger.get(fixture.ref.taskId)?.attempts.length, 2);
    const attemptId = fixture.ledger.get(fixture.ref.taskId)?.activeAttemptId;
    assert.ok(attemptId);
    const attempt = fixture.ledger.get(fixture.ref.taskId)?.attempts
      .find((entry) => entry.attemptId === attemptId);
    assert.equal(attempt?.state, 'running');
    assert.equal(attempt?.binding?.delegated, true);
    assert.equal(projectedTask(fixture.orchestrator, fixture.ref.taskId).attemptId, attemptId);
    assert.equal(projectedTask(fixture.orchestrator, fixture.ref.taskId).state, 'running');
    assert.ok(fixture.snapshots.length > beforeSnapshots);
  });

  await t.test('native cancellation projects cancelled after the committed event', async (t) => {
    const fixture = createLiveResumeFixture('live-cancel', 'child-live-cancel');
    t.after(() => { fixture.orchestrator.dispose(); fixture.ledger.close(); });
    await fixture.orchestrator.retryBackgroundTask(fixture.ref.taskId, 'continue');
    const attemptId = fixture.ledger.get(fixture.ref.taskId)?.activeAttemptId;
    assert.ok(attemptId);
    assert.ok(fixture.handlers.nativeCancelled);
    const beforeSnapshots = fixture.snapshots.length;
    fixture.handlers.nativeCancelled({
      targetId: 'child-live-cancel',
      kind: 'continuable_subagent',
      reason: 'host_stopped',
    });
    assert.equal(fixture.ledger.get(fixture.ref.taskId)?.attempts
      .find((attempt) => attempt.attemptId === attemptId)?.state, 'cancelled');
    assert.equal(projectedTask(fixture.orchestrator, fixture.ref.taskId).state, 'cancelled');
    assert.ok(fixture.snapshots.length > beforeSnapshots);
  });

  await t.test('failed cancellation confirmation projects unknown after its committed event', async (t) => {
    const fixture = createLiveResumeFixture('live-cancel-unknown', 'child-live-unknown');
    t.after(() => { fixture.orchestrator.dispose(); fixture.ledger.close(); });
    await fixture.orchestrator.retryBackgroundTask(fixture.ref.taskId, 'continue');
    const attemptId = fixture.ledger.get(fixture.ref.taskId)?.activeAttemptId;
    assert.ok(attemptId);
    fixture.setFailConfirm(true);
    assert.ok(fixture.handlers.nativeCancelled);
    fixture.handlers.nativeCancelled({
      targetId: 'child-live-unknown',
      kind: 'continuable_subagent',
      reason: 'host_stopped',
    });
    assert.equal(fixture.ledger.get(fixture.ref.taskId)?.attempts
      .find((attempt) => attempt.attemptId === attemptId)?.state, 'unknown');
    assert.equal(projectedTask(fixture.orchestrator, fixture.ref.taskId).state, 'unknown');
  });

  await t.test('dispose unsubscribes ledger listeners and stops later projection updates', async (t) => {
    const fixture = createLiveResumeFixture('live-dispose', 'child-live-dispose');
    const beforeSnapshots = fixture.snapshots.length;
    fixture.orchestrator.dispose();
    assert.equal(fixture.counts.subscriptions, 2);
    assert.equal(fixture.counts.unsubscriptions, fixture.counts.subscriptions);
    fixture.ledger.markUnknown(fixture.queued.taskId, fixture.queued.attemptId, 'after_dispose');
    assert.equal(projectedTask(fixture.orchestrator, fixture.queued.taskId).state, 'queued');
    assert.equal(fixture.snapshots.length, beforeSnapshots);
    fixture.ledger.close();
    t.after(() => { fixture.orchestrator.dispose(); });
  });
});

test('R4.3 source keeps ledger subscription and removes duplicate transition paths', () => {
  const busSource = readFileSync(new URL('../src/background-task-bus.ts', import.meta.url), 'utf8');
  const liveSource = readFileSync(new URL('../src/pipelines/live-orchestrator.ts', import.meta.url), 'utf8');
  const ledgerSource = readFileSync(new URL('../src/background-task-ledger-v2.ts', import.meta.url), 'utf8');
  assert.equal(/tryRecordUnknown/u.test(busSource), false, 'bus source has no tryRecordUnknown path');
  assert.equal(/private\s+onNativeCancelled\s*\(/u.test(liveSource), false, 'Live has no duplicate native-cancel handler');
  assert.equal(/onRetryStarted\s*:/u.test(liveSource), false, 'Live retry projection comes from ledger events');

  const interfaceStart = ledgerSource.indexOf('export interface BackgroundTaskLedgerV2');
  const interfaceEnd = ledgerSource.indexOf('\n}', interfaceStart);
  assert.ok(interfaceStart >= 0 && interfaceEnd > interfaceStart);
  assert.match(ledgerSource.slice(interfaceStart, interfaceEnd), /subscribe\s*\(/u);

  const implementationStart = ledgerSource.indexOf('export class InMemoryBackgroundTaskLedgerV2');
  const implementationEnd = ledgerSource.indexOf('export class FileBackgroundTaskLedgerV2', implementationStart);
  assert.ok(implementationStart >= 0 && implementationEnd > implementationStart);
  assert.match(ledgerSource.slice(implementationStart, implementationEnd), /subscribe\s*\(/u);
});
