import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import type {
  BackgroundTaskLifecycleEvent,
  BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-agent.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  AgentReplyView,
  AnnounceMeta,
  BackgroundTaskReport,
} from '../src/providers.ts';
import type { HostSettledEvent } from '../src/session/types.ts';

type Ref = { taskId: string; attemptId: string };

async function openLedger(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-slice6-'));
  const filePath = join(directory, 'ledger.jsonl');
  let current: FileBackgroundTaskLedgerV2 | undefined;
  t.after(async () => {
    try {
      current?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const ledger = current = FileBackgroundTaskLedgerV2.open({ file: filePath, processEpoch: 'epoch-1' });
  return {
    ledger,
    reopen() {
      ledger.close();
      return current = FileBackgroundTaskLedgerV2.open({ file: filePath, processEpoch: 'epoch-2' });
    },
  };
}

async function openBus(t: TestContext) {
  const fixture = await openLedger(t);
  const { ledger } = fixture;
  const reports: BackgroundTaskReport[] = [];
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const runner: BackgroundTaskRunner = {
    async execute() {
      assert.fail('Adopting a dispatched job must not execute it again');
    },
  };
  const onReport = (report: BackgroundTaskReport) => { reports.push(report); };
  const onLifecycle = (event: BackgroundTaskLifecycleEvent) => { lifecycle.push(event); };
  const bus = new BackgroundTaskBus({ runner, onReport, ledger, onLifecycle, log: () => {} });
  t.after(() => bus.dispose());
  return { ...fixture, bus, reports, lifecycle };
}

function adopt(bus: BackgroundTaskBus, asyncTargetId: string, query = asyncTargetId): Ref {
  const { taskId, attemptId } = bus.adoptDispatched(
    { query, source: 'tool_call', turnNo: 1 },
    { asyncTargetId, asyncKind: 'job' },
  );
  assert.ok(attemptId);
  return { taskId, attemptId };
}

function readAttempt(ledger: FileBackgroundTaskLedgerV2, ref: Ref) {
  const attempt = ledger.get(ref.taskId)?.attempts.find(({ attemptId }) => attemptId === ref.attemptId);
  assert.ok(attempt);
  return attempt;
}

function refKeys(refs: readonly Ref[]): string[] {
  return refs.map((ref) => `${ref.taskId}:${ref.attemptId}`).sort();
}

function jobEvidence(
  targetId: string,
  noticeId: string,
  status: HostSettledEvent['status'],
): NonNullable<AnnounceMeta['evidences']>[number] {
  return { targetId, kind: 'job', sourceKind: 'tool-jobs', noticeId, isProgress: false, status };
}

function failedNotice(targetId: string, noticeId: string): AnnounceMeta {
  return { targetId, noticeId, status: 'failed', evidences: [jobEvidence(targetId, noticeId, 'failed')] };
}

function asyncReply(asyncTargetId: string): AgentReplyView {
  return { text: '[ASYNC]', speech: '', asyncDispatched: true, asyncKind: 'job', asyncTargetId };
}

function fakeProvider(targetId: string) {
  const callbacks: {
    announce: AgentAnnouncer | null;
    settled: ((event: HostSettledEvent) => void) | null;
  } = { announce: null, settled: null };
  const inner: AgentProvider = {
    name: 'native-job-provider',
    reply: async () => asyncReply(targetId),
    setAnnouncer(callback) { callbacks.announce = callback; },
    setNativeSettledHandler(callback) { callbacks.settled = callback; },
  };
  return { inner, callbacks };
}

test('S16.2 native failure persists across epochs without enqueueing speech', async (t) => {
  const { ledger, reopen, bus, reports, lifecycle } = await openBus(t);
  const ref = adopt(bus, 'job-a1');
  assert.equal(readAttempt(ledger, ref).state, 'running');

  assert.equal(bus.settleNativeExecution({
    targetId: 'job-a1', kind: 'job', status: 'failed', detail: '网络超时',
  }), true);
  const attempt = readAttempt(ledger, ref);
  assert.equal(attempt.state, 'failed');
  assert.equal(attempt.result?.status, 'failed');
  assert.ok(attempt.result?.summary.includes('网络超时'));
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);

  const failed = lifecycle.find((event) => event.type === 'failed' && event.taskId === ref.taskId);
  assert.ok(failed?.type === 'failed');
  assert.equal(failed.report, undefined);

  const reopened = reopen();
  const persisted = readAttempt(reopened, ref);
  assert.equal(persisted.state, 'failed');
  assert.equal(persisted.result?.status, 'failed');
  assert.equal(reopened.outbox.listPending().length, 0);
});

test('S16.2 native settlement defers during cancellation and rejects non-unique matches', async (t) => {
  const { ledger, bus, lifecycle } = await openBus(t);
  const ref = adopt(bus, 'job-cancel');
  assert.equal(ledger.requestCancel(ref.taskId, ref.attemptId, 'user_cancel'), true);
  bus.settleNativeExecution({ targetId: 'job-cancel', kind: 'job', status: 'completed', detail: 'late' });

  const attempt = readAttempt(ledger, ref);
  assert.equal(attempt.state, 'running');
  assert.equal(attempt.cancelRequested, true);
  assert.equal(attempt.deferredResult?.status, 'completed');
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(lifecycle.some((event) => event.type === 'completed'), false);

  ledger.confirmCancelled(ref.taskId, ref.attemptId);
  assert.equal(readAttempt(ledger, ref).state, 'cancelled');
  bus.ingestExternalAnnouncement('迟到正文', 'calm', undefined, 'job-cancel', failedNotice('job-cancel', 'n-cancelled-late'));
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(bus.settleNativeExecution({ targetId: 'job-missing', kind: 'job', status: 'completed' }), false);

  const first = adopt(bus, 'job-dup', 'first job');
  const second = adopt(bus, 'job-dup', 'second job');
  assert.notEqual(first.taskId, second.taskId);
  assert.equal(bus.settleNativeExecution({ targetId: 'job-dup', kind: 'job', status: 'failed' }), false);
  assert.equal(readAttempt(ledger, first).state, 'running');
  assert.equal(readAttempt(ledger, second).state, 'running');
  assert.equal(ledger.outbox.listPending().length, 0);
});

test('S16.2/S16.3 continuable_subagent, silent task, retry attempts>1, and cross-epoch guards', async (t) => {
  const { ledger, reopen, bus, reports } = await openBus(t);

  // continuable_subagent kind/childId matching and cross-kind rejection
  const sub = bus.adoptDispatched(
    { query: '调研接口', source: 'tool_call', turnNo: 2 },
    { asyncTargetId: 'child-sub-1', asyncKind: 'continuable_subagent', asyncChildId: 'child-sub-1' },
  );
  assert.ok(sub.attemptId);
  assert.equal(bus.settleNativeExecution({ targetId: 'child-sub-1', kind: 'job', status: 'completed' }), false);
  assert.equal(
    bus.settleNativeExecution({
      targetId: 'child-sub-1',
      kind: 'continuable_subagent',
      status: 'completed',
      detail: '调研完毕',
    }),
    true,
  );
  assert.equal(readAttempt(ledger, { taskId: sub.taskId, attemptId: sub.attemptId }).state, 'completed');
  bus.ingestExternalAnnouncement('调研已完成', 'calm', undefined, 'child-sub-1', {
    targetId: 'child-sub-1',
    noticeId: 'n-sub-1',
    evidences: [{
      targetId: 'child-sub-1',
      kind: 'continuable_subagent',
      sourceKind: 'subagent-settled',
      noticeId: 'n-sub-1',
      isProgress: false,
      status: 'completed',
    }],
  });
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);

  // Silent task Phase B consumes registration without enqueueing or reporting
  const silent = bus.adoptDispatched(
    { query: '静默整理记忆', source: 'memory_silent', turnNo: 3, silent: true },
    { asyncTargetId: 'job-silent-1', asyncKind: 'job' },
  );
  assert.ok(silent.attemptId);
  assert.equal(bus.settleNativeExecution({ targetId: 'job-silent-1', kind: 'job', status: 'completed' }), true);
  bus.ingestExternalAnnouncement('静默整理完成', 'calm', undefined, 'job-silent-1', {
    targetId: 'job-silent-1',
    noticeId: 'n-silent-1',
    evidences: [jobEvidence('job-silent-1', 'n-silent-1', 'completed')],
  });
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);

  // Retried task (attempts.length > 1) is excluded from native target-only settlement
  const retriedRef = adopt(bus, 'job-retry-a1', 'retry job');
  ledger.markUnknown(retriedRef.taskId, retriedRef.attemptId, 'lost');
  const attempt2 = ledger.retry(retriedRef.taskId, 'user_retry');
  ledger.start(retriedRef.taskId, attempt2.attemptId);
  ledger.bindHandoff(retriedRef.taskId, attempt2.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-retry-a1',
    delegated: true,
  });
  assert.equal(bus.settleNativeExecution({ targetId: 'job-retry-a1', kind: 'job', status: 'completed' }), false);
  assert.equal(readAttempt(ledger, { taskId: retriedRef.taskId, attemptId: attempt2.attemptId }).state, 'running');

  // Cross-epoch guard: reopened ledger with epoch-2 must not natively settle epoch-1 attempts
  const oldEpoch = adopt(bus, 'job-old-epoch', 'old epoch');
  const reopened = reopen();
  const bus2 = new BackgroundTaskBus({
    runner: { async execute() { assert.fail('unused'); } },
    onReport: () => {},
    ledger: reopened,
    log: () => {},
  });
  t.after(() => bus2.dispose());
  assert.equal(bus2.settleNativeExecution({ targetId: 'job-old-epoch', kind: 'job', status: 'completed' }), false);
  assert.notEqual(readAttempt(reopened, oldEpoch).state, 'completed');
});

