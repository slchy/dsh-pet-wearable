import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import {
  BackgroundTaskBus,
  type BackgroundTaskHandle,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  type LedgerV2Event,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-ledger-bridge.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type { AgentAnnouncer, AgentProvider, AgentReplyView, BackgroundTaskReport } from '../src/providers.ts';
import type { HostCancelledEvent, HostSettledEvent } from '../src/session/types.ts';
import {
  describeUnboundHostEvent,
  UNBOUND_HOST_EVENT_INBOX_CAPACITY,
  UnboundHostEventInbox,
  type UnboundHostEvent,
} from '../src/unbound-host-event-inbox.ts';

type TaskKey = { readonly taskId: string; readonly attemptId: string };
type RunnerReply = Awaited<ReturnType<BackgroundTaskRunner['execute']>>;

interface LedgerFixture {
  readonly file: string;
  readonly ledger: FileBackgroundTaskLedgerV2;
}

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

async function flushCallbacks(): Promise<void> {
  await setImmediate();
  await setImmediate();
}

function openLedger(t: TestContext, name: string): LedgerFixture {
  const directory = mkdtempSync(join(tmpdir(), `slice-r1-${name}-`));
  const file = join(directory, 'tasks.jsonl');
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: `slice-r1-${name}` });
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { file, ledger };
}

function makeBus(
  t: TestContext,
  ledger: FileBackgroundTaskLedgerV2,
  runner: BackgroundTaskRunner,
  reports: BackgroundTaskReport[] = [],
  logs: string[] = [],
): BackgroundTaskBus {
  const bus = new BackgroundTaskBus({
    ledger,
    runner,
    onReport: (report) => { reports.push(report); },
    log: (line) => { logs.push(line); },
  });
  t.after(() => { bus.dispose(); });
  return bus;
}

function keyOf(handle: BackgroundTaskHandle): TaskKey {
  assert.ok(handle.attemptId, '带账本的任务必须有 attemptId');
  return { taskId: handle.taskId, attemptId: handle.attemptId };
}

function attemptOf(ledger: FileBackgroundTaskLedgerV2, key: TaskKey) {
  const attempt = ledger.get(key.taskId)?.attempts.find((item) => item.attemptId === key.attemptId);
  assert.ok(attempt, `账本缺少 ${key.taskId}:${key.attemptId}`);
  return attempt;
}

function settled(targetId: string, status: HostSettledEvent['status'] = 'completed'): HostSettledEvent {
  return { targetId, kind: 'job', status };
}

function cancelled(targetId: string, reason = 'host cancellation'): HostCancelledEvent {
  return { targetId, kind: 'job', reason };
}

function asyncReply(targetId: string): RunnerReply {
  return {
    text: '[ASYNC]',
    speech: '[ASYNC]',
    asyncDispatched: true,
    asyncTargetId: targetId,
    asyncKind: 'job',
  };
}

function resultEnvelope(key: TaskKey, body: string): string {
  return [
    '【TASK_RESULT】',
    `taskId=${key.taskId}`,
    `attemptId=${key.attemptId}`,
    'childId=fixture-child',
    `body=${body}`,
  ].join('\n');
}

function ledgerEvents(file: string): LedgerV2Event[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trimEnd().split(/\r?\n/u)
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as LedgerV2Event);
}

function announcement(targetId: string, rawText: string): UnboundHostEvent {
  return { type: 'announcement', targetId, rawText };
}

function cascadeReply(targetId: string, kind: 'job' | 'continuable_subagent' = 'job'): AgentReplyView {
  return {
    text: '[ASYNC]',
    speech: '[ASYNC]',
    asyncDispatched: true,
    asyncTargetId: targetId,
    asyncKind: kind,
    ...(kind === 'continuable_subagent' ? { asyncChildId: targetId } : {}),
  };
}

function makeTurn(text: string) {
  return {
    no: asTurnNo(1),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
  };
}

async function runLiveTurn(host: LiveOrchestrator, text: string): Promise<void> {
  for await (const _event of host.toEngine().respond(makeTurn(text), new AbortController().signal)) {
    // Drain the normal engine entry point so fallback and handoff effects complete.
  }
}

function captureHostCallbacks(): {
  announce: AgentAnnouncer | null;
  settled: ((event: HostSettledEvent) => void) | null;
  cancelled: ((event: HostCancelledEvent) => void) | null;
} {
  return { announce: null, settled: null, cancelled: null };
}

