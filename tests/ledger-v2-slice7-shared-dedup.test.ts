import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import {
  extractBackgroundJobIdsFromNotice,
  extractBackgroundJobIdsFromText,
} from '../src/host-notice-parser.ts';
import {
  buildBatchIdempotencyKey,
  extractTerminalEvidences,
  findAwaitingSpeechCandidates,
  findNativeSettledCandidates,
  isAttemptAwaitingSpeech,
  isUniqueChildTargetInLedger,
  LedgerSpontaneousSettlement,
  resolveEvidenceStatus,
  validateEnvelopeBinding,
} from '../src/ledger-spontaneous-bridge.ts';
import type { AnnounceMeta, BackgroundTaskReport } from '../src/providers.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import {
  classifySessionFrame,
  type AnnounceEvidence,
  type HostSettledEvent,
  type HostSettledStatus,
} from '../src/session/types.ts';

type OutboxInput = Parameters<FileBackgroundTaskLedgerV2['outbox']['enqueue']>[0];

interface EvidenceFixture {
  readonly targetId: string;
  readonly kind?: 'job' | 'continuable_subagent';
  readonly sourceKind?: 'tool-jobs' | 'subagent-settled' | 'agent-message';
  readonly status?: HostSettledStatus;
  readonly noticeId?: string;
  readonly isProgress?: boolean;
}

