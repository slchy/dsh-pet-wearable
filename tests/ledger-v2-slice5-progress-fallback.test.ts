import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import { VoiceAgent } from '../src/agent.ts';
import {
  BackgroundTaskBus,
  type AdoptedAsyncHandoff,
} from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  AnnounceMeta,
  BackgroundTaskReport,
} from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { AnnounceEvidence } from '../src/session/types.ts';

const parentId = 'slice5-parent';
const childId = 'child-1';

function userMessage(
  source: Record<string, unknown>,
  id: string,
  text: string,
): Record<string, unknown> {
  return {
    type: 'user/message',
    data: {
      content: [{ type: 'text', text }],
      source,
      role: 'user',
      id,
    },
  };
}

function openSpontaneousTurn(
  router: TurnRouter,
  sessionId: string,
  turn: number,
  generation: number,
): void {
  router.consumeStatus('running', sessionId, sessionId);
  router.observeTurnBoundary(
    { type: 'turn/start', data: { turn } },
    sessionId,
    sessionId,
    true,
    generation,
  );
  router.observeAnnouncementSource(
    { type: 'turn/start', data: { turn } },
    sessionId,
    sessionId,
    generation,
  );
}

function observeUserMessage(
  router: TurnRouter,
  event: Record<string, unknown>,
  sessionId: string,
  generation: number,
): void {
  router.observeAnnouncementSource(event, sessionId, sessionId, generation);
}

function closeSpontaneousTurn(
  router: TurnRouter,
  sessionId: string,
  turn: number,
  generation: number,
): {
  readonly evidence?: AnnounceEvidence;
  readonly evidences?: readonly AnnounceEvidence[];
} {
  router.acceptAssistantText({ turn }, 'Spontaneous summary');
  router.observeTurnBoundary(
    { type: 'turn/end', data: { turn } },
    sessionId,
    sessionId,
    true,
    generation,
  );
  const announce = router
    .consumeStatus('idle', sessionId, sessionId)
    .find((effect) => effect.type === 'announce');
  assert.ok(announce !== undefined && announce.type === 'announce');
  return {
    ...(announce.evidence === undefined ? {} : { evidence: announce.evidence }),
    ...(announce.evidences === undefined ? {} : { evidences: announce.evidences }),
  };
}

async function createLedger(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-slice5-progress-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
  });

  t.after(async () => {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  });

  return ledger;
}

function activeAttempt(
  ledger: FileBackgroundTaskLedgerV2,
  taskId: string,
) {
  const task = ledger.get(taskId);
  return task?.attempts.find((attempt) => attempt.attemptId === task.activeAttemptId);
}

async function letDispatchStart(): Promise<void> {
  await setImmediate();
  await setImmediate();
}