test('UnboundHostEventInbox rejects incomplete identities and keeps the first event for each key', () => {
  const duplicates: UnboundHostEvent[] = [];
  const inbox = new UnboundHostEventInbox({ onDuplicate: (event) => { duplicates.push(event); } });
  assert.equal(inbox.stage({ type: 'settled', event: { targetId: '  ', kind: 'job', status: 'completed' } }), false);
  assert.equal(inbox.stage({ type: 'cancelled', event: { targetId: '', kind: 'job', reason: 'empty' } }), false);
  assert.equal(inbox.stage({ type: 'announcement', taskId: 'task-without-attempt', rawText: 'no key' }), false);
  assert.equal(inbox.stage({ type: 'announcement', taskId: ' ', attemptId: '\t', rawText: 'blank identity' }), false);
  assert.equal(inbox.size, 0);

  const firstSettled: UnboundHostEvent = {
    type: 'settled', event: { targetId: 'target-one', kind: 'job', status: 'completed', detail: 'first detail' },
  };
  const laterSettled: UnboundHostEvent = {
    type: 'settled', event: { targetId: 'target-one', kind: 'job', status: 'failed', detail: 'second detail' },
  };
  const firstAnnouncement: UnboundHostEvent = {
    type: 'announcement', taskId: 'task-one', attemptId: 'attempt-one', targetId: 'target-one', rawText: 'first body',
  };
  const duplicateAnnouncement: UnboundHostEvent = {
    type: 'announcement', taskId: 'task-one', attemptId: 'attempt-one', targetId: 'other-target', rawText: 'second body',
  };
  assert.equal(inbox.stage(firstSettled), true);
  assert.equal(inbox.stage(laterSettled), false);
  assert.equal(inbox.stage(firstAnnouncement), true);
  assert.equal(inbox.stage(duplicateAnnouncement), false);
  const firstCancelled: UnboundHostEvent = {
    type: 'cancelled', event: { targetId: 'target-one', kind: 'job', reason: 'first reason' },
  };
  const duplicateCancelled: UnboundHostEvent = {
    type: 'cancelled', event: { targetId: 'target-one', kind: 'job', reason: 'later reason' },
  };
  const firstTargetOnly = announcement('target-only', 'first target body');
  const duplicateTargetOnly = announcement('target-only', 'later target body');
  assert.equal(inbox.stage(firstCancelled), true);
  assert.equal(inbox.stage(duplicateCancelled), false);
  assert.equal(inbox.stage(firstTargetOnly), true);
  assert.equal(inbox.stage(duplicateTargetOnly), false);
  assert.deepEqual(duplicates, [laterSettled, duplicateAnnouncement, duplicateCancelled, duplicateTargetOnly]);
  assert.deepEqual(inbox.drainFor({
    taskId: 'task-one', attemptId: 'attempt-one', kind: 'job', targetId: 'target-one',
  }), [firstSettled, firstAnnouncement, firstCancelled]);
  assert.deepEqual(inbox.drainFor({ targetId: 'target-only' }), [firstTargetOnly]);
  assert.equal(inbox.size, 0);
});

test('UnboundHostEventInbox uses a default capacity of 64 and evicts the oldest entry', () => {
  const evicted: UnboundHostEvent[] = [];
  const inbox = new UnboundHostEventInbox({ onEvict: (event) => { evicted.push(event); } });
  const entries = Array.from({ length: UNBOUND_HOST_EVENT_INBOX_CAPACITY + 1 }, (_, index) =>
    announcement(`target-${index}`, `body-${index}`));
  for (const entry of entries) assert.equal(inbox.stage(entry), true);
  assert.equal(inbox.size, 64);
  assert.deepEqual(evicted, [entries[0]]);
  assert.deepEqual(inbox.drainFor({ targetId: 'target-0' }), []);
  const retained: UnboundHostEvent[] = [];
  for (let index = 1; index < entries.length; index += 1) {
    retained.push(...inbox.drainFor({ targetId: `target-${index}` }));
  }
  assert.deepEqual(retained, entries.slice(1));

  for (const capacity of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const fallback = new UnboundHostEventInbox({ capacity });
    for (const entry of entries) assert.equal(fallback.stage(entry), true);
    assert.equal(fallback.size, 64, `capacity=${String(capacity)} must use the default limit`);
  }
});

test('UnboundHostEventInbox drains exact identities in FIFO order and drops by the same match rules', () => {
  const dropped: Array<{ event: UnboundHostEvent; reason: string }> = [];
  const inbox = new UnboundHostEventInbox({
    onDrop: (event, reason) => { dropped.push({ event, reason }); },
  });
  const first = announcement('target-a', 'unbound first');
  const wrongKind: UnboundHostEvent = {
    type: 'settled', event: { targetId: 'target-a', kind: 'continuable_subagent', status: 'completed' },
  };
  const wrongKindCancelled: UnboundHostEvent = {
    type: 'cancelled', event: { targetId: 'target-a', kind: 'continuable_subagent', reason: 'wrong kind' },
  };
  const identityWithWrongTarget: UnboundHostEvent = {
    type: 'announcement', taskId: 'task-a', attemptId: 'attempt-a', targetId: 'wrong-target', rawText: 'identity match',
  };
  const matchingSettled: UnboundHostEvent = {
    type: 'settled', event: { targetId: 'target-a', kind: 'job', status: 'completed' },
  };
  const matchingCancelled: UnboundHostEvent = {
    type: 'cancelled', event: { targetId: 'target-a', kind: 'job', reason: 'cancelled' },
  };
  const wrongAttempt: UnboundHostEvent = {
    type: 'announcement', taskId: 'task-a', attemptId: 'attempt-b', targetId: 'target-a', rawText: 'wrong attempt',
  };
  for (const entry of [
    first, wrongKind, wrongKindCancelled, identityWithWrongTarget, matchingSettled, matchingCancelled, wrongAttempt,
  ]) {
    assert.equal(inbox.stage(entry), true);
  }

  assert.deepEqual(inbox.drainFor({
    taskId: 'task-a', attemptId: 'attempt-a', kind: 'job', targetId: 'target-a',
  }), [first, identityWithWrongTarget, matchingSettled, matchingCancelled]);
  assert.equal(inbox.size, 3);
  assert.deepEqual(inbox.dropFor({ taskId: 'task-a', attemptId: 'attempt-b', targetId: 'target-a' }, 'wrong attempt'), 1);
  assert.deepEqual(inbox.dropFor({ kind: 'continuable_subagent', targetId: 'target-a' }, 'wrong kind'), 2);
  assert.deepEqual(dropped, [
    { event: wrongAttempt, reason: 'wrong attempt' },
    { event: wrongKind, reason: 'wrong kind' },
    { event: wrongKindCancelled, reason: 'wrong kind' },
  ]);
  assert.equal(inbox.size, 0);

  const droppedInFifoOrder: UnboundHostEvent[] = [];
  const fifoInbox = new UnboundHostEventInbox({ onDrop: (event) => { droppedInFifoOrder.push(event); } });
  const fifoSettled: UnboundHostEvent = {
    type: 'settled', event: { targetId: 'target-drop', kind: 'job', status: 'completed' },
  };
  const fifoAnnouncement = announcement('target-drop', 'unbound drop');
  const fifoCancelled: UnboundHostEvent = {
    type: 'cancelled', event: { targetId: 'target-drop', kind: 'job', reason: 'drop' },
  };
  for (const entry of [fifoSettled, fifoAnnouncement, fifoCancelled]) assert.equal(fifoInbox.stage(entry), true);
  assert.equal(fifoInbox.dropFor({ kind: 'job', targetId: 'target-drop' }, 'batch'), 3);
  assert.deepEqual(droppedInFifoOrder, [fifoSettled, fifoAnnouncement, fifoCancelled]);
});

