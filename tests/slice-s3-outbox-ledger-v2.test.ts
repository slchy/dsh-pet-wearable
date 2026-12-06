import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  MAX_PARTIAL_NOTES,
  InMemoryAnnouncementOutbox,
  OutboxTransitionError,
  applyDeliveryAttempt,
  applySourceCovered,
  type AnnouncementOutbox,
  type EnqueueAnnouncementInput,
  type PersistedAnnouncement,
} from '../src/announcement-outbox.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  LEDGER_SCHEMA_VERSION,
  type BackgroundTaskLedgerV2,
  type LedgerV2Event,
  type PersistedBackgroundTaskV2,
  type PersistedExecutionResult,
  type PersistedHandoffBinding,
} from '../src/background-task-ledger-v2.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import {
  findAwaitingSpeechCandidates,
  isAttemptAwaitingSpeech,
} from '../src/ledger-spontaneous-bridge.ts';
import type { AgentAudioAnswer, AgentProvider } from '../src/providers.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  projectOmniSnapshot,
  reduceLiveSession,
  type LiveSessionState,
  type PartialDeliveryNote,
} from '../src/pipelines/live-session-store.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const EPOCH = 's3-test-epoch';
const REF_A: AttemptRef = { taskId: 'task-a', attemptId: 'attempt-a' };
const REF_B: AttemptRef = { taskId: 'task-b', attemptId: 'attempt-b' };
const REF_C: AttemptRef = { taskId: 'task-c', attemptId: 'attempt-c' };

function expectTransitionError(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof OutboxTransitionError);
}

function enqueue(
  outbox: AnnouncementOutbox,
  ref: AttemptRef = REF_A,
  atMs = 1_000,
  overrides: Partial<EnqueueAnnouncementInput> = {},
): PersistedAnnouncement {
  return outbox.enqueue({
    sourceRefs: [ref],
    payload: {
      speech: '完整播报正文：第一段、第二段、最后一段。',
      query: '查询报告',
    },
    atMs,
    ...overrides,
  });
}

function makePartial(
  outbox: AnnouncementOutbox,
  ref: AttemptRef,
  atMs: number,
  remainingText = '尚未播出的尾段。',
): PersistedAnnouncement {
  const announcement = enqueue(outbox, ref, atMs);
  return outbox.recordAttempt(announcement.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    spokenText: '完整播报正文：第一段、',
    remainingText,
  }, atMs + 1);
}

function tempFile(t: TestContext, prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'ledger.jsonl');
}

function openLedger(
  file: string,
  processEpoch = EPOCH,
  now: () => number = () => 10_000,
): FileBackgroundTaskLedgerV2 {
  return FileBackgroundTaskLedgerV2.open({
    file,
    processEpoch,
    now,
    autoCompact: { enabled: false },
  });
}

function resultFor(ref: AttemptRef, overrides: Partial<PersistedExecutionResult> = {}): PersistedExecutionResult {
  return {
    attemptId: ref.attemptId,
    status: 'completed',
    summary: `完成 ${ref.taskId}`,
    ...overrides,
  };
}

function createRunningTask(
  ledger: BackgroundTaskLedgerV2,
  ref: AttemptRef,
  silent = false,
): void {
  ledger.create({
    taskId: ref.taskId,
    attemptId: ref.attemptId,
    query: `查询 ${ref.taskId}`,
    source: 'tool_call',
    silent,
    atMs: 1,
  });
  ledger.start(ref.taskId, ref.attemptId, 2);
}

function createCompletedNoSpeech(
  ledger: BackgroundTaskLedgerV2,
  ref: AttemptRef,
  silent = false,
): void {
  createRunningTask(ledger, ref, silent);
  ledger.recordResult(ref.taskId, ref.attemptId, resultFor(ref), {
    enqueue: false,
    atMs: 3,
  });
}

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

function taskOf(ledger: BackgroundTaskLedgerV2, taskId: string): PersistedBackgroundTaskV2 {
  return required(ledger.get(taskId));
}

function attemptOf(ledger: BackgroundTaskLedgerV2, ref: AttemptRef) {
  return required(taskOf(ledger, ref.taskId).attempts.find((attempt) => attempt.attemptId === ref.attemptId));
}

function note(id: string, remainingText: string, degraded?: boolean): PartialDeliveryNote {
  return {
    announceId: id,
    sourceRefs: [{ taskId: `task-${id}`, attemptId: `attempt-${id}` }],
    query: '查询部分播报',
    remainingText,
    ...(degraded === undefined ? {} : { degraded }),
  };
}

function audioAnswer(): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    chunks: (async function* () {})(),
    transcript: () => '',
  };
}

function agentStub(): AgentProvider {
  return {
    name: 's3-test-agent',
    reply: async () => ({ text: 'ok', speech: 'ok', path: 'dsh' }),
  };
}

