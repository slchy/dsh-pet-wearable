import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

import type { BackgroundTaskLifecycleEvent } from '../src/background-task-bus.ts';
import type { BackgroundTaskLedger, PersistedBackgroundTask } from '../src/background-task-ledger.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import type { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type { LiveSessionEvent } from '../src/pipelines/live-session-store.ts';
import type { AgentAudioAnswer, AgentProvider, BackgroundTaskReport } from '../src/providers.ts';

const TASK_ID = 'fixture-task';
const ATTEMPT_ID = 'attempt-current';
const DELIVERY_ID = 'fixture-task:attempt-current';
const QUERY = '帮我核对这份报告';
const SUMMARY = '报告核对完毕';
const LEGACY = { taskId: TASK_ID };
const DURABLE = { taskId: TASK_ID, attemptId: ATTEMPT_ID, deliveryId: DELIVERY_ID };
const ATTEMPT_ONLY = { taskId: TASK_ID, attemptId: ATTEMPT_ID };
const DELIVERY_ONLY = { taskId: TASK_ID, deliveryId: DELIVERY_ID };
const WRONG_DELIVERY = { ...DURABLE, deliveryId: 'fixture-task:attempt-old' };
const LEDGER_IDENTITY = { kind: 'ledger', ...DURABLE } as const;
const LEGACY_IDENTITY = { kind: 'legacy', ...LEGACY } as const;

interface TaskIdentityFields {
  readonly taskId?: unknown;
  readonly attemptId?: unknown;
  readonly deliveryId?: unknown;
}

type TaskIdentity =
  | { readonly kind: 'ledger'; readonly taskId: string; readonly attemptId: string; readonly deliveryId: string }
  | { readonly kind: 'legacy'; readonly taskId: string };

interface TaskIdentityExports {
  deliveryIdOf(taskId: string, attemptId: string): string;
  readTaskIdentity(fields: TaskIdentityFields): TaskIdentity | null;
  sameTaskIdentity(a: TaskIdentity, b: TaskIdentity | null): boolean;
}

async function loadIdentityExport<K extends keyof TaskIdentityExports>(name: K): Promise<TaskIdentityExports[K]> {
  const path: string = '../src/task-identity.ts';
  let imported: unknown;
  try {
    imported = await import(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND'
      && 'url' in error && error.url === new URL(path, import.meta.url).href)) {
      throw error;
    }
  }
  const module = imported as Partial<Record<keyof TaskIdentityExports, unknown>> | undefined;
  const fn = module?.[name];
  assert.equal(typeof fn, 'function', `${name} runtime export`);
  return fn as TaskIdentityExports[K];
}

async function loadStore() {
  const module = await import('../src/pipelines/live-session-store.ts');
  assert.equal(typeof module.initialLiveSessionState, 'function');
  assert.equal(typeof module.reduceLiveSession, 'function');
  return module;
}

async function loadOrchestrator() {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function');
  return module.LiveOrchestrator;
}

type BackgroundTaskReportIdentity = Pick<BackgroundTaskReport, 'taskId' | 'attemptId' | 'deliveryId'>;

function lifecycle(ids: BackgroundTaskReportIdentity, status: 'queued' | 'running') {
  return { type: 'task.lifecycle', ...ids, status, query: QUERY, source: 'tool_call' } as const;
}

function report(ids: BackgroundTaskReportIdentity): BackgroundTaskReport {
  return { ...ids, query: QUERY, source: 'tool_call', summary: SUMMARY };
}

function settlement(ids: BackgroundTaskReportIdentity) {
  return { type: 'announce.settled', ...ids, outcome: 'dropped' } as const;
}

function pendingTaskEvent() {
  return {
    type: 'task.seeded', ...DURABLE, source: 'tool_call', query: QUERY, summary: SUMMARY,
    state: 'completed', executed: true, delivered: 'pending',
  } as const satisfies LiveSessionEvent;
}

