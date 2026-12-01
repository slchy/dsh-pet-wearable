import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';

import type { AgentAudioAnswer, AgentProvider } from '../src/providers.ts';
import type {
  BackgroundTaskLedger,
  CreateTaskInput,
  PersistedAttempt,
  PersistedBackgroundTask,
  PersistedResult,
} from '../src/background-task-ledger.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { FastVoiceEngine } from '../src/engine-contract.ts';
import type { DshSession } from '../src/session.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';

const TASK_ID = 'fixture-task';
const ATTEMPT_A = 'attempt-a';
const ATTEMPT_B = 'attempt-b';
const QUERY = '查一下明天的天气';
const CHILD = 'fixture-child';

function deliveryId(taskId: string, attemptId: string): string {
  return `${taskId}:${attemptId}`;
}

function persistedTask(
  attemptId: string,
  state: PersistedAttempt['state'],
  summary: string,
  deliveryState: 'pending' | 'spoken' | 'interrupted' | 'dropped' | 'silent' = 'pending',
): PersistedBackgroundTask {
  const attempt: PersistedAttempt = {
    attemptId,
    state,
    processEpoch: 'fixture-epoch',
    ...(state === 'completed'
      ? {
          result: { attemptId, status: 'completed', summary } satisfies PersistedResult,
          delivery: {
            attemptId,
            deliveryId: deliveryId(TASK_ID, attemptId),
            state: deliveryState,
            updatedSeq: 2,
          },
        }
      : {}),
  };
  return {
    taskId: TASK_ID,
    activeAttemptId: attemptId,
    query: QUERY,
    source: 'tool_call',
    silent: false,
    attempts: [attempt],
  };
}

function ledgerPort(
  overrides: Partial<BackgroundTaskLedger> = {},
  initialTasks: readonly PersistedBackgroundTask[] = [],
): BackgroundTaskLedger {
  const tasks = new Map(initialTasks.map((task) => [task.taskId, task]));
  function unexpected(): never {
    throw new Error('unexpected ledger operation in fixture');
  }
  return {
    create: (_input: CreateTaskInput) => unexpected(),
    start: () => unexpected(),
    bindHandoff: () => unexpected(),
    recordResult: () => unexpected(),
    recordDelivery: () => unexpected(),
    markRecoveredUnknown: () => unexpected(),
    markUnknown: () => unexpected(),
    get: (taskId) => tasks.get(taskId),
    list: () => [...tasks.values()],
    listPendingDeliveries: () => [],
    canContinue: () => false,
    requestCancel: () => unexpected(),
    rejectCancel: () => unexpected(),
    confirmCancelled: () => unexpected(),
    retry: () => unexpected(),
    prune: () => unexpected(),
    ...overrides,
  };
}

function audioAnswer(text = '', delegate = false): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => text,
    ...(delegate ? { delegateReason: () => 'task' as const, delegateText: () => QUERY } : {}),
    chunks: (async function* () { if (text !== '') yield Buffer.from([1]); })(),
  };
}

function liveLane(options: {
  readonly snapshots?: string[];
  readonly injected?: string[];
} = {}): LiveAudioLane {
  return {
    willServe: () => true,
    claim: () => audioAnswer('', true),
    canSpeakBackground: () => true,
    enqueueSpeech: () => audioAnswer('收到'),
    ...(options.snapshots === undefined
      ? {}
      : { updateDynamicContext: (snapshot: string) => { options.snapshots?.push(snapshot); } }),
    ...(options.injected === undefined
      ? {}
      : { injectAnswer: (_query: string, summary: string) => { options.injected?.push(summary); } }),
    discard: () => {},
  };
}

function host(reply: AgentProvider['reply'] = async () => ({ text: '', speech: '' })) {
  const agent: AgentProvider = {
    name: 'fixture-host',
    reply: (...args) => reply(...args),
    setAnnouncer: () => {},
  };
  return { agent };
}

async function dispatchLive(engine: Pick<FastVoiceEngine, 'respond'>, no: number): Promise<void> {
  const input = {
    text: QUERY,
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
  };
  for await (const _event of engine.respond(input, new AbortController().signal)) {
    // Foreground output is drained before the separately scheduled background worker settles.
  }
  await nextTurn();
}

function report(taskId: string, attemptId: string, speech: string) {
  return {
    taskId,
    attemptId,
    deliveryId: deliveryId(taskId, attemptId),
    speech,
    query: QUERY,
  };
}

test('S16.1 identity-less announce.settled leaves a durable Live projection pending (R2-H11)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const snapshots: string[] = [];
  const orchestrator = new module.LiveOrchestrator({
    inner: host().agent,
    ledger: ledgerPort({}, [persistedTask(ATTEMPT_A, 'completed', '尚未播出的持久结果')]),
  });
  try {
    orchestrator.seedRecoveredTasks();
    orchestrator.attachAudioLane(liveLane({ snapshots }));
    const before = snapshots.at(-1);
    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, '尚未播出的持久结果')), false);

    orchestrator.settleAnnounceDropped({ taskId: TASK_ID, speech: '尚未播出的持久结果' });

    assert.equal(snapshots.at(-1), before, 'a settlement without delivery identity cannot rewrite the seeded task');
    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, '尚未播出的持久结果')), false);
  } finally {
    orchestrator.dispose();
  }
});