async function openLedger(t: TestContext): Promise<FileBackgroundTaskLedgerV2> {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-slice7-shared-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
    processEpoch: 'process-current',
  });

  t.after(async () => {
    try {
      ledger.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  return ledger;
}

function createRunningTask(
  ledger: FileBackgroundTaskLedgerV2,
  asyncTargetId: string,
  options: {
    readonly kind?: 'job' | 'continuable_subagent';
    readonly delegated?: boolean;
    readonly silent?: boolean;
    readonly childId?: string;
  } = {},
): { readonly taskId: string; readonly attemptId: string } {
  const { taskId, attemptId } = ledger.create({
    query: `query for ${asyncTargetId}`,
    source: 'tool_call',
    silent: options.silent ?? false,
  });

  ledger.start(taskId, attemptId);
  ledger.bindHandoff(taskId, attemptId, {
    kind: options.kind ?? 'job',
    asyncTargetId,
    delegated: options.delegated ?? true,
    ...(options.childId === undefined ? {} : { childId: options.childId }),
  });

  return { taskId, attemptId };
}

function settledEvent(
  targetId: string,
  status: HostSettledStatus,
  kind: 'job' | 'continuable_subagent' = 'job',
): HostSettledEvent {
  return { targetId, kind, status };
}

function toEvidence(fixture: EvidenceFixture): AnnounceEvidence {
  return {
    targetId: fixture.targetId,
    kind: fixture.kind ?? 'job',
    sourceKind: fixture.sourceKind ?? 'tool-jobs',
    isProgress: fixture.isProgress ?? false,
    ...(fixture.status === undefined ? {} : { status: fixture.status }),
    ...(fixture.noticeId === undefined ? {} : { noticeId: fixture.noticeId }),
  };
}

function evidenceMeta(
  evidences: readonly EvidenceFixture[],
  status?: HostSettledStatus,
): AnnounceMeta {
  return {
    evidences: evidences.map(toEvidence),
    ...(status === undefined ? {} : { status }),
  };
}

function speechInput(
  speech: string,
  evidences: readonly EvidenceFixture[] = [],
  status?: HostSettledStatus,
) {
  return {
    speech,
    meta: evidenceMeta(evidences, status),
  };
}

function trackEnqueues(ledger: FileBackgroundTaskLedgerV2): {
  readonly inputs: OutboxInput[];
  readonly calls: () => number;
  restore(): void;
} {
  const originalEnqueue = ledger.outbox.enqueue.bind(ledger.outbox);
  const inputs: OutboxInput[] = [];
  let callCount = 0;
  const mutableOutbox = ledger.outbox as unknown as {
    enqueue: (input: OutboxInput) => ReturnType<FileBackgroundTaskLedgerV2['outbox']['enqueue']>;
  };

  mutableOutbox.enqueue = (input) => {
    callCount += 1;
    inputs.push(input);
    return originalEnqueue(input);
  };

  return {
    inputs,
    calls: () => callCount,
    restore() {
      mutableOutbox.enqueue = originalEnqueue;
    },
  };
}

test('S26.1 extracts canonical background job IDs and strips trailing punctuation', () => {
  assert.deepEqual(extractBackgroundJobIdsFromText('background job job-1.'), ['job-1']);
  assert.deepEqual(extractBackgroundJobIdsFromText('background job job-2: failed'), ['job-2']);
  assert.deepEqual(extractBackgroundJobIdsFromText('background job job:1.2.'), ['job:1.2']);
  assert.deepEqual(
    extractBackgroundJobIdsFromText(
      'background job pwsh-a (pwsh: echo hi) finished; background job pwsh-b, background job pwsh-a.',
    ),
    ['pwsh-a', 'pwsh-b'],
  );
});

test('S26.1 extracts notice IDs from top-level and nested content', () => {
  assert.deepEqual(
    extractBackgroundJobIdsFromNotice({
      content: [
        { type: 'text', text: 'background job top-block.' },
        { type: 'image', url: 'ignored' },
      ],
      message: {
        content: [{ type: 'text', text: 'background job nested-block:' }],
      },
    }),
    ['top-block', 'nested-block'],
  );

  assert.deepEqual(
    extractBackgroundJobIdsFromNotice({
      content: 'background job top-string.',
      message: { content: 'background job nested-string:' },
    }),
    ['top-string', 'nested-string'],
  );
  assert.deepEqual(extractBackgroundJobIdsFromNotice(undefined), []);
  assert.deepEqual(extractBackgroundJobIdsFromNotice({}), []);
});

test('S26.1 TurnRouter preserves canonical IDs and settled statuses from a notice with punctuation', () => {
  const router = new TurnRouter();
  const sid = 'session-notice-punctuation';
  const generation = 1;

  assert.equal(typeof classifySessionFrame, 'function');

  router.observeHostFact(
    {
      type: 'job/settled',
      data: { jobId: 'job-1', owner: sid, status: 'completed', cause: 'producer' },
    },
    sid,
    sid,
    generation,
  );
  router.observeHostFact(
    {
      type: 'job/settled',
      data: { jobId: 'job-2', owner: sid, status: 'failed', cause: 'producer' },
    },
    sid,
    sid,
    generation,
  );

  router.consumeStatus('running', sid, sid);
  router.observeTurnBoundary(
    { type: 'turn/start', data: { turn: 2 } },
    sid,
    sid,
    true,
    generation,
  );
  router.observeAnnouncementSource(
    { type: 'turn/start', data: { turn: 2 } },
    sid,
    sid,
    generation,
  );
  router.observeAnnouncementSource(
    {
      type: 'user/message',
      data: {
        content: [
          {
            type: 'text',
            text: 'Completed background job job-1. Also background job job-2: failed',
          },
        ],
        source: { kind: 'tool-jobs', form: 'notice' },
        role: 'user',
        id: 'notice-punct-1',
      },
    },
    sid,
    sid,
    generation,
  );

  router.acceptAssistantText({ turn: 2 }, 'Done summary');
  router.observeTurnBoundary(
    { type: 'turn/end', data: { turn: 2 } },
    sid,
    sid,
    true,
    generation,
  );

  const effects = router.consumeStatus('idle', sid, sid);
  const announce = effects.find((effect) => effect.type === 'announce');

  assert.ok(announce !== undefined && announce.type === 'announce');
  const evidences = announce.evidences ?? (announce.evidence === undefined ? [] : [announce.evidence]);
  const summary = extractTerminalEvidences({ evidences });

  assert.deepEqual(summary.targetIds, ['job-1', 'job-2']);
  assert.equal(summary.statusByTarget.get('job-1'), 'completed');
  assert.equal(summary.statusByTarget.get('job-2'), 'failed');
  assert.equal(summary.targetIds.includes('job-1.'), false);
  assert.equal(summary.targetIds.includes('job-2:'), false);
});

test('S26.2 extracts terminal evidence, excludes progress, deduplicates targets, and resolves status', () => {
  const meta = evidenceMeta(
    [
      { targetId: 'job-1', status: 'completed', noticeId: 'notice-1' },
      { targetId: 'job-1', status: 'completed', noticeId: 'notice-ignored' },
      { targetId: 'job-2', status: 'failed', noticeId: 'notice-2', isProgress: true },
    ],
    'failed',
  );

  const summary = extractTerminalEvidences(meta);

  assert.equal(summary.isProgressOnly, false);
  assert.deepEqual(summary.targetIds, ['job-1']);
  assert.equal(summary.statusByTarget.get('job-1'), 'completed');
  assert.equal(summary.noticeIdByTarget.get('job-1'), 'notice-1');
  assert.equal(resolveEvidenceStatus(meta, 'job-1'), 'completed');
  assert.equal(resolveEvidenceStatus(meta, 'job-2'), 'failed');
  assert.equal(resolveEvidenceStatus(undefined, 'job-without-evidence'), 'completed');

  const progressOnly = extractTerminalEvidences(
    evidenceMeta([
      { targetId: 'job-progress-1', status: 'completed', isProgress: true },
      { targetId: 'job-progress-2', status: 'failed', isProgress: true },
    ]),
  );

  assert.equal(progressOnly.isProgressOnly, true);
  assert.deepEqual(progressOnly.targetIds, []);
});

test('S26.2 resolves matching non-progress evidence before metadata status', () => {
  const meta = evidenceMeta(
    [{ targetId: 'job-1', status: 'failed', noticeId: 'notice-1' }],
    'completed',
  );

  assert.equal(resolveEvidenceStatus(meta, 'job-1'), 'failed');
  assert.equal(resolveEvidenceStatus(meta, 'job-2'), 'completed');
});

test('S26.2 finds only current running delegated tasks with matching targets and kind', async (t) => {
  const ledger = await openLedger(t);
  const valid = createRunningTask(ledger, 'target-valid');
  createRunningTask(ledger, 'target-not-delegated', { delegated: false });
  createRunningTask(ledger, 'target-wrong-kind', { kind: 'continuable_subagent', childId: 'c-wrong' });
  const completed = createRunningTask(ledger, 'target-completed');

  assert.equal(
    new LedgerSpontaneousSettlement().recordNativeSettled(
      ledger,
      settledEvent('target-completed', 'completed'),
    ),
    true,
  );

  const candidates = findNativeSettledCandidates(ledger, {
    targetId: 'target-valid',
    kind: 'job',
  });
  const nonDelegated = findNativeSettledCandidates(ledger, {
    targetId: 'target-not-delegated',
    kind: 'job',
  });
  const wrongKind = findNativeSettledCandidates(ledger, {
    targetId: 'target-wrong-kind',
    kind: 'job',
  });
  const noLongerRunning = findNativeSettledCandidates(ledger, {
    targetId: 'target-completed',
    kind: 'job',
  });

  assert.deepEqual(candidates.map((candidate) => candidate.attemptId), [valid.attemptId]);
  assert.deepEqual(nonDelegated, []);
  assert.deepEqual(wrongKind, []);
  assert.deepEqual(noLongerRunning, []);
  assert.notEqual(completed.taskId, valid.taskId);
});

test('S26.2 excludes a task persisted under a previous process epoch', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-slice7-epoch-'));
  const file = join(directory, 'ledger.jsonl');
  const previousLedger = FileBackgroundTaskLedgerV2.open({
    file,
    processEpoch: 'process-previous',
  });

  createRunningTask(previousLedger, 'target-previous-epoch');
  previousLedger.close();

  const ledger = FileBackgroundTaskLedgerV2.open({
    file,
    processEpoch: 'process-current',
  });

  t.after(async () => {
    try {
      ledger.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  assert.deepEqual(
    findNativeSettledCandidates(ledger, {
      targetId: 'target-previous-epoch',
      kind: 'job',
    }),
    [],
  );
});

test('S26.2 enforces ledger-wide uniqueness for child and async target IDs', async (t) => {
  const ledger = await openLedger(t);
  const first = createRunningTask(ledger, 'shared-target');
  const bridge = new LedgerSpontaneousSettlement();
  const firstCandidate = findNativeSettledCandidates(ledger, {
    targetId: 'shared-target',
    kind: 'job',
  })[0];

  assert.ok(firstCandidate !== undefined);
  assert.ok(firstCandidate.task.attempts[0] !== undefined);
  assert.equal(isUniqueChildTargetInLedger(ledger, firstCandidate.task.attempts[0]), true);

  bridge.recordNativeSettled(ledger, settledEvent('shared-target', 'completed'));
  bridge.settleOfflineSpeech(
    ledger,
    speechInput('Older task completed', [
      { targetId: 'shared-target', status: 'completed', noticeId: 'notice-old' },
    ]),
  );

  const second = createRunningTask(ledger, 'shared-target');
  const secondCandidate = findNativeSettledCandidates(ledger, {
    targetId: 'shared-target',
    kind: 'job',
  })[0];

  assert.ok(secondCandidate !== undefined);
  assert.ok(secondCandidate.task.attempts[0] !== undefined);
  assert.equal(isUniqueChildTargetInLedger(ledger, secondCandidate.task.attempts[0]), false);
  assert.notEqual(first.taskId, second.taskId);
});

test('S26.2 validates active envelope bindings, corroboration, and continuable child IDs', async (t) => {
  const ledger = await openLedger(t);
  const job = createRunningTask(ledger, 'job-target');
  const jobCandidate = findNativeSettledCandidates(ledger, {
    targetId: 'job-target',
    kind: 'job',
  })[0];

  assert.ok(jobCandidate !== undefined);
  assert.equal(
    validateEnvelopeBinding({
      task: jobCandidate.task,
      attemptId: job.attemptId,
      corroboratedTargets: ['job-target'],
      childId: 'child-any',
    })?.attemptId,
    job.attemptId,
  );
  assert.equal(
    validateEnvelopeBinding({
      task: jobCandidate.task,
      attemptId: job.attemptId,
      corroboratedTargets: ['other-target'],
      childId: 'child-any',
    }),
    null,
  );

  const child = createRunningTask(ledger, 'child-target', {
    kind: 'continuable_subagent',
    childId: 'child-exact',
  });
  const childCandidate = findNativeSettledCandidates(ledger, {
    targetId: 'child-target',
    kind: 'continuable_subagent',
  })[0];

  assert.ok(childCandidate !== undefined);
  assert.equal(
    validateEnvelopeBinding({
      task: childCandidate.task,
      attemptId: child.attemptId,
      corroboratedTargets: ['child-target'],
      childId: 'child-exact',
    })?.attemptId,
    child.attemptId,
  );
  assert.equal(
    validateEnvelopeBinding({
      task: childCandidate.task,
      attemptId: child.attemptId,
      corroboratedTargets: ['child-target'],
      childId: 'child-other',
    }),
    null,
  );
  assert.equal(
    validateEnvelopeBinding({
      task: childCandidate.task,
      attemptId: 'inactive-attempt',
      corroboratedTargets: ['child-target'],
      childId: 'child-exact',
    }),
    null,
  );
});

test('S26.2 builds batch idempotency keys only from complete non-empty notice IDs', () => {
  assert.equal(
    buildBatchIdempotencyKey(['notice-b', 'notice-a', 'notice-b'], true),
    'notice-a|notice-b',
  );
  assert.equal(buildBatchIdempotencyKey(['notice-1'], true), 'notice-1');
  assert.equal(buildBatchIdempotencyKey(['notice-1'], false), undefined);
  assert.equal(buildBatchIdempotencyKey([], true), undefined);
});

test('S26.2 records offline settlement, enqueues one speech, and ignores duplicate replay', async (t) => {
  const ledger = await openLedger(t);
  const task = createRunningTask(ledger, 'offline-target');
  const bridge = new LedgerSpontaneousSettlement();
  const enqueue = trackEnqueues(ledger);

  assert.equal(
    bridge.recordNativeSettled(ledger, settledEvent('offline-target', 'completed')),
    true,
  );
  assert.equal(isAttemptAwaitingSpeech(ledger, task), true);
  assert.equal(enqueue.calls(), 0);

  const input = speechInput('The background job completed.', [
    { targetId: 'offline-target', status: 'completed', noticeId: 'notice-offline-1' },
  ]);
  bridge.settleOfflineSpeech(ledger, input);

  assert.equal(enqueue.calls(), 1);
  assert.deepEqual(enqueue.inputs[0]?.sourceRefs, [
    { taskId: task.taskId, attemptId: task.attemptId },
  ]);
  assert.equal(enqueue.inputs[0]?.idempotencyKey, 'notice-offline-1');
  assert.equal(isAttemptAwaitingSpeech(ledger, task), false);

  bridge.settleOfflineSpeech(ledger, input);
  assert.equal(enqueue.calls(), 1);
  enqueue.restore();
});

test('S26.2 retains awaiting speech when outbox enqueue fails and succeeds on retry', async (t) => {
  const ledger = await openLedger(t);
  const task = createRunningTask(ledger, 'retry-target');
  const bridge = new LedgerSpontaneousSettlement();

  bridge.recordNativeSettled(ledger, settledEvent('retry-target', 'failed'));

  const originalEnqueue = ledger.outbox.enqueue.bind(ledger.outbox);
  const mutableOutbox = ledger.outbox as unknown as {
    enqueue: (input: OutboxInput) => ReturnType<FileBackgroundTaskLedgerV2['outbox']['enqueue']>;
  };
  let calls = 0;

  mutableOutbox.enqueue = (input) => {
    calls += 1;
    if (calls === 1) {
      throw new Error('outbox enqueue failed');
    }
    return originalEnqueue(input);
  };

  try {
    const input = speechInput('The background job failed.', [
      { targetId: 'retry-target', status: 'failed', noticeId: 'notice-retry-1' },
    ]);

    bridge.settleOfflineSpeech(ledger, input);
    assert.equal(calls, 1);
    assert.equal(isAttemptAwaitingSpeech(ledger, task), true);
    assert.equal(ledger.outbox.listPending().length, 0);

    bridge.settleOfflineSpeech(ledger, input);
    assert.equal(isAttemptAwaitingSpeech(ledger, task), false);
    assert.equal(calls, 2);
    assert.equal(ledger.outbox.listPending().length, 1);
  } finally {
    mutableOutbox.enqueue = originalEnqueue;
  }
});

test('S26.2 settles unwrapped and enveloped online speech from offline ledger entries', async (t) => {
  const ledger = await openLedger(t);
  const bridge = new LedgerSpontaneousSettlement();
  const task = createRunningTask(ledger, 'online-target');
  const silentTask = createRunningTask(ledger, 'silent-target', { silent: true });
  const envTask = createRunningTask(ledger, 'online-env-child', {
    kind: 'continuable_subagent',
    childId: 'online-env-child',
  });
  const envSilentTask = createRunningTask(ledger, 'online-env-silent', {
    kind: 'job',
    silent: true,
  });
  assert.equal(bridge.recordNativeSettled(ledger, settledEvent('online-target', 'completed')), true);
  assert.equal(bridge.recordNativeSettled(ledger, settledEvent('silent-target', 'completed')), true);
  assert.equal(
    bridge.recordNativeSettled(ledger, settledEvent('online-env-child', 'failed', 'continuable_subagent')),
    true,
  );
  assert.equal(
    bridge.recordNativeSettled(ledger, settledEvent('online-env-silent', 'completed')),
    true,
  );
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.equal(findAwaitingSpeechCandidates(ledger, { includeSilent: true }).length, 4);

  const reports: BackgroundTaskReport[] = [];
  const logs: string[] = [];
  const enqueue = trackEnqueues(ledger);
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { assert.fail('Phase B must not run a task'); } },
    onReport: (report) => { reports.push(report); },
    log: (line) => { logs.push(line); },
  });
  t.after(() => {
    bus.dispose();
    enqueue.restore();
  });

  const text = 'The background job completed.';
  const meta = evidenceMeta([
    { targetId: 'online-target', status: 'completed', noticeId: 'notice-online-1' },
  ]);
  bus.ingestExternalAnnouncement(text, undefined, undefined, undefined, meta);
  bus.ingestExternalAnnouncement(text, undefined, undefined, undefined, meta);
  assert.equal(enqueue.calls(), 1);
  assert.deepEqual(ledger.outbox.listAll().map((entry) => entry.sourceRefs), [[task]]);
  assert.deepEqual(reports.map((report) => report.sourceRefs), [[task]]);
  assert.equal(isAttemptAwaitingSpeech(ledger, task), false);

  bus.ingestExternalAnnouncement('The silent background job completed.', undefined, undefined, undefined, evidenceMeta([
    { targetId: 'silent-target', status: 'completed', noticeId: 'notice-silent-1' },
  ]));
  assert.ok(logs.some((line) => line.includes(`静默原生结算 ${silentTask.taskId}:${silentTask.attemptId}`)));
  assert.equal(enqueue.calls(), 1);
  assert.equal(reports.length, 1);

  bus.ingestExternalAnnouncement([
    '【TASK_RESULT】',
    `taskId=${envTask.taskId}`,
    `attemptId=${envTask.attemptId}`,
    'childId=online-env-child',
    'body=The subagent failed.',
  ].join('\n'), undefined, undefined, 'online-env-child', { noticeId: 'notice-online-env-1' });
  assert.equal(enqueue.calls(), 2);
  assert.equal(isAttemptAwaitingSpeech(ledger, envTask), false);

  bus.ingestExternalAnnouncement([
    '【TASK_RESULT】',
    `taskId=${envSilentTask.taskId}`,
    `attemptId=${envSilentTask.attemptId}`,
    'childId=online-env-silent',
    'body=The silent job completed.',
  ].join('\n'), undefined, undefined, 'online-env-silent', { noticeId: 'notice-online-env-silent' });
  assert.ok(logs.some((line) => line.includes(`静默原生结算 ${envSilentTask.taskId}:${envSilentTask.attemptId}`)));
  assert.equal(enqueue.calls(), 2);
  assert.deepEqual(ledger.outbox.listAll().map((entry) => entry.sourceRefs), [[task], [envTask]]);
  assert.deepEqual(reports.map((report) => report.sourceRefs), [[task], [envTask]]);
});

test('S26.2 settles running single-target, running N:1 batch, and explicit envelope offline without prior native pre-settlement', async (t) => {
  const ledger = await openLedger(t);
  const bridge = new LedgerSpontaneousSettlement();
  const enqueue = trackEnqueues(ledger);
  try {
    // 1) Running single-target offline settlement (Scenario B direct recordResult + Outbox enqueue).
    const single = createRunningTask(ledger, 'direct-single-job');
    bridge.settleOfflineSpeech(
      ledger,
      speechInput('Single direct job failed', [
        { targetId: 'direct-single-job', status: 'failed', noticeId: 'n-direct-single' },
      ]),
    );
    assert.equal(ledger.get(single.taskId)?.attempts[0]?.state, 'failed');
    assert.equal(ledger.outbox.listPending().length, 1);
    assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [
      { taskId: single.taskId, attemptId: single.attemptId },
    ]);

    // 2) Running N:1 batch offline settlement (Scenario C recordResult(enqueue:false) + single batched Outbox enqueue).
    const batchA = createRunningTask(ledger, 'direct-batch-a');
    const batchB = createRunningTask(ledger, 'direct-batch-b');
    bridge.settleOfflineSpeech(
      ledger,
      speechInput('Direct batch both finished', [
        { targetId: 'direct-batch-a', status: 'completed', noticeId: 'n-direct-b' },
        { targetId: 'direct-batch-b', status: 'failed', noticeId: 'n-direct-a' },
      ]),
    );
    assert.equal(ledger.get(batchA.taskId)?.attempts[0]?.state, 'completed');
    assert.equal(ledger.get(batchB.taskId)?.attempts[0]?.state, 'failed');
    assert.equal(enqueue.calls(), 1);
    assert.deepEqual(enqueue.inputs[0]?.sourceRefs, [
      { taskId: batchA.taskId, attemptId: batchA.attemptId },
      { taskId: batchB.taskId, attemptId: batchB.attemptId },
    ]);
    assert.equal(enqueue.inputs[0]?.idempotencyKey, 'n-direct-a|n-direct-b');

    // 3) Explicit envelope offline settlement (Scenario A: running + native-settled Phase B).
    const envRun = createRunningTask(ledger, 'env-direct-child', {
      kind: 'continuable_subagent',
      childId: 'env-direct-child',
    });
    bridge.settleOfflineSpeech(ledger, {
      speech: 'Direct envelope completed',
      meta: {
        taskId: envRun.taskId,
        attemptId: envRun.attemptId,
        targetId: 'env-direct-child',
        childId: 'env-direct-child',
        status: 'completed',
        noticeId: 'n-env-direct',
      },
    });
    assert.equal(ledger.get(envRun.taskId)?.attempts[0]?.state, 'completed');

    const envNative = createRunningTask(ledger, 'env-native-job');
    assert.equal(
      bridge.recordNativeSettled(ledger, settledEvent('env-native-job', 'completed')),
      true,
    );
    bridge.settleOfflineSpeech(ledger, {
      speech: 'Envelope phase B speech',
      meta: {
        taskId: envNative.taskId,
        attemptId: envNative.attemptId,
        targetId: 'env-native-job',
        noticeId: 'n-env-native',
      },
    });
    assert.equal(enqueue.calls(), 2);
    assert.deepEqual(enqueue.inputs[1]?.sourceRefs, [
      { taskId: envNative.taskId, attemptId: envNative.attemptId },
    ]);
    assert.equal(enqueue.inputs[1]?.idempotencyKey, 'n-env-native');
  } finally {
    enqueue.restore();
  }
});

