import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
  type DeliveryAttemptOutcome,
} from '../src/announcement-outbox.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
  parseTaskResultEnvelope as parseLedgerTaskResultEnvelope,
} from '../src/background-task-ledger-v2.ts';
import { AnnounceScheduler } from '../src/app/announce-scheduler.ts';
import type { Clock } from '../src/app/clock.ts';
import { asCommitSeq, asEpoch, asTurnNo } from '../src/causal.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { newActivityState } from '../src/keepalive.ts';
import type { AgentAudioAnswer, AgentProvider, TtsProvider } from '../src/providers.ts';
import { assembleStreamingAgent } from '../src/runtime/pipeline-assembly.ts';
import { parseTaskResultEnvelope } from '../src/task-envelope.ts';
import type { AttemptRef } from '../src/task-identity.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  projectOmniSnapshot,
  reduceLiveSession,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';

function makeAttemptRef(taskId: string, attemptId: string): AttemptRef {
  return { taskId, attemptId };
}

function makeOutbox(): AnnouncementOutbox {
  return new InMemoryAnnouncementOutbox();
}

function makeClock(): Clock {
  let now = 1_000;
  const scheduled: Array<() => void> = [];

  return {
    now: () => now,
    localHour: () => 12,
    after: (_ms, callback) => {
      scheduled.push(callback);
      return () => {
        const index = scheduled.indexOf(callback);
        if (index >= 0) scheduled.splice(index, 1);
      };
    },
    every: (_ms, callback) => {
      scheduled.push(callback);
      return () => {
        const index = scheduled.indexOf(callback);
        if (index >= 0) scheduled.splice(index, 1);
      };
    },
  };
}

function stubAgent(): AgentProvider {
  return {
    name: 'stub-dsh',
    async reply() {
      return { text: 'ok', speech: 'ok', path: 'dsh' };
    },
    setAnnouncer() {},
    setTaskReporter() {},
  };
}

function stubTts(): TtsProvider {
  return {
    name: 'stub-tts',
    sampleRate: 24_000,
    async *synthesize() {
      yield Buffer.alloc(0);
    },
  };
}

function stubAudioAnswer(): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    chunks: (async function* () {})(),
    transcript: () => '',
  };
}

function makeReadyLiveLane(speechAnswer: () => AgentAudioAnswer = stubAudioAnswer) {
  const snapshots: string[] = [];
  return {
    snapshots,
    lane: {
      willServe: () => true,
      canSpeakBackground: () => true,
      updateDynamicContext: (text: string) => {
        snapshots.push(text);
        return true;
      },
      speakFromText: () => speechAnswer(),
      cancelBackgroundSpeech: () => {},
      claim: () => null,
      discard: () => {},
    },
  };
}

test('S4.2 task result envelope parsers accept multiline bodies and reject malformed headers and reserved body keys', () => {
  const valid = [
    '【TASK_RESULT】',
    'taskId=task-1',
    'attemptId=attempt-1',
    'childId=child-1',
    'body=first line',
    'second line',
  ].join('\n');

  assert.deepEqual(parseTaskResultEnvelope(valid), {
    taskId: 'task-1',
    attemptId: 'attempt-1',
    childId: 'child-1',
    body: 'first line\nsecond line',
  });
  assert.deepEqual(parseLedgerTaskResultEnvelope(valid), parseTaskResultEnvelope(valid));

  for (const raw of [
    '【TASK_RESULT】\nattemptId=attempt-1\nchildId=child-1\nbody=result',
    '【TASK_RESULT】\ntaskId=task-1\nattemptId=\nchildId=child-1\nbody=result',
    '【TASK_RESULT】\ntaskId=task-1\nattemptId=attempt-1\nchildId=child-1\nbody=',
    '【TASK_RESULT】\ntaskId=task-1\nattemptId=attempt-1\nchildId=child-1\nbody=result\ntaskId=other',
  ]) {
    assert.equal(parseTaskResultEnvelope(raw), null);
    assert.equal(parseLedgerTaskResultEnvelope(raw), null);
  }
});

