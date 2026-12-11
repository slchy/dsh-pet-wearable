/**
 * 永久契约（Slice 2 / Schema v2）：
 * - 恢复投影只读 `PersistedBackgroundTaskV2` 的 `attempt.binding` 与
 *   `ledger.outbox`；投递状态全部由 Outbox 承载，执行域不保存投递字段。
 * - `LiveOrchestrator.shouldSkipBackgroundReport` 唯一以 Outbox 为准：有
 *   `announceId` 查单条，无 `announceId` 按 `AttemptRef` 汇总；内存 skip key 已删除。
 * - 换车道保持 `pending` 不动；无身份的结算只能落在 0 源 Outbox，不能改写
 *   任何持久任务投影。
 */
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';

import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
  type PersistedAnnouncement,
} from '../src/announcement-outbox.ts';
import type {
  BackgroundTaskLedgerV2,
  CreateTaskV2Input,
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
  PersistedExecutionResult,
} from '../src/background-task-ledger-v2.ts';
import type { AgentAudioAnswer, AgentProvider } from '../src/providers.ts';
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

function persistedTask(
  attemptId: string,
  state: PersistedAttemptV2['state'],
  summary: string,
): PersistedBackgroundTaskV2 {
  const result: PersistedExecutionResult | undefined = state === 'completed'
    ? { attemptId, status: 'completed', summary }
    : state === 'failed'
      ? { attemptId, status: 'failed', summary }
      : undefined;
  const attempt: PersistedAttemptV2 = {
    attemptId,
    state,
    processEpoch: 'fixture-epoch',
    ...(result === undefined ? {} : { result }),
  };
  return {
    taskId: TASK_ID,
    activeAttemptId: attemptId,
    query: QUERY,
    source: 'tool_call',
    silent: false,
    createdAtMs: 0,
    updatedAtMs: 2,
    attempts: [attempt],
  };
}

function seedAnnouncement(
  outbox: AnnouncementOutbox,
  attemptId: string,
  summary: string,
  state: 'pending' | 'spoken' | 'interrupted' | 'dropped' = 'pending',
): PersistedAnnouncement {
  const ref = { taskId: TASK_ID, attemptId };
  const created = outbox.enqueue({
    sourceRefs: [ref],
    payload: { speech: summary, query: QUERY },
  });
  if (state === 'spoken') {
    outbox.recordAttempt(created.announceId, { kind: 'spoken' });
  } else if (state === 'interrupted') {
    outbox.recordAttempt(created.announceId, {
      kind: 'interrupted',
      progress: 'substantial',
      spokenText: summary.slice(0, 1),
      remainingText: summary,
    });
  } else if (state === 'dropped') {
    outbox.recordAttempt(created.announceId, { kind: 'dismissed', reason: 'fixture' });
  }
  const stored = outbox.get(created.announceId);
  assert.ok(stored);
  return stored;
}

function ledgerPort(
  overrides: Partial<BackgroundTaskLedgerV2> = {},
  initialTasks: readonly PersistedBackgroundTaskV2[] = [],
  outbox: AnnouncementOutbox = new InMemoryAnnouncementOutbox(),
): BackgroundTaskLedgerV2 {
  const tasks = new Map(initialTasks.map((task) => [task.taskId, task]));
  function unexpected(): never {
    throw new Error('unexpected ledger operation in fixture');
  }
  return {
    file: 'fixture-memory-ledger.jsonl',
    processEpoch: 'fixture-epoch',
    ledgerSeq: 1,
    outbox,
    subscribe: () => () => {},
    create: (_input: CreateTaskV2Input) => unexpected(),
    start: () => unexpected(),
    bindHandoff: () => unexpected(),
    recordResult: () => unexpected(),
    claimAttemptSpeech: () => unexpected(),
    markRecoveredUnknown: () => unexpected(),
    markUnknown: () => unexpected(),
    get: (taskId) => tasks.get(taskId),
    list: () => [...tasks.values()],
    canContinue: () => false,
    requestCancel: () => unexpected(),
    rejectCancel: () => unexpected(),
    confirmCancelled: () => unexpected(),
    retry: () => unexpected(),
    prune: () => unexpected(),
    close: () => {},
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

function report(taskId: string, attemptId: string, speech: string, announceId?: string) {
  return {
    taskId,
    attemptId,
    ...(announceId === undefined ? {} : { announceId }),
    sourceRefs: [{ taskId, attemptId }],
    speech,
    query: QUERY,
  };
}

test('S16.1 identity-less announce settlement cannot rewrite a durable Live projection (R2-H11)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const snapshots: string[] = [];
  const outbox = new InMemoryAnnouncementOutbox();
  const ledger = ledgerPort({}, [persistedTask(ATTEMPT_A, 'completed', '尚未播出的持久结果')], outbox);
  const seeded = seedAnnouncement(ledger.outbox, ATTEMPT_A, '尚未播出的持久结果');
  const orchestrator = new module.LiveOrchestrator({
    inner: host().agent,
    ledger,
  });
  try {
    orchestrator.seedRecoveredTasks();
    orchestrator.attachAudioLane(liveLane({ snapshots }));
    const before = snapshots.at(-1);
    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, '尚未播出的持久结果')), false);

    // 没有任何投递身份：只能结算 0 源 Outbox，不能把 durable 待播任务投影改成 dropped。
    orchestrator.settleAnnounceDropped({ speech: '无身份的结算' });

    assert.equal(snapshots.at(-1), before, 'a settlement without delivery identity cannot rewrite the seeded task');
    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, '尚未播出的持久结果')), false);
    assert.equal(ledger.outbox.get(seeded.announceId)?.status, 'pending');
  } finally {
    orchestrator.dispose();
  }
});