test('S26.2 emits one N:1 batch with all source refs and a sorted batch key', async (t) => {
  const ledger = await openLedger(t);
  const first = createRunningTask(ledger, 'batch-target-1');
  const second = createRunningTask(ledger, 'batch-target-2');
  const bridge = new LedgerSpontaneousSettlement();
  const enqueue = trackEnqueues(ledger);

  bridge.recordNativeSettled(ledger, settledEvent('batch-target-1', 'completed'));
  bridge.recordNativeSettled(ledger, settledEvent('batch-target-2', 'failed'));
  bridge.settleOfflineSpeech(
    ledger,
    speechInput('Both background jobs finished.', [
      { targetId: 'batch-target-1', status: 'completed', noticeId: 'notice-batch-b' },
      { targetId: 'batch-target-2', status: 'failed', noticeId: 'notice-batch-a' },
    ]),
  );

  assert.equal(enqueue.calls(), 1);
  assert.deepEqual(enqueue.inputs[0]?.sourceRefs, [
    { taskId: first.taskId, attemptId: first.attemptId },
    { taskId: second.taskId, attemptId: second.attemptId },
  ]);
  assert.equal(enqueue.inputs[0]?.idempotencyKey, 'notice-batch-a|notice-batch-b');
  assert.equal(findAwaitingSpeechCandidates(ledger).length, 0);
  enqueue.restore();
});

