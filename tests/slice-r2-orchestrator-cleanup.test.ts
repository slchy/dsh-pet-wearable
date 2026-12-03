import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import type {
  BackgroundTaskLedgerV2,
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import {
  LiveOrchestrator,
} from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import type {
  AgentAnnouncer,
  AgentAudioAnswer,
  AgentProvider,
  AgentReplyView,
  BackgroundTaskReport,
  DelegateReason,
} from '../src/providers.ts';
import type { AsrRefiner } from '../src/runtime/asr-refine.ts';
import type { HostCancelledEvent } from '../src/session/types.ts';
import type { AsrCommitCandidate } from '../src/voice/asr-commit-history.ts';

const PCM = Buffer.from([1, 2, 3, 4]);

function taskReport(taskId: string, summary: string): BackgroundTaskReport {
  return {
    taskId,
    source: 'tool_call',
    query: '查一下天气',
    summary,
  };
}

function turnOf(
  no: number,
  text: string,
  extra: Partial<Omit<TurnInput, 'no' | 'baseCommitSeq' | 'startedAtMs' | 'text'>> = {},
): TurnInput {
  const turnNo = asTurnNo(no);
  return {
    no: turnNo,
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
    ...extra,
  };
}

function audioAnswer(
  text: string,
  extra: {
    readonly delegate?: DelegateReason;
    readonly callId?: string;
  } = {},
): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => text,
    ...(extra.delegate === undefined
      ? {}
      : {
        delegateReason: () => extra.delegate ?? null,
        delegateText: () => null,
      }),
    ...(extra.callId === undefined ? {} : { delegateCallId: () => extra.callId ?? null }),
    chunks: (async function* oneChunk() {
      if (text !== '') yield PCM;
    })(),
  };
}

interface TestLane extends LiveAudioLane {
  readonly snapshots: string[];
  readonly toolOutputs: string[];
  readonly injections: Array<{ readonly user: string; readonly said: string }>;
  readonly speechPrompts: string[];
  backgroundCancels: number;
  discards: number;
}

interface LaneOptions {
  readonly healthy?: boolean;
  readonly dynamicContext?: boolean;
  readonly claim?: () => AgentAudioAnswer | null;
  readonly enqueueSpeech?: () => (AgentAudioAnswer & { interrupt?(): void }) | null;
  readonly onSnapshot?: (snapshot: string) => void;
}

function testLane(options: LaneOptions = {}): TestLane {
  const snapshots: string[] = [];
  const toolOutputs: string[] = [];
  const injections: Array<{ user: string; said: string }> = [];
  const speechPrompts: string[] = [];
  const lane: TestLane = {
    snapshots,
    toolOutputs,
    injections,
    speechPrompts,
    backgroundCancels: 0,
    discards: 0,
    willServe: () => options.healthy ?? true,
    claim: () => options.claim?.() ?? audioAnswer('嗯，在的。'),
    canSpeakBackground: () => true,
    enqueueSpeech(prompt): (AgentAudioAnswer & { interrupt?(): void }) | null {
      speechPrompts.push(prompt);
      return options.enqueueSpeech?.() ?? audioAnswer('收到');
    },
    ...(options.dynamicContext === false
      ? {}
      : {
        updateDynamicContext(snapshot: string): void {
          snapshots.push(snapshot);
          options.onSnapshot?.(snapshot);
        },
      }),
    sendFunctionCallOutput(callId): void {
      toolOutputs.push(callId);
    },
    injectAnswer(user, said): void {
      injections.push({ user, said });
    },
    cancelBackgroundSpeech(): void {
      lane.backgroundCancels += 1;
    },
    discard(): void {
      lane.discards += 1;
    },
  };
  return lane;
}

interface FakeAgent {
  readonly agent: AgentProvider;
  readonly replyCalls: string[];
  readonly cancelCalls: number[];
  announce: AgentAnnouncer | null;
  nativeCancelled: ((event: HostCancelledEvent) => void) | null;
}