test('S4.4/S5.1 streaming assembly shares the persistent ledger outbox and supplies an in-memory outbox without a ledger', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-v2-assembly-'));
  let ledger: FileBackgroundTaskLedgerV2 | undefined;

  try {
    ledger = FileBackgroundTaskLedgerV2.open({ file: join(directory, 'tasks.jsonl') });
    const baseDeps = {
      env: {},
      dshAgent: stubAgent(),
      tts: stubTts(),
      activity: newActivityState(1_000),
      memory: (text: string) => text,
      taskStatus: () => '',
      audit: () => {},
      speculate: false,
      log: () => {},
    };
    const livePlan = {
      mode: 'live' as const,
      explicit: true,
      useOmniPlayback: true,
      useCascadeFastLane: false,
      useOmniProbeOnly: false,
      cascadeKey: '',
      notes: [],
    };
    const cascadePlan = {
      mode: 'cascade' as const,
      explicit: true,
      useOmniPlayback: false,
      useCascadeFastLane: false,
      useOmniProbeOnly: false,
      cascadeKey: '',
      notes: [],
    };

    const withLedger = assembleStreamingAgent({
      ...baseDeps,
      plan: livePlan,
      ledger,
    });
    assert.equal(withLedger.outbox, ledger.outbox);

    const liveAnnouncers: Array<((speech: string, emotion?: string, meta?: { targetId?: string }) => void) | null> = [];
    const liveNoLedgerAgent: AgentProvider = {
      name: 'live-default-dsh',
      reply: async () => ({
        text: '[ASYNC]',
        speech: '',
        path: 'dsh',
        asyncDispatched: true,
        asyncTargetId: 'job-default-live',
      }),
      setAnnouncer: (fn) => { liveAnnouncers.push(fn); },
    };
    const liveNoLedger = assembleStreamingAgent({
      ...baseDeps,
      dshAgent: liveNoLedgerAgent,
      plan: livePlan,
    });
    const liveAgentOutbox = (
      liveNoLedger.agent as AgentProvider & { readonly outbox?: AnnouncementOutbox }
    ).outbox;
    assert.strictEqual(liveNoLedger.outbox, liveAgentOutbox);
    assert.ok(liveNoLedger.engine, 'live assembly must provide an engine');
    for await (const _ev of liveNoLedger.engine.respond(
      {
        no: asTurnNo(1),
        baseCommitSeq: asCommitSeq(1),
        text: '帮我查一下默认账本任务',
        startedAtMs: 0,
        hasImage: false,
      },
      new AbortController().signal,
    )) {
      // drain fallbackDsh turn so the async task is adopted into the default ledger
    }
    const announcer = liveAnnouncers.at(-1);
    assert.equal(typeof announcer, 'function');
    announcer?.('默认账本任务已完成', '开心', { targetId: 'job-default-live' });
    const pendingFromExecution = liveNoLedger.outbox.listPending();
    assert.equal(pendingFromExecution.length, 1);
    assert.equal(pendingFromExecution[0]?.payload.speech, '默认账本任务已完成');
    assert.equal(pendingFromExecution[0]?.sourceRefs.length, 1);
    const liveAnnouncement = pendingFromExecution[0]!;
    assert.equal(liveNoLedger.outbox.recordAttempt(liveAnnouncement.announceId, { kind: 'spoken' }).status, 'delivered');

    assert.throws(
      () => assembleStreamingAgent({
        ...baseDeps,
        plan: livePlan,
        ledger,
        outbox: new InMemoryAnnouncementOutbox(),
      }),
      /outbox must match ledger\.outbox/,
    );

    const cascadeWithLedger = assembleStreamingAgent({
      ...baseDeps,
      plan: cascadePlan,
      ledger,
    });
    assert.equal(cascadeWithLedger.outbox, ledger.outbox);

    const cascadeNoLedger = assembleStreamingAgent({
      ...baseDeps,
      plan: cascadePlan,
    });
    assert.ok(cascadeNoLedger.outbox instanceof InMemoryAnnouncementOutbox);

    withLedger.dispose();
    liveNoLedger.dispose();
    cascadeWithLedger.dispose();
    cascadeNoLedger.dispose();
  } finally {
    ledger?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('S5.1/S5.3 scheduler deduplicates strictly by announceId (allowing 1:N for same AttemptRef) and settles via onAnnounceOutcome', async () => {
  const outcomes: Array<{ readonly announceId?: string; readonly outcome: DeliveryAttemptOutcome }> = [];
  const spokenIds: string[] = [];
  const scheduler = new AnnounceScheduler({
    clock: makeClock(),
    presence: false,
    foregroundPhase: () => 'busy',
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    onAnnounceOutcome: (item, outcome) => {
      outcomes.push({ announceId: item.announceId, outcome });
    },
    log: () => {},
  });

  const ref = makeAttemptRef('task-1n', 'attempt-1');
  scheduler.enqueue({ speech: 'First delivery', announceId: 'ann-1', sourceRefs: [ref], taskId: ref.taskId, attemptId: ref.attemptId });
  scheduler.enqueue({ speech: 'Duplicate first', announceId: 'ann-1', sourceRefs: [ref], taskId: ref.taskId, attemptId: ref.attemptId });
  scheduler.enqueue({ speech: 'Second independent delivery', announceId: 'ann-2', sourceRefs: [ref], taskId: ref.taskId, attemptId: ref.attemptId });
  assert.equal(scheduler.pendingCount, 2);

  scheduler.clear();
  assert.deepEqual(
    outcomes.map((entry) => [entry.announceId, entry.outcome.kind]),
    [['ann-1', 'dismissed'], ['ann-2', 'dismissed']],
  );

  const fallbackOutcomes: DeliveryAttemptOutcome[] = [];
  const fallbackScheduler = new AnnounceScheduler({
    clock: makeClock(),
    presence: false,
    foregroundPhase: () => 'listening',
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    speakAnnounce: async (item) => {
      if (item.announceId !== undefined) spokenIds.push(item.announceId);
      return 'fallback';
    },
    onAnnounceOutcome: (_item, outcome) => {
      fallbackOutcomes.push(outcome);
    },
    log: () => {},
  });

  fallbackScheduler.enqueue({ speech: 'Fallback announcement', announceId: 'ann-fallback' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(spokenIds, ['ann-fallback']);
  assert.ok(fallbackOutcomes.some((outcome) => outcome.kind === 'spoken'));

  const overflowOutcomes: Array<{ readonly announceId?: string; readonly kind: string }> = [];
  const overflowScheduler = new AnnounceScheduler({
    clock: makeClock(),
    presence: false,
    foregroundPhase: () => 'busy',
    maxQueue: 1,
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    onAnnounceOutcome: (item, outcome) => {
      overflowOutcomes.push({ announceId: item.announceId, kind: outcome.kind });
    },
    log: () => {},
  });
  overflowScheduler.enqueue({ speech: 'Old announcement', announceId: 'ann-old' });
  overflowScheduler.enqueue({ speech: 'New announcement', announceId: 'ann-new' });
  assert.deepEqual(overflowOutcomes, [{ announceId: 'ann-old', kind: 'dismissed' }]);
});

test('S5.4 LiveOrchestrator grades interrupted background speech: early keeps pending/defers, substantial or retry exhaustion marks partially_delivered and syncs partialNotes', async () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const outbox = ledger.outbox;
  const orch = new LiveOrchestrator({ inner: stubAgent(), ledger });
  const { lane } = makeReadyLiveLane();
  orch.attachAudioLane(lane);

  const fullSpeech = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸';
  const ref = makeAttemptRef('task-grad', 'attempt-1');
  const annEarly = outbox.enqueue({
    sourceRefs: [ref],
    payload: { speech: fullSpeech, query: '查一下详细报告' },
    maxEarlyRetries: 1,
  });

  // 1) 未确认出声 (spokenBytes=0) -> progress='none'，earlyInterruptCount=1 <= 1 -> 保持 pending 并返回 'defer' 供安静窗重播。
  const firstAttempt = await orch.speakBackgroundReport(
    {
      speech: fullSpeech,
      announceId: annEarly.announceId,
      sourceRefs: [ref],
      taskId: ref.taskId,
      attemptId: ref.attemptId,
      query: '查一下详细报告',
    },
    async () => ({ spokenBytes: 0, interrupted: true, transcript: '' }),
  );
  assert.equal(firstAttempt, 'defer');
  assert.equal(outbox.get(annEarly.announceId)?.status, 'pending');
  assert.equal(outbox.get(annEarly.announceId)?.earlyInterruptCount, 1);

  // 2) 第二次早段打断（超过 maxEarlyRetries=1）-> 转 partially_delivered，返回 'spoken' 停止自动重播，暴露 remainingText。
  const secondAttempt = await orch.speakBackgroundReport(
    {
      speech: fullSpeech,
      announceId: annEarly.announceId,
      sourceRefs: [ref],
      taskId: ref.taskId,
      attemptId: ref.attemptId,
      query: '查一下详细报告',
    },
    async () => ({ spokenBytes: 400, interrupted: true, transcript: '一二三' }),
  );
  assert.equal(secondAttempt, 'spoken');
  assert.equal(outbox.get(annEarly.announceId)?.status, 'partially_delivered');
  assert.ok(outbox.listPartialNotes().some((note) => note.announceId === annEarly.announceId));

  // 3) 播完大半（>= 50%）直接转 partially_delivered，不消耗早段重试且返回 'spoken'。
  const annSubstantial = outbox.enqueue({
    sourceRefs: [makeAttemptRef('task-sub', 'attempt-1')],
    payload: { speech: fullSpeech, query: '长报告' },
    maxEarlyRetries: 2,
  });
  const substantialAttempt = await orch.speakBackgroundReport(
    {
      speech: fullSpeech,
      announceId: annSubstantial.announceId,
      sourceRefs: annSubstantial.sourceRefs,
      taskId: 'task-sub',
      attemptId: 'attempt-1',
      query: '长报告',
    },
    async () => ({
      spokenBytes: 120_000,
      spokenMs: 2_500,
      totalMs: 4_000,
      interrupted: true,
      transcript: '一二三四五六七八九十甲乙',
    }),
  );
  assert.equal(substantialAttempt, 'spoken');
  const storedSub = outbox.get(annSubstantial.announceId);
  assert.equal(storedSub?.status, 'partially_delivered');
  assert.equal(storedSub?.earlyInterruptCount, 0);
  assert.ok(outbox.listPartialNotes().some((note) => note.announceId === annSubstantial.announceId));
  orch.dispose();
});

test('S6.2 LiveOrchestrator shouldSkipBackgroundReport uses outbox as SSOT and supports 1:N announcements for one attempt', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const outbox = ledger.outbox;
  const orch = new LiveOrchestrator({ inner: stubAgent(), ledger });
  const ref = makeAttemptRef('task-ssot', 'attempt-1');

  const first = outbox.enqueue({ sourceRefs: [ref], payload: { speech: 'First notice' } });
  const second = outbox.enqueue({ sourceRefs: [ref], payload: { speech: 'Second notice' } });

  assert.equal(orch.shouldSkipBackgroundReport({ announceId: first.announceId, taskId: ref.taskId, attemptId: ref.attemptId }), false);
  assert.equal(orch.shouldSkipBackgroundReport({ announceId: second.announceId, taskId: ref.taskId, attemptId: ref.attemptId }), false);

  outbox.recordAttempt(first.announceId, { kind: 'spoken' });
  assert.equal(orch.shouldSkipBackgroundReport({ announceId: first.announceId, taskId: ref.taskId, attemptId: ref.attemptId }), true);
  assert.equal(orch.shouldSkipBackgroundReport({ announceId: second.announceId, taskId: ref.taskId, attemptId: ref.attemptId }), false);

  outbox.dismissPending('user_clear', { announceIds: [second.announceId] });
  assert.equal(orch.shouldSkipBackgroundReport({ announceId: second.announceId, taskId: ref.taskId, attemptId: ref.attemptId }), true);
  orch.dispose();
});

test('S6.2 lane replacement preserves pending task delivery state without fabricating dropped', () => {
  const state: LiveSessionState = {
    epoch: asEpoch(1),
    seq: 1,
    disposed: false,
    sentToolCallIds: [],
    turns: [],
    tasks: {
      'task-1': {
        taskId: 'task-1',
        attemptId: 'attempt-1',
        epoch: asEpoch(1),
        source: 'tool_call',
        query: 'Find the result',
        state: 'completed',
        executed: true,
        delivered: 'pending',
        updatedSeq: 1,
      },
    },
    taskOrder: ['task-1'],
    lastSnapshot: '',
    lastAnsweredLane: null,
  };

  const reduced = reduceLiveSession(state, { type: 'lane.replaced' });

  assert.equal(reduced.state.tasks['task-1']?.delivered, 'pending');
  assert.notEqual(reduced.state.tasks['task-1']?.delivered, 'dropped');
});

test('S6.2 foreground coverage emits mark_source_covered effect and supports 1:1 immediate delivery vs N:1 batch partial coverage', () => {
  const state: LiveSessionState = {
    epoch: asEpoch(1),
    seq: 1,
    disposed: false,
    sentToolCallIds: [],
    turns: [],
    tasks: {
      'task-1': {
        taskId: 'task-1',
        attemptId: 'attempt-1',
        epoch: asEpoch(1),
        source: 'tool_call',
        query: '查北京明天的天气详情',
        state: 'completed',
        executed: true,
        summary: '北京明天晴转多云，最高气温二十四度，适合出门。',
        delivered: 'pending',
        updatedSeq: 1,
      },
    },
    taskOrder: ['task-1'],
    lastSnapshot: '',
    lastAnsweredLane: null,
  };

  const reduced = reduceLiveSession(state, {
    type: 'turn.recorded',
    turnNo: 1,
    rawAsr: '北京明天天气怎么样',
    lane: 'live',
    assistantSpoken: '北京明天晴转多云，最高气温二十四度，适合出门。',
    endedAtMs: 10,
  });

  assert.ok(reduced.effects.some((effect) =>
    effect.type === 'mark_source_covered'
    && effect.reason === 'foreground_covered'
    && effect.refs.some((ref) => ref.taskId === 'task-1' && ref.attemptId === 'attempt-1'),
  ));
  assert.equal(reduced.state.tasks['task-1']?.delivered, 'pending');

  // Verify outbox coverage semantics for 1:1 vs N:1 batch when applying the emitted refs.
  const outbox = makeOutbox();
  const refA = makeAttemptRef('task-1', 'attempt-1');
  const refB = makeAttemptRef('task-2', 'attempt-1');
  const single = outbox.enqueue({ sourceRefs: [refA], payload: { speech: '北京明天晴转多云' } });
  const batch = outbox.enqueue({ sourceRefs: [refA, refB], payload: { speech: '天气和日程都查好了' } });

  outbox.markSourceCovered(refA, 'foreground_covered');
  assert.equal(outbox.get(single.announceId)?.status, 'delivered');
  assert.equal(outbox.get(batch.announceId)?.status, 'pending');

  outbox.markSourceCovered(refB, 'foreground_covered');
  assert.equal(outbox.get(batch.announceId)?.status, 'delivered');
});

test('S6.2 partial note synchronization is projected alongside unknown tasks in Omni snapshot', () => {
  const note = {
    announceId: 'announce-partial',
    sourceRefs: [makeAttemptRef('task-partial', 'attempt-1')],
    query: 'Summarize the report',
    remainingText: 'The final section remains.',
  };
  const state: LiveSessionState = {
    epoch: asEpoch(1),
    seq: 1,
    disposed: false,
    sentToolCallIds: [],
    turns: [],
    tasks: {
      'task-unknown': {
        taskId: 'task-unknown',
        attemptId: 'attempt-unknown',
        epoch: asEpoch(1),
        source: 'tool_call',
        query: 'Check the status',
        state: 'unknown',
        executed: false,
        delivered: 'pending',
        updatedSeq: 1,
      },
    },
    taskOrder: ['task-unknown'],
    partialNotes: [],
    lastSnapshot: '',
    lastAnsweredLane: null,
  };

  const reduced = reduceLiveSession(state, {
    type: 'outbox.partial_notes_synced',
    notes: [note],
  });

  assert.deepEqual(reduced.state.partialNotes, [note]);
  const snapshot = projectOmniSnapshot(reduced.state);
  assert.match(snapshot, /The final section remains\./);
  assert.match(snapshot, /unknown/i);
});

test('S6.2 R5-G4 stale turn.early_guarded/turn.delegated do not mutate turns and announce.settled never overwrites settled delivery', () => {
  const base = initialLiveSessionState();
  const withEpoch = reduceLiveSession(base, { type: 'lane.replaced' }).state;
  const completed = reduceLiveSession(withEpoch, {
    type: 'task.completed',
    report: {
      taskId: 'task-settled',
      attemptId: 'attempt-2',
      source: 'tool_call',
      query: '查询库存',
      summary: '库存充足',
    },
  }).state;
  const spoken = reduceLiveSession(completed, {
    type: 'announce.settled',
    taskId: 'task-settled',
    attemptId: 'attempt-2',
    outcome: 'spoken',
  }).state;
  assert.equal(spoken.tasks['task-settled']?.delivered, 'spoken');

  // Settled delivery must never be overwritten by a late interrupted or dropped outcome.
  const overwriteInterrupted = reduceLiveSession(spoken, {
    type: 'announce.settled',
    taskId: 'task-settled',
    attemptId: 'attempt-2',
    outcome: 'interrupted',
  });
  assert.equal(overwriteInterrupted.state.tasks['task-settled']?.delivered, 'spoken');
  assert.equal(overwriteInterrupted.state.seq, spoken.seq);

  const overwriteDropped = reduceLiveSession(spoken, {
    type: 'announce.settled',
    taskId: 'task-settled',
    attemptId: 'attempt-2',
    outcome: 'dropped',
  });
  assert.equal(overwriteDropped.state.tasks['task-settled']?.delivered, 'spoken');
  assert.equal(overwriteDropped.state.seq, spoken.seq);

  // Stale attempt on turn.early_guarded / turn.delegated must not mutate state.turns or emit tool outputs.
  const turnsBefore = structuredClone(spoken.turns);
  const staleEarly = reduceLiveSession(spoken, {
    type: 'turn.early_guarded',
    turnNo: 9,
    rawAsr: '过期早守卫',
    query: '过期早守卫',
    taskId: 'task-settled',
    attemptId: 'attempt-1',
  });
  assert.deepEqual(staleEarly.state.turns, turnsBefore);
  assert.deepEqual(staleEarly.effects, []);

  const staleDelegated = reduceLiveSession(spoken, {
    type: 'turn.delegated',
    turnNo: 10,
    rawAsr: '过期委派',
    query: '过期委派',
    taskId: 'task-settled',
    attemptId: 'attempt-1',
    toolCallId: 'call-stale',
  });
  assert.deepEqual(staleDelegated.state.turns, turnsBefore);
  assert.deepEqual(staleDelegated.effects, []);
});

test('S5.1/S6.2 Gate 2 regressions: ID-less N:1 isolation, 1:N sibling pending preservation, Outbox write failure, fallback skip, and cancelReportable host cancel', async () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const outbox = ledger.outbox;
  const refA: AttemptRef = { taskId: 'task-a', attemptId: 'att-a' };
  const refB: AttemptRef = { taskId: 'task-b', attemptId: 'att-b' };

  // 1. N:1 batch [A, B] must never be settled by an ID-less report carrying only [A].
  const batch = outbox.enqueue({
    sourceRefs: [refA, refB],
    payload: { speech: 'A和B都完成了', query: '合批任务' },
  });
  let cancelTurnCalls = 0;
  const inner: AgentProvider = {
    name: 'mock-inner-reg',
    reply: async () => ({ text: 'ok', speech: 'ok', path: 'dsh' }),
    hasActiveBackgroundWork: () => true,
    cancelTurn: () => { cancelTurnCalls += 1; },
  };
  const orchestrator = new LiveOrchestrator({ inner, ledger, log: () => {} });
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => true,
    enqueueSpeech: () => ({
      chunks: (async function* () { yield Buffer.from([1, 2]); })(),
      sampleRate: 24_000,
      transcript: () => 'A单独完成',
    }),
  };
  orchestrator.attachAudioLane(lane);

  const singleResult = await orchestrator.speakBackgroundReport(
    { speech: 'A单独完成', taskId: refA.taskId, attemptId: refA.attemptId },
    async () => ({ spokenBytes: 64, interrupted: false, transcript: 'A单独完成' }),
  );
  assert.equal(singleResult, 'spoken');
  assert.equal(outbox.get(batch.announceId)?.status, 'pending', 'N:1 合批条目不能被单源无 announceId 播报误结清');

  // 2. Fallback shouldSkipBackgroundReport without announceId consults outbox by AttemptRef.
  assert.equal(
    orchestrator.shouldSkipBackgroundReport({ taskId: refB.taskId, attemptId: refB.attemptId }),
    false,
    '无 announceId 时按 AttemptRef 命中 pending 条目，不得跳过',
  );

  // 3. 1:N sibling pending keeps Live task delivered at pending until every sibling settles.
  const sib1 = outbox.enqueue({ sourceRefs: [{ taskId: 'task-sib', attemptId: 'att-sib' }], payload: { speech: '兄弟1' } });
  const sib2 = outbox.enqueue({ sourceRefs: [{ taskId: 'task-sib', attemptId: 'att-sib' }], payload: { speech: '兄弟2' } });
  orchestrator.settleAnnounceOutcome(
    { announceId: sib1.announceId, taskId: 'task-sib', attemptId: 'att-sib', speech: '兄弟1' },
    'spoken',
  );
  assert.equal(outbox.get(sib1.announceId)?.status, 'delivered');
  assert.equal(outbox.get(sib2.announceId)?.status, 'pending');
  assert.equal(
    orchestrator.shouldSkipBackgroundReport({ taskId: 'task-sib', attemptId: 'att-sib' }),
    false,
    '兄弟条目仍 pending 时不能把该 AttemptRef 判为已播',
  );

  // 4. Outbox recordAttempt failure during speakBackgroundReport keeps Live projection pending and defers.
  const failLedger = new InMemoryBackgroundTaskLedgerV2();
  const failOutbox = failLedger.outbox;
  const failAnn = failOutbox.enqueue({
    sourceRefs: [{ taskId: 'task-fail-io', attemptId: 'att-fail-io' }],
    payload: { speech: '落盘会失败' },
  });
  const throwingOutbox: AnnouncementOutbox = {
    enqueue: (input) => failOutbox.enqueue(input),
    recordAttempt: () => { throw new Error('disk full'); },
    markSourceCovered: (ref, reason) => failOutbox.markSourceCovered(ref, reason),
    dismissPending: (reason) => failOutbox.dismissPending(reason),
    get: (id) => failOutbox.get(id),
    listPending: () => failOutbox.listPending(),
    listPartialNotes: () => failOutbox.listPartialNotes(),
    listAll: () => failOutbox.listAll(),
  };
  const throwingLedger = new Proxy<BackgroundTaskLedgerV2>(failLedger, {
    get(target, prop) {
      if (prop === 'outbox') return throwingOutbox;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const failOrch = new LiveOrchestrator({ inner, ledger: throwingLedger, log: () => {} });
  failOrch.attachAudioLane(lane);
  const ioResult = await failOrch.speakBackgroundReport(
    { announceId: failAnn.announceId, taskId: 'task-fail-io', attemptId: 'att-fail-io', speech: '落盘会失败' },
    async () => ({ spokenBytes: 64, interrupted: false, transcript: '落盘会失败' }),
  );
  assert.equal(ioResult, 'defer');
  assert.equal(failOutbox.get(failAnn.announceId)?.status, 'pending');
  assert.equal(
    failOrch.shouldSkipBackgroundReport({ announceId: failAnn.announceId, taskId: 'task-fail-io', attemptId: 'att-fail-io' }),
    false,
  );
  failOrch.dispose();

  // 5. cancelReportable with pending announcements AND busy host still cancels the host turn.
  const cancelOrch = new LiveOrchestrator({ inner, ledger, log: () => {} });
  cancelOrch.attachAudioLane(lane);
  const events: string[] = [];
  for await (const ev of cancelOrch.toEngine().respond(
    {
      no: asTurnNo(1),
      baseCommitSeq: asCommitSeq(1),
      text: '别查了',
      startedAtMs: 0,
      hasImage: false,
    },
    new AbortController().signal,
  )) {
    events.push(ev.type);
  }
  assert.ok(events.includes('done'));
  assert.equal(cancelTurnCalls, 1, '存在 pending 播报且宿主正忙时仍必须调用 inner.cancelTurn()');
  assert.deepEqual(outbox.listPending(), []);
  cancelOrch.dispose();
  orchestrator.dispose();
});