test('S16.2 stale queued lifecycle cannot replace the ledger active attempt (R2-H12)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const snapshots: string[] = [];
  const current = persistedTask(ATTEMPT_B, 'completed', '新 attempt 的持久结论');
  const ledger = ledgerPort({
    create: () => ({ taskId: TASK_ID, attemptId: ATTEMPT_A }),
    start: () => {},
    recordResult: () => ({ outcome: 'recorded', deliveryId: deliveryId(TASK_ID, ATTEMPT_A) }),
  }, [current]);
  const orchestrator = new module.LiveOrchestrator({
    inner: host(async () => ({ text: '旧 queued 的执行结果', speech: '旧 queued 的执行结果' })).agent,
    ledger,
  });
  try {
    orchestrator.seedRecoveredTasks();
    orchestrator.attachAudioLane(liveLane({ snapshots }));
    assert.match(snapshots.at(-1) ?? '', /新 attempt 的持久结论/u);

    await dispatchLive(orchestrator.toEngine(), 1);

    assert.match(snapshots.at(-1) ?? '', /新 attempt 的持久结论/u);
    assert.doesNotMatch(snapshots.at(-1) ?? '', /旧 queued 的执行结果/u);
  } finally {
    orchestrator.dispose();
  }
});

test('S16.3 lane replacement preserves a current pending delivery for the next lane (R2-H13)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const records = new Map<string, PersistedBackgroundTask>();
  let nextAttempt = 0;
  const ledger = ledgerPort({
    get: (taskId) => records.get(taskId),
    list: () => [...records.values()],
    create: (input) => {
      nextAttempt += 1;
      const attemptId = `lane-attempt-${nextAttempt}`;
      const previous = records.get(TASK_ID);
      records.set(TASK_ID, {
        taskId: TASK_ID,
        activeAttemptId: attemptId,
        query: input.query,
        source: input.source,
        silent: input.silent,
        attempts: [
          ...(previous?.attempts ?? []),
          { attemptId, state: 'queued', processEpoch: 'fixture-epoch' },
        ],
      });
      return { taskId: TASK_ID, attemptId };
    },
    start: (taskId, attemptId) => {
      const task = records.get(taskId);
      assert.ok(task);
      records.set(taskId, {
        ...task,
        attempts: task.attempts.map((attempt) => attempt.attemptId === attemptId
          ? { ...attempt, state: 'running' }
          : attempt),
      });
    },
    recordResult: (taskId, attemptId, result) => {
      const task = records.get(taskId);
      assert.ok(task);
      records.set(taskId, {
        ...task,
        attempts: task.attempts.map((attempt) => attempt.attemptId === attemptId
          ? {
              ...attempt,
              state: result.status,
              result,
              delivery: {
                attemptId,
                deliveryId: deliveryId(taskId, attemptId),
                state: 'pending',
                updatedSeq: 2,
              },
            }
          : attempt),
      });
      return { outcome: 'recorded', deliveryId: deliveryId(taskId, attemptId) };
    },
  });
  const orchestrator = new module.LiveOrchestrator({
    inner: host(async () => ({ text: '本轮后台结果', speech: '本轮后台结果' })).agent,
    ledger,
  });
  const injected: string[] = [];
  try {
    orchestrator.attachAudioLane(liveLane());
    await dispatchLive(orchestrator.toEngine(), 1);
    const completedTask = records.get(TASK_ID);
    assert.ok(completedTask);
    const attemptId = completedTask.activeAttemptId;
    assert.equal(completedTask.attempts[0]?.delivery?.state, 'pending');

    orchestrator.attachAudioLane(liveLane({ injected }));
    assert.equal(
      orchestrator.shouldSkipBackgroundReport(report(TASK_ID, attemptId, '本轮后台结果')),
      false,
    );
    orchestrator.seedRecoveredTasks();
    await dispatchLive(orchestrator.toEngine(), 2);

    assert.deepEqual(injected, ['本轮后台结果']);
    assert.equal(
      records.get(TASK_ID)?.attempts.find((attempt) => attempt.attemptId === attemptId)?.delivery?.state,
      'pending',
    );
  } finally {
    orchestrator.dispose();
  }
});

test('S16.4 ledger-pending delivery overrides a stale in-memory settled skip key (R2-M1)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  let durableState: 'pending' | 'spoken' = 'pending';
  const ledger = ledgerPort({
    get: () => {
      const task = persistedTask(ATTEMPT_A, 'completed', 'already heard', durableState);
      return task;
    },
    recordDelivery: () => { throw new Error('fixture models a failed durable settlement write'); },
  }, [persistedTask(ATTEMPT_A, 'completed', 'already heard')]);
  const logs: string[] = [];
  const orchestrator = new module.LiveOrchestrator({ inner: host().agent, ledger, log: (line) => logs.push(line) });
  try {
    orchestrator.noteFallbackAnnounceSpoken(report(TASK_ID, ATTEMPT_A, 'already heard'), false);

    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, 'already heard')), false);
    durableState = 'spoken';
    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, 'already heard')), true);
    assert.ok(logs.some((line) => line.includes(deliveryId(TASK_ID, ATTEMPT_A))));
  } finally {
    orchestrator.dispose();
  }
});

