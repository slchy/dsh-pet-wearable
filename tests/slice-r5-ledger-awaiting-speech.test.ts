import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { AnnouncementOutbox, PersistedAnnouncement } from '../src/announcement-outbox.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import type { BackgroundTaskLedgerV2, LedgerV2Event } from '../src/background-task-ledger-v2.ts';
import {
  findAwaitingSpeechCandidates,
  isAttemptAwaitingSpeech,
  LedgerSpontaneousSettlement,
} from '../src/ledger-spontaneous-bridge.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-ledger-bridge.ts';
import type { AgentAnnouncer, AgentProvider, AnnounceMeta, BackgroundTaskReport } from '../src/providers.ts';
import type { AttemptRef } from '../src/task-identity.ts';

interface NativeTaskOptions {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly targetId: string;
  readonly kind?: 'job' | 'continuable_subagent';
  readonly childId?: string;
  readonly status?: 'completed' | 'failed';
  readonly silent?: boolean;
}

interface NativeTask {
  readonly ref: AttemptRef;
  readonly targetId: string;
  readonly kind: 'job' | 'continuable_subagent';
  readonly childId?: string;
  readonly status: 'completed' | 'failed';
}

function createBoundTask(
  ledger: BackgroundTaskLedgerV2,
  options: NativeTaskOptions,
): NativeTask {
  const kind = options.kind ?? 'job';
  const ref = ledger.create({
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    ...(options.attemptId === undefined ? {} : { attemptId: options.attemptId }),
    query: `query for ${options.targetId}`,
    source: 'dsh_background',
    silent: options.silent ?? false,
  });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind,
    asyncTargetId: options.targetId,
    delegated: true,
    ...(kind === 'continuable_subagent'
      ? { childId: options.childId ?? `${options.targetId}-child` }
      : {}),
  });
  return {
    ref,
    targetId: options.targetId,
    kind,
    ...(kind === 'continuable_subagent'
      ? { childId: options.childId ?? `${options.targetId}-child` }
      : {}),
    status: options.status ?? 'completed',
  };
}

function settleNativeTask(
  ledger: BackgroundTaskLedgerV2,
  settlement: LedgerSpontaneousSettlement,
  options: NativeTaskOptions,
): NativeTask {
  const task = createBoundTask(ledger, options);
  assert.equal(settlement.recordNativeSettled(ledger, {
    targetId: task.targetId,
    kind: task.kind,
    status: task.status,
  }), true);
  return task;
}

function reportBus(ledger: BackgroundTaskLedgerV2): {
  readonly bus: BackgroundTaskBus;
  readonly reports: BackgroundTaskReport[];
} {
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { return { text: 'unused', speech: 'unused' }; } },
    onReport: (report) => { reports.push(report); },
  });
  return { bus, reports };
}

function callbackMeta(task: NativeTask): AnnounceMeta {
  return {
    targetId: task.targetId,
    status: task.status,
    ...(task.childId === undefined ? {} : { childId: task.childId }),
  };
}

function taskResultEnvelope(task: NativeTask, speech: string): string {
  return [
    '【TASK_RESULT】',
    `taskId=${task.ref.taskId}`,
    `attemptId=${task.ref.attemptId}`,
    `childId=${task.childId ?? `${task.targetId}-child`}`,
    `body=${speech}`,
  ].join('\n');
}

function cascadeHarness(ledger: BackgroundTaskLedgerV2): {
  readonly bridge: CascadeLedgerBridge;
  readonly emissions: Array<{ speech: string; meta: AnnounceMeta | undefined }>;
  notify(speech: string, meta: AnnounceMeta): void;
} {
  let hostAnnouncer: AgentAnnouncer | null = null;
  const inner = {
    name: 'slice-r5-agent',
    async reply() { return { text: '', speech: '' }; },
    setAnnouncer(callback: AgentAnnouncer | null) { hostAnnouncer = callback; },
  } as AgentProvider;
  const bridge = new CascadeLedgerBridge({ ledger, inner });
  const emissions: Array<{ speech: string; meta: AnnounceMeta | undefined }> = [];
  bridge.setAnnouncer((speech, _emotion, meta) => { emissions.push({ speech, meta }); });
  return {
    bridge,
    emissions,
    notify(speech, meta) {
      assert.ok(hostAnnouncer);
      hostAnnouncer(speech, undefined, meta);
    },
  };
}