test('UnboundHostEventInbox clear reports FIFO drops only when a reason is supplied', () => {
  const dropped: Array<{ event: UnboundHostEvent; reason: string }> = [];
  const inbox = new UnboundHostEventInbox({ onDrop: (event, reason) => { dropped.push({ event, reason }); } });
  const entries = [announcement('target-a', 'first'), announcement('target-b', 'second')];
  for (const entry of entries) assert.equal(inbox.stage(entry), true);
  assert.equal(inbox.clear(), 2);
  assert.deepEqual(dropped, []);
  assert.equal(inbox.size, 0);

  for (const entry of entries) assert.equal(inbox.stage(entry), true);
  assert.equal(inbox.clear('disposed'), 2);
  assert.deepEqual(dropped, entries.map((event) => ({ event, reason: 'disposed' })));
  assert.equal(inbox.size, 0);
});

test('describeUnboundHostEvent includes routing identity and never includes announcement text', () => {
  const secret = 'private-result-body-do-not-log';
  const events: UnboundHostEvent[] = [
    { type: 'settled', event: { targetId: 'settled-id', kind: 'job', status: 'completed', detail: secret } },
    { type: 'cancelled', event: { targetId: 'cancelled-id', kind: 'continuable_subagent', reason: secret } },
    { type: 'announcement', taskId: 'task-id', attemptId: 'attempt-id', targetId: 'announce-id', rawText: secret },
    { type: 'announcement', targetId: 'unbound-id', rawText: secret },
  ];
  const descriptions = events.map(describeUnboundHostEvent);
  assert.match(descriptions[0] ?? '', /settled/u);
  assert.match(descriptions[0] ?? '', /settled-id/u);
  assert.match(descriptions[1] ?? '', /cancelled/u);
  assert.match(descriptions[1] ?? '', /cancelled-id/u);
  assert.match(descriptions[2] ?? '', /task-id/u);
  assert.match(descriptions[2] ?? '', /attempt-id/u);
  assert.match(descriptions[2] ?? '', /announce-id/u);
  assert.match(descriptions[3] ?? '', /unbound-id/u);
  for (const description of descriptions) {
    assert.equal(description.includes(secret), false);
    assert.equal(description.includes('completed'), false);
    assert.equal(description.includes('continuable_subagent'), false);
  }
});

test('BackgroundTaskBus ignores idle events and replays a running-local settlement before one announcement', async (t) => {
  const { file, ledger } = openLedger(t, 'bus-fifo');
  const reports: BackgroundTaskReport[] = [];
  const logs: string[] = [];
  let finish!: (reply: RunnerReply) => void;
  const runnerReply = new Promise<RunnerReply>((resolve) => { finish = resolve; });
  const bus = makeBus(t, ledger, { execute: () => runnerReply }, reports, logs);

  assert.equal(bus.settleNativeExecution(settled('idle-settled')), false);
  assert.equal(bus.cancelNativeExecution(cancelled('idle-cancelled')), false);
  bus.ingestExternalAnnouncement('idle announcement must disappear', 'happy', undefined, 'idle-announcement');
  for (const targetId of ['idle-settled', 'idle-cancelled', 'idle-announcement']) {
    const idleHandle = bus.adoptDispatched(
      { source: 'tool_call', query: `idle target reuse ${targetId}` },
      { asyncTargetId: targetId, asyncKind: 'job' },
    );
    assert.equal(idleHandle.state(), 'running');
    assert.equal(attemptOf(ledger, keyOf(idleHandle)).state, 'running');
  }
  assert.deepEqual(ledger.outbox.listAll(), []);

  const running = bus.dispatch({ source: 'tool_call', query: 'running local early result' });
  await flushCallbacks();
  const key = keyOf(running);
  assert.equal(running.state(), 'running');
  assert.equal(bus.settleNativeExecution(settled('early-job', 'failed')), false);
  bus.ingestExternalAnnouncement(resultEnvelope(key, 'one final answer'), 'happy', undefined, 'early-job');
  finish(asyncReply('early-job'));
  await flushCallbacks();

  assert.equal(running.state(), 'failed');
  assert.equal(attemptOf(ledger, key).state, 'failed');
  assert.equal(attemptOf(ledger, key).result?.status, 'failed');
  assert.equal(attemptOf(ledger, key).result?.speech, undefined);
  assert.deepEqual(ledger.outbox.listPending().map((item) => item.payload.speech), ['one final answer']);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, 'one final answer');
  assert.deepEqual(ledgerEvents(file).filter((event) => event.taskId === key.taskId).map((event) => event.type), [
    'task.created', 'attempt.started', 'attempt.handoff', 'attempt.result', 'announce.enqueued',
  ]);
});

test('BackgroundTaskBus replays early cancellation first and refuses later settlement and speech', async (t) => {
  const { ledger } = openLedger(t, 'bus-cancel');
  const reports: BackgroundTaskReport[] = [];
  let finish!: (reply: RunnerReply) => void;
  const runnerReply = new Promise<RunnerReply>((resolve) => { finish = resolve; });
  const bus = makeBus(t, ledger, { execute: () => runnerReply }, reports);
  const handle = bus.dispatch({ source: 'tool_call', query: 'cancelled early target' });
  await flushCallbacks();
  const key = keyOf(handle);

  assert.equal(bus.cancelNativeExecution(cancelled('cancel-first')), false);
  assert.equal(bus.settleNativeExecution(settled('cancel-first')), false);
  bus.ingestExternalAnnouncement(resultEnvelope(key, 'cancelled answer must not escape'), 'happy', undefined, 'cancel-first');
  finish(asyncReply('cancel-first'));
  await flushCallbacks();

  assert.equal(handle.state(), 'cancelled');
  assert.equal(attemptOf(ledger, key).state, 'cancelled');
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.deepEqual(reports, []);
});