test('S20.1 formats delivery IDs and reads only complete ledger or legacy identities', async () => {
  const readTaskIdentity = await loadIdentityExport('readTaskIdentity');
  const deliveryIdOf = await loadIdentityExport('deliveryIdOf');
  assert.equal(deliveryIdOf(TASK_ID, ATTEMPT_ID), DELIVERY_ID);
  assert.equal(deliveryIdOf('another-task', 'another-attempt'), 'another-task:another-attempt');
  assert.deepEqual(readTaskIdentity(LEGACY), LEGACY_IDENTITY);
  assert.deepEqual(
    readTaskIdentity({ ...LEGACY, attemptId: undefined, deliveryId: undefined }), LEGACY_IDENTITY,
  );
  assert.deepEqual(readTaskIdentity(DURABLE), LEDGER_IDENTITY);
  assert.deepEqual(readTaskIdentity(ATTEMPT_ONLY), LEDGER_IDENTITY);
  assert.deepEqual(readTaskIdentity(DELIVERY_ONLY), LEDGER_IDENTITY);

  const malformed: readonly TaskIdentityFields[] = [
    {}, { attemptId: ATTEMPT_ID, deliveryId: DELIVERY_ID },
    { ...DURABLE, taskId: '' }, { ...DURABLE, attemptId: '' }, { ...DURABLE, deliveryId: '' },
    { ...DURABLE, taskId: 24 }, { ...DURABLE, attemptId: false }, { ...DURABLE, deliveryId: 24 },
    { ...DURABLE, attemptId: null }, { ...DURABLE, deliveryId: null },
    { taskId: TASK_ID, deliveryId: `${TASK_ID}:` },
    { ...DURABLE, deliveryId: 'another-task:attempt-current' }, WRONG_DELIVERY,
  ];
  for (const fields of malformed) {
    assert.equal(readTaskIdentity(fields), null, JSON.stringify(fields));
  }
});

test('S20.2 compares identity kind and all identity fields without wildcards', async () => {
  const sameTaskIdentity = await loadIdentityExport('sameTaskIdentity');
  assert.equal(sameTaskIdentity(LEGACY_IDENTITY, { ...LEGACY_IDENTITY }), true);
  assert.equal(sameTaskIdentity(LEDGER_IDENTITY, { ...LEDGER_IDENTITY }), true);
  assert.equal(sameTaskIdentity(LEGACY_IDENTITY, null), false);
  assert.equal(sameTaskIdentity(LEDGER_IDENTITY, null), false);
  assert.equal(sameTaskIdentity(LEGACY_IDENTITY, LEDGER_IDENTITY), false);
  assert.equal(sameTaskIdentity(LEDGER_IDENTITY, LEGACY_IDENTITY), false);
  assert.equal(sameTaskIdentity(LEGACY_IDENTITY, { ...LEGACY_IDENTITY, taskId: 'other-task' }), false);

  // Vary each field independently so comparing deliveryId alone cannot satisfy this test.
  const mismatches = [
    { ...LEDGER_IDENTITY, taskId: 'other-task' },
    { ...LEDGER_IDENTITY, attemptId: 'attempt-old' },
    { ...LEDGER_IDENTITY, deliveryId: 'fixture-task:attempt-old' },
  ];
  for (const identity of mismatches) {
    assert.equal(sameTaskIdentity(LEDGER_IDENTITY, identity), false, JSON.stringify(identity));
    assert.equal(sameTaskIdentity(identity, LEDGER_IDENTITY), false, JSON.stringify(identity));
  }
});