function fakeOutbox(status: string, sourceRefs: readonly AttemptRef[]): AnnouncementOutbox {
  const entry = { announceId: `announcement-${status}`, status, sourceRefs } as PersistedAnnouncement;
  return { listAll: () => [entry] } as unknown as AnnouncementOutbox;
}

function ledgerWithFlakyEnqueue(
  ledger: BackgroundTaskLedgerV2,
): { readonly ledger: BackgroundTaskLedgerV2; readonly attempts: () => number } {
  const originalOutbox = ledger.outbox;
  let attempts = 0;
  const outbox = new Proxy(originalOutbox, {
    get(target, property) {
      if (property === 'enqueue') {
        return (input: Parameters<AnnouncementOutbox['enqueue']>[0]) => {
          attempts += 1;
          if (attempts === 1) throw new Error('transient outbox failure');
          return target.enqueue(input);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const wrapped = new Proxy(ledger, {
    get(target, property) {
      if (property === 'outbox') return outbox;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as BackgroundTaskLedgerV2;
  return { ledger: wrapped, attempts: () => attempts };
}

test('T11 T-C1-12 speechEnqueued 是待播义务的唯一判据，覆盖单条与合批来源', (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-speech-claim-statuses' });
  const writes: LedgerV2Event[] = [];
  t.after(ledger.subscribe((events) => writes.push(...events)));
  const settlement = new LedgerSpontaneousSettlement();
  const unrelated = settleNativeTask(ledger, settlement, { targetId: 'target-unrelated' });
  let announceIds = new Set<string>();
  let expectedOutboxCount = 0;

  for (const status of ['pending', 'delivered', 'partially_delivered', 'dismissed'] as const) {
    const source = settleNativeTask(ledger, settlement, {
      targetId: `target-claimed-${status}`,
    });
    const beforeEnqueue = ledger.ledgerSeq;
    writes.length = 0;
    const announcement = ledger.outbox.enqueue({
      sourceRefs: [source.ref],
      payload: { speech: `claimed ${status}` },
    });
    assert.equal(ledger.ledgerSeq, beforeEnqueue + 1);
    assert.deepEqual(writes.map((event) => event.type), ['announce.enqueued']);
    assert.deepEqual(announcement.sourceRefs, [source.ref]);
    assert.equal(announcement.payload.speech, `claimed ${status}`);
    assert.equal(ledger.outbox.listAll().length, ++expectedOutboxCount);
    announceIds.add(announcement.announceId);
    assert.equal(announceIds.size, expectedOutboxCount);

    writes.length = 0;
    if (status === 'delivered') {
      const beforeDelivery = ledger.ledgerSeq;
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'spoken' });
      assert.equal(ledger.ledgerSeq, beforeDelivery + 1);
      assert.deepEqual(writes.map((event) => event.type), ['announce.attempted']);
    } else if (status === 'partially_delivered') {
      const beforePartialDelivery = ledger.ledgerSeq;
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'interrupted', progress: 'early' });
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'interrupted', progress: 'early' });
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'interrupted', progress: 'early' });
      assert.equal(ledger.ledgerSeq, beforePartialDelivery + 3);
      assert.deepEqual(writes.map((event) => event.type), [
        'announce.attempted', 'announce.attempted', 'announce.attempted',
      ]);
    } else if (status === 'dismissed') {
      const beforeDismissal = ledger.ledgerSeq;
      ledger.outbox.dismissPending('dismissed by contract test', { announceIds: [announcement.announceId] });
      assert.equal(ledger.ledgerSeq, beforeDismissal + 1);
      assert.deepEqual(writes.map((event) => event.type), ['announce.attempted']);
    }

    assert.equal(ledger.outbox.get(announcement.announceId)?.status, status);
    const attempt = ledger.get(source.ref.taskId)?.attempts.find(
      (entry) => entry.attemptId === source.ref.attemptId,
    );
    assert.equal(attempt?.speechEnqueued, true, `${status} source remains claimed`);
    assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false, `${status} source is not awaiting speech`);
    assert.equal(ledger.get(unrelated.ref.taskId)?.attempts[0]?.speechEnqueued, undefined);
    assert.equal(isAttemptAwaitingSpeech(ledger, unrelated.ref), true, 'another attempt remains independently eligible');
  }

  const sibling = settleNativeTask(ledger, settlement, { targetId: 'target-batch-sibling' });
  const batchMember = settleNativeTask(ledger, settlement, { targetId: 'target-batch-member' });
  const beforeBatch = ledger.ledgerSeq;
  writes.length = 0;
  const batch = ledger.outbox.enqueue({
    sourceRefs: [sibling.ref, batchMember.ref],
    payload: { speech: 'batch result' },
  });
  assert.equal(ledger.ledgerSeq, beforeBatch + 1);
  assert.deepEqual(writes.map((event) => event.type), ['announce.enqueued']);
  assert.deepEqual(batch.sourceRefs, [sibling.ref, batchMember.ref]);
  assert.equal(batch.payload.speech, 'batch result');
  expectedOutboxCount += 1;
  announceIds.add(batch.announceId);
  assert.equal(ledger.outbox.listAll().length, expectedOutboxCount);
  assert.equal(announceIds.size, expectedOutboxCount);
  for (const source of [sibling, batchMember]) {
    assert.equal(ledger.get(source.ref.taskId)?.attempts[0]?.speechEnqueued, true);
    assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false);
  }
  assert.equal(ledger.get(unrelated.ref.taskId)?.attempts[0]?.speechEnqueued, undefined);
  assert.equal(isAttemptAwaitingSpeech(ledger, unrelated.ref), true);
  // 该测试只直接驱动账本，不构造 report 或 delivery 通道。
});