function fakeAgent(
  reply: AgentProvider['reply'] = async () => ({ text: '', speech: '' }),
): FakeAgent {
  const result: FakeAgent = {
    replyCalls: [],
    cancelCalls: [],
    announce: null,
    nativeCancelled: null,
    agent: {
      name: 'fixture-agent',
      setAnnouncer(callback): void {
        result.announce = callback;
      },
      setNativeCancelledHandler(callback): void {
        result.nativeCancelled = callback;
      },
      cancelTurn(ticket): void {
        result.cancelCalls.push(ticket?.no ?? 0);
      },
      reply(text, image, note, turn): Promise<AgentReplyView> {
        result.replyCalls.push(text);
        return reply(text, image, note, turn);
      },
    },
  };
  return result;
}

function inMemoryLedger(
  initialTasks: readonly PersistedBackgroundTaskV2[] = [],
): BackgroundTaskLedgerV2 & { readonly cancelRequests: number } {
  const outbox = new InMemoryAnnouncementOutbox();
  const records = new Map(initialTasks.map((task) => [task.taskId, task]));
  let nextTask = 0;
  let cancelRequests = 0;
  return {
    file: 'fixture-ledger.jsonl',
    processEpoch: 'fixture-epoch',
    ledgerSeq: 1,
    outbox,
    subscribe: () => () => {},
    create(input) {
      nextTask += 1;
      const taskId = input.taskId ?? `fixture-task-${nextTask}`;
      const attemptId = input.attemptId ?? `fixture-attempt-${nextTask}`;
      records.set(taskId, {
        taskId,
        activeAttemptId: attemptId,
        query: input.query,
        source: input.source,
        silent: input.silent,
        createdAtMs: 0,
        updatedAtMs: 0,
        attempts: [{ attemptId, state: 'queued', processEpoch: 'fixture-epoch' }],
      });
      return { taskId, attemptId };
    },
    start(taskId, attemptId) {
      const task = records.get(taskId);
      if (task === undefined) return;
      records.set(taskId, {
        ...task,
        attempts: task.attempts.map((attempt): PersistedAttemptV2 => attempt.attemptId === attemptId
          ? { ...attempt, state: 'running' }
          : attempt),
      });
    },
    bindHandoff() {},
    recordResult() {
      throw new Error('unexpected task result');
    },
    markUnknown() {},
    markRecoveredUnknown() {
      return [];
    },
    requestCancel() {
      cancelRequests += 1;
      return false;
    },
    rejectCancel() {
      throw new Error('unexpected cancel rejection');
    },
    confirmCancelled() {},
    retry() {
      throw new Error('unexpected retry');
    },
    prune() {},
    get(taskId) {
      return records.get(taskId);
    },
    list() {
      return [...records.values()];
    },
    canContinue() {
      return false;
    },
    close() {},
    get cancelRequests() {
      return cancelRequests;
    },
  };
}

function recoveredTask(): PersistedBackgroundTaskV2 {
  const attemptId = 'recovered-attempt';
  return {
    taskId: 'recovered-task',
    activeAttemptId: attemptId,
    query: '查一下天气',
    source: 'tool_call',
    silent: false,
    createdAtMs: 0,
    updatedAtMs: 0,
    attempts: [{
      attemptId,
      state: 'completed',
      processEpoch: 'previous-process',
      result: { attemptId, status: 'completed', summary: '恢复结论' },
    }],
  };
}

async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function collect(source: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

async function runTurn(host: LiveOrchestrator, turn: TurnInput): Promise<EngineEvent[]> {
  return collect(host.toEngine().respond(turn, new AbortController().signal));
}

test('R2.1 session.disposed advances once and leaves the reducer in an absorbing state', () => {
  const initial = initialLiveSessionState();
  assert.equal(initial.disposed, false);
  assert.deepEqual(initial.sentToolCallIds, []);

  const populated = reduceLiveSession(initial, {
    type: 'task.seeded',
    taskId: 'task-live',
    source: 'tool_call',
    query: '查一下天气',
    state: 'running',
    executed: false,
    delivered: 'pending',
  });
  assert.notEqual(populated.state.lastSnapshot, '');

  const disposed = reduceLiveSession(populated.state, { type: 'session.disposed' });
  assert.equal(disposed.state.disposed, true);
  assert.equal(disposed.state.seq, populated.state.seq + 1);
  assert.deepEqual(disposed.effects, []);
});

test('R2.1 every event is inert after the state is disposed', () => {
  const populated = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.seeded',
    taskId: 'task-live',
    source: 'tool_call',
    query: '查一下天气',
    state: 'running',
    executed: false,
    delivered: 'pending',
  });
  const absorbedState: LiveSessionState = { ...populated.state, disposed: true };
  const events: LiveSessionEvent[] = [
    { type: 'session.disposed' },
    { type: 'lane.replaced' },
    {
      type: 'turn.delegated',
      turnNo: 2,
      rawAsr: '查天气',
      query: '查天气',
      taskId: 'late-task',
    },
    { type: 'task.lifecycle', taskId: 'task-live', status: 'running' },
    { type: 'task.completed', report: taskReport('task-live', '迟到结论') },
    { type: 'announce.settled', taskId: 'task-live', outcome: 'spoken', summary: '迟到结论' },
  ];
  for (const event of events) {
    const result = reduceLiveSession(absorbedState, event);
    assert.equal(result.state, absorbedState, `${event.type} must preserve the state reference`);
    assert.deepEqual(result.effects, [], `${event.type} must emit no effects`);
  }
});