function liveLane(
  snapshots: string[],
  cancelBackgroundSpeech: () => void = () => {},
): LiveAudioLane {
  return {
    willServe: () => true,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => true,
    speakFromText: () => audioAnswer(),
    updateDynamicContext: (snapshot: string) => { snapshots.push(snapshot); },
    cancelBackgroundSpeech,
  };
}

function lastInterruptedOutcome(announcement: PersistedAnnouncement) {
  const outcome = announcement.attempts.at(-1)?.outcome;
  assert.equal(outcome?.kind, 'interrupted');
  return outcome?.kind === 'interrupted' ? outcome : undefined;
}

function appendEvent(file: string, event: LedgerV2Event): void {
  appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
}

function rewriteRows(file: string, mutate: (rows: Array<Record<string, any>>) => void): void {
  const rows = readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, any>);
  mutate(rows);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
}

test('S3.1 partially_delivered accepts resume, terminal delivery, and dismissal while rejecting illegal replay', () => {
  const outbox = new InMemoryAnnouncementOutbox();

  const resumedBase = makePartial(outbox, REF_A, 1_000, '保留尾段 A');
  const resumed = outbox.recordAttempt(resumedBase.announceId, { kind: 'resumed', reason: '继续播报' }, 1_002);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.earlyInterruptCount, 0);
  assert.equal(resumed.remainingText, '保留尾段 A');
  assert.equal(resumed.attempts.at(-1)?.outcome.kind, 'resumed');

  const spokenBase = makePartial(outbox, REF_B, 2_000);
  const spoken = outbox.recordAttempt(spokenBase.announceId, { kind: 'spoken', spokenText: '尾段' }, 2_002);
  assert.equal(spoken.status, 'delivered');
  assert.equal(spoken.remainingText, undefined);
  assert.equal(outbox.listPartialNotes().some((entry) => entry.announceId === spoken.announceId), false);

  const coveredBase = makePartial(outbox, REF_C, 3_000);
  const covered = outbox.recordAttempt(coveredBase.announceId, { kind: 'covered_foreground' }, 3_002);
  assert.equal(covered.status, 'delivered');
  assert.equal(covered.remainingText, undefined);
  assert.equal(outbox.listPartialNotes().some((entry) => entry.announceId === covered.announceId), false);

  const dismissedBase = makePartial(outbox, { taskId: 'task-d', attemptId: 'attempt-d' }, 4_000);
  const dismissed = outbox.recordAttempt(dismissedBase.announceId, { kind: 'dismissed', reason: 'expired' }, 4_002);
  assert.equal(dismissed.status, 'dismissed');
  assert.equal(dismissed.remainingText, undefined);
  assert.equal(outbox.listPartialNotes().some((entry) => entry.announceId === dismissed.announceId), false);

  const partialAgain = makePartial(outbox, { taskId: 'task-e', attemptId: 'attempt-e' }, 5_000);
  const substantialReplay = outbox.recordAttempt(partialAgain.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
  }, 5_002);
  assert.equal(substantialReplay.status, 'partially_delivered');
  assert.equal(substantialReplay.attempts.length, partialAgain.attempts.length);

  const explicitReplay = outbox.recordAttempt(partialAgain.announceId, {
    kind: 'interrupted',
    progress: 'early',
    explicitPause: true,
  }, 5_002);
  assert.equal(explicitReplay.status, 'partially_delivered');
  assert.equal(explicitReplay.attempts.length, partialAgain.attempts.length);

  for (const progress of ['none', 'early'] as const) {
    expectTransitionError(() => outbox.recordAttempt(partialAgain.announceId, {
      kind: 'interrupted',
      progress,
    }, 5_003));
  }

  const pending = enqueue(outbox, { taskId: 'task-p', attemptId: 'attempt-p' }, 6_000);
  expectTransitionError(() => outbox.recordAttempt(pending.announceId, { kind: 'resumed' }, 6_001));
  expectTransitionError(() => outbox.recordAttempt(spoken.announceId, { kind: 'resumed' }, 6_002));
  expectTransitionError(() => outbox.recordAttempt(dismissed.announceId, { kind: 'resumed' }, 6_003));
  assert.equal(outbox.recordAttempt(spoken.announceId, { kind: 'spoken' }, 6_004).status, 'delivered');
  assert.equal(outbox.recordAttempt(dismissed.announceId, { kind: 'dismissed' }, 6_005).status, 'dismissed');
  expectTransitionError(() => outbox.recordAttempt(spoken.announceId, { kind: 'dismissed', reason: 'expired' }, 6_006));
  expectTransitionError(() => outbox.recordAttempt(spoken.announceId, { kind: 'interrupted', progress: 'early' }, 6_007));
  expectTransitionError(() => outbox.recordAttempt(dismissed.announceId, { kind: 'spoken' }, 6_008));
  expectTransitionError(() => outbox.recordAttempt(dismissed.announceId, { kind: 'interrupted', progress: 'substantial' }, 6_009));

  const direct = applyDeliveryAttempt(partialAgain, { kind: 'spoken' }, 5_004);
  assert.equal(direct.changed, true);
  assert.equal(direct.announcement.status, 'delivered');
  assert.equal(direct.announcement.remainingText, undefined);
});