test('T11 claimAttemptSpeech 后候选消失，同代次未认领对照仍可见且不改变 Outbox', (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-explicit-speech-claim' });
  const settlement = new LedgerSpontaneousSettlement();
  const source = settleNativeTask(ledger, settlement, { targetId: 'target-explicit-claim' });
  const control = settleNativeTask(ledger, settlement, { targetId: 'target-unclaimed-control' });
  assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), true);
  assert.equal(isAttemptAwaitingSpeech(ledger, control.ref), true);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger).map((entry) => entry.taskId), [
    source.ref.taskId, control.ref.taskId,
  ]);
  const beforeAttempt = ledger.get(source.ref.taskId)?.attempts[0];
  const beforeOutbox = ledger.outbox.listAll();
  const before = ledger.ledgerSeq;
  const writes: LedgerV2Event[] = [];
  t.after(ledger.subscribe((events) => writes.push(...events)));
  assert.equal(ledger.claimAttemptSpeech(source.ref.taskId, source.ref.attemptId, 200), true);
  assert.equal(ledger.ledgerSeq - before, 1);
  assert.deepEqual(writes.map((event) => event.type), ['attempt.speech_claimed']);
  assert.deepEqual(ledger.get(source.ref.taskId)?.attempts[0], { ...beforeAttempt, speechEnqueued: true });
  assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false);
  assert.equal(isAttemptAwaitingSpeech(ledger, source.ref, { includeSilent: true }), false);
  assert.equal(isAttemptAwaitingSpeech(ledger, control.ref), true);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger).map((entry) => entry.taskId), [control.ref.taskId]);
  assert.deepEqual(ledger.outbox.listAll(), beforeOutbox);
});