test('R2.2 active and terminal duplicate delegations do not resend a callId', () => {
  const firstEvent: LiveSessionEvent = {
    type: 'turn.delegated',
    turnNo: 1,
    rawAsr: '查天气',
    query: '查天气',
    taskId: 'task-one',
    toolCallId: 'call-same',
  };
  const first = reduceLiveSession(initialLiveSessionState(), firstEvent);
  assert.deepEqual(
    first.effects.filter((effect) => effect.type === 'send_tool_output').map((effect) => effect.callId),
    ['call-same'],
  );

  const activeDuplicate = reduceLiveSession(first.state, firstEvent);
  assert.deepEqual(
    activeDuplicate.effects.filter((effect) => effect.type === 'send_tool_output'),
    [],
    'an active duplicate delegation must not resend output',
  );

  const terminal = reduceLiveSession(activeDuplicate.state, {
    type: 'task.lifecycle',
    taskId: 'task-one',
    status: 'cancelled',
  });
  const terminalDuplicate = reduceLiveSession(terminal.state, firstEvent);
  assert.deepEqual(
    terminalDuplicate.effects.filter((effect) => effect.type === 'send_tool_output'),
    [],
    'a terminal task must not reopen a sent call ID',
  );
});

test('R2.2 different callIds deliver independently and lane replacement clears the dedupe set', () => {
  const firstEvent: LiveSessionEvent = {
    type: 'turn.delegated',
    turnNo: 1,
    rawAsr: '查天气',
    query: '查天气',
    taskId: 'task-one',
    toolCallId: 'call-same',
  };
  const first = reduceLiveSession(initialLiveSessionState(), firstEvent);
  assert.deepEqual(first.state.sentToolCallIds, ['call-same']);
  const otherCall = reduceLiveSession(first.state, {
    type: 'turn.delegated',
    turnNo: 2,
    rawAsr: '查路况',
    query: '查路况',
    taskId: 'task-two',
    toolCallId: 'call-other',
  });
  assert.deepEqual(
    otherCall.effects.filter((effect) => effect.type === 'send_tool_output').map((effect) => effect.callId),
    ['call-other'],
  );

  const replaced = reduceLiveSession(otherCall.state, { type: 'lane.replaced' });
  assert.deepEqual(replaced.state.sentToolCallIds, []);
  const nextEpoch = reduceLiveSession(replaced.state, {
    ...firstEvent,
    turnNo: 1,
    taskId: 'task-next-epoch',
  });
  assert.deepEqual(
    nextEpoch.effects.filter((effect) => effect.type === 'send_tool_output').map((effect) => effect.callId),
    ['call-same'],
  );
});

test('R2.2 the dedupe set retains at least the most recent 64 callIds', () => {
  let state = initialLiveSessionState();
  const delegatedEvents: LiveSessionEvent[] = [];
  for (let index = 0; index < 64; index += 1) {
    const event: LiveSessionEvent = {
      type: 'turn.delegated',
      turnNo: index + 1,
      rawAsr: `查询 ${index}`,
      query: `查询 ${index}`,
      taskId: `task-${index}`,
      toolCallId: `call-${index}`,
    };
    delegatedEvents.push(event);
    const reduced = reduceLiveSession(state, event);
    assert.deepEqual(
      reduced.effects.filter((effect) => effect.type === 'send_tool_output').map((effect) => effect.callId),
      [`call-${index}`],
    );
    state = reduced.state;
  }
  assert.equal(state.sentToolCallIds.length >= 64, true);

  for (const event of delegatedEvents) {
    const repeated = reduceLiveSession(state, event);
    assert.deepEqual(repeated.effects.filter((effect) => effect.type === 'send_tool_output'), []);
    state = repeated.state;
  }
});