test('S3.2 explicit pause bypasses progress threshold, preserves zero-byte evidence, and exits orchestrator retry path', async (t) => {
  const outbox = new InMemoryAnnouncementOutbox();
  const zero = enqueue(outbox, REF_A, 1_000);
  const zeroDirect = applyDeliveryAttempt(zero, {
    kind: 'interrupted',
    progress: 'none',
    spokenText: '',
    remainingText: zero.payload.speech,
    explicitPause: true,
  }, 1_001);
  assert.equal(zeroDirect.changed, true);
  assert.equal(zeroDirect.announcement.status, 'partially_delivered');
  assert.equal(zeroDirect.announcement.earlyInterruptCount, 0);
  const zeroResult = outbox.recordAttempt(zero.announceId, {
    kind: 'interrupted',
    progress: 'none',
    spokenText: '',
    remainingText: '完整播报正文：第一段、第二段、最后一段。',
    explicitPause: true,
  }, 1_001);
  assert.equal(zeroResult.status, 'partially_delivered');
  assert.equal(zeroResult.earlyInterruptCount, 0);
  assert.equal(zeroResult.remainingText, '完整播报正文：第一段、第二段、最后一段。');
  assert.deepEqual(zeroResult.attempts.at(-1)?.outcome, {
    kind: 'interrupted',
    progress: 'none',
    spokenText: '',
    remainingText: '完整播报正文：第一段、第二段、最后一段。',
    explicitPause: true,
  });

  const early = enqueue(outbox, REF_B, 2_000);
  const earlyResult = outbox.recordAttempt(early.announceId, {
    kind: 'interrupted',
    progress: 'early',
    spokenText: '一',
    remainingText: '第二段、最后一段。',
    explicitPause: true,
  }, 2_001);
  assert.equal(earlyResult.status, 'partially_delivered');
  assert.equal(earlyResult.earlyInterruptCount, 0);
  assert.equal(lastInterruptedOutcome(earlyResult)?.progress, 'early');
  assert.equal(lastInterruptedOutcome(earlyResult)?.explicitPause, true);

  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: EPOCH, now: () => 9_000 });
  const snapshots: string[] = [];
  const orch = new LiveOrchestrator({ inner: agentStub(), ledger, now: () => 9_000 });
  orch.attachAudioLane(liveLane(snapshots));
  t.after(() => orch.dispose());

  const zeroAnnouncement = ledger.outbox.enqueue({
    sourceRefs: [REF_A],
    payload: { speech: '零字节显式暂停全文', query: '零字节' },
    atMs: 9_001,
  });
  const zeroSpoken = await orch.speakBackgroundReport({
    announceId: zeroAnnouncement.announceId,
    sourceRefs: [REF_A],
    taskId: REF_A.taskId,
    attemptId: REF_A.attemptId,
    speech: zeroAnnouncement.payload.speech,
    query: '零字节',
  }, async () => ({
    spokenBytes: 0,
    interrupted: true,
    transcript: '',
    explicitPause: true,
  }));
  assert.equal(zeroSpoken, 'spoken');
  const zeroStored = required(ledger.outbox.get(zeroAnnouncement.announceId));
  assert.equal(zeroStored.status, 'partially_delivered');
  assert.equal(lastInterruptedOutcome(zeroStored)?.progress, 'none');
  assert.equal(zeroStored.remainingText, zeroAnnouncement.payload.speech);
  assert.ok(snapshots.at(-1)?.includes('部分播报'));

  const earlyAnnouncement = ledger.outbox.enqueue({
    sourceRefs: [REF_B],
    payload: { speech: '少量字节显式暂停后仍需补播', query: '早段' },
    atMs: 9_002,
  });
  const earlySpoken = await orch.speakBackgroundReport({
    announceId: earlyAnnouncement.announceId,
    sourceRefs: [REF_B],
    taskId: REF_B.taskId,
    attemptId: REF_B.attemptId,
    speech: earlyAnnouncement.payload.speech,
    query: '早段',
  }, async () => ({
    spokenBytes: 100,
    interrupted: true,
    transcript: '少量',
    spokenMs: 100,
    totalMs: 1_000,
    explicitPause: true,
  }));
  assert.equal(earlySpoken, 'spoken');
  const earlyStored = required(ledger.outbox.get(earlyAnnouncement.announceId));
  assert.equal(earlyStored.status, 'partially_delivered');
  assert.equal(earlyStored.earlyInterruptCount, 0);
  assert.equal(lastInterruptedOutcome(earlyStored)?.progress, 'early');
  assert.equal(lastInterruptedOutcome(earlyStored)?.explicitPause, true);

  let finishPlayback: ((value: {
    readonly spokenBytes: number;
    readonly interrupted: boolean;
    readonly transcript: string;
  }) => void) | undefined;
  const cancelLane = liveLane(snapshots, () => {
    finishPlayback?.({ spokenBytes: 0, interrupted: true, transcript: '' });
  });
  const pauseOrch = new LiveOrchestrator({ inner: agentStub(), ledger, now: () => 9_000 });
  pauseOrch.attachAudioLane(cancelLane);
  t.after(() => pauseOrch.dispose());
  const pauseAnnouncement = ledger.outbox.enqueue({
    sourceRefs: [REF_C],
    payload: { speech: '播放中暂停的完整正文', query: '播放中' },
    atMs: 9_003,
  });
  const paused = pauseOrch.speakBackgroundReport({
    announceId: pauseAnnouncement.announceId,
    sourceRefs: [REF_C],
    taskId: REF_C.taskId,
    attemptId: REF_C.attemptId,
    speech: pauseAnnouncement.payload.speech,
    query: '播放中',
  }, async () => new Promise((resolve) => { finishPlayback = resolve; }));
  pauseOrch.pauseBackgroundSpeech();
  assert.equal(await paused, 'spoken');
  const pauseStored = required(ledger.outbox.get(pauseAnnouncement.announceId));
  assert.equal(pauseStored.status, 'partially_delivered');
  assert.equal(lastInterruptedOutcome(pauseStored)?.explicitPause, true);
  assert.ok(snapshots.at(-1)?.includes(pauseAnnouncement.payload.speech));
});

