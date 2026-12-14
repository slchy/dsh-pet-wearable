import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { VoiceAgent } from '../src/agent.ts';
import { AnnounceScheduler, type AnnounceItem } from '../src/app/announce-scheduler.ts';
import { BackgroundTaskBus, type BackgroundTaskLifecycleEvent } from '../src/background-task-bus.ts';
import {
  InMemoryBackgroundTaskLedgerV2,
  isAttemptSpeechPending,
  type LedgerV2Event,
} from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type {
  AgentAnnouncer,
  AgentAudioAnswer,
  AgentProvider,
  AnnounceMeta,
  BackgroundTaskReport,
  CancelTargetsInput,
} from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import type { TaskControlDecision, TaskControlResolveInput, TaskControlRouter } from '../src/task-control-router.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const { SUBAGENT_PERSONA } = await import(new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href) as {
  readonly SUBAGENT_PERSONA: string;
};

const REFINED_QUERY = '葡萄屋一楼铜像';
const MERGED_QUERY = '帮我查一下这两处展品，并分别告诉我情况';
const OTHER_QUERY = '蓝顶礼堂开放时间';
const PROMOTE = '先把葡萄屋一楼铜像那条优先报给我';
const RESULT_A = '葡萄屋一楼铜像是青铜铸成的。';
const RESULT_B = '蓝顶礼堂上午十点开放。';
const MALFORMED = '任务结果信封不合法';
const PARENT_SESSION = 'sess-1';
const DSH_SESSION = 'voice-session-1';
const FAILURE_REPORT = /刚才那个任务没(?:跑|查)成/u;

function audioAnswer(text: string, delegate = false): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => text,
    chunks: (async function* () { yield Buffer.from([1, 2, 3, 4]); })(),
    ...(delegate ? { delegateReason: () => 'delegate' as const, delegateText: () => null } : {}),
  };
}

function recordingRouter(decide: (input: TaskControlResolveInput) =>
  TaskControlDecision | Promise<TaskControlDecision>) {
  const calls: TaskControlResolveInput[] = [];
  const router: TaskControlRouter = {
    async resolve(input) {
      calls.push(input);
      return decide(input);
    },
  };
  return { router, calls };
}

function makeLiveRig(t: TestContext, taskControlRouter: TaskControlRouter | null, inner?: AgentProvider) {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const events: LedgerV2Event[] = [];
  const unsubscribe = ledger.subscribe((committed) => { events.push(...committed); });
  const answers: AgentAudioAnswer[] = [];
  const prompts: string[] = [];
  const promotions: string[] = [];
  const laneDecisions: unknown[] = [];
  const reports: BackgroundTaskReport[] = [];
  const spoken: AnnounceItem[] = [];
  let announce: AgentAnnouncer | null = null;

  const host = new LiveOrchestrator({
    inner: inner ?? {
      name: 'phase-a-test-inner',
      async reply() { return { text: '', speech: '' }; },
      setAnnouncer(callback) { announce = callback; },
    },
    ledger,
    now: () => clock.now(),
    log: () => {},
    taskControlRouter,
    audit(name, data) {
      if (name === 'agent.lane') laneDecisions.push(data.decision);
    },
  });
  host.attachAudioLane({
    willServe: () => true,
    claim: () => answers.shift() ?? audioAnswer('我听到了。'),
    discard: () => {},
    interrupt: () => {},
    enqueueSpeech(prompt: string) {
      prompts.push(prompt);
      return audioAnswer('好的。');
    },
    updateDynamicContext: () => {},
  } as LiveAudioLane);

  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    isFloorAvailable: () => true,
    shouldSkipAnnounce: (item) => host.shouldSkipBackgroundReport(item),
    async speakAnnounce(item) {
      spoken.push(item);
      return 'spoken';
    },
    allowTtsFallback: false,
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
  host.setAnnouncePriorityController({
    promote(taskId, ttlMs) {
      promotions.push(taskId);
      return scheduler.promote(taskId, ttlMs);
    },
    release: (taskId) => scheduler.releasePriority(taskId),
  });
  host.setTaskReporter((report) => {
    reports.push(report);
    scheduler.enqueue({
      speech: report.verbatim ?? report.summary,
      taskId: report.taskId,
      attemptId: report.attemptId,
      announceId: report.announceId,
      sourceRefs: report.sourceRefs,
      query: report.query,
    });
  });
  t.after(() => { host.dispose(); scheduler.dispose(); unsubscribe(); });

  return {
    host, ledger, events, answers, prompts, promotions, laneDecisions, reports, spoken, scheduler,
    async respond(text: string) {
      const turn = { text, no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false };
      for await (const _event of host.toEngine().respond(turn, new AbortController().signal)) {
        // Drain the foreground turn through its acknowledgement.
      }
    },
    announce(speech: string, meta: AnnounceMeta) {
      assert.ok(announce, 'the provider must have an announcement callback');
      announce(speech, undefined, meta);
    },
  };
}