test('Phase A candidates are derived with exact identity and query filters', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-current' });
  const settlement = new LedgerSpontaneousSettlement();
  const first = settleNativeTask(ledger, settlement, {
    taskId: 'task-subagent',
    attemptId: 'attempt-subagent',
    targetId: 'target-subagent',
    childId: 'child-subagent',
    kind: 'continuable_subagent',
    status: 'completed',
  });
  const second = settleNativeTask(ledger, settlement, {
    taskId: 'task-job',
    attemptId: 'attempt-job',
    targetId: 'target-job',
    status: 'failed',
  });

  assert.equal(isAttemptAwaitingSpeech(ledger, first.ref), true);
  assert.equal(isAttemptAwaitingSpeech(ledger, second.ref), true);
  const candidates = findAwaitingSpeechCandidates(ledger);
  assert.equal(candidates.length, 2);
  const firstCandidate = candidates.find((candidate) => candidate.taskId === first.ref.taskId);
  assert.ok(firstCandidate);
  assert.equal(firstCandidate.taskId, first.ref.taskId);
  assert.equal(firstCandidate.attemptId, first.ref.attemptId);
  assert.equal(firstCandidate.targetId, first.targetId);
  assert.equal(firstCandidate.kind, 'continuable_subagent');
  assert.equal(firstCandidate.childId, first.childId);
  assert.equal(firstCandidate.status, 'completed');
  assert.equal(firstCandidate.silent, false);
  assert.equal(firstCandidate.query, 'query for target-subagent');
  assert.equal(firstCandidate.task.taskId, first.ref.taskId);
  assert.equal(firstCandidate.attempt.attemptId, first.ref.attemptId);
  assert.equal(firstCandidate.attempt.result?.speech, undefined);
  assert.equal(firstCandidate.attempt.result?.status, 'completed');
  assert.equal(findAwaitingSpeechCandidates(ledger, { targetId: second.targetId }).length, 1);
  assert.equal(findAwaitingSpeechCandidates(ledger, { targetId: second.targetId })[0]?.taskId, second.ref.taskId);
  assert.equal(findAwaitingSpeechCandidates(ledger, { kind: 'job' }).length, 1);
  assert.equal(findAwaitingSpeechCandidates(ledger, { kind: 'continuable_subagent' }).length, 1);
});

test('silent candidates require explicit inclusion', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-silent' });
  const task = settleNativeTask(ledger, new LedgerSpontaneousSettlement(), {
    targetId: 'target-silent',
    silent: true,
  });

  assert.equal(isAttemptAwaitingSpeech(ledger, task.ref), false);
  assert.equal(findAwaitingSpeechCandidates(ledger).length, 0);
  assert.equal(isAttemptAwaitingSpeech(ledger, task.ref, { includeSilent: true }), true);
  const candidates = findAwaitingSpeechCandidates(ledger, { includeSilent: true });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.silent, true);
});