test('S3.3 early interruptions retain and carry remainingText through retries and terminal clearing', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const retained = enqueue(outbox, REF_A, 1_000, { maxEarlyRetries: 2 });
  const first = outbox.recordAttempt(retained.announceId, {
    kind: 'interrupted',
    progress: 'early',
    spokenText: '已播一小段',
    remainingText: '历史尾段',
  }, 1_001);
  assert.equal(first.status, 'pending');
  assert.equal(first.earlyInterruptCount, 1);
  assert.equal(first.remainingText, '历史尾段');
  const second = outbox.recordAttempt(retained.announceId, {
    kind: 'interrupted',
    progress: 'none',
    spokenText: '',
  }, 1_002);
  assert.equal(second.status, 'pending');
  assert.equal(second.earlyInterruptCount, 2);
  assert.equal(second.remainingText, '历史尾段');
  const exhausted = outbox.recordAttempt(retained.announceId, {
    kind: 'interrupted',
    progress: 'early',
  }, 1_003);
  assert.equal(exhausted.status, 'partially_delivered');
  assert.equal(exhausted.remainingText, '历史尾段');

  const absent = enqueue(outbox, REF_B, 2_000, { maxEarlyRetries: 1 });
  const absentFirst = outbox.recordAttempt(absent.announceId, {
    kind: 'interrupted',
    progress: 'early',
  }, 2_001);
  assert.equal(absentFirst.status, 'pending');
  assert.equal(absentFirst.remainingText, undefined);
  const absentSecond = outbox.recordAttempt(absent.announceId, {
    kind: 'interrupted',
    progress: 'none',
  }, 2_002);
  assert.equal(absentSecond.status, 'partially_delivered');
  assert.equal(absentSecond.remainingText, absent.payload.speech);

  const spoken = enqueue(outbox, REF_C, 3_000, { maxEarlyRetries: 2 });
  const spokenPending = outbox.recordAttempt(spoken.announceId, {
    kind: 'interrupted',
    progress: 'early',
    remainingText: '待清除的尾段',
  }, 3_001);
  assert.equal(spokenPending.remainingText, '待清除的尾段');
  assert.equal(outbox.recordAttempt(spoken.announceId, { kind: 'spoken' }, 3_002).remainingText, undefined);

  const covered = enqueue(outbox, { taskId: 'task-covered', attemptId: 'attempt-covered' }, 4_000, { maxEarlyRetries: 2 });
  outbox.recordAttempt(covered.announceId, {
    kind: 'interrupted',
    progress: 'early',
    remainingText: '代播后清除',
  }, 4_001);
  assert.equal(outbox.recordAttempt(covered.announceId, { kind: 'covered_foreground' }, 4_002).remainingText, undefined);

  const dismissed = enqueue(outbox, { taskId: 'task-dismissed', attemptId: 'attempt-dismissed' }, 5_000, { maxEarlyRetries: 2 });
  outbox.recordAttempt(dismissed.announceId, {
    kind: 'interrupted',
    progress: 'early',
    remainingText: '过期后清除',
  }, 5_001);
  assert.equal(outbox.recordAttempt(dismissed.announceId, { kind: 'dismissed', reason: 'expired' }, 5_002).remainingText, undefined);
});