type Ledger = InMemoryBackgroundTaskLedgerV2;
type LiveRig = ReturnType<typeof makeLiveRig>;
type DispatchTarget = NonNullable<Awaited<ReturnType<AgentProvider['reply']>>['asyncDispatches']>[number];

function child(targetId: string): DispatchTarget {
  return { targetId, kind: 'continuable_subagent', childId: targetId, parentSessionId: PARENT_SESSION };
}

function seedRunning(ledger: Ledger, taskId: string, atMs: number, query: string, silent = false): AttemptRef {
  const ref = ledger.create({
    taskId, attemptId: 'attempt-1', atMs, query,
    source: 'dsh_background',
    silent,
  });
  ledger.start(ref.taskId, ref.attemptId, atMs);
  return ref;
}

function bindChild(ledger: Ledger, ref: AttemptRef, refinedQuery?: string): void {
  const targetId = ref.taskId + '-child';
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent', asyncTargetId: targetId, childId: targetId, delegated: true,
    parentSessionId: PARENT_SESSION,
    ...(refinedQuery === undefined ? {} : { refinedQuery }),
  });
}

function readAttempt(ledger: Ledger, ref: AttemptRef) {
  const task = ledger.get(ref.taskId);
  assert.ok(task, 'persisted task ' + ref.taskId);
  const attempt = task.attempts.find(({ attemptId }) => attemptId === ref.attemptId);
  assert.ok(attempt, 'persisted attempt ' + ref.attemptId);
  return { task, attempt };
}

function phaseAPending(ledger: Ledger, ref: AttemptRef, includeSilent = false): boolean {
  const { task, attempt } = readAttempt(ledger, ref);
  return isAttemptSpeechPending(task, attempt, ledger.processEpoch, { includeSilent });
}

function recordPhaseA(ledger: Ledger, ref: AttemptRef, query = MERGED_QUERY, silent = false): void {
  const result = ledger.recordResult(ref.taskId, ref.attemptId, {
    attemptId: ref.attemptId, query, status: 'completed', summary: '宿主执行已完成',
  }, { enqueue: false });
  assert.equal(result.outcome, 'recorded');
  assert.equal(readAttempt(ledger, ref).attempt.result?.speech, undefined);
  assert.equal(phaseAPending(ledger, ref, silent), true);
  assert.equal(ledger.outbox.listAll().some((entry) =>
    entry.sourceRefs.some((source) => source.taskId === ref.taskId)), false);
}

function seedPhaseA(ledger: Ledger, taskId: string, atMs: number, silent = false): AttemptRef {
  const ref = seedRunning(ledger, taskId, atMs, MERGED_QUERY, silent);
  bindChild(ledger, ref, REFINED_QUERY);
  recordPhaseA(ledger, ref, MERGED_QUERY, silent);
  return ref;
}

function phaseBMeta(targetId: string, ref: AttemptRef): AnnounceMeta {
  const noticeId = 'settled-' + targetId;
  return {
    ...ref, targetId, childId: targetId, noticeId, status: 'completed',
    evidences: [{
      targetId, kind: 'continuable_subagent', sourceKind: 'subagent-settled',
      noticeId, isProgress: false, status: 'completed',
    }],
  };
}