test('S26.2 does not settle an ambiguous target shared by a completed and running task', async (t) => {
  const ledger = await openLedger(t);
  const bridge = new LedgerSpontaneousSettlement();

  const older = createRunningTask(ledger, 'ambiguous-target');
  bridge.recordNativeSettled(ledger, settledEvent('ambiguous-target', 'completed'));
  bridge.settleOfflineSpeech(
    ledger,
    speechInput('An older task completed.', [
      { targetId: 'ambiguous-target', status: 'completed', noticeId: 'notice-ambiguous-old' },
    ]),
  );

  const current = createRunningTask(ledger, 'ambiguous-target');
  const enqueue = trackEnqueues(ledger);

  bridge.settleOfflineSpeech(
    ledger,
    speechInput('A task completed.', [
      { targetId: 'ambiguous-target', status: 'completed', noticeId: 'notice-ambiguous-new' },
    ]),
  );

  assert.equal(enqueue.calls(), 0);
  assert.equal(ledger.get(current.taskId)?.attempts[0]?.state, 'running');
  assert.notEqual(older.taskId, current.taskId);
  enqueue.restore();
});

test('S26.2 leaves multiple running tasks with one target unsettled without an envelope', async (t) => {
  const ledger = await openLedger(t);
  createRunningTask(ledger, 'shared-running-target');
  createRunningTask(ledger, 'shared-running-target');
  const bridge = new LedgerSpontaneousSettlement();
  const enqueue = trackEnqueues(ledger);

  assert.equal(
    bridge.recordNativeSettled(ledger, settledEvent('shared-running-target', 'completed')),
    false,
  );
  bridge.settleOfflineSpeech(
    ledger,
    speechInput('A background job completed.', [
      {
        targetId: 'shared-running-target',
        status: 'completed',
        noticeId: 'notice-shared-running',
      },
    ]),
  );

  assert.equal(enqueue.calls(), 0);
  assert.equal(
    findNativeSettledCandidates(ledger, {
      targetId: 'shared-running-target',
      kind: 'job',
    }).length,
    2,
  );
  enqueue.restore();
});