test('S3.4 source coverage settles partially delivered single and N:1 announcements and survives reopen', (t) => {
  const directOutbox = new InMemoryAnnouncementOutbox();
  const directCreated = enqueue(directOutbox, REF_A, 1_000);
  const directPartial = directOutbox.recordAttempt(directCreated.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    remainingText: '待代播',
  }, 1_001);
  const directCovered = applySourceCovered(directPartial, REF_A, 'foreground_covered', 1_002);
  assert.equal(directCovered.changed, true);
  assert.equal(directCovered.announcement.status, 'delivered');
  assert.equal(directCovered.announcement.remainingText, undefined);
  assert.equal(directOutbox.listPartialNotes().length, 1);
  assert.equal(directOutbox.markSourceCovered(REF_A, 'foreground_covered', 1_003)[0]?.status, 'delivered');
  assert.equal(directOutbox.listPartialNotes().length, 0);

  const file = tempFile(t, 's3-source-covered-');
  const ledger = openLedger(file);
  const first = ledger.outbox.enqueue({
    sourceRefs: [REF_A],
    payload: { speech: '单源部分播报' },
    atMs: 2_000,
  });
  ledger.outbox.recordAttempt(first.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    remainingText: '单源待代播',
  }, 2_001);
  assert.equal(ledger.outbox.markSourceCovered(REF_A, 'foreground_covered', 2_002)[0]?.status, 'delivered');
  assert.equal(ledger.outbox.get(first.announceId)?.remainingText, undefined);
  assert.equal(ledger.outbox.listPartialNotes().some((entry) => entry.announceId === first.announceId), false);

  const batch = ledger.outbox.enqueue({
    sourceRefs: [REF_A, REF_B],
    payload: { speech: '合批部分播报' },
    atMs: 3_000,
  });
  ledger.outbox.recordAttempt(batch.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    remainingText: '合批剩余内容',
  }, 3_001);
  const afterFirst = ledger.outbox.markSourceCovered(REF_A, 'foreground_covered', 3_002);
  assert.equal(afterFirst[0]?.status, 'partially_delivered');
  assert.deepEqual(afterFirst[0]?.coveredRefs, [REF_A]);
  assert.equal(ledger.outbox.listPartialNotes().some((entry) => entry.announceId === batch.announceId), true);
  const afterSecond = ledger.outbox.markSourceCovered(REF_B, 'foreground_covered', 3_003);
  assert.equal(afterSecond[0]?.status, 'delivered');
  assert.equal(afterSecond[0]?.remainingText, undefined);
  assert.equal(ledger.outbox.listPartialNotes().some((entry) => entry.announceId === batch.announceId), false);
  const beforeClose = {
    task: ledger.list(),
    announcements: ledger.outbox.listAll(),
  };
  ledger.close();

  const reopened = openLedger(file);
  assert.deepEqual(reopened.list(), beforeClose.task);
  assert.deepEqual(reopened.outbox.listAll(), beforeClose.announcements);
  reopened.close();
});