test('F1.1 router sees refined Phase A in creation order and its report plays first', async (t) => {
  const recorded = recordingRouter(() => ({ kind: 'promote_priority', taskId: 'task-a' }));
  const rig = makeLiveRig(t, recorded.router);
  const { ledger, scheduler } = rig;
  const b = seedRunning(ledger, 'task-b', 20, OTHER_QUERY);
  const result = ledger.recordResult(b.taskId, b.attemptId, {
    attemptId: b.attemptId, query: OTHER_QUERY, status: 'completed', summary: RESULT_B, speech: RESULT_B,
  });
  assert.ok(result.outcome === 'recorded');
  assert.ok(result.announcement);
  assert.equal(result.announcement.status, 'pending');
  const a = seedPhaseA(ledger, 'task-a', 10);

  scheduler.setHold(true, 'foreground turn');
  scheduler.enqueue({
    ...b, speech: RESULT_B, announceId: result.announcement.announceId, sourceRefs: [b],
  });
  await rig.respond(PROMOTE);
  assert.equal(recorded.calls.length, 1);
  assert.equal(recorded.calls[0]?.utterance, PROMOTE);
  assert.deepEqual(recorded.calls[0]?.snapshot.candidates, [
    { index: 1, taskId: a.taskId, query: REFINED_QUERY, state: 'pending_announce' },
    { index: 2, taskId: b.taskId, query: OTHER_QUERY, state: 'pending_announce' },
  ]);
  assert.deepEqual(rig.promotions, [a.taskId]);

  scheduler.setHold(false, 'foreground turn finished');
  await setImmediate();
  assert.deepEqual(rig.spoken, [], 'B must wait for the promoted Phase A task');
  rig.announce(RESULT_A, phaseBMeta('task-a-child', a));
  await setImmediate();
  assert.deepEqual(rig.spoken.map(({ taskId, speech }) => ({ taskId, speech })), [
    { taskId: a.taskId, speech: RESULT_A },
    { taskId: b.taskId, speech: RESULT_B },
  ]);
});

test('F1.2 fallback promotes the named Phase A task without entering a live response', async (t) => {
  const rig = makeLiveRig(t, null);
  const a = seedPhaseA(rig.ledger, 'task-a', 10);
  const b = seedRunning(rig.ledger, 'task-b', 20, OTHER_QUERY);
  rig.host.seedRecoveredTasks();

  await rig.respond(PROMOTE);
  assert.deepEqual(rig.promotions, [a.taskId]);
  assert.deepEqual(rig.laneDecisions, ['promote_priority']);
  assert.equal(readAttempt(rig.ledger, b).attempt.state, 'running');
});

test('F1.3 a ledger-only running task is shown with its refined query', async (t) => {
  const recorded = recordingRouter(() => ({ kind: 'none' }));
  const rig = makeLiveRig(t, recorded.router);
  const a = seedRunning(rig.ledger, 'task-a', 10, MERGED_QUERY);
  bindChild(rig.ledger, a, REFINED_QUERY);
  assert.equal(readAttempt(rig.ledger, a).attempt.state, 'running');

  await rig.respond('那条任务怎么样了');
  assert.deepEqual(recorded.calls[0]?.snapshot.candidates, [
    { index: 1, taskId: a.taskId, query: REFINED_QUERY, state: 'running' },
  ]);
});

test('F1 guard excludes silent Phase A from the control snapshot', async (t) => {
  const recorded = recordingRouter(() => ({ kind: 'none' }));
  const rig = makeLiveRig(t, recorded.router);
  const a = seedPhaseA(rig.ledger, 'task-a', 10, true);
  const b = seedRunning(rig.ledger, 'task-b', 20, OTHER_QUERY);
  assert.equal(phaseAPending(rig.ledger, a, true), true);

  await rig.respond('我有哪几条任务');
  assert.deepEqual(recorded.calls[0]?.snapshot.candidates, [
    { index: 1, taskId: b.taskId, query: OTHER_QUERY, state: 'running' },
  ]);
});