test('R2.3 first lane and replacement lane receive one recovered snapshot seeded before attachment', () => {
  const agent = fakeAgent();
  const ledger = inMemoryLedger([recoveredTask()]);
  ledger.outbox.enqueue({
    sourceRefs: [{ taskId: 'recovered-task', attemptId: 'recovered-attempt' }],
    payload: { speech: '恢复结论', summary: '恢复结论' },
  });
  const host = new LiveOrchestrator({ inner: agent.agent, ledger });
  try {
    assert.equal(host.seedRecoveredTasks(), 1);
    const lane = testLane();
    host.attachAudioLane(lane);
    assert.equal(lane.snapshots.length, 1);
    assert.match(lane.snapshots[0] ?? '', /恢复结论/u);

    const replacement = testLane();
    host.attachAudioLane(replacement);
    assert.deepEqual(replacement.snapshots, [lane.snapshots[0]]);
  } finally {
    host.dispose();
  }
});

test('R2.3 lane replacement with a task synchronizes one current snapshot and drops old facts', async () => {
  const agent = fakeAgent(() => new Promise<AgentReplyView>(() => {}));
  const host = new LiveOrchestrator({ inner: agent.agent });
  const laneOne = testLane({
    claim: () => audioAnswer('我查查。', { delegate: 'delegate' }),
  });
  try {
    host.attachAudioLane(laneOne);
    await runTurn(host, turnOf(1, '查一下天气'));
    const oldSnapshot = laneOne.snapshots.find((snapshot) => snapshot.includes('状态=running'));
    assert.ok(oldSnapshot !== undefined, 'the first lane must hold a live task snapshot');

    const laneTwo = testLane();
    host.attachAudioLane(laneTwo);
    assert.deepEqual(laneTwo.snapshots, ['']);
    assert.equal(laneTwo.snapshots.includes(oldSnapshot), false);
  } finally {
    host.dispose();
  }

});

test('R2.3 lane replacement without tasks sends one empty snapshot to the new lane', () => {
  const emptyHost = new LiveOrchestrator({ inner: fakeAgent().agent });
  try {
    emptyHost.attachAudioLane(testLane());
    const replacement = testLane();
    emptyHost.attachAudioLane(replacement);
    assert.deepEqual(replacement.snapshots, ['']);
  } finally {
    emptyHost.dispose();
  }
});

test('R2.3 snapshot exceptions do not block reports or replay failed snapshots on later turns', async () => {
  const agent = fakeAgent(async () => ({ text: '天气已查到', speech: '天气已查到' }));
  const failedSnapshots: string[] = [];
  const lane = testLane({
    claim: () => audioAnswer('我查查。', { delegate: 'delegate' }),
    onSnapshot(snapshot) {
      if (snapshot.includes('状态=completed')) {
        failedSnapshots.push(snapshot);
        throw new Error('snapshot unavailable');
      }
    },
  });
  const host = new LiveOrchestrator({ inner: agent.agent, log: () => {} });
  const reports: BackgroundTaskReport[] = [];
  host.attachAudioLane(lane);
  host.setTaskReporter((report) => reports.push(report));
  try {
    await runTurn(host, turnOf(1, '查一下天气'));
    await settle();

    assert.equal(failedSnapshots.length, 1);
    assert.equal(reports.length, 1, 'the report effect in the same batch must still be delivered');
    const failedSnapshot = failedSnapshots[0];
    assert.ok(failedSnapshot !== undefined);

    await runTurn(host, turnOf(2, '在吗'));
    await settle();
    assert.equal(
      failedSnapshots.filter((snapshot) => snapshot === failedSnapshot).length,
      1,
      'a later turn must not replay a failed snapshot from the orchestrator',
    );
  } finally {
    host.dispose();
  }
});