test('S3.5 ledger v2 replays the full multi-step history and rejects corrupt terminal, snapshot, and boolean data', (t) => {
  const file = tempFile(t, 's3-replay-');
  const ledger = openLedger(file);
  createCompletedNoSpeech(ledger, REF_A);
  const main = ledger.outbox.enqueue({
    sourceRefs: [REF_A],
    payload: { speech: '多步历史正文', query: '多步历史' },
    maxEarlyRetries: 1,
    atMs: 10,
  });
  ledger.outbox.recordAttempt(main.announceId, {
    kind: 'interrupted',
    progress: 'early',
    remainingText: '历史尾段',
  }, 11);
  ledger.outbox.recordAttempt(main.announceId, {
    kind: 'interrupted',
    progress: 'none',
    remainingText: '历史尾段',
    explicitPause: true,
  }, 12);
  ledger.outbox.recordAttempt(main.announceId, { kind: 'resumed', reason: '继续' }, 13);
  ledger.outbox.recordAttempt(main.announceId, {
    kind: 'interrupted',
    progress: 'early',
    remainingText: '历史尾段',
  }, 14);
  ledger.outbox.recordAttempt(main.announceId, { kind: 'spoken', spokenText: '完成' }, 15);

  createCompletedNoSpeech(ledger, REF_B);
  const expired = ledger.outbox.enqueue({
    sourceRefs: [REF_B],
    payload: { speech: '会过期的部分正文' },
    atMs: 20,
  });
  ledger.outbox.recordAttempt(expired.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    remainingText: '过期尾段',
  }, 21);
  ledger.outbox.recordAttempt(expired.announceId, { kind: 'dismissed', reason: 'expired' }, 22);

  const beforeCompact = {
    tasks: ledger.list(),
    announcements: ledger.outbox.listAll(),
  };
  ledger.compact({
    retainCompletedTasks: 2,
    retainTerminalAnnouncements: 2,
    retainContinuableRefs: 16,
    atMs: 30,
  });
  const afterCompact = {
    tasks: ledger.list(),
    announcements: ledger.outbox.listAll(),
  };
  assert.deepEqual(afterCompact.announcements, beforeCompact.announcements);
  ledger.close();

  const reopened = openLedger(file);
  assert.deepEqual(reopened.list(), afterCompact.tasks);
  assert.deepEqual(reopened.outbox.listAll(), afterCompact.announcements);
  assert.deepEqual(
    reopened.outbox.get(main.announceId)?.attempts.map((attempt) => attempt.outcome),
    afterCompact.announcements.find((announcement) => announcement.announceId === main.announceId)?.attempts.map((attempt) => attempt.outcome),
  );
  reopened.close();

  const terminalFile = tempFile(t, 's3-corrupt-terminal-');
  const terminalLedger = openLedger(terminalFile);
  const terminal = terminalLedger.outbox.enqueue({ payload: { speech: '终态正文' }, atMs: 1 });
  terminalLedger.outbox.recordAttempt(terminal.announceId, { kind: 'spoken' }, 2);
  const nextSeq = terminalLedger.ledgerSeq;
  terminalLedger.close();
  appendEvent(terminalFile, {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: nextSeq,
    type: 'announce.attempted',
    processEpoch: EPOCH,
    payload: {
      announceId: terminal.announceId,
      outcome: { kind: 'interrupted', progress: 'early' },
      atMs: 3,
    },
  } as LedgerV2Event);
  assert.throws(() => openLedger(terminalFile), /terminal|delivered|attempt/);

  const dismissedTerminalFile = tempFile(t, 's3-corrupt-dismissed-terminal-');
  const dismissedLedger = openLedger(dismissedTerminalFile);
  const dismissedAnnouncement = dismissedLedger.outbox.enqueue({ payload: { speech: '已过期正文' }, atMs: 1 });
  dismissedLedger.outbox.recordAttempt(dismissedAnnouncement.announceId, { kind: 'dismissed', reason: 'expired' }, 2);
  const dismissedNextSeq = dismissedLedger.ledgerSeq;
  dismissedLedger.close();
  appendEvent(dismissedTerminalFile, {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: dismissedNextSeq,
    type: 'announce.attempted',
    processEpoch: EPOCH,
    payload: {
      announceId: dismissedAnnouncement.announceId,
      outcome: { kind: 'interrupted', progress: 'early' },
      atMs: 3,
    },
  } as LedgerV2Event);
  assert.throws(() => openLedger(dismissedTerminalFile), /terminal|dismissed|attempt/);

  const explicitBooleanFile = tempFile(t, 's3-corrupt-explicit-');
  const explicitLedger = openLedger(explicitBooleanFile);
  const explicit = explicitLedger.outbox.enqueue({ payload: { speech: '显式暂停布尔值' }, atMs: 1 });
  const explicitSeq = explicitLedger.ledgerSeq;
  explicitLedger.close();
  appendEvent(explicitBooleanFile, {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: explicitSeq,
    type: 'announce.attempted',
    processEpoch: EPOCH,
    payload: {
      announceId: explicit.announceId,
      outcome: { kind: 'interrupted', progress: 'early', explicitPause: 'yes' },
      atMs: 2,
    },
  } as unknown as LedgerV2Event);
  assert.throws(() => openLedger(explicitBooleanFile), /explicitPause|boolean/);

  const snapshotCountFile = tempFile(t, 's3-corrupt-count-');
  const countLedger = openLedger(snapshotCountFile);
  const countAnnouncement = countLedger.outbox.enqueue({ payload: { speech: '快照计数' }, atMs: 1 });
  countLedger.outbox.recordAttempt(countAnnouncement.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    remainingText: '快照尾段',
  }, 2);
  countLedger.compact({ retainTerminalAnnouncements: 0, atMs: 3 });
  countLedger.close();
  rewriteRows(snapshotCountFile, (rows) => {
    const snapshot = rows[0];
    assert.ok(snapshot);
    const announcements = snapshot.payload.announcements as Array<Record<string, any>>;
    announcements[0]!.earlyInterruptCount = 1;
  });
  assert.throws(() => openLedger(snapshotCountFile), /earlyInterruptCount|history/);

  const snapshotRemainingFile = tempFile(t, 's3-corrupt-remaining-');
  const remainingLedger = openLedger(snapshotRemainingFile);
  const remainingAnnouncement = remainingLedger.outbox.enqueue({ payload: { speech: '快照剩余内容' }, atMs: 1 });
  remainingLedger.outbox.recordAttempt(remainingAnnouncement.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    remainingText: '历史记录的尾段',
  }, 2);
  remainingLedger.compact({ retainTerminalAnnouncements: 0, atMs: 3 });
  remainingLedger.close();
  rewriteRows(snapshotRemainingFile, (rows) => {
    const snapshot = rows[0];
    assert.ok(snapshot);
    const announcements = snapshot.payload.announcements as Array<Record<string, any>>;
    announcements[0]!.remainingText = '与尝试历史不一致';
  });
  assert.throws(() => openLedger(snapshotRemainingFile), /remainingText|history/);

  const speechBooleanFile = tempFile(t, 's3-corrupt-speech-');
  const speechLedger = openLedger(speechBooleanFile);
  speechLedger.create({
    taskId: 'task-speech-boolean',
    attemptId: 'attempt-speech-boolean',
    query: '快照布尔字段',
    source: 'tool_call',
    silent: true,
    atMs: 1,
  });
  speechLedger.compact({ atMs: 2 });
  speechLedger.close();
  rewriteRows(speechBooleanFile, (rows) => {
    const snapshot = rows[0];
    assert.ok(snapshot);
    const tasks = snapshot.payload.tasks as Array<Record<string, any>>;
    const attempts = tasks[0]!.attempts as Array<Record<string, any>>;
    attempts[0]!.speechEnqueued = 'yes';
  });
  assert.throws(() => openLedger(speechBooleanFile), /speechEnqueued|boolean/);
});