test('S16.3 spontaneous speech bridges single and batched results once and preserves direct failures', async (t) => {
  const { ledger, bus, reports } = await openBus(t);
  const single = adopt(bus, 'job-p2');
  assert.equal(bus.settleNativeExecution({ targetId: 'job-p2', kind: 'job', status: 'failed' }), true);
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);

  const speech = '构建因为依赖缺失失败了';
  bus.ingestExternalAnnouncement(speech, 'calm', undefined, 'job-p2', failedNotice('job-p2', 'n-p2'));
  const singleItems = ledger.outbox.listPending();
  assert.equal(singleItems.length, 1);
  const [singleItem] = singleItems;
  assert.ok(singleItem);
  assert.deepEqual(singleItem.sourceRefs, [single]);
  assert.equal(singleItem.payload.speech, speech);
  assert.equal(reports.length, 1);
  assert.equal(readAttempt(ledger, single).state, 'failed');

  bus.ingestExternalAnnouncement(speech, 'calm', undefined, 'job-p2', failedNotice('job-p2', 'n-p2-dup'));
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);

  const first = adopt(bus, 'job-b1');
  const second = adopt(bus, 'job-b2');
  assert.equal(bus.settleNativeExecution({ targetId: 'job-b1', kind: 'job', status: 'failed' }), true);
  assert.equal(bus.settleNativeExecution({ targetId: 'job-b2', kind: 'job', status: 'completed' }), true);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);

  const batchSpeech = '第一项检查失败，第二项已完成';
  const batchMeta: AnnounceMeta = {
    targetId: 'job-b1',
    noticeId: 'n-b1',
    evidences: [
      jobEvidence('job-b1', 'n-b1', 'failed'),
      jobEvidence('job-b2', 'n-b2', 'completed'),
    ],
  };
  bus.ingestExternalAnnouncement(batchSpeech, 'calm', undefined, 'job-b1', batchMeta);
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 2);
  const batchItem = pending.find(({ announceId }) => announceId !== singleItem.announceId);
  assert.ok(batchItem);
  assert.equal(batchItem.payload.speech, batchSpeech);
  assert.equal(batchItem.sourceRefs.length, 2);
  assert.deepEqual(refKeys(batchItem.sourceRefs), refKeys([first, second]));
  assert.equal(reports.length, 2);

  bus.ingestExternalAnnouncement(batchSpeech, 'calm', undefined, 'job-b1', {
    ...batchMeta,
    noticeId: 'n-b1-dup',
    evidences: [
      jobEvidence('job-b1', 'n-b1-dup', 'failed'),
      jobEvidence('job-b2', 'n-b2-dup', 'completed'),
    ],
  });
  assert.equal(ledger.outbox.listPending().length, 2);
  assert.equal(reports.length, 2);

  const direct = adopt(bus, 'job-direct-fail');
  bus.ingestExternalAnnouncement('检查失败了', 'calm', undefined, 'job-direct-fail', failedNotice('job-direct-fail', 'n-direct-fail'));
  const failed = readAttempt(ledger, direct);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.result?.status, 'failed');
});