for (const destination of ['Phase A', 'Outbox pending'] as const) {
  test('F2.1 accepts a promotion as the same attempt moves from running to ' + destination, async (t) => {
    const recorded = recordingRouter(async () => {
      await setImmediate();
      recordPhaseA(rig.ledger, a, REFINED_QUERY);
      if (destination === 'Outbox pending') {
        rig.ledger.outbox.enqueue({ sourceRefs: [a], payload: { speech: RESULT_A, query: REFINED_QUERY } });
      }
      return { kind: 'promote_priority', taskId: a.taskId };
    });
    const rig = makeLiveRig(t, recorded.router);
    const a = seedRunning(rig.ledger, 'task-a', 10, REFINED_QUERY);
    bindChild(rig.ledger, a);
    seedRunning(rig.ledger, 'task-b', 20, OTHER_QUERY);

    await rig.respond(PROMOTE);
    assert.equal(recorded.calls[0]?.snapshot.candidates[0]?.state, 'running');
    assert.equal(readAttempt(rig.ledger, a).task.activeAttemptId, a.attemptId);
    assert.equal(phaseAPending(rig.ledger, a), destination === 'Phase A');
    assert.equal(rig.ledger.outbox.listPending().length, destination === 'Outbox pending' ? 1 : 0);
    assert.deepEqual(rig.promotions, [a.taskId]);
    assert.doesNotMatch(rig.prompts.join('\n'), /候选任务/u);
  });
}

for (const kind of ['promote_priority', 'cancel_subset'] as const) {
  test('F2.2 guard rejects stale ' + kind + ' after retry replaces the selected attempt', async (t) => {
    let retry: AttemptRef | undefined;
    const recorded = recordingRouter(async () => {
      await setImmediate();
      rig.ledger.recordResult(a.taskId, a.attemptId, {
        attemptId: a.attemptId, query: REFINED_QUERY, status: 'failed', summary: '旧尝试失败',
      });
      retry = rig.ledger.retry(a.taskId, 'user_retry', 30);
      rig.ledger.start(retry.taskId, retry.attemptId, 31);
      return kind === 'promote_priority'
        ? { kind, taskId: a.taskId }
        : { kind, taskIds: [a.taskId] };
    });
    const rig = makeLiveRig(t, recorded.router);
    const a = seedRunning(rig.ledger, 'task-a', 10, REFINED_QUERY);
    seedRunning(rig.ledger, 'task-b', 20, OTHER_QUERY);

    await rig.respond(kind === 'promote_priority' ? PROMOTE : '铜像那条不用查了');
    assert.equal(recorded.calls[0]?.snapshot.candidates[0]?.taskId, a.taskId);
    assert.ok(retry);
    assert.notEqual(retry.attemptId, a.attemptId);
    assert.equal(readAttempt(rig.ledger, retry).task.activeAttemptId, retry.attemptId);
    assert.equal(readAttempt(rig.ledger, retry).attempt.state, 'running');
    assert.deepEqual(rig.promotions, []);
    assert.equal(rig.events.some((event) => event.type === 'attempt.cancel_requested'), false);
    assert.match(rig.prompts.at(-1) ?? '', /候选任务/u);
  });
}

async function assertDismissedPhaseA(rig: LiveRig, a: AttemptRef): Promise<void> {
  const beforeLateSpeech = rig.ledger.outbox.listAll();
  const { attempt } = readAttempt(rig.ledger, a);
  const wasSpeechPending = phaseAPending(rig.ledger, a);
  rig.announce(RESULT_A, phaseBMeta('task-a-child', a));
  await setImmediate();

  assert.deepEqual(beforeLateSpeech.map(({ sourceRefs, status }) => ({ sourceRefs, status })), [
    { sourceRefs: [a], status: 'dismissed' },
  ]);
  assert.equal(attempt.speechEnqueued, true);
  assert.equal(wasSpeechPending, false);
  assert.equal(rig.events.filter(({ type }) => type === 'attempt.speech_claimed').length, 0);
  assert.deepEqual(rig.ledger.outbox.listPending(), []);
  assert.deepEqual(rig.ledger.outbox.listAll(), beforeLateSpeech);
  assert.deepEqual(rig.reports, []);
  assert.deepEqual(rig.spoken, []);
}