test('R2.3 taskReporter failures remain pending until one later external trigger succeeds', async () => {
  const targetId = 'report-retry-target';
  const agent = fakeAgent(async () => ({
    text: '',
    speech: '',
    asyncDispatched: true,
    asyncTargetId: targetId,
  }));
  const host = new LiveOrchestrator({ inner: agent.agent });
  const reports: BackgroundTaskReport[] = [];
  let failFirst = true;
  host.setTaskReporter((report) => {
    reports.push(report);
    if (failFirst) {
      failFirst = false;
      throw new Error('report unavailable');
    }
  });
  try {
    assert.ok(agent.announce !== null);
    await runTurn(host, turnOf(1, '查一下天气'));
    agent.announce('后台报告', undefined, { targetId });
    await settle();
    assert.equal(reports.length, 1);
    const failedReport = reports[0];
    assert.ok(failedReport !== undefined);

    await runTurn(host, turnOf(2, '在吗'));
    assert.equal(reports.length, 2);
    assert.equal(reports[1]?.taskId, failedReport.taskId);
    assert.equal(reports[1]?.summary, failedReport.summary);

    await runTurn(host, turnOf(3, '嗯'));
    assert.equal(reports.length, 2, 'a successful report must not be delivered again');
  } finally {
    host.dispose();
  }
});

test('R2.4 dispose aborts an in-flight ASR refinement before foreground reply', async () => {
  let sawAbort = false;
  let finishedBeforeExternalAbort = false;
  let beginRefine: (() => void) | null = null;
  const refinementStarted = new Promise<void>((resolve) => {
    beginRefine = resolve;
  });
  const refiner: AsrRefiner = (request) => new Promise<string | null>((resolve) => {
    beginRefine?.();
    request.signal?.addEventListener('abort', () => {
      sawAbort = true;
      resolve(null);
    }, { once: true });
  });
  const agent = fakeAgent();
  const host = new LiveOrchestrator({ inner: agent.agent, refineAsr: refiner });
  const turnController = new AbortController();
  const pendingTurn = host.toEngine().respond(
    turnOf(1, '你好', { utterancePcm: Buffer.alloc(8_000) }),
    turnController.signal,
  )[Symbol.asyncIterator]();
  const pendingNext = pendingTurn.next();
  void pendingNext.then(() => {
    finishedBeforeExternalAbort = true;
  });
  await refinementStarted;
  host.dispose();

  await settle(2);
  const abortedByDispose = sawAbort;
  const finishedByDispose = finishedBeforeExternalAbort;
  turnController.abort();
  const result = await pendingNext;
  assert.equal(abortedByDispose, true);
  assert.equal(finishedByDispose, true);
  assert.equal(result.done, true);
  assert.deepEqual(agent.replyCalls, [], 'dispose must not continue into inner.reply');
});

test('R2.4 dispose aborts a pending Omni speech stream', async () => {
  let speechInterrupted = 0;
  const hangingSpeech: AgentAudioAnswer & { interrupt(): void } = {
    sampleRate: 24_000,
    transcript: () => '',
    chunks: {
      [Symbol.asyncIterator]() {
        return { next: () => new Promise<IteratorResult<Buffer>>(() => {}) };
      },
    },
    interrupt() {
      speechInterrupted += 1;
    },
  };
  const announceLane = testLane({
    healthy: true,
    enqueueSpeech: () => hangingSpeech,
  });
  const announceAgent = fakeAgent();
  const announceHost = new LiveOrchestrator({ inner: announceAgent.agent });
  announceHost.attachAudioLane(announceLane);
  const candidate: AsrCommitCandidate = {
    commitSeq: asCommitSeq(1),
    preCommitPartial: '你说今天天气',
    stableAtMs: 1,
    finalSentence: '你说今天电器',
    editRatio: 0.5,
  };
  const turnController = new AbortController();
  const pendingSpeech = announceHost.toEngine().respond(
    turnOf(1, '你说今天电器', { asrCandidates: [candidate] }),
    turnController.signal,
  )[Symbol.asyncIterator]();
  try {
    const first = await pendingSpeech.next();
    assert.equal(first.value?.type, 'meta');
    const waiting = pendingSpeech.next();
    let endedBeforeExternalAbort = false;
    void waiting.then(() => {
      endedBeforeExternalAbort = true;
    });
    await settle(1);
    announceHost.dispose();
    await settle(2);
    const interruptedByDispose = speechInterrupted;
    const endedByDispose = endedBeforeExternalAbort;
    turnController.abort();
    const ended = await waiting;
    assert.equal(endedByDispose, true);
    assert.equal(interruptedByDispose, 1);
    assert.equal(ended.done, true);
    assert.deepEqual(announceAgent.replyCalls, []);
  } finally {
    announceHost.dispose();
  }

});