test('S12.1 agent-message stays progress after subagent.finished and cannot settle attempt 2', async (t) => {
  const ledger = await createLedger(t);
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      execute: async () => ({
        text: '[ASYNC]',
        asyncDispatched: true,
        asyncTargetId: childId,
        asyncChildId: childId,
        asyncParentSessionId: parentId,
        asyncDshSessionId: parentId,
        asyncKind: 'continuable_subagent',
      }),
    },
    onReport: (report) => reports.push(report),
  });
  t.after(() => bus.dispose());

  const handle = bus.dispatch({
    query: 'continue child attempt 2',
    source: 'tool_call',
    turnNo: 2,
  });
  await letDispatchStart();
  assert.ok(handle.attemptId);
  assert.equal(activeAttempt(ledger, handle.taskId)?.state, 'running');
  assert.equal(activeAttempt(ledger, handle.taskId)?.binding?.asyncTargetId, childId);

  const router = new TurnRouter();
  const generation = 12;
  router.observeSubagentLifecycle({
    kind: 'subagent_started',
    parentSessionId: parentId,
    childSessionId: childId,
  }, parentId, generation);
  assert.equal(router.isChildActive(childId), true);

  router.observeSubagentLifecycle({
    kind: 'subagent_finished',
    parentSessionId: parentId,
    childSessionId: childId,
    agentId: childId,
    status: 'ok',
    stopReason: 'completed',
    lastAssistantMessage: 'First attempt finished',
  }, parentId, generation);
  assert.equal(router.isChildActive(childId), false);

  openSpontaneousTurn(router, parentId, 2, generation);
  observeUserMessage(
    router,
    userMessage(
      { kind: 'agent-message', form: 'relay', senderSessionId: childId },
      'notice-attempt2-prog',
      `Agent ${childId} sent a message: Attempt 2 progress`,
    ),
    parentId,
    generation,
  );
  const progress = closeSpontaneousTurn(router, parentId, 2, generation);

  assert.equal(progress.evidence?.sourceKind, 'agent-message');
  assert.equal(progress.evidence?.isProgress, true);
  assert.equal(progress.evidences?.[0]?.isProgress, true);

  bus.ingestExternalAnnouncement(
    'Attempt 2 progress',
    undefined,
    undefined,
    childId,
    {
      ...(progress.evidence?.targetId === undefined ? {} : { targetId: progress.evidence.targetId }),
      ...(progress.evidence?.sourceKind === undefined ? {} : { sourceKind: progress.evidence.sourceKind }),
      ...(progress.evidence?.noticeId === undefined ? {} : { noticeId: progress.evidence.noticeId }),
      ...(progress.evidence?.isProgress === undefined ? {} : { isProgress: progress.evidence.isProgress }),
      evidences: progress.evidences ?? [],
    },
  );
  assert.equal(activeAttempt(ledger, handle.taskId)?.state, 'running');
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);

  bus.ingestExternalAnnouncement('Attempt 2 complete', undefined, undefined, childId, {
    targetId: childId,
    sourceKind: 'subagent-settled',
    noticeId: 'notice-attempt2-done',
    isProgress: false,
    evidences: [{
      targetId: childId,
      kind: 'continuable_subagent',
      sourceKind: 'subagent-settled',
      noticeId: 'notice-attempt2-done',
      isProgress: false,
    }],
  });

  assert.equal(activeAttempt(ledger, handle.taskId)?.state, 'completed');
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [{
    taskId: handle.taskId,
    attemptId: handle.attemptId,
  }]);
});

test('S12.1 agent-message is always progress without a prior start and settles monotonically within a turn', () => {
  const router = new TurnRouter();
  const generation = 13;

  openSpontaneousTurn(router, parentId, 2, generation);
  observeUserMessage(
    router,
    userMessage(
      { kind: 'agent-message', form: 'relay', senderSessionId: childId },
      'notice-no-start',
      `Agent ${childId} sent a message`,
    ),
    parentId,
    generation,
  );
  const progress = closeSpontaneousTurn(router, parentId, 2, generation);
  assert.equal(progress.evidence?.sourceKind, 'agent-message');
  assert.equal(progress.evidence?.isProgress, true);

  const settledFirst = new TurnRouter();
  openSpontaneousTurn(settledFirst, parentId, 3, generation);
  observeUserMessage(
    settledFirst,
    userMessage(
      { kind: 'agent-message', form: 'relay', senderSessionId: childId },
      'notice-order-progress',
      'Progress',
    ),
    parentId,
    generation,
  );
  observeUserMessage(
    settledFirst,
    userMessage(
      { kind: 'subagent-settled', form: 'notice', senderSessionId: childId },
      'notice-order-done',
      'Done',
    ),
    parentId,
    generation,
  );
  const upgraded = closeSpontaneousTurn(settledFirst, parentId, 3, generation);
  assert.equal(upgraded.evidence?.sourceKind, 'subagent-settled');
  assert.equal(upgraded.evidence?.isProgress, false);
  assert.equal(upgraded.evidences?.[0]?.isProgress, false);

  const progressAfterSettlement = new TurnRouter();
  openSpontaneousTurn(progressAfterSettlement, parentId, 4, generation);
  observeUserMessage(
    progressAfterSettlement,
    userMessage(
      { kind: 'subagent-settled', form: 'notice', senderSessionId: childId },
      'notice-done-first',
      'Done',
    ),
    parentId,
    generation,
  );
  observeUserMessage(
    progressAfterSettlement,
    userMessage(
      { kind: 'agent-message', form: 'relay', senderSessionId: childId },
      'notice-progress-last',
      'Progress',
    ),
    parentId,
    generation,
  );
  const preserved = closeSpontaneousTurn(progressAfterSettlement, parentId, 4, generation);
  assert.equal(preserved.evidence?.sourceKind, 'subagent-settled');
  assert.equal(preserved.evidence?.isProgress, false);
  assert.equal(preserved.evidences?.[0]?.isProgress, false);
});