test('F3.1 cancel_subset dismisses Phase A through Outbox and preserves its running sibling', async (t) => {
  const recorded = recordingRouter(() => ({ kind: 'cancel_subset', taskIds: ['task-a'] }));
  const rig = makeLiveRig(t, recorded.router);
  const a = seedPhaseA(rig.ledger, 'task-a', 10);
  const b = seedRunning(rig.ledger, 'task-b', 20, OTHER_QUERY);

  await rig.respond('铜像那条不用查了');
  assert.equal(recorded.calls.length, 1);
  assert.equal(readAttempt(rig.ledger, b).attempt.state, 'running');
  assert.equal(readAttempt(rig.ledger, b).attempt.cancelRequested, undefined);
  await assertDismissedPhaseA(rig, a);
  assert.deepEqual(rig.laneDecisions, ['cancel_selective']);
});

test('F3.2 cancel_all is handled when Phase A is the only outstanding report', async (t) => {
  const recorded = recordingRouter(() => ({ kind: 'cancel_all' }));
  const rig = makeLiveRig(t, recorded.router);
  const a = seedPhaseA(rig.ledger, 'task-a', 10);
  assert.equal(rig.ledger.list().length, 1);
  assert.deepEqual(rig.ledger.outbox.listPending(), []);

  await rig.respond('算了别查了');
  await assertDismissedPhaseA(rig, a);
  assert.deepEqual(rig.laneDecisions, ['cancel_bg']);
});

function makeRejectingBus(t: TestContext, error: Error) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const reports: BackgroundTaskReport[] = [];
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { throw error; } },
    onReport: (report) => { reports.push(report); },
    onLifecycle: (event) => { lifecycle.push(event); },
    log: () => {},
  });
  t.after(() => bus.dispose());
  const handle = bus.dispatch({ query: REFINED_QUERY, source: 'dsh_background' });
  assert.ok(handle.attemptId);
  return { bus, ledger, reports, lifecycle, ref: { taskId: handle.taskId, attemptId: handle.attemptId } };
}

for (const { label, evidence, ids } of [
  { label: 'dispatch list', evidence: { asyncDispatches: [child('child-1')] }, ids: ['child-1'] },
  {
    label: 'child-only fields',
    evidence: { asyncChildId: 'child-only-1', asyncParentSessionId: PARENT_SESSION },
    ids: ['child-only-1'],
  },
  {
    label: 'two-child fanout',
    evidence: { asyncDispatches: [child('child-1'), child('child-2')] },
    ids: ['child-1', 'child-2'],
  },
]) {
  test('F4.1 a malformed runner envelope preserves observed targets from ' + label, async (t) => {
    const { bus, ledger, reports, lifecycle, ref } = makeRejectingBus(t, Object.assign(new Error(MALFORMED), evidence));
    await setImmediate();

    assert.equal(readAttempt(ledger, ref).attempt.state, 'running');
    assert.equal(bus.hasHandedOffWork(), true);
    assert.equal(lifecycle.some(({ type }) => type === 'failed'), false);
    assert.deepEqual(reports, []);
    assert.deepEqual(ledger.outbox.listAll(), []);
    const bound = ledger.list().map((task) => ({ taskId: task.taskId, attemptId: task.activeAttemptId }));
    assert.deepEqual(bound[0], ref);
    assert.equal(bound.length, ids.length);
    const delivery = bound.map((source, index) => {
      const { attempt } = readAttempt(ledger, source);
      const targetId = ids[index];
      assert.ok(targetId);
      assert.equal(attempt.state, 'running');
      assert.equal(attempt.binding?.asyncTargetId, targetId);
      assert.equal(attempt.binding?.kind, 'continuable_subagent');
      assert.equal(attempt.binding?.childId, targetId);
      assert.equal(attempt.binding?.parentSessionId, PARENT_SESSION);
      assert.equal(attempt.binding?.delegated, true);
      return { source, targetId, speech: index === 0 ? RESULT_A : RESULT_B };
    });

    for (const { source, targetId, speech } of delivery) {
      assert.equal(bus.settleNativeExecution({ targetId, kind: 'continuable_subagent', status: 'completed' }), true);
      assert.equal(phaseAPending(ledger, source), true);
      bus.ingestExternalAnnouncement(speech, undefined, undefined, targetId, phaseBMeta(targetId, source));
    }
    assert.deepEqual(reports.map(({ summary, sourceRefs }) => ({ summary, sourceRefs })),
      delivery.map(({ source, speech }) => ({ summary: speech, sourceRefs: [source] })));
    assert.deepEqual(ledger.outbox.listPending().map(({ payload, sourceRefs }) => ({ speech: payload.speech, sourceRefs })),
      delivery.map(({ source, speech }) => ({ speech, sourceRefs: [source] })));
    assert.equal(lifecycle.some(({ type }) => type === 'failed'), false);
  });
}