test('S20.3 only a matching complete settlement can change a ledger projection', async () => {
  const { initialLiveSessionState, reduceLiveSession } = await loadStore();
  const pending = reduceLiveSession(initialLiveSessionState(), pendingTaskEvent()).state;
  assert.equal(pending.tasks[TASK_ID]?.delivered, 'pending');
  const accepted = reduceLiveSession(pending, settlement(DURABLE));
  assert.equal(accepted.state.tasks[TASK_ID]?.delivered, 'dropped');
  assert.equal(reduceLiveSession(pending, settlement(ATTEMPT_ONLY)).state.tasks[TASK_ID]?.delivered, 'dropped');
  assert.equal(reduceLiveSession(pending, settlement(DELIVERY_ONLY)).state.tasks[TASK_ID]?.delivered, 'dropped');

  const mismatched = [LEGACY, WRONG_DELIVERY];
  const observed = mismatched.map((ids) => {
    const reduced = reduceLiveSession(pending, settlement(ids));
    return { ids, task: reduced.state.tasks[TASK_ID] };
  });
  assert.deepEqual(observed, mismatched.map((ids) => ({ ids, task: pending.tasks[TASK_ID] })));
});

test('S20.3 legacy reports cannot complete or fail a ledger projection', async () => {
  const { initialLiveSessionState, reduceLiveSession } = await loadStore();
  const running = reduceLiveSession(initialLiveSessionState(), lifecycle(DURABLE, 'running')).state;
  assert.equal(running.tasks[TASK_ID]?.state, 'running');

  const types = ['task.completed', 'task.failed'] as const;
  for (const type of types) {
    const accepted = reduceLiveSession(running, { type, report: report(DURABLE) });
    assert.equal(accepted.state.tasks[TASK_ID]?.state, type === 'task.completed' ? 'completed' : 'failed');
    assert.equal(accepted.state.tasks[TASK_ID]?.summary, SUMMARY);
    assert.deepEqual(accepted.effects.flatMap((effect) =>
      effect.type === 'deliver_report' ? [effect.report.deliveryId] : []), [DELIVERY_ID]);
  }
  const rejected = types.flatMap((type) => [LEGACY, WRONG_DELIVERY].map((ids) => {
    const reduced = reduceLiveSession(running, { type, report: report(ids) });
    return { type, ids, task: reduced.state.tasks[TASK_ID], effects: reduced.effects };
  }));
  assert.deepEqual(rejected, types.flatMap((type) => [LEGACY, WRONG_DELIVERY].map((ids) => ({
    type, ids, task: running.tasks[TASK_ID], effects: [],
  }))));
});

test('S20.3 ledger and malformed events leave a legacy projection intact', async () => {
  const { initialLiveSessionState, reduceLiveSession } = await loadStore();
  const running = reduceLiveSession(initialLiveSessionState(), lifecycle(LEGACY, 'running')).state;
  const completed = reduceLiveSession(running, { type: 'task.completed', report: report(LEGACY) }).state;
  assert.equal(completed.tasks[TASK_ID]?.state, 'completed');
  assert.equal(completed.tasks[TASK_ID]?.delivered, 'pending');
  assert.equal(reduceLiveSession(completed, settlement(LEGACY)).state.tasks[TASK_ID]?.delivered, 'dropped');

  const identities = [DURABLE, ATTEMPT_ONLY, DELIVERY_ONLY, WRONG_DELIVERY];
  const observed = identities.map((ids) => ({
    ids,
    afterReport: reduceLiveSession(running, { type: 'task.completed', report: report(ids) }).state.tasks[TASK_ID],
    afterSettlement: reduceLiveSession(completed, settlement(ids)).state.tasks[TASK_ID],
  }));
  assert.deepEqual(observed, identities.map((ids) => ({
    ids, afterReport: running.tasks[TASK_ID], afterSettlement: completed.tasks[TASK_ID],
  })));
});