test('S14.2 VoiceAgent with no announcer drops offline progress but queues a standalone notification', (t) => {
  const outbox = new InMemoryAnnouncementOutbox();
  const session = { onAnnounce: null } as unknown as DshSession;
  const agent = new VoiceAgent(session, () => {}, outbox);
  t.after(() => agent.dispose());

  const onAnnounce = session.onAnnounce;
  assert.ok(onAnnounce !== null);
  onAnnounce?.('正在处理...', {
    targetId: childId,
    kind: 'continuable_subagent',
    sourceKind: 'agent-message',
    noticeId: 'n-prog-cli',
    isProgress: true,
  }, [{
    targetId: childId,
    kind: 'continuable_subagent',
    sourceKind: 'agent-message',
    noticeId: 'n-prog-cli',
    isProgress: true,
  }]);

  assert.equal(outbox.listAll().length, 0);

  onAnnounce?.('系统通知', undefined, undefined);
  assert.equal(outbox.listPending().length, 1);
});

test('S15.1 adoptDispatched binds a handed-off job and settles it from the external announcement', async (t) => {
  const ledger = await createLedger(t);
  const reports: BackgroundTaskReport[] = [];
  const lifecycle: string[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { execute: async () => ({ text: '' }) },
    onReport: (report) => reports.push(report),
    onLifecycle: (event) => lifecycle.push(event.type),
  });
  t.after(() => bus.dispose());

  const request = {
    query: '跑部署检查',
    source: 'tool_call' as const,
    turnNo: 1,
  };
  const handoff: AdoptedAsyncHandoff = {
    asyncTargetId: 'job-fb-1',
    asyncKind: 'job',
    asyncDshSessionId: 'sess-main',
  };
  const handle = bus.adoptDispatched(request, handoff);

  assert.notEqual(handle.accepted, false);
  assert.equal(handle.state(), 'running');
  const persisted = ledger.get(handle.taskId);
  assert.ok(persisted);
  assert.equal(persisted.attempts.length, 1);
  assert.equal(persisted.attempts[0]?.state, 'running');
  assert.equal(persisted.attempts[0]?.binding?.kind, 'job');
  assert.equal(persisted.attempts[0]?.binding?.asyncTargetId, 'job-fb-1');
  assert.equal(persisted.attempts[0]?.binding?.delegated, true);
  assert.deepEqual(lifecycle, ['queued', 'running']);

  bus.ingestExternalAnnouncement(
    '部署检查通过',
    'happy',
    undefined,
    'job-fb-1',
    {
      targetId: 'job-fb-1',
      sourceKind: 'tool-jobs',
      noticeId: 'notice-fb-1',
      isProgress: false,
    },
  );

  assert.equal(activeAttempt(ledger, handle.taskId)?.state, 'completed');
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [{
    taskId: handle.taskId,
    attemptId: handle.attemptId,
  }]);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.sourceRefs, [{
    taskId: handle.taskId,
    attemptId: handle.attemptId,
  }]);
});