test('BackgroundTaskBus clears synchronous-round events before a later task reuses the target', async (t) => {
  const { ledger } = openLedger(t, 'bus-sync');
  let firstFinish!: (reply: RunnerReply) => void;
  const firstReply = new Promise<RunnerReply>((resolve) => { firstFinish = resolve; });
  const second = deferred<RunnerReply>();
  let call = 0;
  const bus = makeBus(t, ledger, {
    execute: () => {
      call += 1;
      return call === 1 ? firstReply : second.promise;
    },
  });

  const synchronous = bus.dispatch({ source: 'tool_call', query: 'sync shell call' });
  await flushCallbacks();
  assert.equal(bus.settleNativeExecution(settled('reused-target')), false);
  assert.equal(bus.cancelNativeExecution(cancelled('reused-target')), false);
  firstFinish({ text: 'synchronous shell result' });
  await flushCallbacks();
  assert.equal(synchronous.state(), 'completed');
  assert.deepEqual(ledger.outbox.listPending().map((item) => item.payload.speech), ['synchronous shell result']);

  const later = bus.dispatch({ source: 'tool_call', query: 'later async target' });
  await flushCallbacks();
  second.resolve(asyncReply('reused-target'));
  await flushCallbacks();
  assert.equal(later.state(), 'running');
  assert.equal(attemptOf(ledger, keyOf(later)).state, 'running');
  assert.deepEqual(ledger.outbox.listPending().map((item) => item.payload.speech), ['synchronous shell result']);

  bus.beginExternalHandoff();
  assert.equal(bus.settleNativeExecution(settled('untransferred-target')), false);
  bus.endExternalHandoff();
  const afterUntransferred = bus.adoptDispatched(
    { source: 'tool_call', query: 'untransferred target reuse' },
    { asyncTargetId: 'untransferred-target', asyncKind: 'job' },
  );
  assert.equal(afterUntransferred.state(), 'running');
  assert.equal(attemptOf(ledger, keyOf(afterUntransferred)).state, 'running');

  bus.endExternalHandoff();
  bus.beginExternalHandoff();
  assert.equal(bus.settleNativeExecution(settled('handoff-count-floor', 'failed')), false);
  const afterFloor = bus.adoptDispatched(
    { source: 'tool_call', query: 'handoff counter lower bound' },
    { asyncTargetId: 'handoff-count-floor', asyncKind: 'job' },
  );
  bus.endExternalHandoff();
  assert.equal(afterFloor.state(), 'failed');
  assert.equal(attemptOf(ledger, keyOf(afterFloor)).state, 'failed');
});

test('BackgroundTaskBus replays an identity-matched announcement to S6 when its target conflicts', async (t) => {
  const { ledger } = openLedger(t, 'bus-s6-review');
  const logs: string[] = [];
  const runnerReply = deferred<RunnerReply>();
  const bus = makeBus(t, ledger, { execute: () => runnerReply.promise }, [], logs);
  const handle = bus.dispatch({ source: 'tool_call', query: 'strict callback target check' });
  await flushCallbacks();
  const key = keyOf(handle);
  const privateBody = 'target-conflict body must not be accepted';

  bus.ingestExternalAnnouncement(resultEnvelope(key, privateBody), 'happy', undefined, 'wrong-target');
  runnerReply.resolve(asyncReply('bound-target'));
  await flushCallbacks();

  assert.equal(handle.state(), 'running');
  assert.equal(attemptOf(ledger, key).state, 'running');
  assert.equal(ledger.outbox.listAll().some((item) => item.payload.speech === privateBody), false);
  assert.ok(logs.some((line) => line.includes(key.taskId) && line.includes(key.attemptId) && line.includes('target 不匹配')));
  assert.equal(logs.some((line) => line.includes(privateBody)), false);
});

test('BackgroundTaskBus drops attempt-bound staged events on every running-local exit', async (t) => {
  for (const outcome of ['completed', 'failed', 'cancelled', 'unknown'] as const) {
    const { ledger } = openLedger(t, `bus-exit-${outcome}`);
    const reports: BackgroundTaskReport[] = [];
    const logs: string[] = [];
    const pending = deferred<RunnerReply>();
    const bus = makeBus(t, ledger, { execute: () => pending.promise }, reports, logs);
    const handle = bus.dispatch({ source: 'tool_call', query: `local ${outcome} exit` });
    await flushCallbacks();
    const key = keyOf(handle);
    const targetId = `local-exit-${outcome}`;
    const privateBody = `staged ${outcome} body must be dropped`;

    assert.equal(bus.settleNativeExecution(settled(targetId)), false);
    assert.equal(bus.cancelNativeExecution(cancelled(targetId)), false);
    bus.ingestExternalAnnouncement(resultEnvelope(key, privateBody), 'happy', undefined, targetId);

    if (outcome === 'completed') {
      pending.resolve({ text: 'synchronous completion' });
    } else if (outcome === 'failed') {
      pending.reject(new Error('fixture runner failure'));
    } else if (outcome === 'cancelled') {
      assert.equal(bus.cancelAll('fixture local cancellation'), true);
      pending.resolve({ text: 'late resolution after cancellation' });
    } else {
      pending.resolve({ text: '[ASYNC]', speech: '[ASYNC]', asyncDispatched: true });
    }
    await flushCallbacks();

    assert.equal(handle.state(), outcome);
    assert.equal(ledger.outbox.listAll().some((item) => item.payload.speech === privateBody), false);
    assert.equal(logs.some((line) => line.includes(privateBody)), false);
    assert.equal(reports.some((report) => report.summary === privateBody), false);
  }
});