test('S16.2 stale queued lifecycle cannot replace the ledger active attempt (R2-H12)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const snapshots: string[] = [];
  const outbox = new InMemoryAnnouncementOutbox();
  const current = persistedTask(ATTEMPT_B, 'completed', '新 attempt 的持久结论');
  const ledger = ledgerPort({
    create: () => ({ taskId: TASK_ID, attemptId: ATTEMPT_A }),
    start: () => {},
    recordResult: (taskId, attemptId, result) => {
      const announcement = outbox.enqueue({
        sourceRefs: [{ taskId, attemptId }],
        payload: { speech: result.speech ?? result.summary },
      });
      return { outcome: 'recorded', announcement };
    },
  }, [current], outbox);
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

test('S16.3 lane replacement preserves a current pending outbox announcement for the next lane (R2-H13)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const records = new Map<string, PersistedBackgroundTaskV2>();
  const outbox = new InMemoryAnnouncementOutbox();
  let nextAttempt = 0;
  const ledger = ledgerPort({
    get: (taskId) => records.get(taskId),
    list: () => [...records.values()],
    create: (input) => {
      nextAttempt += 1;
      const attemptId = `lane-attempt-${nextAttempt}`;
      const previous = records.get(TASK_ID);
      const queued: PersistedAttemptV2 = {
        attemptId,
        state: 'queued',
        processEpoch: 'fixture-epoch',
      };
      records.set(TASK_ID, {
        taskId: TASK_ID,
        activeAttemptId: attemptId,
        query: input.query,
        source: input.source,
        silent: input.silent,
        createdAtMs: 0,
        updatedAtMs: 0,
        attempts: [...(previous?.attempts ?? []), queued],
      });
      return { taskId: TASK_ID, attemptId };
    },
    start: (taskId, attemptId) => {
      const task = records.get(taskId);
      assert.ok(task);
      records.set(taskId, {
        ...task,
        attempts: task.attempts.map((attempt): PersistedAttemptV2 => attempt.attemptId === attemptId
          ? { ...attempt, state: 'running' }
          : attempt),
      });
    },
    recordResult: (taskId, attemptId, result) => {
      const task = records.get(taskId);
      assert.ok(task);
      records.set(taskId, {
        ...task,
        updatedAtMs: 2,
        attempts: task.attempts.map((attempt): PersistedAttemptV2 => attempt.attemptId === attemptId
          ? { ...attempt, state: result.status, result }
          : attempt),
      });
      const announcement = outbox.enqueue({
        sourceRefs: [{ taskId, attemptId }],
        payload: { speech: result.speech ?? result.summary, query: result.query },
      });
      return { outcome: 'recorded', announcement };
    },
  }, [], outbox);
  const orchestrator = new module.LiveOrchestrator({
    inner: host(async () => ({ text: '本轮后台结果', speech: '本轮后台结果' })).agent,
    ledger,
  });
  const snapshots: string[] = [];
  try {
    orchestrator.attachAudioLane(liveLane());
    await dispatchLive(orchestrator.toEngine(), 1);
    const completedTask = records.get(TASK_ID);
    assert.ok(completedTask);
    const attemptId = completedTask.activeAttemptId;
    const firstPending = outbox.listPending().find((announcement) =>
      announcement.sourceRefs.some((ref) => ref.attemptId === attemptId));
    assert.ok(firstPending);
    assert.equal(firstPending.status, 'pending');

    orchestrator.attachAudioLane(liveLane({ snapshots }));
    assert.equal(
      orchestrator.shouldSkipBackgroundReport(report(TASK_ID, attemptId, '本轮后台结果')),
      false,
    );
    orchestrator.seedRecoveredTasks();
    await dispatchLive(orchestrator.toEngine(), 2);

    assert.equal(
      snapshots.some((snapshot) => snapshot.includes('本轮后台结果')),
      true,
      'recovered pending result must be projected into the new lane single-slot snapshot',
    );
    assert.equal(outbox.get(firstPending.announceId)?.status, 'pending');
  } finally {
    orchestrator.dispose();
  }
});