function makeVoiceRig(t: TestContext) {
  const session = new DshSession({ workDir: '.' });
  t.mock.getter(session, 'currentSessionId', () => DSH_SESSION);
  const cancelTargets = t.mock.method(session, 'cancelTargets', (_targets: CancelTargetsInput) => {});
  const agent = new VoiceAgent(session, () => {});
  t.after(() => { agent.dispose(); session.stop(); });
  const rig = makeLiveRig(t, null, agent);
  rig.answers.push(audioAnswer('我去查一下。', true));
  return { ...rig, session, agent, cancelTargets };
}

function voiceResult() {
  return {
    text: '【TASK_RESULT】\ntaskId=missing-fields',
    sessionId: DSH_SESSION, usage: null, durationMs: 1, resumed: true,
    asyncDispatches: [child('child-1')],
  };
}

function onlyAttemptRef(ledger: Ledger): AttemptRef {
  const [task] = ledger.list();
  assert.ok(task);
  assert.equal(ledger.list().length, 1);
  return { taskId: task.taskId, attemptId: task.activeAttemptId };
}

test('F4.2 LiveOrchestrator recovers VoiceAgent malformed-envelope handoff with its dsh session', async (t) => {
  const rig = makeVoiceRig(t);
  const ask = t.mock.method(rig.session, 'ask', async () => voiceResult());
  await rig.respond(MERGED_QUERY);
  await setImmediate();

  assert.equal(ask.mock.callCount(), 1);
  const { attempt } = readAttempt(rig.ledger, onlyAttemptRef(rig.ledger));
  assert.equal(attempt.state, 'running');
  assert.deepEqual(attempt.binding, {
    kind: 'continuable_subagent', asyncTargetId: 'child-1', childId: 'child-1',
    parentSessionId: PARENT_SESSION, dshSessionId: rig.agent.sessionId, delegated: true,
  });
  assert.deepEqual(rig.reports, []);
  assert.deepEqual(rig.spoken, []);
  assert.deepEqual(rig.ledger.outbox.listAll(), []);
});

test('F4.2 guard reaps targets observed by VoiceAgent after running work is cancelled', async (t) => {
  const rig = makeVoiceRig(t);
  let resolveWaiting!: (value: ReturnType<typeof voiceResult>) => void;
  const waiting = new Promise<ReturnType<typeof voiceResult>>((resolve) => {
    resolveWaiting = resolve;
  });
  const ask = t.mock.method(rig.session, 'ask', () => waiting);
  await rig.respond(MERGED_QUERY);
  await setImmediate();
  assert.equal(ask.mock.callCount(), 1);
  const ref = onlyAttemptRef(rig.ledger);
  assert.equal(readAttempt(rig.ledger, ref).attempt.state, 'running');

  assert.equal(rig.host.cancelBackgroundTask(ref.taskId).status, 'cancelled');
  assert.deepEqual(rig.cancelTargets.mock.calls.map(({ arguments: args }) => args[0]), [
    { cancelMain: true, childIds: [], jobIds: [] },
  ]);
  resolveWaiting(voiceResult());
  await setImmediate();

  assert.deepEqual(rig.cancelTargets.mock.calls.map(({ arguments: args }) => args[0]), [
    { cancelMain: true, childIds: [], jobIds: [] },
    { cancelMain: false, childIds: ['child-1'] },
  ]);
  const { attempt } = readAttempt(rig.ledger, ref);
  assert.equal(attempt.state, 'cancelled');
  assert.equal(attempt.binding, undefined);
  assert.deepEqual(rig.ledger.outbox.listAll(), []);
  assert.deepEqual(rig.reports, []);
  assert.deepEqual(rig.spoken, []);
});