test('S15.1 adoptDispatched fail-closes missing targets and refuses writes after dispose', async (t) => {
  const unknownLedger = await createLedger(t);
  const unknownBus = new BackgroundTaskBus({
    ledger: unknownLedger,
    runner: { execute: async () => ({ text: '' }) },
    onReport: () => {},
  });
  t.after(() => unknownBus.dispose());

  const unknown = unknownBus.adoptDispatched(
    { query: 'missing target', source: 'tool_call' },
    { asyncKind: 'job' },
  );
  assert.equal(unknown.state(), 'unknown');
  assert.equal(unknownLedger.list().length, 1);
  assert.equal(activeAttempt(unknownLedger, unknown.taskId)?.state, 'unknown');

  const disposedLedger = await createLedger(t);
  const disposedBus = new BackgroundTaskBus({
    ledger: disposedLedger,
    runner: { execute: async () => ({ text: '' }) },
    onReport: () => {},
  });
  disposedBus.dispose();

  const rejected = disposedBus.adoptDispatched(
    { query: 'disposed bus', source: 'tool_call' },
    { asyncTargetId: 'job-disposed', asyncKind: 'job' },
  );
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.state(), 'cancelled');
  assert.equal(disposedLedger.list().length, 0);

  // Without a ledger, adoptDispatched enters handed_off and settles by targetId.
  const memoryLedger = new InMemoryBackgroundTaskLedgerV2();
  const memoryReports: BackgroundTaskReport[] = [];
  const memoryBus = new BackgroundTaskBus({
    ledger: memoryLedger,
    runner: { execute: async () => ({ text: '' }) },
    onReport: (report) => memoryReports.push(report),
  });
  t.after(() => memoryBus.dispose());
  const adoptedMemory = memoryBus.adoptDispatched(
    { query: 'memory ledger job', source: 'tool_call', turnNo: 3 },
    { asyncTargetId: 'job-legacy-1', asyncKind: 'job' },
  );
  assert.notEqual(adoptedMemory.accepted, false);
  assert.equal(adoptedMemory.state(), 'running');
  memoryBus.ingestExternalAnnouncement('作业进度', 'happy', undefined, 'job-legacy-1', {
    targetId: 'job-legacy-1',
    sourceKind: 'tool-jobs',
    isProgress: true,
  });
  assert.equal(adoptedMemory.state(), 'running', '内存账本也不得把进度当终局');
  assert.equal(memoryLedger.get(adoptedMemory.taskId)?.attempts[0]?.state, 'running');
  assert.equal(memoryReports.length, 0);
  memoryBus.ingestExternalAnnouncement('内存账本作业完成', 'happy', undefined, 'job-legacy-1', {
    targetId: 'job-legacy-1',
    sourceKind: 'tool-jobs',
    isProgress: false,
  });
  assert.equal(adoptedMemory.state(), 'completed');
  assert.equal(memoryLedger.get(adoptedMemory.taskId)?.attempts[0]?.state, 'completed');
  assert.equal(memoryReports.length, 1);

  // If ledger.start throws, adoptDispatched leaves no ghost local task or queued lifecycle event.
  const startFailLedger = await createLedger(t);
  const startFailProxy = Object.create(startFailLedger) as FileBackgroundTaskLedgerV2;
  startFailProxy.start = () => {
    throw new Error('simulated start failure');
  };
  const startFailLifecycle: string[] = [];
  const startFailBus = new BackgroundTaskBus({
    ledger: startFailProxy,
    runner: { execute: async () => ({ text: '' }) },
    onReport: () => {},
    onLifecycle: (event) => startFailLifecycle.push(event.type),
  });
  t.after(() => startFailBus.dispose());
  const failedAdopt = startFailBus.adoptDispatched(
    { query: 'start failure', source: 'tool_call' },
    { asyncTargetId: 'job-start-fail', asyncKind: 'job' },
  );
  assert.equal(failedAdopt.accepted, false);
  assert.equal(startFailLifecycle.length, 0);
  assert.equal(startFailBus.hasActiveReportable(), false);
});