test('S16.4 failed durable settlement never creates an in-memory skip key (R2-M1)', async () => {
  const module = await import('../src/pipelines/live-orchestrator.ts');
  assert.equal(typeof module.LiveOrchestrator, 'function', 'LiveOrchestrator runtime export');
  const outbox = new InMemoryAnnouncementOutbox();
  const failingOutbox = new Proxy(outbox, {
    get(target, property) {
      if (property === 'recordAttempt') {
        return () => { throw new Error('fixture models a failed durable settlement write'); };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const ledger = ledgerPort(
    {},
    [persistedTask(ATTEMPT_A, 'completed', 'already heard')],
    failingOutbox,
  );
  const seeded = seedAnnouncement(ledger.outbox, ATTEMPT_A, 'already heard');
  const logs: string[] = [];
  const orchestrator = new module.LiveOrchestrator({
    inner: host().agent,
    ledger,
    log: (line) => logs.push(line),
  });
  try {
    orchestrator.noteFallbackAnnounceSpoken(report(TASK_ID, ATTEMPT_A, 'already heard'), false);

    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, 'already heard')), false);
    assert.equal(outbox.get(seeded.announceId)?.status, 'pending');
    outbox.recordAttempt(seeded.announceId, { kind: 'spoken' });
    assert.equal(orchestrator.shouldSkipBackgroundReport(report(TASK_ID, ATTEMPT_A, 'already heard')), true);
    assert.ok(logs.some((line) => line.includes(seeded.announceId)));
  } finally {
    orchestrator.dispose();
  }
});

test('S16.5 duplicate in-flight announcement is not enqueued or evicted as dropped (R2-M2)', async () => {
  const module = await import('../src/app/announce-scheduler.ts');
  assert.equal(typeof module.AnnounceScheduler, 'function', 'AnnounceScheduler runtime export');
  const clock = new VirtualClock();
  const firstAnnounceId = 'announce-first';
  const queuedAnnounceId = 'announce-queued';
  const firstItem = report(TASK_ID, ATTEMPT_A, '同一条 durable 播报', firstAnnounceId);
  const queuedItem = report('other-task', 'attempt-b', '队列中另一条 durable 播报', queuedAnnounceId);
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
      started.push(item.announceId ?? 'legacy');
      return started.length === 1 ? firstPlayback : Promise.resolve('spoken');
    },
    onAnnounce: (pending) => {
      if (!pending && !idleSignaled) {
        idleSignaled = true;
        finishIdle();
      }
    },
    onAnnounceDropped: (item) => { dropped.push(item.announceId ?? 'legacy'); },
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
  try {
    scheduler.enqueue(firstItem);
    assert.deepEqual(started, [firstAnnounceId]);
    scheduler.enqueue(queuedItem);
    scheduler.enqueue({ ...firstItem });

    finishFirst('spoken');
    await idle;

    assert.deepEqual(started, [firstAnnounceId, queuedAnnounceId]);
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
    createdAtMs: 0,
    updatedAtMs: 0,
    attempts: [{
      attemptId: ATTEMPT_A,
      state: 'running',
      processEpoch: 'fixture-epoch',
      binding: {
        kind: 'continuable_subagent',
        asyncTargetId: CHILD,
        delegated: true,
        childId: CHILD,
      },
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

// Coverage matrix (Slice 2 / Schema v2)
// S16.1 / R2-H11 -> identity-less settlement cannot rewrite a durable Live projection
// S16.2 / R2-H12 -> stale queued lifecycle cannot replace the ledger active attempt
// S16.3 / R2-H13 -> lane replacement preserves a current pending outbox announcement
// S16.4 / R2-M1  -> failed durable settlement never creates an in-memory skip key
// S16.5 / R2-M2  -> duplicate in-flight announcement is not enqueued or evicted as dropped
// S16.6 / R2-M6  -> rejected callback body is absent from logs before host-attribution validation