test('S16.5 duplicate delivery already in progress is not enqueued or evicted as dropped (R2-M2)', async () => {
  const module = await import('../src/app/announce-scheduler.ts');
  assert.equal(typeof module.AnnounceScheduler, 'function', 'AnnounceScheduler runtime export');
  const clock = new VirtualClock();
  const firstItem = report(TASK_ID, ATTEMPT_A, '同一条 durable 播报');
  const queuedItem = report('other-task', 'attempt-b', '队列中另一条 durable 播报');
  const started: string[] = [];
  const dropped: string[] = [];
  let finishFirst!: (outcome: 'spoken') => void;
  let finishIdle!: () => void;
  let idleSignaled = false;
  const idle = new Promise<void>((resolve) => { finishIdle = resolve; });
  const firstPlayback = new Promise<'spoken'>((resolve) => { finishFirst = resolve; });
  const scheduler = new module.AnnounceScheduler({
    clock,
    maxQueue: 1,
    presence: false,
    foregroundPhase: () => 'listening',
    speakAnnounce: (item) => {
      started.push(item.deliveryId ?? 'legacy');
      return started.length === 1 ? firstPlayback : Promise.resolve('spoken');
    },
    onAnnounce: (pending) => {
      if (!pending && !idleSignaled) {
        idleSignaled = true;
        finishIdle();
      }
    },
    onAnnounceDropped: (item) => { dropped.push(item.deliveryId ?? 'legacy'); },
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
  try {
    scheduler.enqueue(firstItem);
    assert.deepEqual(started, [deliveryId(TASK_ID, ATTEMPT_A)]);
    scheduler.enqueue(queuedItem);
    scheduler.enqueue({ ...firstItem });

    finishFirst('spoken');
    await idle;

    assert.deepEqual(started, [deliveryId(TASK_ID, ATTEMPT_A), queuedItem.deliveryId]);
    assert.deepEqual(dropped, []);
  } finally {
    finishFirst('spoken');
    await idle;
    scheduler.dispose();
    assert.equal(clock.pending, 0);
  }
});

test('S16.6 rejected callback body is absent from logs before host-attribution validation (R2-M6)', async () => {
  const [agentModule, liveModule] = await Promise.all([
    import('../src/agent.ts'),
    import('../src/pipelines/live-orchestrator.ts'),
  ]);
  assert.equal(typeof agentModule.VoiceAgent, 'function', 'VoiceAgent runtime export');
  assert.equal(typeof liveModule.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const logs: string[] = [];
  const session: Pick<DshSession, 'onAnnounce'> = { onAnnounce: null };
  const voice = new agentModule.VoiceAgent(session as DshSession, (line) => logs.push(line));
  const ledger = ledgerPort({}, [{
    taskId: TASK_ID,
    activeAttemptId: ATTEMPT_A,
    query: QUERY,
    source: 'tool_call',
    silent: false,
    attempts: [{
      attemptId: ATTEMPT_A,
      state: 'running',
      processEpoch: 'fixture-epoch',
      handoff: 'continuable_subagent',
      asyncTargetId: CHILD,
      childId: CHILD,
      delegated: true,
    }],
  }]);
  const orchestrator = new liveModule.LiveOrchestrator({
    inner: voice,
    ledger,
    log: (line) => logs.push(line),
  });
  const secretBody = 'rejected callback secret body';
  try {
    assert.ok(session.onAnnounce);
    session.onAnnounce(
      `【TASK_RESULT】\ntaskId=${TASK_ID}\nattemptId=${ATTEMPT_A}\nchildId=${CHILD}\nbody=${secretBody}`,
      { targetId: 'host-target-mismatch' },
    );

    assert.ok(logs.some((line) => /target 不匹配/u.test(line)), 'the callback is rejected by host target evidence');
    assert.equal(logs.some((line) => line.includes(secretBody)), false);
  } finally {
    orchestrator.dispose();
    session.onAnnounce = null;
  }
});

// Coverage matrix
// S16.1 / R2-H11 -> S16.1 identity-less announce.settled leaves a durable Live projection pending
// S16.2 / R2-H12 -> S16.2 stale queued lifecycle cannot replace the ledger active attempt
// S16.3 / R2-H13 -> S16.3 lane replacement preserves a current pending delivery for the next lane
// S16.4 / R2-M1  -> S16.4 ledger-pending delivery overrides a stale in-memory settled skip key
// S16.5 / R2-M2  -> S16.5 duplicate delivery already in progress is not enqueued or evicted as dropped
// S16.6 / R2-M6  -> S16.6 rejected callback body is absent from logs before host-attribution validation