for (const { label, error } of [
  { label: 'malformed envelope without targets', error: new Error(MALFORMED) },
  {
    label: 'malformed envelope with an empty target id',
    error: Object.assign(new Error(MALFORMED), { asyncDispatches: [{ targetId: '', kind: 'job' }] }),
  },
  {
    label: 'generic runner error with a target id',
    error: Object.assign(new Error('HTTP 500 upstream'), { asyncTargetId: 'job-1', asyncKind: 'job' }),
  },
]) {
  test('F4.3 guard fails closed for ' + label, async (t) => {
    const { bus, ledger, reports, lifecycle, ref } = makeRejectingBus(t, error);
    await setImmediate();

    const { attempt } = readAttempt(ledger, ref);
    assert.equal(attempt.state, 'failed');
    assert.equal(attempt.binding, undefined);
    assert.equal(bus.hasHandedOffWork(), false);
    assert.equal(lifecycle.filter(({ type }) => type === 'failed').length, 1);
    assert.equal(reports.length, 1);
    assert.match(reports[0]?.summary ?? '', FAILURE_REPORT);
    assert.deepEqual(ledger.outbox.listPending().map(({ sourceRefs }) => sourceRefs), [[ref]]);
  });
}

test('F4.3 guard cancels locally on AbortError even with observed targets', async (t) => {
  const error = Object.assign(new Error('host aborted'), {
    name: 'AbortError', asyncDispatches: [child('child-1')],
  });
  const { bus, ledger, reports, lifecycle, ref } = makeRejectingBus(t, error);
  await setImmediate();

  const { attempt } = readAttempt(ledger, ref);
  assert.equal(attempt.state, 'cancelled');
  assert.equal(attempt.binding, undefined);
  assert.equal(bus.hasHandedOffWork(), false);
  assert.equal(lifecycle.filter(({ type }) => type === 'cancelled').length, 1);
  assert.equal(lifecycle.some(({ type }) => type === 'failed'), false);
  assert.deepEqual(reports, []);
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('F5 dedicated tool evidence satisfying the core question ends the subagent turn', () => {
  const dedicatedToolRules = SUBAGENT_PERSONA.split('\n').filter((line) => /专用|mcp__\*/u.test(line));
  assert.ok(dedicatedToolRules.some((line) =>
    /(?:结果|证据|返回|结论)/u.test(line)
    && /(?:回答|解答|覆盖|满足|足够|足以)/u.test(line)
    && /(?:核心问题|核心诉求|核心需求|主要问题|用户(?:原问|问题|所问))/u.test(line)
    && /(?:立即|直接|立刻|马上).*(?:返回|输出|给出|回复).*原子事实/u.test(line)),
  'the dedicated tool rule must return atomic facts as soon as the core question is answered');
  assert.ok(dedicatedToolRules.some((line) =>
    /(?:不要|不得|禁止|无需|不再|不必).*(?:重复|反复|再次|第二次|再).*调用.*(?:同一|相同).*(?:mcp__\*|专用工具)/u.test(line)
    && /(?:未问|没问|未要求|没要求|未请求|没请求|未被要求|额外|无关).*(?:细节|信息|内容|问题)/u.test(line)),
  'the dedicated tool rule must forbid a repeat call to the same tool for unasked details');
});