test('S15.2 fallbackDsh adopts async handoff and settles it through the saved announcer', async (t) => {
  const ledger = await createLedger(t);
  const saved: { announcer: AgentAnnouncer | null } = { announcer: null };
  const inner: AgentProvider = {
    name: 'fallback-stub',
    reply: async () => ({
      text: '',
      speech: '',
      emotion: 'calm',
      path: 'dsh',
      asyncDispatched: true,
      asyncTargetId: 'job-fallback-99',
      asyncKind: 'job',
    }),
    setAnnouncer(callback) {
      saved.announcer = callback;
    },
  };
  const orchestrator = new LiveOrchestrator({
    inner,
    ledger,
    log: () => {},
  });
  const reports: BackgroundTaskReport[] = [];
  orchestrator.setTaskReporter((report) => reports.push(report));
  t.after(() => orchestrator.dispose());

  const controller = new AbortController();
  for await (const _event of orchestrator.toEngine().respond(
    {
      text: '帮我查生产日志',
      no: asTurnNo(1),
      baseCommitSeq: asCommitSeq(0),
      startedAtMs: 1_000,
      hasImage: false,
    },
    controller.signal,
  )) {
    // Consume the foreground acknowledgement before checking the adopted task.
  }

  assert.equal(ledger.list().length, 1);
  const persisted = ledger.list()[0];
  assert.ok(persisted);
  const attempt = persisted.attempts.find(
    (entry) => entry.attemptId === persisted.activeAttemptId,
  );
  assert.ok(attempt);
  assert.equal(attempt.state, 'running');
  assert.equal(attempt.binding?.asyncTargetId, 'job-fallback-99');
  assert.equal(attempt.binding?.delegated, true);
  assert.ok(saved.announcer !== null);

  const finalEvidence: AnnounceEvidence = {
    targetId: 'job-fallback-99',
    kind: 'job',
    sourceKind: 'tool-jobs',
    noticeId: 'notice-fb-99',
    isProgress: false,
  };
  const meta: AnnounceMeta = {
    targetId: 'job-fallback-99',
    sourceKind: 'tool-jobs',
    noticeId: 'notice-fb-99',
    isProgress: false,
    evidences: [finalEvidence],
  };
  saved.announcer?.('日志一切正常', 'happy', meta);

  assert.equal(activeAttempt(ledger, persisted.taskId)?.state, 'completed');
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [{
    taskId: persisted.taskId,
    attemptId: persisted.activeAttemptId,
  }]);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.sourceRefs, [{
    taskId: persisted.taskId,
    attemptId: persisted.activeAttemptId,
  }]);
});

test('S15.2 fallbackDsh persists continuable_subagent handoff fields before yielding meta', async (t) => {
  const ledger = await createLedger(t);
  const saved: { announcer: AgentAnnouncer | null } = { announcer: null };
  const inner: AgentProvider = {
    name: 'fallback-subagent-stub',
    sessionId: 'parent-fb-1',
    reply: async () => ({
      text: '',
      speech: '',
      emotion: 'calm',
      path: 'dsh',
      asyncDispatched: true,
      asyncTargetId: 'child-fb-1',
      asyncChildId: 'child-fb-1',
      asyncParentSessionId: 'parent-fb-1',
      asyncKind: 'continuable_subagent',
    }),
    setAnnouncer(callback) {
      saved.announcer = callback;
    },
  };
  const orchestrator = new LiveOrchestrator({
    inner,
    ledger,
    log: () => {},
  });
  const reports: BackgroundTaskReport[] = [];
  orchestrator.setTaskReporter((report) => reports.push(report));
  t.after(() => orchestrator.dispose());

  const gen = orchestrator.toEngine().respond(
    {
      text: '派个子代理查资料',
      no: asTurnNo(2),
      baseCommitSeq: asCommitSeq(0),
      startedAtMs: 2_000,
      hasImage: false,
    },
    new AbortController().signal,
  )[Symbol.asyncIterator]();
  // First yielded event is meta; task must ALREADY be bound in ledger at that suspension point.
  const first = await gen.next();
  assert.equal(first.done, false);
  assert.equal(ledger.list().length, 1);
  const persisted = ledger.list()[0];
  assert.ok(persisted);
  const binding = persisted.attempts[0]?.binding;
  assert.equal(binding?.kind, 'continuable_subagent');
  assert.equal(binding?.asyncTargetId, 'child-fb-1');
  assert.equal(binding?.childId, 'child-fb-1');
  assert.equal(binding?.parentSessionId, 'parent-fb-1');
  assert.equal(binding?.dshSessionId, 'parent-fb-1');
  assert.equal(binding?.delegated, true);

  // Drain remaining events and settle via subagent-settled callback.
  while (!(await gen.next()).done) {
    // drain
  }
  saved.announcer?.('子代理查完了', 'happy', {
    targetId: 'child-fb-1',
    sourceKind: 'subagent-settled',
    noticeId: 'notice-child-fb-1',
    isProgress: false,
    evidences: [{
      targetId: 'child-fb-1',
      kind: 'continuable_subagent',
      sourceKind: 'subagent-settled',
      noticeId: 'notice-child-fb-1',
      isProgress: false,
    }],
  });
  assert.equal(activeAttempt(ledger, persisted.taskId)?.state, 'completed');
  assert.equal(reports.length, 1);
});