test('S26.2 rejects retried multi-attempt tasks, non-delegated bindings, and stale process epochs in offline settlement', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-slice7-guards-'));
  const file = join(directory, 'ledger.jsonl');
  const prevLedger = FileBackgroundTaskLedgerV2.open({
    file,
    processEpoch: 'epoch-old',
  });
  const staleTask = createRunningTask(prevLedger, 'target-stale-epoch');
  prevLedger.close();

  const ledger = FileBackgroundTaskLedgerV2.open({
    file,
    processEpoch: 'epoch-current',
  });
  t.after(async () => {
    try {
      ledger.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 1) Non-delegated binding must never be settled offline without envelope.
  const nonDelegated = createRunningTask(ledger, 'target-undelegated', { delegated: false });

  // 2) Retried multi-attempt task (attempt 1 superseded by attempt 2) must be rejected without envelope.
  const retried = createRunningTask(ledger, 'target-retried');
  ledger.markUnknown(retried.taskId, retried.attemptId, 'retry_needed');
  const second = ledger.retry(retried.taskId, 'user_retry');
  ledger.start(retried.taskId, second.attemptId);
  ledger.bindHandoff(retried.taskId, second.attemptId, {
    kind: 'job',
    asyncTargetId: 'target-retried',
    delegated: true,
  });

  assert.deepEqual(findNativeSettledCandidates(ledger, { targetId: 'target-retried', kind: 'job' }), []);
  assert.deepEqual(findNativeSettledCandidates(ledger, { targetId: 'target-undelegated', kind: 'job' }), []);
  assert.deepEqual(findNativeSettledCandidates(ledger, { targetId: 'target-stale-epoch', kind: 'job' }), []);

  const bridge = new LedgerSpontaneousSettlement();
  const enqueue = trackEnqueues(ledger);
  try {
    bridge.settleOfflineSpeech(
      ledger,
      speechInput('Should not settle non-delegated', [
        { targetId: 'target-undelegated', status: 'completed', noticeId: 'n-undel' },
      ]),
    );
    bridge.settleOfflineSpeech(
      ledger,
      speechInput('Should not settle stale epoch', [
        { targetId: 'target-stale-epoch', status: 'completed', noticeId: 'n-stale' },
      ]),
    );
    bridge.settleOfflineSpeech(
      ledger,
      speechInput('Should not settle retried multi-attempt without envelope', [
        { targetId: 'target-retried', status: 'completed', noticeId: 'n-retried' },
      ]),
    );

    assert.equal(enqueue.calls(), 0);
    assert.equal(ledger.get(nonDelegated.taskId)?.attempts[0]?.state, 'running');
    assert.equal(ledger.get(staleTask.taskId)?.attempts[0]?.state, 'running');
    assert.equal(
      ledger.get(retried.taskId)?.attempts.find((entry) => entry.attemptId === second.attemptId)?.state,
      'running',
    );
    assert.equal(
      ledger.get(retried.taskId)?.attempts.find((entry) => entry.attemptId === retried.attemptId)?.supersededBy,
      second.attemptId,
    );
  } finally {
    enqueue.restore();
  }
});

test('S26.1 CLI TurnRouter uses shared host-notice-parser without raw background job regex', async () => {
  const turnRouterSource = await readFile(
    new URL('../src/session/turn-router.ts', import.meta.url),
    'utf8',
  );
  const rawBackgroundJobRegex = String.raw`/\bbackground job\s+/`;

  assert.equal(turnRouterSource.includes(rawBackgroundJobRegex), false);
  assert.match(turnRouterSource, /host-notice-parser\.ts/u);
});