test('BackgroundTaskBus external handoff replays unbound settlement and announcement, and cancellation suppresses later speech', async (t) => {
  const { ledger, file } = openLedger(t, 'bus-external');
  const reports: BackgroundTaskReport[] = [];
  const logs: string[] = [];
  const bus = makeBus(t, ledger, { async execute() { assert.fail('adoptDispatched must not run the local worker'); } }, reports, logs);

  bus.beginExternalHandoff();
  assert.equal(bus.settleNativeExecution(settled('external-complete', 'failed')), false);
  bus.ingestExternalAnnouncement('external phase-b result', 'happy', undefined, 'external-complete');
  const completed = bus.adoptDispatched(
    { source: 'tool_call', query: 'external completed task' },
    { asyncTargetId: 'external-complete', asyncKind: 'job' },
  );
  bus.endExternalHandoff();
  const completedKey = keyOf(completed);
  assert.equal(completed.state(), 'failed');
  assert.equal(attemptOf(ledger, completedKey).state, 'failed');
  assert.equal(attemptOf(ledger, completedKey).result?.status, 'failed');
  assert.equal(attemptOf(ledger, completedKey).result?.speech, undefined);
  assert.deepEqual(ledger.outbox.listPending().map((item) => item.payload.speech), ['external phase-b result']);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, 'external phase-b result');
  assert.deepEqual(ledgerEvents(file).filter((event) => event.taskId === completedKey.taskId).map((event) => event.type), [
    'task.created', 'attempt.started', 'attempt.handoff', 'attempt.result', 'announce.enqueued',
  ]);

  bus.beginExternalHandoff();
  assert.equal(bus.cancelNativeExecution(cancelled('external-cancel')), false);
  bus.ingestExternalAnnouncement('external cancelled speech must not escape', 'happy', undefined, 'external-cancel');
  const cancelledHandle = bus.adoptDispatched(
    { source: 'tool_call', query: 'external cancelled task' },
    { asyncTargetId: 'external-cancel', asyncKind: 'job' },
  );
  bus.endExternalHandoff();
  assert.equal(cancelledHandle.state(), 'cancelled');
  assert.equal(attemptOf(ledger, keyOf(cancelledHandle)).state, 'cancelled');
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);
  assert.equal(logs.some((line) => line.includes('external cancelled speech must not escape')), false);
});

test('BackgroundTaskBus drops staged identities on failed or missing external binding and clears on dispose', async (t) => {
  const { ledger } = openLedger(t, 'bus-drop');
  const logs: string[] = [];
  const bus = makeBus(t, ledger, { async execute() { return { text: '' }; } }, [], logs);
  const bind = t.mock.method(ledger, 'bindHandoff', () => { throw new Error('fixture bind failure'); });

  bus.beginExternalHandoff();
  assert.equal(bus.settleNativeExecution(settled('failed-bind-target')), false);
  bus.ingestExternalAnnouncement('secret failed-bind announcement', 'happy', undefined, 'failed-bind-target');
  const failed = bus.adoptDispatched(
    { source: 'tool_call', query: 'failed binding' },
    { asyncTargetId: 'failed-bind-target', asyncKind: 'job' },
  );
  bus.endExternalHandoff();
  assert.equal(bind.mock.callCount(), 1);
  assert.equal(failed.state(), 'unknown');
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.equal(logs.some((line) => line.includes('secret failed-bind announcement')), false);
  assert.ok(logs.some((line) => line.includes(failed.taskId) && line.includes(failed.attemptId ?? '')));

  bus.beginExternalHandoff();
  assert.equal(bus.settleNativeExecution(settled('orphan-target')), false);
  assert.equal(bus.cancelNativeExecution(cancelled('orphan-target')), false);
  bus.ingestExternalAnnouncement('secret missing-target announcement', 'happy', undefined, 'orphan-target');
  const missing = bus.adoptDispatched(
    { source: 'tool_call', query: 'missing target binding' },
    {},
  );
  bus.endExternalHandoff();
  assert.equal(missing.state(), 'unknown');
  assert.equal(logs.some((line) => line.includes('secret missing-target announcement')), false);
  assert.ok(logs.some((line) => line.includes('orphan-target')));
  assert.equal(ledger.outbox.listAll().length, 0);

  bus.beginExternalHandoff();
  bus.ingestExternalAnnouncement('secret disposed announcement', 'happy', undefined, 'disposed-target');
  const inbox = Object.values(bus).find((value): value is UnboundHostEventInbox =>
    value instanceof UnboundHostEventInbox);
  assert.ok(inbox, 'BackgroundTaskBus must own the shared unbound event inbox');
  assert.equal(inbox.size, 1);
  bus.dispose();
  assert.equal(inbox.size, 0);
  bus.beginExternalHandoff();
  assert.equal(bus.settleNativeExecution(settled('post-dispose-target')), false);
  assert.equal(inbox.size, 0);
  assert.equal(logs.some((line) => line.includes('secret disposed announcement')), false);
  assert.ok(logs.some((line) => line.includes('disposed-target')));
});

