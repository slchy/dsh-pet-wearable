import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  FileBackgroundTaskLedgerV2,
  LEDGER_SCHEMA_VERSION,
  LedgerSchemaMismatchError,
  type LedgerV2Event,
  type LedgerV2EventType,
  type PersistedAttemptV2,
  type PersistedBackgroundTaskV2,
  type PersistedExecutionResult,
  type PersistedHandoffBinding,
} from '../src/background-task-ledger-v2.ts';
import type { PersistedAnnouncement } from '../src/announcement-outbox.ts';
import type { AttemptRef } from '../src/task-identity.ts';

type Ledger = FileBackgroundTaskLedgerV2;

interface Scratch {
  readonly file: string;
  readonly lock: string;
  open(epoch?: string, now?: () => number): Ledger;
  close(ledger: Ledger): void;
}

const DEFAULT_EPOCH = 'epoch-s1-t2';

const CONTINUABLE_BINDING: PersistedHandoffBinding = {
  kind: 'continuable_subagent',
  asyncTargetId: 'fixture-child',
  delegated: true,
  childId: 'fixture-child',
  childLabel: 'fixture child',
  childCreatedAt: 1_000,
  parentSessionId: 'fixture-parent',
  dshSessionId: 'fixture-session',
  toolCallId: 'fixture-tool',
};