test('S20.3 a lifecycle event with a mismatched delivery ID cannot start a queued projection', async () => {
  const { initialLiveSessionState, reduceLiveSession } = await loadStore();
  const queued = reduceLiveSession(initialLiveSessionState(), lifecycle(DURABLE, 'queued')).state;
  assert.equal(queued.tasks[TASK_ID]?.state, 'queued');
  assert.equal(reduceLiveSession(queued, lifecycle(DURABLE, 'running')).state.tasks[TASK_ID]?.state, 'running');

  const rejected = reduceLiveSession(queued, lifecycle(WRONG_DELIVERY, 'running'));
  assert.deepEqual(rejected.state.tasks[TASK_ID], queued.tasks[TASK_ID]);
  assert.deepEqual(rejected.effects, []);
});

test('S20.3 malformed identities cannot create tasks through public store events', async () => {
  const { initialLiveSessionState, reduceLiveSession } = await loadStore();
  const empty = initialLiveSessionState();
  const valid = reduceLiveSession(empty, pendingTaskEvent()).state;
  assert.equal(valid.tasks[TASK_ID]?.deliveryId, DELIVERY_ID);
  assert.deepEqual(valid.taskOrder, [TASK_ID]);

  const malformed: readonly LiveSessionEvent[] = [
    lifecycle({ ...DURABLE, deliveryId: 'fixture-task:attempt-old' }, 'queued'),
    { type: 'task.completed', report: report({ ...DURABLE, deliveryId: 'fixture-task:attempt-old' }) },
    { type: 'task.failed', report: report(WRONG_DELIVERY) },
    { type: 'announce.settled', ...WRONG_DELIVERY, outcome: 'spoken', summary: SUMMARY },
    { ...pendingTaskEvent(), deliveryId: '' },
    {
      type: 'turn.delegated', ...WRONG_DELIVERY, turnNo: 1, query: QUERY, rawAsr: QUERY,
    },
    {
      type: 'turn.early_guarded', ...WRONG_DELIVERY, turnNo: 1, query: QUERY, rawAsr: QUERY,
    },
  ];
  const observed = malformed.map((event) => {
    const reduced = reduceLiveSession(empty, event);
    return { type: event.type, task: reduced.state.tasks[TASK_ID], order: reduced.state.taskOrder };
  });
  assert.deepEqual(observed, malformed.map(({ type }) => ({ type, task: undefined, order: [] })));
});

function ledgerFixture(initialTask?: PersistedBackgroundTask) {
  let task = initialTask;
  let listCalls = 0;
  let readable = true;
  const settlements: Array<Parameters<BackgroundTaskLedger['recordDelivery']>> = [];
  function unexpected(): never {
    throw new Error('unexpected ledger operation in fixture');
  }
  const ledger: BackgroundTaskLedger = {
    create: (input) => {
      task = {
        taskId: TASK_ID, activeAttemptId: ATTEMPT_ID, ...input,
        attempts: [{ attemptId: ATTEMPT_ID, state: 'queued', processEpoch: 'fixture-epoch' }],
      };
      return ATTEMPT_ONLY;
    },
    start: () => {
      assert.ok(task);
      task = { ...task, attempts: task.attempts.map((attempt) => ({ ...attempt, state: 'running' })) };
    },
    recordResult: (_taskId, attemptId, result) => {
      assert.ok(task);
      task = {
        ...task,
        attempts: task.attempts.map((attempt) => ({
          ...attempt, state: result.status, result,
          delivery: { attemptId, deliveryId: DELIVERY_ID, state: 'pending', updatedSeq: 2 },
        })),
      };
      return { outcome: 'recorded', deliveryId: DELIVERY_ID };
    },
    recordDelivery: (...args) => {
      settlements.push(args);
      assert.ok(task);
      task = {
        ...task,
        attempts: task.attempts.map((attempt) => {
          assert.ok(attempt.delivery);
          return { ...attempt, delivery: { ...attempt.delivery, state: args[3], updatedSeq: 3 } };
        }),
      };
    },
    get: (taskId) => readable && task?.taskId === taskId ? task : undefined,
    list: () => {
      listCalls += 1;
      return task === undefined ? [] : [task];
    },
    listPendingDeliveries: () => [], canContinue: () => false,
    bindHandoff: unexpected, markRecoveredUnknown: unexpected, markUnknown: unexpected,
    requestCancel: unexpected, rejectCancel: unexpected, confirmCancelled: unexpected,
    retry: unexpected, prune: unexpected,
  };
  return {
    ledger, settlements,
    get delivery() { return task?.attempts[0]?.delivery; },
    get listCalls() { return listCalls; },
    hideReads() { readable = false; },
  };
}