test('S3.6 limits partial notes, removes settled notes, and degrades notes after new reports', async (t) => {
  assert.equal(MAX_PARTIAL_NOTES, 2);
  const outbox = new InMemoryAnnouncementOutbox();
  const first = makePartial(outbox, REF_A, 1_000, '第一条尾段');
  const second = makePartial(outbox, REF_B, 2_000, '第二条尾段');
  const third = makePartial(outbox, REF_C, 3_000, '第三条尾段');
  assert.deepEqual(outbox.listPartialNotes().map((entry) => entry.announceId), [second.announceId, third.announceId]);
  outbox.recordAttempt(second.announceId, { kind: 'dismissed', reason: 'expired' }, 4_000);
  assert.deepEqual(outbox.listPartialNotes().map((entry) => entry.announceId), [first.announceId, third.announceId]);
  assert.equal(first.status, 'partially_delivered');

  const file = tempFile(t, 's3-note-limit-');
  const ledger = openLedger(file);
  const fileFirst = makePartial(ledger.outbox, REF_A, 1_000, '文件第一条尾段');
  const fileSecond = makePartial(ledger.outbox, REF_B, 2_000, '文件第二条尾段');
  const fileThird = makePartial(ledger.outbox, REF_C, 3_000, '文件第三条尾段');
  assert.deepEqual(ledger.outbox.listPartialNotes().map((entry) => entry.announceId), [fileSecond.announceId, fileThird.announceId]);
  ledger.outbox.recordAttempt(fileSecond.announceId, { kind: 'dismissed', reason: 'expired' }, 4_000);
  assert.deepEqual(ledger.outbox.listPartialNotes().map((entry) => entry.announceId), [fileFirst.announceId, fileThird.announceId]);
  ledger.close();

  let state: LiveSessionState = initialLiveSessionState();
  const sync = reduceLiveSession(state, {
    type: 'outbox.partial_notes_synced',
    notes: [note('n1', '尾段一'), note('n2', '尾段二'), note('n3', '尾段三')],
  });
  state = sync.state;
  assert.deepEqual(state.partialNotes?.map((entry) => entry.announceId), ['n2', 'n3']);
  assert.match(projectOmniSnapshot(state), /- 部分播报 n2/);
  assert.match(projectOmniSnapshot(state), /- 部分播报 n3/);

  const longRemaining = '这是一段很长的部分播报尾段，用于验证新播报到达后降级注记会按契约裁剪到四十八个字符以内。';
  state = reduceLiveSession(state, {
    type: 'outbox.partial_notes_synced',
    notes: [{ ...note('old', longRemaining) }],
  }).state;
  const completed = reduceLiveSession(state, {
    type: 'task.completed',
    report: {
      taskId: 'task-new-report',
      attemptId: 'attempt-new-report',
      source: 'tool_call',
      query: '新播报查询',
      summary: '新播报已经完成',
    },
    silent: false,
  });
  assert.equal(completed.state.partialNotes?.[0]?.degraded, true);
  const degradedLine = projectOmniSnapshot(completed.state).split('\n').find((line) => line.includes('旧部分播报'));
  assert.ok(degradedLine);
  assert.match(degradedLine, /旧部分播报（已降级，仅被追问时补充）/);
  const degradedBody = degradedLine.split('剩余内容：')[1] ?? '';
  assert.ok(Array.from(degradedBody).length <= 48);

  const awaiting = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.completed',
    report: {
      taskId: 'task-awaiting',
      attemptId: 'attempt-awaiting',
      source: 'tool_call',
      query: '等待正文',
      summary: '执行已完成',
    },
    awaitingSpeech: true,
    silent: false,
  }).state;
  const awaitingWithNote = reduceLiveSession(awaiting, {
    type: 'outbox.partial_notes_synced',
    notes: [note('old-awaiting', longRemaining)],
  }).state;
  const speechReady = reduceLiveSession(awaitingWithNote, {
    type: 'task.speech_ready',
    report: {
      taskId: 'task-awaiting',
      attemptId: 'attempt-awaiting',
      source: 'tool_call',
      query: '等待正文',
      summary: '正文已到',
    },
  });
  assert.equal(speechReady.state.partialNotes?.[0]?.degraded, true);

  const ledgerForOrchestrator = new InMemoryBackgroundTaskLedgerV2({ processEpoch: EPOCH, now: () => 8_000 });
  const old = makePartial(ledgerForOrchestrator.outbox, REF_A, 8_001, longRemaining);
  const snapshots: string[] = [];
  const orch = new LiveOrchestrator({ inner: agentStub(), ledger: ledgerForOrchestrator, now: () => 8_000 });
  const lane = liveLane(snapshots);
  orch.attachAudioLane(lane);
  orch.seedRecoveredTasks();
  assert.ok(snapshots.at(-1)?.includes(old.remainingText ?? ''));

  const fresh = ledgerForOrchestrator.outbox.enqueue({
    sourceRefs: [REF_B],
    payload: { speech: '更新播报', query: '更新' },
    atMs: 8_003,
  });
  await orch.speakBackgroundReport({
    announceId: fresh.announceId,
    sourceRefs: [REF_B],
    taskId: REF_B.taskId,
    attemptId: REF_B.attemptId,
    speech: fresh.payload.speech,
    query: '更新',
  }, async () => ({ spokenBytes: 4_800, interrupted: false, transcript: fresh.payload.speech }));
  assert.ok(snapshots.at(-1)?.includes('旧部分播报（已降级，仅被追问时补充）'));

  ledgerForOrchestrator.outbox.recordAttempt(old.announceId, { kind: 'dismissed', reason: 'expired' }, 8_020);
  orch.seedRecoveredTasks();
  assert.equal(snapshots.at(-1)?.includes(old.announceId), false);
  orch.dispose();
});