test('S16 LiveOrchestrator settles execution immediately and bridges later host speech', async (t) => {
  const { ledger } = await openLedger(t);
  const { inner, callbacks } = fakeProvider('job-live-1');
  const reports: BackgroundTaskReport[] = [];
  const orchestrator = new LiveOrchestrator({ inner, ledger, log: () => {} });
  t.after(() => orchestrator.dispose());
  orchestrator.setTaskReporter((report) => reports.push(report));
  const { settled, announce } = callbacks;
  assert.ok(settled);
  assert.ok(announce);

  const turnNo = asTurnNo(1);
  const input = {
    text: '帮我跑一下编译',
    turnNo,
    no: turnNo,
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
  };
  const iter = orchestrator.toEngine().respond(input, new AbortController().signal)[Symbol.asyncIterator]();
  for (let r = await iter.next(); !r.done; r = await iter.next()) {}

  const [task] = ledger.list();
  assert.ok(task);
  const ref = { taskId: task.taskId, attemptId: task.activeAttemptId };
  assert.equal(readAttempt(ledger, ref).binding?.asyncTargetId, 'job-live-1');

  settled({ targetId: 'job-live-1', kind: 'job', status: 'failed', detail: 'build red' });
  assert.equal(readAttempt(ledger, ref).state, 'failed');
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(reports.length, 0);

  announce('编译报错了', 'calm', failedNotice('job-live-1', 'n-live-1'));
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.sourceRefs, [ref]);
  assert.equal(reports.length, 1);
});

