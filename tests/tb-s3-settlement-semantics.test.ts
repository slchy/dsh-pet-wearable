import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import {
  FileBackgroundTaskLedgerV2,
  type PersistedBackgroundTaskV2,
} from '../src/background-task-ledger-v2.ts';
import {
  LedgerSpontaneousSettlement,
  findAwaitingSpeechCandidates,
  findNativeSettledCandidates,
  isAttemptAwaitingSpeech,
  isUniqueChildTargetInLedger,
  settleNativeCandidateToLedger,
  type NativeSettledCandidate,
  type SpontaneousSpeechInput,
} from '../src/ledger-spontaneous-bridge.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  listUnspokenReports,
  projectOmniSnapshot,
  projectVerifiedAsrTerms,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
  type LiveTaskRecord,
} from '../src/pipelines/live-session-store.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  BackgroundTaskReport,
  FastLaneAudioLane,
} from '../src/providers.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import type { HostSettledEvent } from '../src/session/types.ts';

type PersistedAttempt = PersistedBackgroundTaskV2['attempts'][number];

function openLedger(t: TestContext): FileBackgroundTaskLedgerV2 {
  const directory = mkdtempSync(join(tmpdir(), 'tb-s3-settlement-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
    processEpoch: 'epoch-s3-1',
  });
  t.after(() => {
    try {
      ledger.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return ledger;
}

function makeReport(input: {
  taskId: string;
  attemptId: string;
  query: string;
  summary: string;
  silent?: boolean;
  announceId?: string;
  canonicalUser?: string;
}): BackgroundTaskReport {
  return {
    taskId: input.taskId,
    attemptId: input.attemptId,
    source: input.silent === true ? 'memory_silent' : 'tool_call',
    query: input.query,
    summary: input.summary,
    ...(input.announceId === undefined ? {} : { announceId: input.announceId }),
    ...(input.canonicalUser === undefined ? {} : { canonicalUser: input.canonicalUser }),
  };
}

function getTaskRecord(state: LiveSessionState, taskId: string): LiveTaskRecord {
  const record = state.tasks[taskId];
  assert.ok(record !== undefined, `missing task ${taskId}`);
  return record;
}

function createRunningBoundTask(
  ledger: FileBackgroundTaskLedgerV2,
  input: {
    query: string;
    targetId: string;
    kind?: 'job' | 'continuable_subagent';
    childId?: string;
    silent?: boolean;
  },
): { taskId: string; attemptId: string } {
  const created = ledger.create({
    query: input.query,
    source: input.silent === true ? 'memory_silent' : 'tool_call',
    silent: input.silent ?? false,
  });
  ledger.start(created.taskId, created.attemptId);
  ledger.bindHandoff(created.taskId, created.attemptId, {
    kind: input.kind ?? 'job',
    asyncTargetId: input.targetId,
    delegated: true,
    ...(input.childId === undefined ? {} : { childId: input.childId }),
  });
  return created;
}

function nativeEvent(input: {
  targetId: string;
  kind?: 'job' | 'continuable_subagent';
  status: 'completed' | 'failed';
  detail: string;
}): HostSettledEvent {
  return {
    targetId: input.targetId,
    kind: input.kind ?? 'job',
    status: input.status,
    detail: input.detail,
  };
}

function speechInput(input: {
  targetId: string;
  kind?: 'job' | 'continuable_subagent';
  status: 'completed' | 'failed';
  noticeId: string;
  speech: string;
  taskId?: string;
  attemptId?: string;
}): SpontaneousSpeechInput {
  return {
    speech: input.speech,
    emotion: 'calm',
    meta: {
      targetId: input.targetId,
      noticeId: input.noticeId,
      status: input.status,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
      evidences: [
        {
          targetId: input.targetId,
          kind: input.kind ?? 'job',
          sourceKind: 'tool-jobs',
          noticeId: input.noticeId,
          isProgress: false,
          status: input.status,
        },
      ],
    },
  };
}

function getAttempt(
  task: PersistedBackgroundTaskV2 | undefined,
  attemptId: string,
): PersistedAttempt {
  assert.ok(task !== undefined);
  const attempt = task.attempts.find((candidate) => candidate.attemptId === attemptId);
  assert.ok(attempt !== undefined, `missing attempt ${attemptId}`);
  return attempt;
}

function candidateAttemptIds(candidates: readonly NativeSettledCandidate[]): string[] {
  return candidates.map((candidate) => candidate.attemptId);
}

test('TB-H1.1 reducer separates awaiting_speech from silent and preserves terminal retention', () => {
  const taskId = 'task-h1-reducer-completed';
  const attemptId = 'attempt-h1-reducer-completed';
  const summary = '明天喀纳斯晴转多云，最高二十五度';
  const announceId = 'announce-h1-reducer-completed';
  const sourceRefs = [{ taskId, attemptId }];
  let state = initialLiveSessionState();

  state = reduceLiveSession(state, {
    type: 'task.lifecycle',
    taskId,
    attemptId,
    status: 'running',
    source: 'tool_call',
    query: '查天气',
    silent: false,
  }).state;

  const preSettled = reduceLiveSession(state, {
    type: 'task.completed',
    report: makeReport({
      taskId,
      attemptId,
      query: '查天气',
      summary: '',
    }),
    turnNo: 1,
    silent: false,
    awaitingSpeech: true,
  });
  state = preSettled.state;

  let record = getTaskRecord(state, taskId);
  assert.equal(record.state, 'completed');
  assert.equal(record.executed, true);
  assert.equal(record.delivered, 'awaiting_speech');
  assert.equal(listUnspokenReports(state).length, 0);
  assert.equal(
    preSettled.effects.some((effect) => effect.type === 'deliver_report'),
    false,
  );
  assert.match(projectOmniSnapshot(state), /等待回传正文/);

  const speechReady = reduceLiveSession(state, {
    type: 'task.speech_ready',
    report: makeReport({
      taskId,
      attemptId,
      query: '查天气',
      summary,
      announceId,
      canonicalUser: '我说的是喀纳斯',
    }),
    turnNo: 1,
    canonicalUser: '我说的是喀纳斯',
  });

  state = speechReady.state;
  record = getTaskRecord(state, taskId);
  assert.equal(record.state, 'completed');
  assert.equal(record.executed, true);
  assert.equal(record.delivered, 'pending');
  assert.equal(record.summary, summary);
  assert.equal(record.announceId, announceId);
  assert.ok(speechReady.effects.some((effect) => effect.type === 'deliver_report'));
  assert.equal(listUnspokenReports(state).length, 1);
  assert.equal(listUnspokenReports(state)[0]?.taskId, taskId);

  state = reduceLiveSession(state, {
    type: 'announce.settled',
    announceId,
    sourceRefs,
    taskId,
    attemptId,
    outcome: 'spoken',
    query: '查天气',
    summary,
  }).state;

  record = getTaskRecord(state, taskId);
  assert.equal(record.delivered, 'spoken');
  assert.equal(listUnspokenReports(state).length, 0);
  assert.match(projectOmniSnapshot(state), /已口头告知哥/);
  assert.match(projectOmniSnapshot(state), /明天喀纳斯晴转多云/);
  assert.match(projectVerifiedAsrTerms(state, '', 64), /喀纳斯/);

  // Failed task awaiting speech preserves state='failed' and executed=false through Phase B -> spoken.
  const failedTaskId = 'task-h1-reducer-failed';
  const failedAttemptId = 'attempt-h1-reducer-failed';
  const failedAnnounceId = 'announce-h1-reducer-failed';
  const failedSummary = '查询失败，服务暂时不可用';

  state = reduceLiveSession(state, {
    type: 'task.lifecycle',
    taskId: failedTaskId,
    attemptId: failedAttemptId,
    status: 'running',
    source: 'tool_call',
    query: '查询服务状态',
    silent: false,
  }).state;

  const failedPreSettled = reduceLiveSession(state, {
    type: 'task.failed',
    report: makeReport({
      taskId: failedTaskId,
      attemptId: failedAttemptId,
      query: '查询服务状态',
      summary: '',
    }),
    turnNo: 2,
    silent: false,
    awaitingSpeech: true,
  });
  state = failedPreSettled.state;

  record = getTaskRecord(state, failedTaskId);
  assert.equal(record.state, 'failed');
  assert.equal(record.executed, false);
  assert.equal(record.delivered, 'awaiting_speech');
  assert.equal(
    failedPreSettled.effects.some((effect) => effect.type === 'deliver_report'),
    false,
  );
  assert.equal(listUnspokenReports(state).length, 0);

  const failedReady = reduceLiveSession(state, {
    type: 'task.speech_ready',
    report: makeReport({
      taskId: failedTaskId,
      attemptId: failedAttemptId,
      query: '查询服务状态',
      summary: failedSummary,
      announceId: failedAnnounceId,
    }),
    turnNo: 2,
  });
  state = failedReady.state;

  record = getTaskRecord(state, failedTaskId);
  assert.equal(record.state, 'failed');
  assert.equal(record.executed, false);
  assert.equal(record.delivered, 'pending');
  assert.ok(failedReady.effects.some((effect) => effect.type === 'deliver_report'));
  assert.ok(listUnspokenReports(state).some((report) => report.taskId === failedTaskId));

  state = reduceLiveSession(state, {
    type: 'announce.settled',
    announceId: failedAnnounceId,
    sourceRefs: [{ taskId: failedTaskId, attemptId: failedAttemptId }],
    taskId: failedTaskId,
    attemptId: failedAttemptId,
    outcome: 'spoken',
    query: '查询服务状态',
    summary: failedSummary,
  }).state;

  record = getTaskRecord(state, failedTaskId);
  assert.equal(record.state, 'failed');
  assert.equal(record.executed, false);
  assert.equal(record.delivered, 'spoken');

  // Genuine silent task stays 'silent' and ignores both speech_ready and announce.settled.
  const silentTaskId = 'task-h1-reducer-silent';
  const silentAttemptId = 'attempt-h1-reducer-silent';
  const silentSummary = '静默记忆已更新';

  state = reduceLiveSession(state, {
    type: 'task.lifecycle',
    taskId: silentTaskId,
    attemptId: silentAttemptId,
    status: 'running',
    source: 'memory_silent',
    query: '静默记忆更新',
    silent: true,
  }).state;

  state = reduceLiveSession(state, {
    type: 'task.completed',
    report: makeReport({
      taskId: silentTaskId,
      attemptId: silentAttemptId,
      query: '静默记忆更新',
      summary: silentSummary,
      silent: true,
      announceId: 'announce-h1-reducer-silent',
      canonicalUser: '静默实体蓝松鸦',
    }),
    turnNo: 3,
    silent: true,
    awaitingSpeech: true,
  }).state;

  record = getTaskRecord(state, silentTaskId);
  assert.equal(record.delivered, 'silent');

  const silentSpeechReady = reduceLiveSession(state, {
    type: 'task.speech_ready',
    report: makeReport({
      taskId: silentTaskId,
      attemptId: silentAttemptId,
      query: '静默记忆更新',
      summary: silentSummary,
      silent: true,
      announceId: 'announce-h1-reducer-silent',
      canonicalUser: '静默实体蓝松鸦',
    }),
    turnNo: 3,
    canonicalUser: '静默实体蓝松鸦',
  });
  state = silentSpeechReady.state;
  assert.equal(
    silentSpeechReady.effects.some((effect) => effect.type === 'deliver_report'),
    false,
  );

  state = reduceLiveSession(state, {
    type: 'announce.settled',
    announceId: 'announce-h1-reducer-silent',
    sourceRefs: [{ taskId: silentTaskId, attemptId: silentAttemptId }],
    taskId: silentTaskId,
    attemptId: silentAttemptId,
    outcome: 'spoken',
    query: '静默记忆更新',
    summary: silentSummary,
  }).state;

  record = getTaskRecord(state, silentTaskId);
  assert.equal(record.delivered, 'silent');
  assert.equal(
    listUnspokenReports(state).some((report) => report.taskId === silentTaskId),
    false,
  );
  assert.doesNotMatch(projectVerifiedAsrTerms(state, '', 64), /蓝松鸦/);

  // awaiting_speech terminal tasks must not be evicted by bounded terminal pruning.
  const awaitingTaskId = 'task-h1-awaiting-prune';
  const awaitingAttemptId = 'attempt-h1-awaiting-prune';
  state = reduceLiveSession(state, {
    type: 'task.lifecycle',
    taskId: awaitingTaskId,
    attemptId: awaitingAttemptId,
    status: 'running',
    source: 'tool_call',
    query: '保留等待中的任务',
    silent: false,
  }).state;

  state = reduceLiveSession(state, {
    type: 'task.completed',
    report: makeReport({
      taskId: awaitingTaskId,
      attemptId: awaitingAttemptId,
      query: '保留等待中的任务',
      summary: '',
    }),
    turnNo: 4,
    silent: false,
    awaitingSpeech: true,
  }).state;

  for (let index = 0; index < 70; index += 1) {
    const settledTaskId = `task-h1-prune-${index}`;
    const settledAttemptId = `attempt-h1-prune-${index}`;
    const settledAnnounceId = `announce-h1-prune-${index}`;
    const events: readonly LiveSessionEvent[] = [
      {
        type: 'task.lifecycle',
        taskId: settledTaskId,
        attemptId: settledAttemptId,
        status: 'running',
        source: 'tool_call',
        query: `已结清任务 ${index}`,
        silent: false,
      },
      {
        type: 'task.completed',
        report: makeReport({
          taskId: settledTaskId,
          attemptId: settledAttemptId,
          query: `已结清任务 ${index}`,
          summary: `已结清结果 ${index}`,
        }),
        turnNo: 5,
        silent: false,
      },
      {
        type: 'announce.settled',
        announceId: settledAnnounceId,
        sourceRefs: [{ taskId: settledTaskId, attemptId: settledAttemptId }],
        taskId: settledTaskId,
        attemptId: settledAttemptId,
        outcome: 'spoken',
        query: `已结清任务 ${index}`,
        summary: `已结清结果 ${index}`,
      },
    ];
    for (const event of events) {
      state = reduceLiveSession(state, event).state;
    }
  }

  record = getTaskRecord(state, awaitingTaskId);
  assert.equal(record.state, 'completed');
  assert.equal(record.delivered, 'awaiting_speech');
  assert.equal(
    listUnspokenReports(state).some((report) => report.taskId === awaitingTaskId),
    false,
  );
});

test('TB-H1.1 LiveOrchestrator closes native settlement, Phase B speech, and spoken outcome for completed and failed jobs', async (t) => {
  const scenarios = [
    {
      targetId: 'job-h1-1',
      status: 'completed' as const,
      detail: 'done',
      speech: '明天北京晴转多云，最高二十五度',
      expectedSnapshot: '明天北京晴转多云',
      expectedState: '已口头告知哥',
    },
    {
      targetId: 'job-h1-failed',
      status: 'failed' as const,
      detail: 'job failed',
      speech: '北京天气查询失败，服务暂时不可用',
      expectedSnapshot: '状态=failed（未成功，已口头告知哥）',
      expectedState: '已口头告知哥',
    },
  ];

  for (const scenario of scenarios) {
    const ledger = openLedger(t);
    const snapshots: string[] = [];
    const reports: BackgroundTaskReport[] = [];
    let settledCallback: ((event: HostSettledEvent) => void) | null = null;
    let announceCallback: AgentAnnouncer | null = null;

    const inner: AgentProvider = {
      name: 'tb-s3-live-provider',
      async reply() {
        return {
          text: '[ASYNC]',
          speech: '',
          asyncDispatched: true,
          asyncKind: 'job',
          asyncTargetId: scenario.targetId,
        };
      },
      setAnnouncer(cb) {
        announceCallback = cb;
      },
      setNativeSettledHandler(cb) {
        settledCallback = cb;
      },
    };

    const orchestrator = new LiveOrchestrator({
      inner,
      ledger,
      log: () => {},
    });
    t.after(() => orchestrator.dispose());

    const lane = {
      willServe: () => false,
      claim: () => null,
      discard: () => {},
      updateDynamicContext: (snapshot: string) => {
        snapshots.push(snapshot);
      },
    } as unknown as FastLaneAudioLane;
    orchestrator.attachAudioLane(lane);
    orchestrator.setTaskReporter((report) => {
      reports.push(report);
    });

    const turnNo = asTurnNo(1);
    const iter = orchestrator.toEngine().respond(
      {
        text: '查北京明天天气',
        no: turnNo,
        baseCommitSeq: asCommitSeq(0),
        startedAtMs: 0,
        hasImage: false,
      },
      new AbortController().signal,
    )[Symbol.asyncIterator]();
    for (let step = await iter.next(); !step.done; step = await iter.next()) {}

    const [persisted] = ledger.list();
    assert.ok(persisted !== undefined, `missing task bound to ${scenario.targetId}`);
    const ref = { taskId: persisted.taskId, attemptId: persisted.activeAttemptId };
    assert.equal(getAttempt(persisted, ref.attemptId).binding?.asyncTargetId, scenario.targetId);

    const fireSettled = settledCallback as ((event: HostSettledEvent) => void) | null;
    const fireAnnounce = announceCallback as AgentAnnouncer | null;
    assert.ok(fireSettled !== null);
    assert.ok(fireAnnounce !== null);

    fireSettled(
      nativeEvent({
        targetId: scenario.targetId,
        status: scenario.status,
        detail: scenario.detail,
      }),
    );

    assert.equal(reports.length, 0);
    assert.equal(ledger.outbox.listPending().length, 0);
    assert.ok(
      snapshots.some((snapshot) => snapshot.includes('等待回传正文')),
      `expected Omni snapshot to show awaiting_speech, got: ${JSON.stringify(snapshots)}`,
    );

    fireAnnounce(scenario.speech, 'calm', {
      targetId: scenario.targetId,
      noticeId: `notice-${scenario.targetId}`,
      status: scenario.status,
      evidences: [
        {
          targetId: scenario.targetId,
          kind: 'job',
          sourceKind: 'tool-jobs',
          noticeId: `notice-${scenario.targetId}`,
          isProgress: false,
          status: scenario.status,
        },
      ],
    });

    const pending = ledger.outbox.listPending();
    assert.equal(pending.length, 1);
    assert.deepEqual(pending[0]?.sourceRefs, [ref]);
    assert.equal(reports.length, 1);

    const accepted = orchestrator.settleAnnounceOutcome(
      {
        announceId: pending[0]!.announceId,
        sourceRefs: pending[0]!.sourceRefs,
        taskId: ref.taskId,
        attemptId: ref.attemptId,
        speech: scenario.speech,
      },
      'spoken',
    );

    assert.equal(accepted, true);
    const latestSnapshot = snapshots.at(-1) ?? '';
    assert.ok(
      latestSnapshot.includes(scenario.expectedState),
      `expected spoken state in snapshot, got: ${latestSnapshot}`,
    );
    assert.ok(
      latestSnapshot.includes(scenario.expectedSnapshot),
      `expected spoken body in snapshot, got: ${latestSnapshot}`,
    );
  }
});

test('TB-H1.2 shared ledger derives online Phase B settlement from offline Phase A', (t) => {
  const ledger = openLedger(t);
  const bridge = new LedgerSpontaneousSettlement();

  const active = createRunningBoundTask(ledger, {
    query: '查北京天气',
    targetId: 'job-bridge-active',
  });
  assert.equal(
    bridge.recordNativeSettled(
      ledger,
      nativeEvent({
        targetId: 'job-bridge-active',
        status: 'completed',
        detail: 'done',
      }),
    ),
    true,
  );
  const silent = createRunningBoundTask(ledger, {
    query: '静默记忆写入',
    targetId: 'job-bridge-silent',
    silent: true,
  });
  assert.equal(
    bridge.recordNativeSettled(
      ledger,
      nativeEvent({
        targetId: 'job-bridge-silent',
        status: 'completed',
        detail: 'silent result',
      }),
    ),
    true,
  );

  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { assert.fail('Phase B must not run a task'); } },
    onReport: (report) => { reports.push(report); },
  });
  t.after(() => bus.dispose());

  assert.deepEqual(
    findAwaitingSpeechCandidates(ledger, { includeSilent: true })
      .map(({ taskId, attemptId }) => ({ taskId, attemptId })),
    [active, silent],
  );

  bus.ingestExternalAnnouncement(
    '北京晴，最高二十五度',
    undefined,
    undefined,
    'job-bridge-active',
    { targetId: 'job-bridge-active', status: 'completed', noticeId: 'notice-bridge-active' },
  );
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [
    { taskId: active.taskId, attemptId: active.attemptId },
  ]);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.sourceRefs, [
    { taskId: active.taskId, attemptId: active.attemptId },
  ]);
  assert.equal(isAttemptAwaitingSpeech(ledger, active), false);

  bus.ingestExternalAnnouncement(
    '静默记忆已更新',
    undefined,
    undefined,
    'job-bridge-silent',
    { targetId: 'job-bridge-silent', status: 'completed', noticeId: 'notice-bridge-silent' },
  );
  assert.equal(
    ledger.outbox.listAll().some((announcement) =>
      announcement.sourceRefs.some((ref) => ref.taskId === silent.taskId)),
    false,
  );
  assert.equal(reports.some((report) => report.taskId === silent.taskId), false);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);
  assert.equal(getAttempt(ledger.get(silent.taskId), silent.attemptId).state, 'completed');
  assert.equal(isAttemptAwaitingSpeech(ledger, silent), false);

  const seqBeforeMissing = ledger.ledgerSeq;
  bus.ingestExternalAnnouncement(
    '没有匹配任务',
    undefined,
    undefined,
    'job-bridge-missing',
    { targetId: 'job-bridge-missing', status: 'completed', noticeId: 'notice-bridge-missing' },
  );
  assert.equal(ledger.ledgerSeq, seqBeforeMissing);
  assert.equal(
    ledger.list().some((task) => task.attempts.some((attempt) =>
      attempt.binding?.asyncTargetId === 'job-bridge-missing')),
    false,
  );
  assert.equal(
    ledger.outbox.listAll().some((announcement) =>
      announcement.payload.speech.includes('没有匹配任务')),
    false,
  );
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);

  const source = readFileSync(
    new URL('../src/ledger-spontaneous-bridge.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /export function findAwaitingSpeechCandidates\s*\(/);
  assert.match(source, /export function isAttemptAwaitingSpeech\s*\(/);
  assert.doesNotMatch(source, /\b(?:bridgeOnlineSpeech|hasAwaitingSpeech)\b/);
});

test('TB-M1 retry matching settles unique non-terminal attempts and rejects ambiguous targets', (t) => {
  const ledger = openLedger(t);
  const spontaneous = new LedgerSpontaneousSettlement();

  // 1a) Retry after terminal failed attempt (same target): direct engine settles attempt 2.
  const retriedDirect = createRunningBoundTask(ledger, {
    query: '第一次查询失败后重试',
    targetId: 'job-retry-same',
  });
  ledger.recordResult(
    retriedDirect.taskId,
    retriedDirect.attemptId,
    {
      attemptId: retriedDirect.attemptId,
      status: 'failed',
      summary: '第一次执行失败',
      query: '第一次查询失败后重试',
    },
    { enqueue: false },
  );
  const retryDirect2 = ledger.retry(retriedDirect.taskId, 'user_retry');
  ledger.start(retryDirect2.taskId, retryDirect2.attemptId);
  ledger.bindHandoff(retryDirect2.taskId, retryDirect2.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-retry-same',
    delegated: true,
  });

  assert.deepEqual(
    candidateAttemptIds(
      findNativeSettledCandidates(ledger, { targetId: 'job-retry-same', kind: 'job' }),
    ),
    [retryDirect2.attemptId],
  );
  const directOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent({
      targetId: 'job-retry-same',
      status: 'completed',
      detail: 'retry completed',
    }),
  );
  assert.equal(directOutcome.kind, 'recorded');
  let persisted = ledger.get(retriedDirect.taskId);
  assert.equal(getAttempt(persisted, retriedDirect.attemptId).state, 'failed');
  assert.equal(getAttempt(persisted, retryDirect2.attemptId).state, 'completed');
  assert.equal(
    isUniqueChildTargetInLedger(ledger, getAttempt(persisted, retryDirect2.attemptId)),
    true,
  );

  // 1b) Retry after terminal failed attempt via LedgerSpontaneousSettlement Phase A + Phase B (without envelope).
  const retriedWeb = createRunningBoundTask(ledger, {
    query: 'Web 重试查询',
    targetId: 'job-retry-web',
  });
  ledger.recordResult(
    retriedWeb.taskId,
    retriedWeb.attemptId,
    {
      attemptId: retriedWeb.attemptId,
      status: 'failed',
      summary: '首次失败',
      query: 'Web 重试查询',
    },
    { enqueue: false },
  );
  const retryWeb2 = ledger.retry(retriedWeb.taskId, 'user_retry');
  ledger.start(retryWeb2.taskId, retryWeb2.attemptId);
  ledger.bindHandoff(retryWeb2.taskId, retryWeb2.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-retry-web',
    delegated: true,
  });

  assert.equal(
    spontaneous.recordNativeSettled(
      ledger,
      nativeEvent({
        targetId: 'job-retry-web',
        status: 'completed',
        detail: 'web retry ok',
      }),
    ),
    true,
  );
  spontaneous.settleOfflineSpeech(
    ledger,
    speechInput({
      targetId: 'job-retry-web',
      status: 'completed',
      noticeId: 'notice-retry-web',
      speech: '重试查询已完成，结果已更新',
    }),
  );
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.sourceRefs, [
    { taskId: retriedWeb.taskId, attemptId: retryWeb2.attemptId },
  ]);

  // 2) Retry after unknown attempt with a brand-new jobId settles attempt 2 cleanly.
  const recovered = createRunningBoundTask(ledger, {
    query: '超时后使用新任务标识恢复',
    targetId: 'job-old-1',
  });
  ledger.markUnknown(recovered.taskId, recovered.attemptId, 'native timeout');
  const recoveredRetry = ledger.retry(recovered.taskId, 'user_retry');
  ledger.start(recoveredRetry.taskId, recoveredRetry.attemptId);
  ledger.bindHandoff(recoveredRetry.taskId, recoveredRetry.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-new-2',
    delegated: true,
  });

  assert.deepEqual(
    candidateAttemptIds(
      findNativeSettledCandidates(ledger, { targetId: 'job-new-2', kind: 'job' }),
    ),
    [recoveredRetry.attemptId],
  );
  const recoveredOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent({
      targetId: 'job-new-2',
      status: 'completed',
      detail: 'new target completed',
    }),
  );
  assert.equal(recoveredOutcome.kind, 'recorded');
  persisted = ledger.get(recovered.taskId);
  assert.equal(getAttempt(persisted, recovered.attemptId).state, 'unknown');
  assert.equal(getAttempt(persisted, recoveredRetry.attemptId).state, 'completed');

  // 3) Safety negative: retry after unknown reusing the SAME target must be rejected (audit-only).
  const reusedTarget = createRunningBoundTask(ledger, {
    query: '未知结果后复用同一任务标识',
    targetId: 'same-target',
  });
  ledger.markUnknown(reusedTarget.taskId, reusedTarget.attemptId, 'native timeout');
  const reusedRetry = ledger.retry(reusedTarget.taskId, 'user_retry');
  ledger.start(reusedRetry.taskId, reusedRetry.attemptId);
  ledger.bindHandoff(reusedRetry.taskId, reusedRetry.attemptId, {
    kind: 'job',
    asyncTargetId: 'same-target',
    delegated: true,
  });

  assert.deepEqual(
    findNativeSettledCandidates(ledger, { targetId: 'same-target', kind: 'job' }),
    [],
  );
  assert.equal(
    isUniqueChildTargetInLedger(
      ledger,
      getAttempt(ledger.get(reusedTarget.taskId), reusedRetry.attemptId),
    ),
    false,
  );
  assert.equal(
    settleNativeCandidateToLedger(
      ledger,
      nativeEvent({
        targetId: 'same-target',
        status: 'completed',
        detail: 'ambiguous reused target',
      }),
    ).kind,
    'no_match',
  );

  // 4) Safety negative: cross-task shared target must remain non-unique even if older task failed.
  const sharedFailed = createRunningBoundTask(ledger, {
    query: '共享目标的已失败任务',
    targetId: 'shared-x',
  });
  ledger.recordResult(
    sharedFailed.taskId,
    sharedFailed.attemptId,
    {
      attemptId: sharedFailed.attemptId,
      status: 'failed',
      summary: '已失败',
    },
    { enqueue: false },
  );
  const sharedRunning = createRunningBoundTask(ledger, {
    query: '共享目标的运行任务',
    targetId: 'shared-x',
  });
  const sharedAttempt = getAttempt(ledger.get(sharedRunning.taskId), sharedRunning.attemptId);
  assert.equal(isUniqueChildTargetInLedger(ledger, sharedAttempt), false);
  assert.equal(
    settleNativeCandidateToLedger(
      ledger,
      nativeEvent({
        targetId: 'shared-x',
        status: 'completed',
        detail: 'shared target completed',
      }),
      { requireUniqueInLedger: true },
    ).kind,
    'rejected_not_unique',
  );

  // 5) Safety negative: unknown attempt without binding blocks target-only matching on retried attempt.
  const unboundUnknown = ledger.create({
    query: '无绑定的未知旧尝试',
    source: 'tool_call',
    silent: false,
  });
  ledger.start(unboundUnknown.taskId, unboundUnknown.attemptId);
  ledger.markUnknown(unboundUnknown.taskId, unboundUnknown.attemptId, 'native timeout without binding');
  const boundRetry = ledger.retry(unboundUnknown.taskId, 'user_retry');
  ledger.start(boundRetry.taskId, boundRetry.attemptId);
  ledger.bindHandoff(boundRetry.taskId, boundRetry.attemptId, {
    kind: 'job',
    asyncTargetId: 'target-after-unbound-unknown',
    delegated: true,
  });

  assert.deepEqual(
    findNativeSettledCandidates(ledger, {
      targetId: 'target-after-unbound-unknown',
      kind: 'job',
    }),
    [],
  );

  // 6) TB-M1.3 immutability guards: delegated jobs and parentSessionId remain immutable on rebind.
  const lockedSessionJob = ledger.create({
    query: '会话归属不可变守卫',
    source: 'tool_call',
    silent: false,
  });
  ledger.start(lockedSessionJob.taskId, lockedSessionJob.attemptId);
  ledger.bindHandoff(lockedSessionJob.taskId, lockedSessionJob.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-sess-1',
    parentSessionId: 'session-1',
    delegated: true,
  });
  ledger.markUnknown(lockedSessionJob.taskId, lockedSessionJob.attemptId, 'timeout');
  const lockedRetry = ledger.retry(lockedSessionJob.taskId, 'user_retry');
  ledger.start(lockedRetry.taskId, lockedRetry.attemptId);
  assert.throws(() => {
    ledger.bindHandoff(lockedRetry.taskId, lockedRetry.attemptId, {
      kind: 'job',
      asyncTargetId: 'job-sess-2',
      parentSessionId: 'session-2',
      delegated: true,
    });
  }, /parentSessionId cannot change/);
  ledger.bindHandoff(lockedRetry.taskId, lockedRetry.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-sess-2',
    delegated: true,
  });
  assert.equal(
    getAttempt(ledger.get(lockedSessionJob.taskId), lockedRetry.attemptId).binding?.parentSessionId,
    'session-1',
  );
  assert.throws(() => {
    ledger.bindHandoff(lockedRetry.taskId, lockedRetry.attemptId, {
      kind: 'job',
      asyncTargetId: 'job-sess-3',
      delegated: true,
    });
  }, /asyncTargetId cannot change/);
});