test('speech results, outbox references, and non-eligible attempt states are excluded', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-exclusions' });
  const ordinary = createBoundTask(ledger, { targetId: 'target-ordinary' });
  ledger.recordResult(ordinary.ref.taskId, ordinary.ref.attemptId, {
    attemptId: ordinary.ref.attemptId,
    status: 'completed',
    summary: 'ordinary result',
    speech: 'ordinary speech',
  }, { enqueue: false });
  assert.equal(isAttemptAwaitingSpeech(ledger, ordinary.ref), false);

  for (const status of ['pending', 'delivered', 'partially_delivered', 'dismissed'] as const) {
    const source = settleNativeTask(ledger, new LedgerSpontaneousSettlement(), {
      targetId: `target-outbox-${status}`,
    });
    const announcement = ledger.outbox.enqueue({
      sourceRefs: [source.ref],
      payload: { speech: 'already enqueued' },
    });
    if (status === 'delivered') {
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'spoken' });
    } else if (status === 'partially_delivered') {
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'interrupted', progress: 'early' });
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'interrupted', progress: 'early' });
      ledger.outbox.recordAttempt(announcement.announceId, { kind: 'interrupted', progress: 'early' });
      assert.equal(ledger.outbox.get(announcement.announceId)?.status, status);
    } else if (status === 'dismissed') {
      ledger.outbox.dismissPending('dismissed by contract test', { announceIds: [announcement.announceId] });
    }
    assert.equal(ledger.outbox.get(announcement.announceId)?.status, status);
    assert.equal(isAttemptAwaitingSpeech(ledger, source.ref), false, `${status} outbox source is terminal`);
  }

  const queued = ledger.create({ query: 'queued', source: 'dsh_background', silent: false });
  assert.equal(isAttemptAwaitingSpeech(ledger, queued), false);
  const running = createBoundTask(ledger, { targetId: 'target-running' });
  assert.equal(isAttemptAwaitingSpeech(ledger, running.ref), false);
  const unknown = createBoundTask(ledger, { targetId: 'target-unknown' });
  ledger.markUnknown(unknown.ref.taskId, unknown.ref.attemptId, 'unknown result');
  assert.equal(isAttemptAwaitingSpeech(ledger, unknown.ref), false);
  const cancelled = createBoundTask(ledger, { targetId: 'target-cancelled' });
  assert.equal(ledger.requestCancel(cancelled.ref.taskId, cancelled.ref.attemptId, 'cancel'), true);
  ledger.confirmCancelled(cancelled.ref.taskId, cancelled.ref.attemptId, 'cancelled');
  assert.equal(isAttemptAwaitingSpeech(ledger, cancelled.ref), false);

  const notDelegated = ledger.create({ query: 'not delegated', source: 'dsh_background', silent: false });
  ledger.start(notDelegated.taskId, notDelegated.attemptId);
  ledger.bindHandoff(notDelegated.taskId, notDelegated.attemptId, {
    kind: 'job', asyncTargetId: 'target-not-delegated', delegated: false,
  });
  ledger.recordResult(notDelegated.taskId, notDelegated.attemptId, {
    attemptId: notDelegated.attemptId,
    status: 'completed',
    summary: 'not externally delegated',
  }, { enqueue: false });
  assert.equal(isAttemptAwaitingSpeech(ledger, notDelegated), false);

  const superseded = settleNativeTask(ledger, new LedgerSpontaneousSettlement(), {
    targetId: 'target-superseded',
  });
  ledger.retry(superseded.ref.taskId, 'replace awaiting attempt');
  assert.equal(ledger.get(superseded.ref.taskId)?.activeAttemptId === superseded.ref.attemptId, false);
  assert.equal(isAttemptAwaitingSpeech(ledger, superseded.ref), false);
});

test('schema v2 replay keeps the old epoch ineligible without adding event types or fields', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'slice-r5-epoch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'ledger.jsonl');
  const oldLedger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'epoch-before-restart' });
  const task = settleNativeTask(oldLedger, new LedgerSpontaneousSettlement(), {
    targetId: 'target-old-epoch',
  });
  oldLedger.close();

  const lines = readFileSync(file, 'utf8').trimEnd().split('\n').map((line) =>
    JSON.parse(line) as Record<string, unknown>);
  const knownTypes = new Set([
    'task.created', 'attempt.started', 'attempt.handoff', 'attempt.result',
  ]);
  const eventFields = new Set([
    'schema', 'ledgerSeq', 'type', 'taskId', 'attemptId', 'processEpoch', 'tx', 'payload',
  ]);
  assert.equal(lines.length, 4);
  for (const event of lines) {
    assert.equal(event['schema'], 2);
    assert.equal(knownTypes.has(String(event['type'])), true);
    assert.deepEqual(Object.keys(event).filter((key) => !eventFields.has(key)), []);
  }

  const reopened = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'epoch-after-restart' });
  try {
    assert.equal(reopened.get(task.ref.taskId)?.attempts[0]?.result?.speech, undefined);
    assert.equal(reopened.get(task.ref.taskId)?.attempts[0]?.processEpoch, 'epoch-before-restart');
    assert.equal(isAttemptAwaitingSpeech(reopened, task.ref), false);
    assert.deepEqual(findAwaitingSpeechCandidates(reopened), []);
  } finally {
    reopened.close();
  }
});

test('awaiting speech candidates have no in-memory capacity ceiling', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-capacity' });
  const settlement = new LedgerSpontaneousSettlement();
  const tasks: NativeTask[] = [];
  for (let index = 1; index <= 270; index += 1) {
    tasks.push(settleNativeTask(ledger, settlement, {
      taskId: `task-${index}`,
      attemptId: `attempt-${index}`,
      targetId: `target-${index}`,
    }));
  }

  assert.equal(findAwaitingSpeechCandidates(ledger).length, 270);
  assert.equal(isAttemptAwaitingSpeech(ledger, tasks[0]!.ref), true);
  assert.equal(isAttemptAwaitingSpeech(ledger, tasks[269]!.ref), true);
});