test('S3.7 Inv_NoDup keeps speechEnqueued across compaction and same-epoch reopen', (t) => {
  const file = tempFile(t, 's3-no-dup-');
  const ledger = openLedger(file, EPOCH);
  const ref = ledger.create({
    taskId: 't1',
    attemptId: 'a1',
    query: '继续子代理任务',
    source: 'tool_call',
    silent: false,
    atMs: 1,
  });
  ledger.start(ref.taskId, ref.attemptId, 2);
  const binding: PersistedHandoffBinding = {
    kind: 'continuable_subagent',
    asyncTargetId: 'child-target',
    delegated: true,
    childId: 'child-1',
    childLabel: 'child',
    childCreatedAt: 3,
    parentSessionId: 'parent-session',
    dshSessionId: 'dsh-session',
    toolCallId: 'tool-1',
  };
  ledger.bindHandoff(ref.taskId, ref.attemptId, binding, 3);

  ledger.recordResult(ref.taskId, ref.attemptId, resultFor(ref), { enqueue: false, atMs: 4 });
  assert.equal(isAttemptAwaitingSpeech(ledger, ref), true);
  assert.equal(attemptOf(ledger, ref).speechEnqueued, undefined);

  const announcement = ledger.outbox.enqueue({
    sourceRefs: [ref],
    payload: { speech: '子代理正文' },
    atMs: 5,
  });
  assert.equal(attemptOf(ledger, ref).speechEnqueued, true);
  assert.equal(isAttemptAwaitingSpeech(ledger, ref), false);
  ledger.outbox.recordAttempt(announcement.announceId, { kind: 'spoken' }, 6);
  assert.equal(ledger.outbox.get(announcement.announceId)?.status, 'delivered');

  ledger.compact({ retainTerminalAnnouncements: 0, retainContinuableRefs: 16, atMs: 7 });
  assert.ok(ledger.get(ref.taskId));
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.equal(attemptOf(ledger, ref).result?.speech, undefined);
  assert.equal(attemptOf(ledger, ref).speechEnqueued, true);
  assert.equal(isAttemptAwaitingSpeech(ledger, ref), false);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
  ledger.close();

  const reopened = openLedger(file, EPOCH);
  assert.equal(attemptOf(reopened, ref).speechEnqueued, true);
  assert.equal(isAttemptAwaitingSpeech(reopened, ref), false);
  assert.deepEqual(findAwaitingSpeechCandidates(reopened), []);

  const reports: unknown[] = [];
  const bus = new BackgroundTaskBus({
    ledger: reopened,
    onReport: (report) => reports.push(report),
    runner: {
      execute: async () => ({ text: '', speech: '' }),
    },
    log: () => {},
  });
  try {
    bus.ingestExternalAnnouncement('子代理正文', undefined, undefined, binding.asyncTargetId, {
      taskId: ref.taskId,
      attemptId: ref.attemptId,
      targetId: binding.asyncTargetId,
      childId: binding.childId,
    });
    assert.equal(reopened.outbox.listAll().length, 0);
    assert.equal(reports.length, 0);
  } finally {
    bus.dispose();
    reopened.close();
  }

  const retryRef = (() => {
    const retryLedger = openLedger(file, EPOCH);
    try {
      return retryLedger.retry(ref.taskId, '用户要求重试', 8);
    } finally {
      retryLedger.close();
    }
  })();
  assert.notEqual(retryRef.attemptId, ref.attemptId);
  const afterRetry = openLedger(file, EPOCH);
  assert.equal(attemptOf(afterRetry, retryRef).speechEnqueued, undefined);
  afterRetry.close();
});