function host(): AgentProvider {
  return { name: 'fixture-host', reply: async () => ({ text: SUMMARY, speech: SUMMARY }) };
}

function audioAnswer(text: string): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => text,
    chunks: (async function* () { if (text !== '') yield Buffer.from([1]); })(),
  };
}

function liveLane(snapshots: string[]): LiveAudioLane {
  return {
    willServe: () => true,
    claim: () => ({ ...audioAnswer(''), delegateReason: () => 'task', delegateText: () => QUERY }),
    canSpeakBackground: () => true,
    enqueueSpeech: () => audioAnswer('收到'),
    updateDynamicContext: (snapshot) => snapshots.push(snapshot),
    discard: () => {},
  };
}

async function dispatchLive(orchestrator: LiveOrchestrator): Promise<void> {
  const input = { text: QUERY, no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false };
  for await (const _event of orchestrator.toEngine().respond(input, new AbortController().signal)) {
    // Drain the foreground response before flushing the background worker's microtasks.
  }
  await flush();
}

test('S20.4 settlement uses the same complete identity for the ledger and Live projection', async () => {
  const Live = await loadOrchestrator();
  const fake = ledgerFixture({
    ...LEGACY, activeAttemptId: ATTEMPT_ID, query: QUERY, source: 'tool_call', silent: false,
    attempts: [{
      attemptId: ATTEMPT_ID, state: 'completed', processEpoch: 'fixture-epoch',
      result: { attemptId: ATTEMPT_ID, status: 'completed', summary: SUMMARY },
      delivery: { attemptId: ATTEMPT_ID, deliveryId: DELIVERY_ID, state: 'pending', updatedSeq: 2 },
    }],
  });
  const snapshots: string[] = [];
  const live = new Live({ inner: host(), ledger: fake.ledger });
  try {
    live.attachAudioLane(liveLane(snapshots));
    assert.equal(live.seedRecoveredTasks(), 1);
    const pending = snapshots.at(-1) ?? '';
    assert.match(pending, /尚未播报给哥/u);

    live.settleAnnounceDropped({ ...WRONG_DELIVERY, speech: SUMMARY });
    const afterPartial = { writes: [...fake.settlements], delivery: fake.delivery?.state, snapshot: snapshots.at(-1) };
    live.settleAnnounceDropped({ ...ATTEMPT_ONLY, speech: SUMMARY });

    assert.deepEqual(fake.settlements, [[TASK_ID, ATTEMPT_ID, DELIVERY_ID, 'dropped']]);
    assert.equal(fake.delivery?.state, 'dropped');
    assert.match(snapshots.at(-1) ?? '', /未再播报/u);
    assert.deepEqual(afterPartial, { writes: [], delivery: 'pending', snapshot: pending });
  } finally {
    live.dispose();
  }
});