test('a new bus closes offline Phase A for unwrapped and enveloped Phase B callbacks once', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-bus-reconnect' });
  const settlement = new LedgerSpontaneousSettlement();
  const subagent = settleNativeTask(ledger, settlement, {
    taskId: 'task-offline-subagent',
    attemptId: 'attempt-offline-subagent',
    targetId: 'target-offline-subagent',
    kind: 'continuable_subagent',
    childId: 'child-offline-subagent',
    status: 'completed',
  });
  const job = settleNativeTask(ledger, settlement, {
    taskId: 'task-offline-job',
    attemptId: 'attempt-offline-job',
    targetId: 'target-offline-job',
    status: 'failed',
  });
  const { bus, reports } = reportBus(ledger);
  try {
    bus.ingestExternalAnnouncement('subagent result body', undefined, undefined, subagent.targetId, callbackMeta(subagent));
    const first = ledger.outbox.listAll();
    assert.equal(first.length, 1);
    assert.deepEqual(first[0]?.sourceRefs, [subagent.ref]);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0]?.sourceRefs, [subagent.ref]);

    bus.ingestExternalAnnouncement('subagent result body repeated', undefined, undefined, subagent.targetId, callbackMeta(subagent));
    assert.equal(ledger.outbox.listAll().length, 1);
    assert.equal(reports.length, 1);

    bus.ingestExternalAnnouncement(
      taskResultEnvelope(job, 'job failure body'),
      undefined,
      undefined,
      job.targetId,
      callbackMeta(job),
    );
    const all = ledger.outbox.listAll();
    assert.equal(all.length, 2);
    assert.deepEqual(all[1]?.sourceRefs, [job.ref]);
    assert.equal(reports.length, 2);
    assert.deepEqual(reports[1]?.sourceRefs, [job.ref]);
    assert.equal(isAttemptAwaitingSpeech(ledger, subagent.ref), false);
    assert.equal(isAttemptAwaitingSpeech(ledger, job.ref), false);
  } finally {
    bus.dispose();
  }
});

test('a mixed N:1 callback enqueues only the non-silent source', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-batch-reconnect' });
  const settlement = new LedgerSpontaneousSettlement();
  const audible = settleNativeTask(ledger, settlement, {
    targetId: 'target-audible',
    kind: 'continuable_subagent',
    childId: 'child-audible',
  });
  const silent = settleNativeTask(ledger, settlement, {
    targetId: 'target-silent-batch',
    silent: true,
  });
  const { bus, reports } = reportBus(ledger);
  try {
    bus.ingestExternalAnnouncement('combined result body', undefined, undefined, undefined, {
      evidences: [
        { targetId: audible.targetId, kind: audible.kind, status: audible.status },
        { targetId: silent.targetId, kind: silent.kind, status: silent.status },
      ],
    });
    const announcements = ledger.outbox.listAll();
    assert.equal(announcements.length, 1);
    assert.deepEqual(announcements[0]?.sourceRefs, [audible.ref]);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0]?.sourceRefs, [audible.ref]);
    assert.equal(isAttemptAwaitingSpeech(ledger, audible.ref), false);
    assert.equal(isAttemptAwaitingSpeech(ledger, silent.ref), false);

    bus.ingestExternalAnnouncement('combined result body repeated', undefined, undefined, undefined, {
      evidences: [
        { targetId: audible.targetId, kind: audible.kind, status: audible.status },
        { targetId: silent.targetId, kind: silent.kind, status: silent.status },
      ],
    });
    assert.equal(ledger.outbox.listAll().length, 1);
    assert.equal(reports.length, 1);
  } finally {
    bus.dispose();
  }
});