test('R2.4 dispose preserves ledger-backed background work already in inner.reply', async () => {
  let markReplyEntered: (() => void) | null = null;
  const replyEntered = new Promise<void>((resolve) => {
    markReplyEntered = resolve;
  });
  const ledger = inMemoryLedger();
  const backgroundAgent = fakeAgent(() => {
    markReplyEntered?.();
    return new Promise<AgentReplyView>(() => {});
  });
  const backgroundHost = new LiveOrchestrator({ inner: backgroundAgent.agent, ledger });
  backgroundHost.attachAudioLane(testLane({
    claim: () => audioAnswer('已交后台', { delegate: 'delegate' }),
  }));
  await runTurn(backgroundHost, turnOf(1, '查一下天气'));
  await replyEntered;
  const running = ledger.list()[0];
  assert.ok(running);
  assert.equal(running.attempts[0]?.state, 'running');

  backgroundHost.dispose();
  await settle();
  assert.equal(backgroundAgent.cancelCalls.length, 0);
  assert.equal(ledger.get(running.taskId)?.attempts[0]?.state, 'running');
});

test('R2.4 attachAudioLane after dispose does not replace the active lane', () => {
  const host = new LiveOrchestrator({ inner: fakeAgent().agent });
  host.attachAudioLane(testLane({ dynamicContext: false }));
  host.dispose();
  host.dispose();

  const replacementLane = testLane({ dynamicContext: false, healthy: false });
  host.attachAudioLane(replacementLane);
  assert.equal(host.willServeAudio('在吗'), true);
  assert.deepEqual(replacementLane.snapshots, []);
});

test('R2.4 announce settlement and native cancellation hooks are inert after dispose', () => {
  const ledger = inMemoryLedger([{
    taskId: 'native-task',
    activeAttemptId: 'native-attempt',
    query: '查一下天气',
    source: 'tool_call',
    silent: false,
    createdAtMs: 0,
    updatedAtMs: 0,
    attempts: [{
      attemptId: 'native-attempt',
      state: 'running',
      processEpoch: 'fixture-epoch',
      binding: { kind: 'job', asyncTargetId: 'late-target', delegated: true },
    }],
  }]);
  const agent = fakeAgent();
  const host = new LiveOrchestrator({ inner: agent.agent, ledger });
  const currentLane = testLane({ dynamicContext: false });
  host.attachAudioLane(currentLane);
  const onNativeCancelled = agent.nativeCancelled;
  const outboxBefore = ledger.outbox.listAll();
  host.dispose();
  host.dispose();

  host.settleAnnounceDropped({ taskId: 'late-task', speech: '迟到结论' });
  host.noteFallbackAnnounceSpoken({ taskId: 'late-task', query: '旧问题', speech: '迟到结论' }, false);
  onNativeCancelled?.({ targetId: 'late-target', kind: 'job', reason: 'cancelled' });

  assert.deepEqual(currentLane.injections, []);
  assert.deepEqual(currentLane.snapshots, []);
  assert.equal(ledger.cancelRequests, 0);
  assert.deepEqual(ledger.outbox.listAll(), outboxBefore);
  assert.equal(ledger.get('native-task')?.attempts[0]?.state, 'running');
});

test('R2.3 source removes effect replay state and legacy answer injection', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/pipelines/live-orchestrator.ts', import.meta.url)),
    'utf8',
  );
  const forbidden = [
    'confirmedSnapshot',
    'pendingSnapshot',
    'confirmedCallIds',
    'pendingToolOutputs',
    'confirmedDeleteIds',
    'pendingDeleteIds',
    'flushPendingEffects',
    'flushingPending',
    'legacyUnspokenPushed',
    'flushUnspoken',
    'laneUsesSnapshot',
    'injectAnswer',
    'private disposed',
    'signal.aborted || this.disposed',
    'this.disposed || signal.aborted',
  ];
  for (const value of forbidden) {
    assert.equal(source.includes(value), false, `orchestrator still contains ${value}`);
  }
});