test('S20.5 bus handles, lifecycle and reports carry a consistent ledger or legacy identity', async () => {
  const busModule = await import('../src/background-task-bus.ts');
  assert.equal(typeof busModule.BackgroundTaskBus, 'function');
  const observations = [];
  for (const ledger of [ledgerFixture().ledger, undefined]) {
    const lifecycleEvents: BackgroundTaskLifecycleEvent[] = [];
    const reports: BackgroundTaskReport[] = [];
    const bus = new busModule.BackgroundTaskBus({
      ...(ledger === undefined ? {} : { ledger }),
      runner: { execute: async () => ({ text: SUMMARY, speech: SUMMARY }) },
      onLifecycle: (event) => lifecycleEvents.push(event),
      onReport: (done) => reports.push(done),
    });
    try {
      const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
      assert.equal(handle.state(), 'queued');
      await flush();
      assert.deepEqual(lifecycleEvents.map((event) => event.type), ['queued', 'running', 'completed']);
      assert.equal(handle.state(), 'completed');
      assert.deepEqual(reports.map((done) => done.summary), [SUMMARY]);
      const expected = ledger === undefined ? { kind: 'legacy', taskId: handle.taskId } : LEDGER_IDENTITY;
      observations.push({ expected, fields: [handle, ...lifecycleEvents, ...reports] });
    } finally {
      bus.dispose();
    }
  }

  const readTaskIdentity = await loadIdentityExport('readTaskIdentity');
  for (const { expected, fields } of observations) {
    for (const envelope of fields) assert.deepEqual(readTaskIdentity(envelope), expected);
  }
});

test('S27.3 lane replacement preserves ledger-pending delivery before recovery seeding', async () => {
  const Live = await loadOrchestrator();
  const { initialLiveSessionState, reduceLiveSession } = await loadStore();
  const fake = ledgerFixture();
  const snapshots: string[] = [];
  const live = new Live({ inner: host(), ledger: fake.ledger });
  try {
    const originalLane = liveLane(snapshots);
    live.attachAudioLane(originalLane);
    await dispatchLive(live);
    assert.match(snapshots.at(-1) ?? '', /尚未播报给哥/u);
    assert.equal(fake.delivery?.state, 'pending');
    assert.equal(fake.delivery?.deliveryId, DELIVERY_ID);

    live.attachAudioLane(liveLane([]), originalLane);
    assert.equal(fake.listCalls, 0, 'no recovery seeding has read the ledger');
    assert.equal(fake.delivery?.state, 'pending');
    assert.equal(live.shouldSkipBackgroundReport(DURABLE), false);

    const pending = reduceLiveSession(initialLiveSessionState(), {
      type: 'task.completed', report: report(DURABLE),
    }).state;
    const preserved = reduceLiveSession(pending, {
      type: 'lane.replaced', preserveTaskIds: [TASK_ID],
    });
    const unpreserved = reduceLiveSession(pending, { type: 'lane.replaced' });
    assert.equal(preserved.state.tasks[TASK_ID]?.delivered, 'pending');
    assert.equal(unpreserved.state.tasks[TASK_ID]?.delivered, 'dropped');

    // Force the public skip check to consult the Live projection. The durable pending
    // lookup above would also return false if lane replacement had dropped the projection.
    fake.hideReads();
    assert.equal(live.shouldSkipBackgroundReport(DURABLE), false, 'Live projection remains pending');
  } finally {
    live.dispose();
  }
});

// Coverage matrix
// S20.1 / R3-H8 -> S20.1 formats delivery IDs and reads only complete ledger or legacy identities
// S20.2 / R3-H8 -> S20.2 compares identity kind and all identity fields without wildcards
// S20.3 / R3-H8 -> S20.3 only a matching complete settlement can change a ledger projection
// S20.3 / R3-H8 -> S20.3 legacy reports cannot complete or fail a ledger projection
// S20.3 / R3-H8 -> S20.3 ledger and malformed events leave a legacy projection intact
// S20.3 / R3-H8 -> S20.3 a lifecycle event with a mismatched delivery ID cannot start a queued projection
// S20.3 / R3-H8 -> S20.3 malformed identities cannot create tasks through public store events
// S20.4 / R3-H8 -> S20.4 settlement uses the same complete identity for the ledger and Live projection
// S20.5 / R3-H8 -> S20.5 bus handles, lifecycle and reports carry a consistent ledger or legacy identity
// S27.3 / R3-W3 -> S27.3 lane replacement preserves ledger-pending delivery before recovery seeding