test('a new Cascade bridge closes offline Phase A once for target and envelope callbacks', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-cascade-reconnect' });
  const settlement = new LedgerSpontaneousSettlement();
  const targetTask = settleNativeTask(ledger, settlement, {
    targetId: 'target-cascade-subagent',
    kind: 'continuable_subagent',
    childId: 'child-cascade-subagent',
  });
  const envelopeTask = settleNativeTask(ledger, settlement, {
    targetId: 'target-cascade-job',
    status: 'failed',
  });
  const { bridge, emissions, notify } = cascadeHarness(ledger);
  try {
    notify('cascade target result', callbackMeta(targetTask));
    assert.equal(ledger.outbox.listAll().length, 1);
    assert.deepEqual(ledger.outbox.listAll()[0]?.sourceRefs, [targetTask.ref]);
    assert.equal(emissions.length, 1);
    assert.deepEqual(emissions[0]?.meta?.sourceRefs, [targetTask.ref]);

    notify('cascade target result repeated', callbackMeta(targetTask));
    assert.equal(ledger.outbox.listAll().length, 1);
    assert.equal(emissions.length, 1);

    notify(taskResultEnvelope(envelopeTask, 'cascade envelope result'), callbackMeta(envelopeTask));
    const announcements = ledger.outbox.listAll();
    assert.equal(announcements.length, 2);
    assert.deepEqual(announcements[1]?.sourceRefs, [envelopeTask.ref]);
    assert.equal(emissions.length, 2);
    assert.deepEqual(emissions[1]?.meta?.sourceRefs, [envelopeTask.ref]);
  } finally {
    bridge.dispose();
  }
});

test('failed Outbox enqueue leaves Phase A retryable and a later Phase B emits once', () => {
  const baseLedger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-enqueue-retry' });
  const task = settleNativeTask(baseLedger, new LedgerSpontaneousSettlement(), {
    targetId: 'target-enqueue-retry',
  });
  const flaky = ledgerWithFlakyEnqueue(baseLedger);
  const { bus, reports } = reportBus(flaky.ledger);
  try {
    bus.ingestExternalAnnouncement('retryable body', undefined, undefined, task.targetId, callbackMeta(task));
    const awaitingAfterFailure = isAttemptAwaitingSpeech(baseLedger, task.ref);
    bus.ingestExternalAnnouncement('retryable body', undefined, undefined, task.targetId, callbackMeta(task));

    assert.equal(flaky.attempts(), 2);
    assert.equal(awaitingAfterFailure, true);
    assert.equal(baseLedger.outbox.listAll().length, 1);
    assert.deepEqual(baseLedger.outbox.listAll()[0]?.sourceRefs, [task.ref]);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0]?.sourceRefs, [task.ref]);
  } finally {
    bus.dispose();
  }
});

test('same-target running work makes bus, Cascade, and offline settlement refuse attribution', () => {
  for (const path of ['bus', 'cascade', 'offline'] as const) {
    const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: `epoch-ambiguity-${path}` });
    const settlement = new LedgerSpontaneousSettlement();
    const awaiting = settleNativeTask(ledger, settlement, { targetId: `target-${path}` });
    const running = createBoundTask(ledger, { targetId: awaiting.targetId });

    if (path === 'bus') {
      const { bus, reports } = reportBus(ledger);
      try {
        bus.ingestExternalAnnouncement('ambiguous body', undefined, undefined, awaiting.targetId, callbackMeta(awaiting));
        assert.deepEqual(ledger.outbox.listAll(), []);
        assert.deepEqual(reports, []);
      } finally {
        bus.dispose();
      }
    } else if (path === 'cascade') {
      const { bridge, emissions, notify } = cascadeHarness(ledger);
      try {
        notify('ambiguous body', callbackMeta(awaiting));
        assert.deepEqual(ledger.outbox.listAll(), []);
        assert.deepEqual(emissions, []);
      } finally {
        bridge.dispose();
      }
    } else {
      settlement.settleOfflineSpeech(ledger, {
        speech: 'ambiguous body',
        meta: callbackMeta(awaiting),
      });
      assert.deepEqual(ledger.outbox.listAll(), []);
    }

    const runningAttempt = ledger.get(running.ref.taskId)?.attempts.find(
      (attempt) => attempt.attemptId === running.ref.attemptId,
    );
    assert.equal(runningAttempt?.state, 'running');
    assert.equal(runningAttempt?.result, undefined);
  }
});