test('S16 CascadeLedgerBridge settles execution immediately and forwards envelope speech once', async (t) => {
  const { ledger } = await openLedger(t);
  const { inner, callbacks } = fakeProvider('job-casc-1');
  const bridge = new CascadeLedgerBridge({ ledger, inner, log: () => {} });
  t.after(() => bridge.dispose());
  const announcements: string[] = [];
  bridge.setAnnouncer((speech) => { announcements.push(speech); });
  const { settled, announce } = callbacks;
  assert.ok(settled);
  assert.ok(announce);

  const turn = bridge.beginTurn();
  bridge.settleAsync(turn, Promise.resolve(asyncReply('job-casc-1')), '跑检查');
  await setImmediate();

  settled({ targetId: 'job-casc-1', kind: 'job', status: 'failed', detail: 'lint error' });
  assert.equal(readAttempt(ledger, turn).state, 'failed');
  assert.equal(ledger.outbox.listPending().length, 0);
  assert.equal(announcements.length, 0);

  const envelope = '【TASK_RESULT】\ntaskId=' + turn.taskId + '\nattemptId=' + turn.attemptId
    + '\nchildId=job-casc-1\nbody=代码检查失败了';
  const meta = failedNotice('job-casc-1', 'n-casc-1');
  announce(envelope, 'calm', meta);
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.sourceRefs, [{ taskId: turn.taskId, attemptId: turn.attemptId }]);
  assert.deepEqual(announcements, ['代码检查失败了']);

  announce(envelope, 'calm', meta);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(announcements.length, 1);

  // Pre-bindHandoff native settled staging: native arrives before settleAsync resolves
  let resolveEarly!: (reply: AgentReplyView) => void;
  const earlyReply = new Promise<AgentReplyView>((resolve) => { resolveEarly = resolve; });
  const earlyTurn = bridge.beginTurn();
  bridge.settleAsync(earlyTurn, earlyReply, '早到原生结算');
  settled({ targetId: 'job-early-native', kind: 'job', status: 'failed', detail: 'fast fail' });
  resolveEarly(asyncReply('job-early-native'));
  await setImmediate();
  assert.equal(readAttempt(ledger, earlyTurn).state, 'failed');
  assert.equal(ledger.outbox.listPending().length, 1);

  // Cascade N:1 batched Phase B without top-level task/attempt identity
  const batchTurn2 = bridge.beginTurn();
  bridge.settleAsync(batchTurn2, Promise.resolve(asyncReply('job-casc-b2')), '合批任务2');
  await setImmediate();
  settled({ targetId: 'job-casc-b2', kind: 'job', status: 'completed', detail: 'ok' });
  assert.equal(readAttempt(ledger, batchTurn2).state, 'completed');
  announce('两项任务已合批结束', 'calm', {
    evidences: [
      jobEvidence('job-early-native', 'n-casc-b1', 'failed'),
      jobEvidence('job-casc-b2', 'n-casc-b2', 'completed'),
    ],
  });
  const afterBatch = ledger.outbox.listPending();
  assert.equal(afterBatch.length, 2);
  const batched = afterBatch.find((item) => item.sourceRefs.length === 2);
  assert.ok(batched);
  assert.deepEqual(refKeys(batched.sourceRefs), refKeys([earlyTurn, batchTurn2]));

  // Cascade negative guards: deferred cancel-pending & ambiguous targets
  const cancelTurn = bridge.beginTurn();
  bridge.settleAsync(cancelTurn, Promise.resolve(asyncReply('job-casc-cancel')), '取消中');
  await setImmediate();
  assert.equal(ledger.requestCancel(cancelTurn.taskId, cancelTurn.attemptId, 'user_cancel'), true);
  settled({ targetId: 'job-casc-cancel', kind: 'job', status: 'completed' });
  assert.equal(readAttempt(ledger, cancelTurn).state, 'running');
  assert.equal(readAttempt(ledger, cancelTurn).deferredResult?.status, 'completed');

  const amb1 = bridge.beginTurn();
  const amb2 = bridge.beginTurn();
  bridge.settleAsync(amb1, Promise.resolve(asyncReply('job-casc-dup')), '歧义1');
  bridge.settleAsync(amb2, Promise.resolve(asyncReply('job-casc-dup')), '歧义2');
  await setImmediate();
  settled({ targetId: 'job-casc-dup', kind: 'job', status: 'failed' });
  assert.equal(readAttempt(ledger, amb1).state, 'running');
  assert.equal(readAttempt(ledger, amb2).state, 'running');
});