function ledgerTest(name: string, run: (scratch: Scratch) => void): void {
  test(name, () => {
    const dir = mkdtempSync(join(tmpdir(), 'background-task-ledger-v2-'));
    const file = join(dir, 'background-tasks.jsonl');
    const opened = new Set<Ledger>();
    let nowMs = 100;
    try {
      const scratch: Scratch = {
        file,
        lock: `${file}.lock`,
        open(epoch = DEFAULT_EPOCH, now = () => {
          nowMs += 1;
          return nowMs;
        }) {
          const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: epoch, now });
          opened.add(ledger);
          return ledger;
        },
        close(ledger) {
          ledger.close();
          opened.delete(ledger);
        },
      };
      run(scratch);
    } finally {
      try {
        for (const ledger of opened) ledger.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

function readEvents(file: string): readonly LedgerV2Event[] {
  const raw = readFileSync(file, 'utf8');
  assert.ok(raw.endsWith('\n'), 'every committed ledger row must end with LF');
  return raw.slice(0, -1).split('\n').map((line) => JSON.parse(line) as LedgerV2Event);
}

function assertContiguous(events: readonly LedgerV2Event[]): void {
  for (const [index, event] of events.entries()) {
    assert.equal(event.schema, LEDGER_SCHEMA_VERSION);
    assert.equal(event.ledgerSeq, index + 1);
  }
}

function eventsOfType<T extends LedgerV2EventType>(
  events: readonly LedgerV2Event[],
  type: T,
): readonly LedgerV2Event<T>[] {
  return events.filter((event): event is LedgerV2Event<T> => event.type === type);
}

function lastEventOf<T extends LedgerV2EventType>(file: string, type: T): LedgerV2Event<T> {
  const event = readEvents(file).at(-1);
  assert.ok(event !== undefined);
  assert.equal(event.type, type);
  return event as LedgerV2Event<T>;
}

function taskOf(ledger: Ledger, taskId: string): PersistedBackgroundTaskV2 {
  return required(ledger.get(taskId));
}

function attemptOf(ledger: Ledger, ref: AttemptRef): PersistedAttemptV2 {
  const task = taskOf(ledger, ref.taskId);
  return required(task.attempts.find(({ attemptId }) => attemptId === ref.attemptId));
}

function announcementOf(ledger: Ledger, announceId: string): PersistedAnnouncement {
  return required(ledger.outbox.get(announceId));
}

function newTask(ledger: Ledger, label: string, silent = false): AttemptRef {
  return ledger.create({
    taskId: `task-${label}`,
    attemptId: `attempt-${label}`,
    query: `query ${label}`,
    source: 'tool_call',
    silent,
  });
}

function start(ledger: Ledger, ref: AttemptRef, atMs = 1_100): void {
  ledger.start(ref.taskId, ref.attemptId, atMs);
}

function resultFor(
  ref: AttemptRef,
  overrides: Partial<PersistedExecutionResult> = {},
): PersistedExecutionResult {
  return {
    attemptId: ref.attemptId,
    status: 'completed',
    summary: `summary ${ref.attemptId}`,
    speech: `speech ${ref.attemptId}`,
    ...overrides,
  };
}

function taskFixture(
  taskId: string,
  attemptId: string,
  processEpoch = 'epoch-fixture',
): PersistedBackgroundTaskV2 {
  const attempt: PersistedAttemptV2 = { attemptId, state: 'queued', processEpoch };
  return {
    taskId,
    activeAttemptId: attemptId,
    query: `query ${taskId}`,
    source: 'tool_call',
    silent: false,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    attempts: [attempt],
  };
}

function createdRow(
  ledgerSeq: number,
  task: PersistedBackgroundTaskV2,
  processEpoch = 'epoch-fixture',
): LedgerV2Event<'task.created'> {
  return {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq,
    type: 'task.created',
    taskId: task.taskId,
    attemptId: task.activeAttemptId,
    processEpoch,
    payload: { task },
  };
}

ledgerTest('S3.2 rejects a complete schema=1 row with LedgerSchemaMismatchError', (s) => {
  const legacyTask = {
    taskId: 'task-legacy',
    activeAttemptId: 'attempt-legacy',
    query: 'legacy query',
    source: 'tool_call',
    silent: false,
    attempts: [{ attemptId: 'attempt-legacy', state: 'queued', processEpoch: 'epoch-legacy' }],
  };
  const legacyRow = {
    schema: 1,
    ledgerSeq: 1,
    type: 'task.created',
    taskId: 'task-legacy',
    attemptId: 'attempt-legacy',
    processEpoch: 'epoch-legacy',
    payload: { task: legacyTask },
  };
  const bytes = `${JSON.stringify(legacyRow)}\n`;
  writeFileSync(s.file, bytes, 'utf8');

  assert.throws(
    () => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-rejected' }),
    (error: unknown) => {
      if (!(error instanceof LedgerSchemaMismatchError)) return false;
      assert.equal(error.foundSchema, 1);
      return true;
    },
  );
  assert.equal(readFileSync(s.file, 'utf8'), bytes);
  assert.equal(existsSync(s.lock), false);
});

ledgerTest('S3.2 refuses malformed complete rows, unknown event types and non-increasing ledgerSeq', (s) => {
  const taskA = taskFixture('task-a', 'attempt-a');
  const taskB = taskFixture('task-b', 'attempt-b');
  const cases: ReadonlyArray<{ readonly label: string; readonly text: string }> = [
    { label: 'invalid JSON', text: '{"schema":2,"ledgerSeq":1\n' },
    {
      label: 'unknown event type',
      text: `${JSON.stringify({
        schema: LEDGER_SCHEMA_VERSION,
        ledgerSeq: 1,
        type: 'attempt.delivered',
        taskId: 'task-a',
        attemptId: 'attempt-a',
        processEpoch: 'epoch-fixture',
        payload: {},
      })}\n`,
    },
    {
      label: 'duplicate ledgerSeq',
      text: `${JSON.stringify(createdRow(1, taskA))}\n${JSON.stringify(createdRow(1, taskB))}\n`,
    },
    {
      label: 'reversed ledgerSeq',
      text: `${JSON.stringify(createdRow(2, taskA))}\n${JSON.stringify(createdRow(1, taskB))}\n`,
    },
  ];

  for (const entry of cases) {
    writeFileSync(s.file, entry.text, 'utf8');
    assert.throws(
      () => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-reader' }),
      (error: unknown) => error instanceof Error
        && !(error instanceof LedgerSchemaMismatchError)
        && !error.message.includes('NOT_IMPLEMENTED'),
      entry.label,
    );
    assert.equal(readFileSync(s.file, 'utf8'), entry.text, entry.label);
    assert.equal(existsSync(s.lock), false, entry.label);
  }
});

ledgerTest('S3.2 ignores a torn tail row and replays every complete event before it', (s) => {
  const first = s.open('epoch-before-crash');
  const ref = newTask(first, 'torn');
  start(first, ref);
  first.bindHandoff(ref.taskId, ref.attemptId, CONTINUABLE_BINDING, 1_200);
  const complete = readFileSync(s.file, 'utf8');
  const rowCount = readEvents(s.file).length;
  s.close(first);

  const torn = '{"schema":2,"ledgerSeq":';
  appendFileSync(s.file, torn, 'utf8');
  assert.equal(readFileSync(s.file, 'utf8'), `${complete}${torn}`);

  const recovered = s.open('epoch-after-crash');
  assert.equal(attemptOf(recovered, ref).state, 'running');
  assert.deepEqual(attemptOf(recovered, ref).binding, CONTINUABLE_BINDING);
  assert.equal(recovered.get(ref.taskId)?.query, 'query torn');
  const later = newTask(recovered, 'post-crash');
  start(recovered, later);
  s.close(recovered);

  const rows = readEvents(s.file);
  assert.equal(rows.length, rowCount + 2);
  assertContiguous(rows);

  const reopened = s.open('epoch-after-write');
  assert.equal(attemptOf(reopened, ref).state, 'running');
  assert.equal(attemptOf(reopened, later).state, 'running');
});

ledgerTest('S3.3 publishes one link lock and releases it on close', (s) => {
  const first = s.open('epoch-first');
  assert.equal(existsSync(s.lock), true);
  const lock = JSON.parse(readFileSync(s.lock, 'utf8')) as Record<string, unknown>;
  assert.equal(lock['processEpoch'], 'epoch-first');
  assert.equal(typeof lock['pid'], 'number');
  assert.equal(typeof lock['hostname'], 'string');

  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-intruder' }));
  const ref = newTask(first, 'still-writable');
  start(first, ref);
  assert.equal(attemptOf(first, ref).state, 'running');

  s.close(first);
  assert.equal(existsSync(s.lock), false);
  const second = s.open('epoch-second');
  assert.equal(attemptOf(second, ref).state, 'running');
});

ledgerTest('S3.1 keeps delivery facts out of persisted attempts and results', (s) => {
  const ledger = s.open();
  const ref = newTask(ledger, 'decoupled');
  start(ledger, ref);
  ledger.bindHandoff(ref.taskId, ref.attemptId, CONTINUABLE_BINDING, 1_200);
  const result = resultFor(ref, {
    verbatim: 'verbatim body',
    emotion: 'calm',
    needsConfirm: 'confirm?',
    verbatimRequired: true,
  });
  const outcome = ledger.recordResult(ref.taskId, ref.attemptId, result, { atMs: 1_300 });
  assert.equal(outcome.outcome, 'recorded');

  const attempt = attemptOf(ledger, ref);
  assert.equal('delivery' in attempt, false);
  assert.equal('deliveryId' in attempt, false);
  assert.equal('delivery' in attempt.result!, false);
  assert.equal('deliveryId' in attempt.result!, false);
  assert.equal(JSON.stringify(attempt).includes('"delivery"'), false);
  assert.equal(JSON.stringify(attempt).includes('"deliveryId"'), false);
  assert.equal(attempt.state, 'completed');
  assert.deepEqual(attempt.result, result);

  const rows = readEvents(s.file);
  assertContiguous(rows);
  for (const row of rows) {
    assert.equal(JSON.stringify(row.payload).includes('deliveryId'), false);
  }
});

ledgerTest('S3.3 commits one result and one independent announcement in one batch', (s) => {
  const ledger = s.open();
  const ref = newTask(ledger, 'atomic');
  start(ledger, ref);
  const result: PersistedExecutionResult = {
    attemptId: ref.attemptId,
    status: 'completed',
    summary: '结论摘要',
    speech: '完整口播语音',
    verbatim: '逐字原文 8080',
    emotion: '开心',
    canonicalUser: '用户原话',
    query: '原查询',
    needsConfirm: '需要确认端口',
    verbatimRequired: true,
  };
  const outcome = ledger.recordResult(ref.taskId, ref.attemptId, result, { atMs: 1_500 });
  if (outcome.outcome !== 'recorded') assert.fail('recordResult must record a normal result');
  const announcement = required(outcome.announcement);

  assert.notEqual(announcement.announceId, `${ref.taskId}:${ref.attemptId}`);
  assert.ok(announcement.announceId.length > 0);
  assert.deepEqual(announcement.sourceRefs, [{ taskId: ref.taskId, attemptId: ref.attemptId }]);
  assert.deepEqual(announcement.coveredRefs, []);
  assert.equal(announcement.status, 'pending');
  assert.equal(announcement.payload.speech, result.speech);
  assert.equal(announcement.payload.summary, result.summary);
  assert.equal(announcement.payload.verbatim, result.verbatim);
  assert.equal(announcement.payload.emotion, result.emotion);
  assert.equal(announcement.payload.needsConfirm, result.needsConfirm);
  assert.equal(announcement.payload.verbatimRequired, result.verbatimRequired);
  assert.deepEqual(announcementOf(ledger, announcement.announceId), announcement);

  const rows = readEvents(s.file);
  assertContiguous(rows);
  const resultRows = eventsOfType(rows, 'attempt.result');
  const enqueuedRows = eventsOfType(rows, 'announce.enqueued');
  assert.equal(resultRows.length, 1);
  assert.equal(enqueuedRows.length, 1);
  assert.equal(rows.at(-2)?.type, 'attempt.result');
  assert.equal(rows.at(-1)?.type, 'announce.enqueued');
  assert.deepEqual(resultRows[0]?.payload.result, result);
  assert.deepEqual(enqueuedRows[0]?.payload.announcement, announcement);
});

ledgerTest('S3.3 records silent and explicitly suppressed results without announcements', (s) => {
  const ledger = s.open();
  const silentRef = newTask(ledger, 'silent', true);
  start(ledger, silentRef);
  const silentOutcome = ledger.recordResult(silentRef.taskId, silentRef.attemptId, resultFor(silentRef), { atMs: 1_500 });
  assert.equal(silentOutcome.outcome, 'recorded');
  if (silentOutcome.outcome === 'recorded') assert.equal(silentOutcome.announcement, undefined);

  const suppressedRef = newTask(ledger, 'suppressed');
  start(ledger, suppressedRef);
  const suppressedOutcome = ledger.recordResult(
    suppressedRef.taskId,
    suppressedRef.attemptId,
    resultFor(suppressedRef),
    { enqueue: false, atMs: 1_600 },
  );
  assert.equal(suppressedOutcome.outcome, 'recorded');
  if (suppressedOutcome.outcome === 'recorded') {
    assert.equal(suppressedOutcome.announcement, undefined);
  }

  assert.deepEqual(ledger.outbox.listAll(), []);
  assert.deepEqual(ledger.outbox.listPending(), []);
  const rows = readEvents(s.file);
  assertContiguous(rows);
  assert.equal(eventsOfType(rows, 'attempt.result').length, 2);
  assert.equal(eventsOfType(rows, 'announce.enqueued').length, 0);
  assert.equal(attemptOf(ledger, silentRef).state, 'completed');
  assert.equal(attemptOf(ledger, suppressedRef).state, 'completed');
});

ledgerTest('S3.3 defers cancel-pending results and atomically promotes or suppresses them', (s) => {
  const ledger = s.open();
  const promotedRef = newTask(ledger, 'cancel-promoted');
  start(ledger, promotedRef);
  const cancelResult = resultFor(promotedRef, { summary: 'cancelled result' });
  assert.equal(ledger.requestCancel(promotedRef.taskId, promotedRef.attemptId, 'user cancel', 1_300), true);
  const deferred = ledger.recordResult(promotedRef.taskId, promotedRef.attemptId, cancelResult, { atMs: 1_400 });
  assert.equal(deferred.outcome, 'deferred');
  let attempt = attemptOf(ledger, promotedRef);
  assert.equal(attempt.state, 'running');
  assert.equal(attempt.result, undefined);
  assert.deepEqual(attempt.deferredResult, cancelResult);
  assert.equal(ledger.outbox.listAll().length, 0);
  assert.equal(eventsOfType(readEvents(s.file), 'announce.enqueued').length, 0);

  const rejected = ledger.rejectCancel(
    promotedRef.taskId,
    promotedRef.attemptId,
    'handler rejected',
    1_500,
  );
  assert.equal(rejected.outcome, 'rejected');
  assert.deepEqual(rejected.result, cancelResult);
  const promoted = required(rejected.announcement);
  assert.equal(promoted.status, 'pending');
  assert.deepEqual(promoted.sourceRefs, [promotedRef]);
  attempt = attemptOf(ledger, promotedRef);
  assert.equal(attempt.state, 'completed');
  assert.deepEqual(attempt.result, cancelResult);

  const promotedRows = readEvents(s.file);
  assertContiguous(promotedRows);
  const rejectRow = promotedRows.at(-2);
  const enqueueRow = promotedRows.at(-1);
  assert.equal(rejectRow?.type, 'attempt.cancel_rejected');
  assert.equal(enqueueRow?.type, 'announce.enqueued');
  assert.ok(rejectRow?.tx !== undefined && enqueueRow?.tx !== undefined);
  assert.equal(rejectRow.tx.id, enqueueRow.tx.id);
  assert.deepEqual(
    [rejectRow.tx.index, rejectRow.tx.total, enqueueRow.tx.index, enqueueRow.tx.total],
    [0, 2, 1, 2],
  );
  assert.equal(enqueueRow.ledgerSeq, rejectRow.ledgerSeq + 1);
  assert.equal(eventsOfType(promotedRows, 'attempt.result').length, 0);

  const suppressedRef = newTask(ledger, 'cancel-suppressed');
  start(ledger, suppressedRef);
  assert.equal(ledger.requestCancel(suppressedRef.taskId, suppressedRef.attemptId, 'user cancel', 1_600), true);
  const suppressedDeferred = ledger.recordResult(
    suppressedRef.taskId,
    suppressedRef.attemptId,
    resultFor(suppressedRef),
    { atMs: 1_700 },
  );
  assert.equal(suppressedDeferred.outcome, 'deferred');
  ledger.confirmCancelled(suppressedRef.taskId, suppressedRef.attemptId, 'user confirmed', 1_800);
  const suppressedAttempt = attemptOf(ledger, suppressedRef);
  assert.equal(suppressedAttempt.state, 'cancelled');
  assert.equal(suppressedAttempt.result, undefined);
  assert.throws(() => ledger.recordResult(
    suppressedRef.taskId,
    suppressedRef.attemptId,
    resultFor(suppressedRef),
  ));
  assert.deepEqual(
    ledger.outbox.listAll().map(({ announceId }) => announceId),
    [promoted.announceId],
  );

  const beforeRestart = readFileSync(s.file);
  s.close(ledger);

  const reopened = s.open('epoch-cancel-restart');
  assert.equal(attemptOf(reopened, suppressedRef).state, 'cancelled');
  assert.equal(attemptOf(reopened, suppressedRef).result, undefined);
  assert.equal(attemptOf(reopened, promotedRef).state, 'completed');
  assert.deepEqual(
    reopened.outbox.listAll().map(({ announceId }) => announceId),
    [promoted.announceId],
  );
  assert.equal(eventsOfType(readEvents(s.file), 'announce.enqueued').length, 1);
  assert.deepEqual(readFileSync(s.file), beforeRestart);
});

ledgerTest('S2.2/S3.4 restores batched, covered and partial outbox state across restart', (s) => {
  const ledger = s.open('epoch-outbox');
  const first = newTask(ledger, 'batch-a');
  const second = newTask(ledger, 'batch-b');
  const third = newTask(ledger, 'partial');
  const batch = ledger.outbox.enqueue({
    sourceRefs: [first, second],
    payload: {
      speech: '合批播报正文',
      summary: '合批摘要',
      verbatim: '合批逐字原文',
      emotion: '平静',
      needsConfirm: '是否继续合批',
      verbatimRequired: true,
    },
    atMs: 1_100,
  });
  const early = ledger.outbox.recordAttempt(
    batch.announceId,
    { kind: 'interrupted', progress: 'early', spokenText: '合批' },
    1_200,
  );
  assert.equal(early.status, 'pending');
  assert.equal(early.earlyInterruptCount, 1);
  assert.equal(early.attempts.length, 1);
  assert.equal(early.attempts[0]?.attemptSeq, 1);

  const partial = ledger.outbox.enqueue({
    sourceRefs: [third],
    payload: { speech: '部分播报正文', summary: '部分摘要', verbatim: '部分逐字原文' },
    atMs: 1_300,
  });
  const substantial = ledger.outbox.recordAttempt(
    partial.announceId,
    { kind: 'interrupted', progress: 'substantial', remainingText: '剩余正文' },
    1_400,
  );
  assert.equal(substantial.status, 'partially_delivered');
  assert.equal(substantial.remainingText, '剩余正文');
  assert.equal(substantial.attempts.length, 1);

  ledger.outbox.markSourceCovered(first, 'foreground answer', 1_500);
  const covered = announcementOf(ledger, batch.announceId);
  assert.equal(covered.status, 'pending');
  assert.deepEqual(covered.coveredRefs, [first]);

  const batchBefore = structuredClone(announcementOf(ledger, batch.announceId));
  const partialBefore = structuredClone(announcementOf(ledger, partial.announceId));
  const allBefore = structuredClone(ledger.outbox.listAll());
  const pendingBefore = structuredClone(ledger.outbox.listPending());
  const notesBefore = structuredClone(ledger.outbox.listPartialNotes());
  s.close(ledger);

  const reopened = s.open('epoch-outbox-reopened');
  const batchAfter = announcementOf(reopened, batch.announceId);
  const partialAfter = announcementOf(reopened, partial.announceId);
  assert.deepEqual(batchAfter, batchBefore);
  assert.deepEqual(partialAfter, partialBefore);
  assert.deepEqual(reopened.outbox.listAll(), allBefore);
  assert.deepEqual(reopened.outbox.listPending(), pendingBefore);
  assert.deepEqual(reopened.outbox.listPartialNotes(), notesBefore);

  assert.equal(batchAfter.payload.speech, '合批播报正文');
  assert.equal(batchAfter.payload.summary, '合批摘要');
  assert.deepEqual(batchAfter.sourceRefs, [first, second]);
  assert.deepEqual(batchAfter.coveredRefs, [first]);
  assert.equal(batchAfter.earlyInterruptCount, 1);
  assert.equal(batchAfter.status, 'pending');
  assert.equal(batchAfter.remainingText, undefined);
  assert.equal(batchAfter.attempts.length, 1);
  const earlyOutcome = batchAfter.attempts[0]?.outcome;
  assert.ok(earlyOutcome !== undefined);
  assert.equal(earlyOutcome.kind, 'interrupted');
  if (earlyOutcome.kind === 'interrupted') {
    assert.equal(earlyOutcome.progress, 'early');
    assert.equal(earlyOutcome.spokenText, '合批');
  }

  assert.equal(partialAfter.status, 'partially_delivered');
  assert.equal(partialAfter.remainingText, '剩余正文');
  assert.equal(partialAfter.payload.speech, '部分播报正文');
  assert.deepEqual(partialAfter.sourceRefs, [third]);
  const substantialOutcome = partialAfter.attempts[0]?.outcome;
  assert.ok(substantialOutcome !== undefined);
  assert.equal(substantialOutcome.kind, 'interrupted');
  if (substantialOutcome.kind === 'interrupted') {
    assert.equal(substantialOutcome.progress, 'substantial');
    assert.equal(substantialOutcome.remainingText, '剩余正文');
  }
  assert.deepEqual(
    reopened.outbox.listPending().map(({ announceId }) => announceId),
    [batch.announceId],
  );
  assert.deepEqual(
    reopened.outbox.listPartialNotes().map(({ announceId }) => announceId),
    [partial.announceId],
  );
});

ledgerTest('S3.4 recovers leftover attempts to unknown without dropping outbox work', (s) => {
  const ledger = s.open('epoch-before-restart');
  const pendingRef = newTask(ledger, 'recovered-pending');
  const partialRef = newTask(ledger, 'recovered-partial');
  const queuedRef = newTask(ledger, 'recovered-queued');
  start(ledger, pendingRef);
  start(ledger, partialRef);

  const pending = ledger.outbox.enqueue({
    sourceRefs: [pendingRef],
    payload: { speech: '恢复后仍待播' },
    atMs: 1_100,
  });
  ledger.outbox.recordAttempt(pending.announceId, { kind: 'interrupted', progress: 'early' }, 1_200);
  const partial = ledger.outbox.enqueue({
    sourceRefs: [partialRef],
    payload: { speech: '恢复后保留部分注记' },
    atMs: 1_300,
  });
  ledger.outbox.recordAttempt(
    partial.announceId,
    { kind: 'interrupted', progress: 'substantial', remainingText: '剩余半句' },
    1_400,
  );
  const pendingBefore = structuredClone(announcementOf(ledger, pending.announceId));
  const partialBefore = structuredClone(announcementOf(ledger, partial.announceId));
  s.close(ledger);

  const reopened = s.open('epoch-after-restart');
  const recovered = reopened.markRecoveredUnknown(reopened.processEpoch, 2_000);
  assert.ok(recovered.some((ref) =>
    ref.taskId === pendingRef.taskId && ref.attemptId === pendingRef.attemptId));
  assert.ok(recovered.some((ref) =>
    ref.taskId === partialRef.taskId && ref.attemptId === partialRef.attemptId));
  assert.ok(recovered.some((ref) =>
    ref.taskId === queuedRef.taskId && ref.attemptId === queuedRef.attemptId));
  assert.equal(attemptOf(reopened, pendingRef).state, 'unknown');
  assert.equal(attemptOf(reopened, partialRef).state, 'unknown');
  assert.equal(attemptOf(reopened, queuedRef).state, 'unknown');
  assert.deepEqual(announcementOf(reopened, pending.announceId), pendingBefore);
  assert.deepEqual(announcementOf(reopened, partial.announceId), partialBefore);
  assert.equal(reopened.outbox.listPending().length, 1);
  assert.equal(reopened.outbox.listPartialNotes().length, 1);
  assert.equal(reopened.outbox.listPending()[0]?.announceId, pending.announceId);
  assert.equal(reopened.outbox.listPartialNotes()[0]?.announceId, partial.announceId);
});

ledgerTest('S3.4 retry supersedes the old attempt and leaves its pending announcement settleable', (s) => {
  const ledger = s.open('epoch-retry');
  const old = newTask(ledger, 'retryable');
  start(ledger, old);
  const outcome = ledger.recordResult(old.taskId, old.attemptId, resultFor(old), { atMs: 1_300 });
  if (outcome.outcome !== 'recorded') assert.fail('recordResult must record before retry');
  const announcement = required(outcome.announcement);
  const before = structuredClone(announcement);

  const fresh = ledger.retry(old.taskId, 'user retry', 1_400);
  assert.equal(fresh.taskId, old.taskId);
  assert.notEqual(fresh.attemptId, old.attemptId);
  assert.equal(taskOf(ledger, old.taskId).activeAttemptId, fresh.attemptId);
  assert.equal(attemptOf(ledger, old).supersededBy, fresh.attemptId);
  assert.equal(attemptOf(ledger, fresh).state, 'queued');

  const retryRow = lastEventOf(s.file, 'attempt.retry_started');
  assert.equal(retryRow.payload.previousAttemptId, old.attemptId);
  assert.equal(retryRow.payload.reason, 'user retry');
  assert.deepEqual(announcementOf(ledger, announcement.announceId), before);
  assert.equal(announcementOf(ledger, announcement.announceId).status, 'pending');

  const delivered = ledger.outbox.recordAttempt(announcement.announceId, { kind: 'spoken' }, 1_500);
  assert.equal(delivered.status, 'delivered');
  assert.deepEqual(ledger.outbox.listPending(), []);
  s.close(ledger);

  const reopened = s.open('epoch-retry-restart');
  assert.equal(attemptOf(reopened, fresh).state, 'queued');
  assert.equal(attemptOf(reopened, old).supersededBy, fresh.attemptId);
  assert.equal(announcementOf(reopened, announcement.announceId).status, 'delivered');
});

ledgerTest('S2.1 enqueues one execution result again under a new announceId (1:N)', (s) => {
  const ledger = s.open('epoch-one-to-many');
  const ref = newTask(ledger, 'one-to-many');
  start(ledger, ref);
  const outcome = ledger.recordResult(ref.taskId, ref.attemptId, resultFor(ref), { atMs: 1_300 });
  if (outcome.outcome !== 'recorded') assert.fail('recordResult must record the first announcement');
  const first = required(outcome.announcement);

  const second = ledger.outbox.enqueue({
    sourceRefs: [ref],
    payload: { speech: first.payload.speech },
    atMs: 1_400,
  });
  assert.notEqual(second.announceId, first.announceId);
  assert.deepEqual(second.sourceRefs, first.sourceRefs);
  assert.equal(second.payload.speech, first.payload.speech);
  assert.equal(ledger.outbox.listPending().length, 2);

  const firstDelivered = ledger.outbox.recordAttempt(first.announceId, { kind: 'spoken' }, 1_500);
  assert.equal(firstDelivered.status, 'delivered');
  assert.equal(announcementOf(ledger, second.announceId).status, 'pending');
  const secondDismissed = ledger.outbox.recordAttempt(
    second.announceId,
    { kind: 'dismissed', reason: 'foreground answered' },
    1_600,
  );
  assert.equal(secondDismissed.status, 'dismissed');
  assert.deepEqual(ledger.outbox.listPending(), []);
  const statuses = ledger.outbox.listAll().map(({ announceId, status }) => ({ announceId, status }));
  s.close(ledger);

  const reopened = s.open('epoch-one-to-many-restart');
  assert.deepEqual(
    reopened.outbox.listAll().map(({ announceId, status }) => ({ announceId, status })),
    statuses,
  );
  assert.equal(announcementOf(reopened, first.announceId).attempts.length, 1);
  assert.equal(announcementOf(reopened, second.announceId).attempts.length, 1);
});

ledgerTest('S3.2 replays a ledger.snapshot row followed by delta rows', (s) => {
  const ledger = s.open('epoch-snapshot');
  const first = newTask(ledger, 'snapshot-a');
  start(ledger, first);
  const firstOutcome = ledger.recordResult(first.taskId, first.attemptId, resultFor(first), { atMs: 1_300 });
  if (firstOutcome.outcome !== 'recorded') assert.fail('recordResult must record the snapshot result');
  const firstAnnouncement = required(firstOutcome.announcement);
  const second = newTask(ledger, 'snapshot-b');
  start(ledger, second);

  const prefixRows = readEvents(s.file);
  const tasks = structuredClone(ledger.list());
  const announcements = structuredClone(ledger.outbox.listAll());
  assert.ok(prefixRows.length > 0);

  ledger.outbox.recordAttempt(firstAnnouncement.announceId, { kind: 'spoken' }, 1_400);
  const third = newTask(ledger, 'snapshot-c');
  start(ledger, third);
  const thirdOutcome = ledger.recordResult(third.taskId, third.attemptId, resultFor(third), { atMs: 1_600 });
  if (thirdOutcome.outcome !== 'recorded') assert.fail('recordResult must record the delta result');
  const finalTasks = structuredClone(ledger.list());
  const finalAnnouncements = structuredClone(ledger.outbox.listAll());
  s.close(ledger);

  const suffixRows = readEvents(s.file).slice(prefixRows.length);
  assert.ok(suffixRows.length > 0);
  const snapshot: LedgerV2Event<'ledger.snapshot'> = {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: 1,
    type: 'ledger.snapshot',
    processEpoch: 'epoch-snapshot',
    payload: { tasks, announcements, atMs: 1_350 },
  };
  const rewritten = [snapshot, ...suffixRows].map((event, index) =>
    JSON.stringify({ ...event, ledgerSeq: index + 1 }));
  writeFileSync(s.file, `${rewritten.join('\n')}\n`, 'utf8');

  const rows = readEvents(s.file);
  assert.equal(rows[0]?.type, 'ledger.snapshot');
  assert.equal(rows[0]?.ledgerSeq, 1);
  assertContiguous(rows);

  const reopened = s.open('epoch-snapshot');
  assert.deepEqual(reopened.list(), finalTasks);
  assert.deepEqual(reopened.outbox.listAll(), finalAnnouncements);
  assert.equal(attemptOf(reopened, first).state, 'completed');
  assert.equal(attemptOf(reopened, second).state, 'running');
  assert.equal(attemptOf(reopened, third).state, 'completed');
  assert.equal(announcementOf(reopened, firstAnnouncement.announceId).status, 'delivered');
  const thirdAnnouncement = finalAnnouncements.find(({ sourceRefs }) => sourceRefs.some((ref) =>
    ref.taskId === third.taskId && ref.attemptId === third.attemptId));
  assert.ok(thirdAnnouncement !== undefined);
  assert.equal(thirdAnnouncement.payload.speech, `speech ${third.attemptId}`);

  const added = newTask(reopened, 'snapshot-d');
  start(reopened, added);
  s.close(reopened);
  const after = readEvents(s.file);
  assert.equal(after.length, rewritten.length + 2);
  assertContiguous(after);
  assert.equal(after.at(-2)?.type, 'task.created');
  assert.equal(after.at(-1)?.type, 'attempt.started');
});

ledgerTest('S3.3 rejects illegal transitions without advancing seq, bytes or view', (s) => {
  const ledger = s.open('epoch-illegal');
  const queued = newTask(ledger, 'illegal-queued');
  const queuedBytes = readFileSync(s.file);
  const queuedSeq = ledger.ledgerSeq;
  const queuedView = structuredClone(taskOf(ledger, queued.taskId));
  const queuedOutbox = structuredClone(ledger.outbox.listAll());

  assert.throws(() => ledger.recordResult(queued.taskId, queued.attemptId, resultFor(queued)));
  assert.equal(ledger.ledgerSeq, queuedSeq);
  assert.deepEqual(readFileSync(s.file), queuedBytes);
  assert.deepEqual(ledger.get(queued.taskId), queuedView);
  assert.deepEqual(ledger.outbox.listAll(), queuedOutbox);

  start(ledger, queued);
  const settled = ledger.recordResult(queued.taskId, queued.attemptId, resultFor(queued), { atMs: 1_400 });
  assert.equal(settled.outcome, 'recorded');
  const settledBytes = readFileSync(s.file);
  const settledSeq = ledger.ledgerSeq;
  const settledView = structuredClone(taskOf(ledger, queued.taskId));
  const settledOutbox = structuredClone(ledger.outbox.listAll());

  assert.throws(() => ledger.markUnknown(queued.taskId, queued.attemptId, 'late loss'));
  assert.equal(ledger.ledgerSeq, settledSeq);
  assert.deepEqual(readFileSync(s.file), settledBytes);
  assert.deepEqual(ledger.get(queued.taskId), settledView);
  assert.deepEqual(ledger.outbox.listAll(), settledOutbox);

  const lastSeq = required(readEvents(s.file).at(-1)).ledgerSeq;
  const later = newTask(ledger, 'illegal-later');
  const rows = readEvents(s.file);
  assert.equal(rows.at(-1)?.ledgerSeq, lastSeq + 1);
  assert.equal(attemptOf(ledger, later).state, 'queued');
});

ledgerTest('S3.4 canContinue, filtered list and prune match attempt state', (s) => {
  const ledger = s.open('epoch-query');
  const resumable = newTask(ledger, 'resumable');
  start(ledger, resumable);
  ledger.bindHandoff(resumable.taskId, resumable.attemptId, CONTINUABLE_BINDING, 1_200);
  ledger.markUnknown(resumable.taskId, resumable.attemptId, 'host disconnected', 1_300);

  const completed = newTask(ledger, 'completed');
  start(ledger, completed);
  const completedOutcome = ledger.recordResult(
    completed.taskId,
    completed.attemptId,
    resultFor(completed),
    { enqueue: false, atMs: 1_500 },
  );
  assert.equal(completedOutcome.outcome, 'recorded');

  const running = newTask(ledger, 'running');
  start(ledger, running);

  const prunable = newTask(ledger, 'prunable', true);
  start(ledger, prunable);
  const prunableOutcome = ledger.recordResult(
    prunable.taskId,
    prunable.attemptId,
    resultFor(prunable),
    { atMs: 1_700 },
  );
  assert.equal(prunableOutcome.outcome, 'recorded');

  assert.equal(ledger.canContinue(resumable.taskId), true);
  assert.equal(ledger.canContinue(resumable.taskId, resumable.attemptId), true);
  assert.equal(ledger.canContinue(completed.taskId), false);
  assert.equal(ledger.canContinue(completed.taskId, completed.attemptId), false);
  assert.equal(ledger.canContinue(resumable.taskId, 'attempt-missing'), false);
  assert.equal(ledger.canContinue('task-missing'), false);

  assert.deepEqual(
    ledger.list({ state: 'unknown' }).map(({ taskId }) => taskId),
    [resumable.taskId],
  );
  assert.deepEqual(
    ledger.list({ state: 'completed' }).map(({ taskId }) => taskId),
    [completed.taskId, prunable.taskId],
  );
  assert.deepEqual(
    ledger.list({ canContinue: true }).map(({ taskId }) => taskId),
    [resumable.taskId],
  );
  assert.deepEqual(
    ledger.list({ canContinue: false }).map(({ taskId }) => taskId),
    [completed.taskId, running.taskId, prunable.taskId],
  );

  const beforePrune = readFileSync(s.file);
  assert.throws(() => ledger.prune(running.taskId, 'not settled', 1_800));
  assert.deepEqual(readFileSync(s.file), beforePrune);
  assert.ok(ledger.get(running.taskId) !== undefined);

  ledger.prune(prunable.taskId, 'settled and silent', 1_900);
  assert.equal(ledger.get(prunable.taskId), undefined);
  const pruneRow = lastEventOf(s.file, 'task.pruned');
  assert.equal(pruneRow.payload.reason, 'settled and silent');
  s.close(ledger);

  const reopened = s.open('epoch-query-restart');
  assert.equal(reopened.get(prunable.taskId), undefined);
  assert.equal(reopened.canContinue(resumable.taskId), true);
  assert.equal(reopened.list().some(({ taskId }) => taskId === prunable.taskId), false);
  assert.deepEqual(
    reopened.list({ state: 'completed' }).map(({ taskId }) => taskId),
    [completed.taskId],
  );
});

ledgerTest('S3.2/S3.3 rolls back an incomplete trailing multi-event tx and rejects a mid-file partial tx', (s) => {
  const first = s.open('epoch-tx-crash');
  const ref = newTask(first, 'tx-atomic');
  start(first, ref);
  const bytesBeforeResult = readFileSync(s.file).length;
  const seqBeforeResult = first.ledgerSeq;

  const outcome = first.recordResult(ref.taskId, ref.attemptId, resultFor(ref), { atMs: 2_000 });
  assert.equal(outcome.outcome, 'recorded');
  assert.ok(outcome.announcement !== undefined);

  const allRows = readEvents(s.file);
  const resultEvent = allRows[allRows.length - 2];
  const announceEvent = allRows[allRows.length - 1];
  assert.equal(resultEvent?.type, 'attempt.result');
  assert.equal(announceEvent?.type, 'announce.enqueued');
  assert.ok(resultEvent?.tx !== undefined && announceEvent?.tx !== undefined);
  assert.equal(resultEvent.tx.id, announceEvent.tx.id);
  assert.deepEqual(
    [resultEvent.tx.index, resultEvent.tx.total, announceEvent.tx.index, announceEvent.tx.total],
    [0, 2, 1, 2],
  );
  s.close(first);

  // 模拟进程恰好在 attempt.result\n 落盘后、announce.enqueued 写完前崩溃：
  const truncatedRows = allRows.slice(0, -1);
  writeFileSync(s.file, `${truncatedRows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

  const recovered = s.open('epoch-tx-recovered');
  assert.equal(attemptOf(recovered, ref).state, 'running');
  assert.equal(attemptOf(recovered, ref).result, undefined);
  assert.deepEqual(recovered.outbox.listAll(), []);
  assert.equal(recovered.ledgerSeq, seqBeforeResult);
  assert.equal(readFileSync(s.file).length, bytesBeforeResult);

  const retried = recovered.recordResult(ref.taskId, ref.attemptId, resultFor(ref), { atMs: 2_500 });
  assert.equal(retried.outcome, 'recorded');
  assert.ok(retried.announcement !== undefined);
  assertContiguous(readEvents(s.file));
  s.close(recovered);

  // 文件中间出现未完成 tx（后跟合法同 epoch 非同组事件）必须拒绝打开并释放锁。
  const brokenTailTask = taskFixture('task-after-broken-tx', 'attempt-after-broken-tx', 'epoch-tx-crash');
  const midBroken = [
    ...truncatedRows,
    createdRow(truncatedRows.length + 1, brokenTailTask, 'epoch-tx-crash'),
  ];
  writeFileSync(s.file, `${midBroken.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  assert.throws(
    () => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-tx-corrupt' }),
    /incomplete transaction|interleaved transaction/i,
  );
  assert.equal(existsSync(s.lock), false);
});

ledgerTest('S3.3 rejects reused idempotencyKey in recordResult without committing attempt alone', (s) => {
  const ledger = s.open('epoch-idem-reuse');
  const first = newTask(ledger, 'idem-a');
  start(ledger, first);
  const firstOutcome = ledger.recordResult(first.taskId, first.attemptId, resultFor(first), {
    idempotencyKey: 'shared-idem-key',
    atMs: 1_200,
  });
  assert.equal(firstOutcome.outcome, 'recorded');
  const firstAnn = required(firstOutcome.announcement);
  ledger.outbox.recordAttempt(firstAnn.announceId, { kind: 'spoken' }, 1_300);

  const second = newTask(ledger, 'idem-b');
  start(ledger, second);
  const bytesBefore = readFileSync(s.file);
  const seqBefore = ledger.ledgerSeq;
  assert.throws(() => ledger.recordResult(second.taskId, second.attemptId, resultFor(second), {
    idempotencyKey: 'shared-idem-key',
    atMs: 1_400,
  }));
  assert.equal(attemptOf(ledger, second).state, 'running');
  assert.equal(attemptOf(ledger, second).result, undefined);
  assert.equal(ledger.ledgerSeq, seqBefore);
  assert.deepEqual(readFileSync(s.file), bytesBefore);
});

ledgerTest('S3.3 defensive cloning prevents external mutation of tasks and announcements', (s) => {
  const ledger = s.open('epoch-clone');
  const ref = newTask(ledger, 'clone-task');
  const liveTask = taskOf(ledger, ref.taskId);
  (liveTask.attempts[0] as { state: string }).state = 'running';
  assert.equal(attemptOf(ledger, ref).state, 'queued');
  assert.throws(() => ledger.recordResult(ref.taskId, ref.attemptId, resultFor(ref)));

  const listed = ledger.list();
  (listed[0] as { query: string }).query = 'mutated';
  assert.equal(taskOf(ledger, ref.taskId).query, 'query clone-task');

  start(ledger, ref);
  const settled = ledger.recordResult(ref.taskId, ref.attemptId, resultFor(ref), { atMs: 1_200 });
  assert.equal(settled.outcome, 'recorded');
  const ann = required(settled.announcement);
  (ann as { status: string }).status = 'delivered';
  assert.equal(announcementOf(ledger, ann.announceId).status, 'pending');
  const listedAnn = ledger.outbox.listPending()[0];
  assert.ok(listedAnn !== undefined);
  (listedAnn as { status: string }).status = 'dismissed';
  assert.equal(announcementOf(ledger, ann.announceId).status, 'pending');
});

test('S3.3 resolves relative file path on open so process.chdir cannot redirect writes', () => {
  const originalCwd = process.cwd();
  const dirA = mkdtempSync(join(tmpdir(), 'ledger-v2-rel-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'ledger-v2-rel-b-'));
  let ledger: Ledger | undefined;
  try {
    process.chdir(dirA);
    ledger = FileBackgroundTaskLedgerV2.open({
      file: 'relative-ledger.jsonl',
      processEpoch: 'epoch-rel',
    });
    const ref = newTask(ledger, 'rel');
    process.chdir(dirB);
    start(ledger, ref);
    ledger.close();
    ledger = undefined;

    assert.equal(existsSync(join(dirB, 'relative-ledger.jsonl')), false);
    assert.equal(existsSync(join(dirA, 'relative-ledger.jsonl.lock')), false);
    const reopened = FileBackgroundTaskLedgerV2.open({
      file: join(dirA, 'relative-ledger.jsonl'),
      processEpoch: 'epoch-rel-2',
    });
    try {
      assert.equal(attemptOf(reopened, ref).state, 'running');
    } finally {
      reopened.close();
    }
  } finally {
    try {
      ledger?.close();
    } finally {
      process.chdir(originalCwd);
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  }
});

ledgerTest('S3.3 close does not disturb a lock replaced by another writer', (s) => {
  const ledger = s.open('epoch-owner-a');
  const otherLock = JSON.stringify({ processEpoch: 'epoch-owner-b', pid: 999999, hostname: 'other' });
  rmSync(s.lock, { force: true });
  writeFileSync(s.lock, otherLock, 'utf8');
  s.close(ledger);
  assert.equal(existsSync(s.lock), true);
  assert.equal(readFileSync(s.lock, 'utf8'), otherLock);
});

ledgerTest('S1.2/S3.2 distinguishes NUL-containing AttemptRefs in ledger outbox and snapshot replay', (s) => {
  const ledger = s.open('epoch-nul');
  const refA: AttemptRef = { taskId: 'a\u0000b', attemptId: 'c' };
  const refB: AttemptRef = { taskId: 'a', attemptId: 'b\u0000c' };
  const ann = ledger.outbox.enqueue({
    sourceRefs: [refA, refB],
    payload: { speech: 'both distinct' },
    atMs: 1_000,
  });
  assert.deepEqual(ann.sourceRefs, [refA, refB]);
  s.close(ledger);

  const reopened = s.open('epoch-nul-2');
  const restored = announcementOf(reopened, ann.announceId);
  assert.deepEqual(restored.sourceRefs, [refA, refB]);
  const snapshotRow: LedgerV2Event<'ledger.snapshot'> = {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: 1,
    type: 'ledger.snapshot',
    processEpoch: 'epoch-snap-nul',
    payload: { tasks: [], announcements: [restored], atMs: 2_000 },
  };
  s.close(reopened);

  writeFileSync(s.file, `${JSON.stringify(snapshotRow)}\n`, 'utf8');
  const fromSnap = s.open('epoch-nul-3');
  assert.deepEqual(announcementOf(fromSnap, ann.announceId).sourceRefs, [refA, refB]);
});

ledgerTest('S3.1/S3.2 rejects corrupt trailing tx payloads, invalid UTF-8, forbidden delivery fields, impossible outbox histories, and superseded active attempts', (s) => {
  // 1) Corrupt trailing incomplete tx row payload must fail instead of truncating silently.
  const base = s.open('epoch-corrupt-checks');
  const ref = newTask(base, 'corrupt-tx');
  start(base, ref);
  const validBytes = readFileSync(s.file);
  const validSeq = base.ledgerSeq;
  s.close(base);

  const badTrailingTx = {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: validSeq,
    type: 'attempt.result',
    taskId: ref.taskId,
    attemptId: ref.attemptId,
    processEpoch: 'epoch-corrupt-checks',
    tx: { id: 'tx-bad-payload', index: 0, total: 2 },
    payload: {},
  };
  writeFileSync(s.file, Buffer.concat([validBytes, Buffer.from(`${JSON.stringify(badTrailingTx)}\n`, 'utf8')]));
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-check-1' }));
  assert.equal(existsSync(s.lock), false);

  // 2) Malformed UTF-8 bytes in a complete row must fail instead of substituting U+FFFD.
  const utf8Prefix = Buffer.from(
    `${JSON.stringify(createdRow(1, taskFixture('t-utf8', 'a-utf8', 'epoch-u'), 'epoch-u'))}\n`,
    'utf8',
  );
  const badUtf8Row = Buffer.concat([
    Buffer.from('{"schema":2,"ledgerSeq":2,"type":"attempt.started","taskId":"t-utf8","attemptId":"a-utf8","processEpoch":"epoch-u","payload":{"atMs":1,"note":"', 'utf8'),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('"}}\n', 'utf8'),
  ]);
  writeFileSync(s.file, Buffer.concat([utf8Prefix, badUtf8Row]));
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-check-2' }));
  assert.equal(existsSync(s.lock), false);

  // 3) Forbidden delivery / deliveryId fields in execution rows must be rejected on replay.
  const taskWithForbidden = taskFixture('t-forbid', 'a-forbid', 'epoch-f');
  const forbiddenRow = {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: 1,
    type: 'task.created',
    taskId: 't-forbid',
    attemptId: 'a-forbid',
    processEpoch: 'epoch-f',
    payload: {
      task: {
        ...taskWithForbidden,
        attempts: [{ ...taskWithForbidden.attempts[0], deliveryId: 't-forbid:a-forbid' }],
      },
    },
  };
  writeFileSync(s.file, `${JSON.stringify(forbiddenRow)}\n`, 'utf8');
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-check-3' }));
  assert.equal(existsSync(s.lock), false);

  // 4) Impossible announcement history (delivered with 0 attempts) must be rejected.
  const impossibleAnnRow = {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: 1,
    type: 'ledger.snapshot',
    processEpoch: 'epoch-imp',
    payload: {
      tasks: [],
      announcements: [{
        announceId: 'ann-impossible',
        sourceRefs: [],
        coveredRefs: [],
        payload: { speech: 'hello' },
        status: 'delivered',
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
        maxEarlyRetries: 2,
        earlyInterruptCount: 0,
        attempts: [],
      }],
      atMs: 1_000,
    },
  };
  writeFileSync(s.file, `${JSON.stringify(impossibleAnnRow)}\n`, 'utf8');
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-check-4' }));
  assert.equal(existsSync(s.lock), false);

  // 5) Snapshot with activeAttemptId marked supersededBy must be rejected.
  const supersededActiveSnap = {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq: 1,
    type: 'ledger.snapshot',
    processEpoch: 'epoch-sup',
    payload: {
      tasks: [{
        taskId: 't-sup',
        activeAttemptId: 'a-1',
        query: 'q',
        source: 'tool_call',
        silent: false,
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
        attempts: [
          { attemptId: 'a-1', state: 'unknown', processEpoch: 'epoch-sup', supersededBy: 'a-2' },
          { attemptId: 'a-2', state: 'queued', processEpoch: 'epoch-sup' },
        ],
      }],
      announcements: [],
      atMs: 1_000,
    },
  };
  writeFileSync(s.file, `${JSON.stringify(supersededActiveSnap)}\n`, 'utf8');
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-check-5' }));
  assert.equal(existsSync(s.lock), false);
});

ledgerTest('S3.3 speech mapping ignores payloadOverride.speech and promotes empty speech via summary in rejectCancel', (s) => {
  const ledger = s.open('epoch-speech');
  const refA = newTask(ledger, 'speech-override');
  start(ledger, refA);
  const resA = ledger.recordResult(refA.taskId, refA.attemptId, resultFor(refA, { speech: 'true speech' }), {
    payloadOverride: { speech: 'hijacked speech', emotion: 'happy' } as unknown as Record<string, unknown>,
    atMs: 1_200,
  });
  assert.equal(resA.outcome, 'recorded');
  assert.equal(required(resA.announcement).payload.speech, 'true speech');
  assert.equal(required(resA.announcement).payload.emotion, 'happy');

  const refB = newTask(ledger, 'empty-speech-cancel');
  start(ledger, refB);
  assert.equal(ledger.requestCancel(refB.taskId, refB.attemptId, 'try cancel', 1_300), true);
  assert.throws(() => ledger.recordResult(
    refB.taskId,
    refB.attemptId,
    { attemptId: refB.attemptId, status: 'completed', summary: 'fallback summary text', speech: '' },
    { atMs: 1_350 },
  ));
  const deferred = ledger.recordResult(
    refB.taskId,
    refB.attemptId,
    { attemptId: refB.attemptId, status: 'completed', summary: 'fallback summary text' },
    { atMs: 1_400 },
  );
  assert.equal(deferred.outcome, 'deferred');
  const rejected = ledger.rejectCancel(refB.taskId, refB.attemptId, 'cannot cancel', 1_500);
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(required(rejected.announcement).payload.speech, 'fallback summary text');
});

ledgerTest('S3.3 partial write rollback restores bytes/view and failed truncate switches ledger to readOnly', (s) => {
  let failOnce = true;
  const ledgerA = FileBackgroundTaskLedgerV2.open({
    file: s.file,
    processEpoch: 'epoch-io-rollback',
    io: {
      appendFileSync(path, data, options) {
        if (failOnce) {
          failOnce = false;
          const partial = typeof data === 'string' ? data.slice(0, Math.floor(data.length / 2)) : data;
          appendFileSync(path, partial, options);
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        }
        appendFileSync(path, data, options);
      },
    },
  });
  try {
    assert.throws(() => newTask(ledgerA, 'partial-fail'), /ENOSPC/);
    assert.equal(ledgerA.ledgerSeq, 1);
    assert.equal(ledgerA.list().length, 0);
    assert.equal(readFileSync(s.file).length, 0);

    const recovered = newTask(ledgerA, 'after-rollback');
    assert.equal(attemptOf(ledgerA, recovered).state, 'queued');
  } finally {
    ledgerA.close();
  }

  let failAppend = false;
  const ledgerB = FileBackgroundTaskLedgerV2.open({
    file: s.file,
    processEpoch: 'epoch-io-readonly',
    io: {
      appendFileSync(path, data, options) {
        if (failAppend) {
          const partial = typeof data === 'string' ? data.slice(0, 12) : data;
          appendFileSync(path, partial, options);
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        }
        appendFileSync(path, data, options);
      },
      truncateSync() {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      },
    },
  });
  try {
    failAppend = true;
    assert.throws(() => newTask(ledgerB, 'triggers-readonly'), /ENOSPC/);
    failAppend = false;
    assert.throws(() => newTask(ledgerB, 'blocked-readonly'), /read-only/i);
  } finally {
    ledgerB.close();
  }
});

ledgerTest('S3.2/S3.3 canonicalizes symlinked paths, validates deferred/handoff/replay invariants', (s) => {
  // 1) Symlinked directory (and file symlink where OS permits) must share the same canonical lock.
  const linkDir = mkdtempSync(join(tmpdir(), 'ledger-v2-sym-'));
  const dirAlias = join(linkDir, 'dir-alias');
  try {
    const realDir = join(s.file, '..');
    symlinkSync(realDir, dirAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const first = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-sym-1' });
    try {
      newTask(first, 'sym-wal');
      assert.throws(() => FileBackgroundTaskLedgerV2.open({
        file: join(dirAlias, 'background-tasks.jsonl'),
        processEpoch: 'epoch-sym-2',
      }));
    } finally {
      first.close();
    }
    const hardAlias = join(linkDir, 'hard-alias.jsonl');
    linkSync(s.file, hardAlias);
    try {
      assert.throws(() => FileBackgroundTaskLedgerV2.open({
        file: hardAlias,
        processEpoch: 'epoch-hard-alias',
      }), /hard links/i);
    } finally {
      rmSync(hardAlias, { force: true });
    }
    const fileAlias = join(linkDir, 'file-alias.jsonl');
    let createdFileLink = false;
    try {
      symlinkSync(s.file, fileAlias, 'file');
      createdFileLink = true;
    } catch {
      // Non-elevated Windows without Developer Mode cannot create file symlinks; junction above still guards canonicalization.
    }
    if (createdFileLink) {
      const holder = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-sym-3' });
      try {
        assert.throws(() => FileBackgroundTaskLedgerV2.open({
          file: fileAlias,
          processEpoch: 'epoch-sym-4',
        }));
      } finally {
        holder.close();
      }
    }
  } finally {
    rmSync(linkDir, { recursive: true, force: true });
  }

  // 2) bindHandoff after delegated=true must still fill in missing session IDs for canContinue.
  const ledger = s.open('epoch-r2-invariants');
  const handoffRef = newTask(ledger, 'handoff-fill');
  start(ledger, handoffRef);
  ledger.bindHandoff(handoffRef.taskId, handoffRef.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: 'child-fill',
    delegated: true,
    childId: 'child-fill',
  }, 1_100);
  ledger.bindHandoff(handoffRef.taskId, handoffRef.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: 'child-fill',
    delegated: true,
    childId: 'child-fill',
    parentSessionId: 'parent-sess-fill',
    dshSessionId: 'dsh-sess-fill',
  }, 1_200);
  assert.equal(attemptOf(ledger, handoffRef).binding?.parentSessionId, 'parent-sess-fill');
  assert.equal(attemptOf(ledger, handoffRef).binding?.dshSessionId, 'dsh-sess-fill');

  // 3) Non-silent deferred result with blank summary (no speech) must fail even when enqueue: false.
  const blankRef = newTask(ledger, 'blank-deferred');
  start(ledger, blankRef);
  assert.equal(ledger.requestCancel(blankRef.taskId, blankRef.attemptId, 'cancel blank', 1_300), true);
  assert.throws(() => ledger.recordResult(
    blankRef.taskId,
    blankRef.attemptId,
    { attemptId: blankRef.attemptId, status: 'completed', summary: '   ' },
    { enqueue: false, atMs: 1_400 },
  ));
  assert.equal(attemptOf(ledger, blankRef).deferredResult, undefined);
  s.close(ledger);

  // 4) Replay rejects non-silent attempt.cancel_rejected with deferred result lacking paired announce.enqueued.
  const taskCancel = taskFixture('t-cr', 'a-cr', 'epoch-cr');
  const cancelRes: PersistedExecutionResult = {
    attemptId: 'a-cr',
    status: 'completed',
    summary: 'done',
    speech: 'done speech',
  };
  const unpairedCancelRows = [
    createdRow(1, taskCancel, 'epoch-cr'),
    {
      schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 2, type: 'attempt.started',
      taskId: 't-cr', attemptId: 'a-cr', processEpoch: 'epoch-cr', payload: { atMs: 1_100 },
    },
    {
      schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 3, type: 'attempt.cancel_requested',
      taskId: 't-cr', attemptId: 'a-cr', processEpoch: 'epoch-cr', payload: { reason: 'u', atMs: 1_200 },
    },
    {
      schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 4, type: 'attempt.result_deferred',
      taskId: 't-cr', attemptId: 'a-cr', processEpoch: 'epoch-cr',
      payload: { result: cancelRes, reason: 'cancel_requested', atMs: 1_300 },
    },
    {
      schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 5, type: 'attempt.cancel_rejected',
      taskId: 't-cr', attemptId: 'a-cr', processEpoch: 'epoch-cr',
      payload: { reason: 'rejected', result: cancelRes, atMs: 1_400 },
    },
  ];
  writeFileSync(s.file, `${unpairedCancelRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-cr-open' }));

  // 5) Snapshot rejects deferredResult without cancelRequested=true.
  const orphanDeferredSnap = {
    schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 1, type: 'ledger.snapshot', processEpoch: 'epoch-d',
    payload: {
      tasks: [{
        taskId: 't-def', activeAttemptId: 'a-def', query: 'q', source: 'tool_call', silent: false,
        createdAtMs: 1_000, updatedAtMs: 1_000,
        attempts: [{
          attemptId: 'a-def', state: 'running', processEpoch: 'epoch-d',
          deferredResult: { attemptId: 'a-def', status: 'completed', summary: 'x' },
        }],
      }],
      announcements: [],
      atMs: 1_000,
    },
  };
  writeFileSync(s.file, `${JSON.stringify(orphanDeferredSnap)}\n`, 'utf8');
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-d-open' }));

  // 6) Snapshot rejects fully covered announcement whose status is dismissed / partially_delivered.
  const coveredDismissedSnap = {
    schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 1, type: 'ledger.snapshot', processEpoch: 'epoch-cd',
    payload: {
      tasks: [],
      announcements: [{
        announceId: 'ann-cd',
        sourceRefs: [{ taskId: 't1', attemptId: 'a1' }],
        coveredRefs: [{ taskId: 't1', attemptId: 'a1' }],
        payload: { speech: 'hello' },
        status: 'dismissed',
        createdAtMs: 1_000, updatedAtMs: 1_100,
        maxEarlyRetries: 2, earlyInterruptCount: 0,
        attempts: [{ attemptSeq: 1, atMs: 1_100, outcome: { kind: 'dismissed', reason: 'x' } }],
      }],
      atMs: 1_100,
    },
  };
  writeFileSync(s.file, `${JSON.stringify(coveredDismissedSnap)}\n`, 'utf8');
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-cd-open' }));

  // 7) Replay rejects a no-op announce.source_covered row whose ref is unrelated to the announcement.
  const noopCoverRows = [
    {
      schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 1, type: 'announce.enqueued', processEpoch: 'epoch-nc',
      payload: {
        announcement: {
          announceId: 'ann-nc',
          sourceRefs: [{ taskId: 't1', attemptId: 'a1' }],
          coveredRefs: [],
          payload: { speech: 'hello' },
          status: 'pending',
          createdAtMs: 1_000, updatedAtMs: 1_000,
          maxEarlyRetries: 2, earlyInterruptCount: 0,
          attempts: [],
        },
      },
    },
    {
      schema: LEDGER_SCHEMA_VERSION, ledgerSeq: 2, type: 'announce.source_covered', processEpoch: 'epoch-nc',
      payload: {
        announceId: 'ann-nc',
        ref: { taskId: 'unrelated-task', attemptId: 'unrelated-attempt' },
        reason: 'bogus',
        atMs: 1_200,
      },
    },
  ];
  writeFileSync(s.file, `${noopCoverRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  assert.throws(() => FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'epoch-nc-open' }));
});