test('LiveOrchestrator replays early settled and cancelled events from fallbackDsh', async (t) => {
  for (const scenario of [
    { mode: 'settled' as const, targetId: 'live-settled-target', body: 'live early answer' },
    { mode: 'cancelled' as const, targetId: 'live-cancelled-target', body: 'live cancelled answer' },
  ]) {
    const { ledger } = openLedger(t, `live-${scenario.mode}`);
    const callbacks = captureHostCallbacks();
    const logs: string[] = [];
    const inner: AgentProvider = {
      name: 'fixture-live-host',
      sessionId: 'fixture-live-session',
      reply() {
        if (scenario.mode === 'settled') {
          callbacks.settled?.(settled(scenario.targetId, 'failed'));
          callbacks.announce?.(scenario.body, 'happy', { targetId: scenario.targetId });
        } else {
          callbacks.cancelled?.(cancelled(scenario.targetId));
          callbacks.settled?.(settled(scenario.targetId));
          callbacks.announce?.(scenario.body, 'happy', { targetId: scenario.targetId });
        }
        return Promise.resolve({
          text: '[ASYNC]', speech: '[ASYNC]', asyncDispatched: true,
          asyncTargetId: scenario.targetId, asyncKind: 'job',
        });
      },
      setAnnouncer(handler) { callbacks.announce = handler; },
      setNativeSettledHandler(handler) { callbacks.settled = handler; },
      setNativeCancelledHandler(handler) { callbacks.cancelled = handler; },
    };
    const host = new LiveOrchestrator({ inner, ledger, log: (line) => { logs.push(line); } });
    t.after(() => { host.dispose(); });
    await runLiveTurn(host, '请帮我查一下后台任务');

    const task = ledger.list()[0];
    assert.ok(task);
    const attempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    assert.ok(attempt);
    if (scenario.mode === 'settled') {
      assert.equal(attempt.state, 'failed');
      assert.equal(attempt.result?.status, 'failed');
      assert.equal(attempt.result?.speech, undefined);
      assert.deepEqual(ledger.outbox.listPending().map((item) => item.payload.speech), [scenario.body]);
    } else {
      assert.equal(attempt.state, 'cancelled');
      assert.deepEqual(ledger.outbox.listAll(), []);
    }
  }
});

test('LiveOrchestrator clears unrelated synchronous fallback events before a reused target is adopted', async (t) => {
  const { ledger } = openLedger(t, 'live-sync');
  const callbacks = captureHostCallbacks();
  const targetId = 'live-sync-reused-target';
  const inner: AgentProvider = {
    name: 'fixture-live-sync-host',
    reply() {
      callbacks.settled?.(settled(targetId));
      return Promise.resolve({ text: 'synchronous fallback result', speech: 'synchronous fallback result' });
    },
    setAnnouncer(handler) { callbacks.announce = handler; },
    setNativeSettledHandler(handler) { callbacks.settled = handler; },
    setNativeCancelledHandler(handler) { callbacks.cancelled = handler; },
  };
  const host = new LiveOrchestrator({ inner, ledger, log: () => {} });
  t.after(() => { host.dispose(); });
  await runLiveTurn(host, '请回答一个同步问题');

  const bus = (host as unknown as { bus: BackgroundTaskBus }).bus;
  const later = bus.adoptDispatched(
    { source: 'tool_call', query: 'reused target after sync fallback' },
    { asyncTargetId: targetId, asyncKind: 'job' },
  );
  assert.equal(later.state(), 'running');
  assert.equal(attemptOf(ledger, keyOf(later)).state, 'running');
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('CascadeLedgerBridge replays early settled and cancelled event sequences on first dispatch and retry', async (t) => {
  for (const branch of ['first', 'retry'] as const) {
    for (const mode of ['settled', 'cancelled'] as const) {
      const { file, ledger } = openLedger(t, `cascade-${branch}-${mode}`);
      const callbacks = captureHostCallbacks();
      const logs: string[] = [];
      const body = `cascade ${branch} ${mode} private body`;
      let retryTarget = `cascade-${branch}-${mode}-target`;
      const inner: AgentProvider = {
        name: 'fixture-cascade-host',
        sessionId: 'fixture-cascade-session',
        reply() {
          if (branch === 'retry') {
            const active = ledger.list()[0]?.activeAttemptId;
            const taskId = ledger.list()[0]?.taskId;
            assert.ok(active && taskId);
            retryTarget = `cascade-${branch}-${mode}-target`;
            if (mode === 'cancelled') callbacks.cancelled?.(cancelled(retryTarget));
            else callbacks.settled?.(settled(retryTarget, 'failed'));
            if (mode === 'cancelled') callbacks.settled?.(settled(retryTarget, 'failed'));
            callbacks.announce?.(body, 'happy', {
              taskId,
              attemptId: active,
              targetId: retryTarget,
            });
          }
          return Promise.resolve(cascadeReply(retryTarget));
        },
        setAnnouncer(handler) { callbacks.announce = handler; },
        setNativeSettledHandler(handler) { callbacks.settled = handler; },
        setNativeCancelledHandler(handler) { callbacks.cancelled = handler; },
      };
      const bridge = new CascadeLedgerBridge({ ledger, inner, log: (line) => { logs.push(line); } });
      t.after(() => { bridge.dispose(); });
      const output: string[] = [];
      bridge.setAnnouncer((speech) => { output.push(speech); });

      let key: TaskKey;
      if (branch === 'first') {
        const turn = bridge.beginTurn();
        key = turn;
        const reply = deferred<AgentReplyView>();
        bridge.settleAsync(turn, reply.promise, `first ${mode} query`);
        if (mode === 'cancelled') callbacks.cancelled?.(cancelled(retryTarget));
        else callbacks.settled?.(settled(retryTarget, 'failed'));
        if (mode === 'cancelled') callbacks.settled?.(settled(retryTarget, 'failed'));
        callbacks.announce?.(body, 'happy', {
          taskId: turn.taskId,
          attemptId: turn.attemptId,
          targetId: retryTarget,
        });
        reply.resolve(cascadeReply(retryTarget));
        await flushCallbacks();
      } else {
        const old = ledger.create({
          taskId: `cascade-retry-${mode}`,
          attemptId: `cascade-old-${mode}`,
          query: `retry ${mode} query`,
          source: 'early_rule',
          silent: false,
        });
        ledger.start(old.taskId, old.attemptId);
        ledger.bindHandoff(old.taskId, old.attemptId, {
          kind: 'job', asyncTargetId: retryTarget, delegated: true,
        });
        ledger.recordResult(old.taskId, old.attemptId, {
          attemptId: old.attemptId,
          status: 'failed',
          summary: 'prior attempt failed before retry',
        }, { enqueue: false });
        const outcome = await bridge.retry(old.taskId, 'explicit retry fixture');
        assert.equal(outcome.outcome, 'dispatched');
        const active = ledger.get(old.taskId)?.activeAttemptId;
        assert.ok(active);
        key = { taskId: old.taskId, attemptId: active };
      }

      const attempt = attemptOf(ledger, key);
      if (mode === 'settled') {
        assert.equal(attempt.state, 'failed');
        assert.deepEqual(ledger.outbox.listPending().map((item) => item.payload.speech), [body]);
        assert.deepEqual(output, [body]);
        assert.deepEqual(ledgerEvents(file).filter((event) => event.taskId === key.taskId).map((event) => event.type).slice(-2), [
          'attempt.result', 'announce.enqueued',
        ]);
      } else {
        assert.equal(attempt.state, 'cancelled', `${branch}/${mode} replay must preserve cancellation`);
        assert.equal(attempt.result, undefined);
        assert.deepEqual(ledger.outbox.listAll(), []);
        assert.deepEqual(output, []);
      }
      assert.equal(logs.some((line) => line.includes(body)), false);
    }
  }
});

test('CascadeLedgerBridge discards idle and synchronous-round settlements and redacts staged events on dispose', async (t) => {
  const { ledger } = openLedger(t, 'cascade-dispose');
  const callbacks = captureHostCallbacks();
  const logs: string[] = [];
  const targetId = 'cascade-reused-target';
  const inner: AgentProvider = {
    name: 'fixture-cascade-idle-host',
    reply() { return Promise.resolve(cascadeReply(targetId)); },
    setAnnouncer(handler) { callbacks.announce = handler; },
    setNativeSettledHandler(handler) { callbacks.settled = handler; },
    setNativeCancelledHandler(handler) { callbacks.cancelled = handler; },
  };
  const bridge = new CascadeLedgerBridge({ ledger, inner, log: (line) => { logs.push(line); } });
  t.after(() => { bridge.dispose(); });
  const output: string[] = [];
  bridge.setAnnouncer((speech) => { output.push(speech); });

  callbacks.settled?.(settled(targetId));
  const synchronousTurn = bridge.beginTurn();
  callbacks.settled?.(settled(targetId));
  bridge.settleAsync(synchronousTurn, Promise.resolve({ text: 'synchronous cascade answer', speech: 'synchronous cascade answer' }), 'synchronous reply');
  await flushCallbacks();
  assert.equal(ledger.get(synchronousTurn.taskId), undefined);

  const turn = bridge.beginTurn();
  const reply = deferred<AgentReplyView>();
  bridge.settleAsync(turn, reply.promise, 'idle settlement must not match a future turn');
  reply.resolve(cascadeReply(targetId));
  await flushCallbacks();
  assert.equal(attemptOf(ledger, turn).state, 'running');
  assert.deepEqual(ledger.outbox.listAll(), []);

  const stagedTurn = bridge.beginTurn();
  const pendingReply = deferred<AgentReplyView>();
  bridge.settleAsync(stagedTurn, pendingReply.promise, 'dispose staged result');
  callbacks.settled?.(settled('dispose-target'));
  callbacks.announce?.('secret cascade body on dispose', 'happy', {
    taskId: stagedTurn.taskId,
    attemptId: stagedTurn.attemptId,
    targetId: 'dispose-target',
  });
  bridge.dispose();
  pendingReply.resolve(cascadeReply('dispose-target'));
  await flushCallbacks();

  assert.equal(ledger.list().length, 1);
  assert.equal(logs.some((line) => line.includes('secret cascade body on dispose')), false);
  assert.ok(logs.some((line) => line.includes(stagedTurn.taskId) && line.includes(stagedTurn.attemptId)));
  assert.deepEqual(output, []);
});

test('CascadeLedgerBridge drops all early event kinds after a failed handoff write', async (t) => {
  const { ledger } = openLedger(t, 'cascade-bind-failure');
  const callbacks = captureHostCallbacks();
  const logs: string[] = [];
  const bind = t.mock.method(ledger, 'bindHandoff', () => { throw new Error('fixture bind failure'); });
  const inner: AgentProvider = {
    name: 'fixture-cascade-bind-failure-host',
    reply() { return Promise.resolve(cascadeReply('cascade-bind-failure-target')); },
    setAnnouncer(handler) { callbacks.announce = handler; },
    setNativeSettledHandler(handler) { callbacks.settled = handler; },
    setNativeCancelledHandler(handler) { callbacks.cancelled = handler; },
  };
  const bridge = new CascadeLedgerBridge({ ledger, inner, log: (line) => { logs.push(line); } });
  t.after(() => { bridge.dispose(); });
  const turn = bridge.beginTurn();
  const reply = deferred<AgentReplyView>();
  bridge.settleAsync(turn, reply.promise, 'bind failure must discard staged events');
  callbacks.settled?.(settled('cascade-bind-failure-target'));
  callbacks.cancelled?.(cancelled('cascade-bind-failure-target'));
  callbacks.announce?.('secret cascade bind-failure body', 'happy', {
    taskId: turn.taskId,
    attemptId: turn.attemptId,
    targetId: 'cascade-bind-failure-target',
  });

  reply.resolve(cascadeReply('cascade-bind-failure-target'));
  await flushCallbacks();

  assert.equal(bind.mock.callCount(), 1);
  assert.equal(ledger.get(turn.taskId)?.attempts[0]?.state, 'unknown');
  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.equal(logs.some((line) => line.includes('secret cascade bind-failure body')), false);
  assert.ok(logs.some((line) => line.includes(turn.taskId) && line.includes(turn.attemptId)));
});

test('BackgroundTaskBus silent handoff replays early native failure and no-ledger external handoff stages early target announcements', async (t) => {
  const { ledger } = openLedger(t, 'bus-silent-and-noleger');
  const reply = deferred<RunnerReply>();
  const lifecycle: string[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { execute: () => reply.promise },
    onReport: () => {},
    onLifecycle: (event) => { lifecycle.push(`${event.taskId}:${event.type}`); },
    log: () => {},
  });
  t.after(() => { bus.dispose(); });

  const silent = bus.dispatch({ source: 'memory_silent', query: 'silent memory write', silent: true });
  await flushCallbacks();
  const key = keyOf(silent);
  assert.equal(bus.settleNativeExecution(settled('silent-fail-target', 'failed')), false);
  reply.resolve(asyncReply('silent-fail-target'));
  await flushCallbacks();
  assert.equal(silent.state(), 'failed');
  assert.equal(attemptOf(ledger, key).state, 'failed');
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.ok(lifecycle.includes(`${key.taskId}:failed`));

  const legacyReports: BackgroundTaskReport[] = [];
  const legacyLedger = new InMemoryBackgroundTaskLedgerV2();
  const legacyBus = new BackgroundTaskBus({
    ledger: legacyLedger,
    runner: { async execute() { assert.fail('adoptDispatched must not run worker'); } },
    onReport: (report) => { legacyReports.push(report); },
    log: () => {},
  });
  t.after(() => { legacyBus.dispose(); legacyLedger.close(); });
  legacyBus.beginExternalHandoff();
  legacyBus.ingestExternalAnnouncement('early legacy target result', 'happy', undefined, 'legacy-early-target');
  assert.equal(legacyReports.length, 0, 'early announcement during external handoff must wait for adoptDispatched');
  const adopted = legacyBus.adoptDispatched(
    { source: 'tool_call', query: 'legacy external query' },
    { asyncTargetId: 'legacy-early-target', asyncKind: 'job' },
  );
  legacyBus.endExternalHandoff();
  assert.equal(adopted.state(), 'completed');
  assert.equal(legacyReports.length, 1);
  assert.equal(legacyReports[0]?.taskId, adopted.taskId);
  assert.equal(legacyReports[0]?.summary, 'early legacy target result');
});

test('CascadeLedgerBridge isolates concurrent awaiting turns by sequence and bridges early target-only Phase B speech', async (t) => {
  const { ledger } = openLedger(t, 'cascade-concurrent-seq');
  const callbacks = captureHostCallbacks();
  const inner: AgentProvider = {
    name: 'fixture-cascade-concurrent',
    reply() { return Promise.resolve({ text: 'unused', speech: 'unused' }); },
    setAnnouncer(handler) { callbacks.announce = handler; },
    setNativeSettledHandler(handler) { callbacks.settled = handler; },
    setNativeCancelledHandler(handler) { callbacks.cancelled = handler; },
  };
  const bridge = new CascadeLedgerBridge({ ledger, inner, log: () => {} });
  t.after(() => { bridge.dispose(); });
  const spoken: string[] = [];
  bridge.setAnnouncer((speech) => { spoken.push(speech); });

  const turnA = bridge.beginTurn();
  const replyA = deferred<AgentReplyView>();
  bridge.settleAsync(turnA, replyA.promise, 'earlier turn');
  callbacks.settled?.(settled('shared-target', 'failed'));

  const turnB = bridge.beginTurn();
  const replyB = deferred<AgentReplyView>();
  bridge.settleAsync(turnB, replyB.promise, 'later turn');

  replyB.resolve(cascadeReply('shared-target'));
  await flushCallbacks();
  assert.equal(attemptOf(ledger, turnB).state, 'running', 'earlier native event must not settle a turn started later');

  replyA.resolve({ text: 'sync turn A', speech: 'sync turn A' });
  await flushCallbacks();
  assert.equal(attemptOf(ledger, turnB).state, 'running');

  const turnC = bridge.beginTurn();
  const replyC = deferred<AgentReplyView>();
  bridge.settleAsync(turnC, replyC.promise, 'target-only phase-b');
  callbacks.settled?.(settled('phase-b-target', 'completed'));
  callbacks.announce?.('target-only phase-b speech', 'happy', { targetId: 'phase-b-target' });
  replyC.resolve(cascadeReply('phase-b-target'));
  await flushCallbacks();
  assert.equal(attemptOf(ledger, turnC).state, 'completed');
  assert.deepEqual(spoken, ['target-only phase-b speech']);
  assert.deepEqual(ledger.outbox.listPending().map((item) => item.payload.speech), ['target-only phase-b speech']);
});

test('R1 source structures contain no per-caller unbound staging fields or counters', () => {
  const sources = [
    new URL('../src/background-task-bus.ts', import.meta.url),
    new URL('../src/pipelines/live-orchestrator.ts', import.meta.url),
    new URL('../src/pipelines/cascade-ledger-bridge.ts', import.meta.url),
  ].map((path) => readFileSync(path, 'utf8'));
  const removedStructures = [
    'hasPendingExternalHandoff',
    'clearStagedNativeCancellationsIfIdle',
    'pendingCallback',
    'pendingNativeCancelled',
    'externalHandoffPending',
    'pendingNativeSettled',
  ];
  for (const source of sources) {
    for (const structure of removedStructures) {
      assert.equal(source.includes(structure), false, `${structure} must be removed from R1 callers`);
    }
  }
  const inboxSource = readFileSync(new URL('../src/unbound-host-event-inbox.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(inboxSource, /from\s+['"]node:/u, 'the inbox must remain usable in browser bundles');
});
