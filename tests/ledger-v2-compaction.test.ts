import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type {
  CompactLedgerV2Options,
  LedgerV2Io,
  PersistedBackgroundTaskV2,
  PersistedExecutionResult,
} from '../src/background-task-ledger-v2.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const SOURCE = 'tool_call' as const;

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-v2-compaction-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeLedger(
  file: string,
  options: Omit<Parameters<typeof FileBackgroundTaskLedgerV2.open>[0], 'file'> = {},
): FileBackgroundTaskLedgerV2 {
  return FileBackgroundTaskLedgerV2.open({ file, ...options });
}

function recordCompletedTask(
  ledger: FileBackgroundTaskLedgerV2,
  taskId: string,
  atMs: number,
  options: { enqueue?: boolean; continuable?: boolean; status?: 'completed' | 'failed' } = {},
): AttemptRef {
  const ref = ledger.create({
    taskId,
    attemptId: `${taskId}-attempt`,
    query: `query ${taskId}`,
    source: SOURCE,
    silent: options.enqueue === false,
    atMs,
  });
  ledger.start(taskId, ref.attemptId, atMs + 1);
  if (options.continuable) {
    ledger.bindHandoff(taskId, ref.attemptId, {
      kind: 'continuable_subagent',
      asyncTargetId: `${taskId}-target`,
      childId: `${taskId}-child`,
      parentSessionId: 'parent-1',
      dshSessionId: 'parent-1',
      delegated: true,
    }, atMs + 2);
  }
  ledger.recordResult(taskId, ref.attemptId, {
    attemptId: ref.attemptId,
    status: options.status ?? 'completed',
    summary: `result ${taskId}`,
  }, { enqueue: options.enqueue ?? false, atMs: atMs + 3 });
  return ref;
}

function recordCancelledTask(
  ledger: FileBackgroundTaskLedgerV2,
  taskId: string,
  atMs: number,
): AttemptRef {
  const ref = ledger.create({
    taskId,
    attemptId: `${taskId}-attempt`,
    query: `query ${taskId}`,
    source: SOURCE,
    silent: true,
    atMs,
  });
  ledger.start(taskId, ref.attemptId, atMs + 1);
  ledger.requestCancel(taskId, ref.attemptId, 'user-cancel', atMs + 2);
  ledger.confirmCancelled(taskId, ref.attemptId, 'cancelled', atMs + 3);
  return ref;
}

function enqueueFor(
  ledger: FileBackgroundTaskLedgerV2,
  refs: readonly AttemptRef[],
  label: string,
  atMs: number,
  idempotencyKey?: string,
): string {
  const announcement = ledger.outbox.enqueue({
    sourceRefs: refs,
    payload: { speech: `announcement ${label}` },
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    atMs,
  });
  return announcement.announceId;
}

function taskIds(tasks: readonly PersistedBackgroundTaskV2[]): string[] {
  return tasks.map((task) => task.taskId).sort();
}

function lineEvents(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function setUp(t: TestContext): {
  dir: string;
  file: string;
  ledgers: FileBackgroundTaskLedgerV2[];
} {
  const dir = makeTempDir(t);
  const ledgers: FileBackgroundTaskLedgerV2[] = [];
  t.after(() => {
    for (const ledger of ledgers) {
      ledger.close();
    }
  });
  const file = join(dir, 'ledger.jsonl');
  return { dir, file, ledgers };
}

function openTracked(
  file: string,
  ledgers: FileBackgroundTaskLedgerV2[],
  options: Omit<Parameters<typeof FileBackgroundTaskLedgerV2.open>[0], 'file'> = {},
): FileBackgroundTaskLedgerV2 {
  const ledger = makeLedger(file, options);
  ledgers.push(ledger);
  return ledger;
}

test('compact retains mandatory tasks, converges outbox and idempotencyIndex, and preserves monotonic ledgerSeq', (t) => {
  const { dir, file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'compact-retention' });

  const queued = ledger.create({
    taskId: 'active-queued',
    query: 'queued',
    source: SOURCE,
    silent: true,
    atMs: 1,
  });
  const runningRef = ledger.create({
    taskId: 'active-running',
    query: 'running',
    source: SOURCE,
    silent: true,
    atMs: 2,
  });
  ledger.start(runningRef.taskId, runningRef.attemptId, 3);
  const unknownRef = ledger.create({
    taskId: 'active-unknown',
    query: 'unknown',
    source: SOURCE,
    silent: true,
    atMs: 4,
  });
  ledger.start(unknownRef.taskId, unknownRef.attemptId, 5);
  ledger.markUnknown(unknownRef.taskId, unknownRef.attemptId, 'lost', 6);

  const deferredRef = ledger.create({
    taskId: 'active-deferred',
    query: 'deferred',
    source: SOURCE,
    silent: true,
    atMs: 7,
  });
  ledger.start(deferredRef.taskId, deferredRef.attemptId, 8);
  ledger.requestCancel(deferredRef.taskId, deferredRef.attemptId, 'cancel', 9);
  const deferredResult: PersistedExecutionResult = {
    attemptId: deferredRef.attemptId,
    status: 'completed',
    summary: 'deferred result',
  };
  ledger.recordResult(deferredRef.taskId, deferredRef.attemptId, deferredResult, {
    enqueue: false,
    atMs: 10,
  });

  const pendingRef = recordCompletedTask(ledger, 'pending-task', 20);
  const pendingId = enqueueFor(ledger, [pendingRef], 'pending', 24, 'key-pending');
  const partialRef = recordCompletedTask(ledger, 'partial-task', 30);
  const partialId = enqueueFor(ledger, [partialRef], 'partial', 34, 'key-partial');
  ledger.outbox.recordAttempt(partialId, {
    kind: 'interrupted',
    progress: 'substantial',
    spokenText: 'some speech',
    remainingText: 'remaining speech',
  }, 35);

  const correlatedRefA = recordCompletedTask(ledger, 'correlated-a', 40);
  const correlatedRefB = recordCompletedTask(ledger, 'correlated-b', 50);
  enqueueFor(ledger, [correlatedRefA, correlatedRefB], 'correlated', 54);

  const normalTerminalIds = [
    'normal-completed',
    'normal-failed',
    'normal-cancelled',
    'normal-completed-2',
    'normal-failed-2',
  ];
  for (let index = 0; index < normalTerminalIds.length; index += 1) {
    const taskId = normalTerminalIds[index]!;
    const ref = taskId === 'normal-cancelled'
      ? recordCancelledTask(ledger, taskId, 100 + index * 10)
      : recordCompletedTask(ledger, taskId, 100 + index * 10, {
        status: index === 1 || index === 4 ? 'failed' : 'completed',
      });
    const announceId = enqueueFor(
      ledger,
      [ref],
      `terminal-${index}`,
      104 + index * 10,
      `key-terminal-${index}`,
    );
    if (index % 2 === 0) {
      ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 105 + index * 10);
    } else {
      ledger.outbox.dismissPending('not needed', { announceIds: [announceId] }, 105 + index * 10);
    }
  }

  const continuableIds: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    const taskId = `continuable-${String(index).padStart(2, '0')}`;
    continuableIds.push(taskId);
    const ref = recordCompletedTask(ledger, taskId, 1_000 + index * 10, {
      continuable: true,
    });
    const announceId = enqueueFor(ledger, [ref], `continuable-announcement-${index}`, 1_004 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 1_005 + index * 10);
  }

  const beforeBytes = readFileSync(file).byteLength;
  const tasksBefore = ledger.list().length;
  const announcementsBefore = ledger.outbox.listAll().length;
  const nextSeqBefore = ledger.ledgerSeq;
  const result = ledger.compact({ atMs: 2_000 });

  assert.equal(result.compacted, true);
  assert.equal(result.ledgerSeq, nextSeqBefore);
  assert.equal(ledger.ledgerSeq, nextSeqBefore + 1);
  assert.equal(result.beforeBytes, beforeBytes);
  assert.equal(result.afterBytes, readFileSync(file).byteLength);
  assert.ok(result.afterBytes < result.beforeBytes);
  assert.equal(result.tasksBefore, tasksBefore);
  assert.equal(result.tasksAfter, ledger.list().length);
  assert.equal(result.announcementsBefore, announcementsBefore);
  assert.equal(result.announcementsAfter, ledger.outbox.listAll().length);

  const retainedIds = taskIds(ledger.list());
  for (const taskId of [
    queued.taskId,
    runningRef.taskId,
    unknownRef.taskId,
    deferredRef.taskId,
    pendingRef.taskId,
    partialRef.taskId,
    correlatedRefA.taskId,
    correlatedRefB.taskId,
  ]) {
    assert.ok(retainedIds.includes(taskId), `${taskId} must be retained`);
  }
  assert.ok(retainedIds.includes('continuable-19'));
  assert.ok(retainedIds.includes('continuable-04'));
  for (const taskId of continuableIds.slice(0, 4)) {
    assert.ok(!retainedIds.includes(taskId), `${taskId} must be pruned`);
  }
  for (const taskId of normalTerminalIds) {
    assert.ok(!retainedIds.includes(taskId), `${taskId} must be pruned`);
  }
  assert.equal(ledger.outbox.get(pendingId)?.status, 'pending');
  assert.equal(ledger.outbox.get(partialId)?.status, 'partially_delivered');

  const snapshotRows = lineEvents(file);
  assert.equal(snapshotRows.length, 1);
  assert.equal(snapshotRows[0]?.type, 'ledger.snapshot');
  assert.equal(snapshotRows[0]?.schema, 2);
  assert.equal(snapshotRows[0]?.ledgerSeq, result.ledgerSeq);
  assert.ok(Number(snapshotRows[0]?.ledgerSeq) > 1);

  // Retained announcement idempotencyKey stays deduplicated; pruned key is evicted cleanly.
  const dedupedPending = ledger.outbox.enqueue({
    sourceRefs: [pendingRef],
    payload: { speech: 'duplicate pending' },
    idempotencyKey: 'key-pending',
    atMs: 2_000,
  });
  assert.equal(dedupedPending.announceId, pendingId);

  const nextSeqAfterCompact = ledger.ledgerSeq;
  const reusedPrunedKey = ledger.outbox.enqueue({
    sourceRefs: [pendingRef],
    payload: { speech: 'fresh announcement reusing evicted key' },
    idempotencyKey: 'key-terminal-0',
    atMs: 2_000,
  });
  assert.equal(reusedPrunedKey.status, 'pending');
  assert.equal(ledger.ledgerSeq, nextSeqAfterCompact + 1);

  const addedRef = ledger.create({
    taskId: 'post-compact-task',
    attemptId: 'post-compact-attempt',
    query: 'post compact',
    source: SOURCE,
    silent: true,
    atMs: 2_001,
  });
  assert.equal(ledger.ledgerSeq, nextSeqAfterCompact + 2);
  ledger.start(addedRef.taskId, addedRef.attemptId, 2_002);
  assert.equal(ledger.ledgerSeq, nextSeqAfterCompact + 3);
  ledger.recordResult(addedRef.taskId, addedRef.attemptId, {
    attemptId: addedRef.attemptId,
    status: 'completed',
    summary: 'post compact result',
  }, { enqueue: false, atMs: 2_003 });
  assert.equal(ledger.ledgerSeq, nextSeqAfterCompact + 4);
  enqueueFor(ledger, [addedRef], 'post-compact-announcement', 2_004);
  assert.equal(ledger.ledgerSeq, nextSeqAfterCompact + 5);

  const expectedTasksAfter = ledger.list();
  const expectedAnnouncementsAfter = ledger.outbox.listAll();
  ledger.close();
  const reopened = openTracked(file, ledgers, { processEpoch: 'compact-reopened' });
  assert.deepEqual(reopened.list(), expectedTasksAfter);
  assert.deepEqual(reopened.outbox.listAll(), expectedAnnouncementsAfter);
  assert.equal(reopened.ledgerSeq, nextSeqAfterCompact + 5);

  // Retained idempotency keys must survive snapshot replay across restart.
  const reopenedDedup = reopened.outbox.enqueue({
    sourceRefs: [pendingRef],
    payload: { speech: 'duplicate after reopen' },
    idempotencyKey: 'key-pending',
    atMs: 2_005,
  });
  assert.equal(reopenedDedup.announceId, pendingId);
  assert.equal(reopened.ledgerSeq, nextSeqAfterCompact + 5);

  // Non-snapshot first row must still strictly require ledgerSeq === 1.
  const invalidNonSnapshotFile = join(dir, 'invalid-non-snapshot-first-row.jsonl');
  const postCompactRows = lineEvents(file);
  const taskCreatedRow = postCompactRows.find((row) => row.type === 'task.created');
  assert.ok(taskCreatedRow !== undefined);
  assert.ok(Number(taskCreatedRow.ledgerSeq) > 1);
  writeFileSync(invalidNonSnapshotFile, `${JSON.stringify(taskCreatedRow)}\n`);
  assert.throws(() => FileBackgroundTaskLedgerV2.open({
    file: invalidNonSnapshotFile,
    processEpoch: 'invalid-non-snapshot-first-row',
  }));

  // Subsequent rows after a snapshot must strictly increase ledgerSeq.
  const invalidSequenceFile = join(dir, 'invalid-seq-after-snapshot.jsonl');
  const duplicateSeqRow = { ...taskCreatedRow, ledgerSeq: postCompactRows[0]?.ledgerSeq };
  writeFileSync(
    invalidSequenceFile,
    `${JSON.stringify(postCompactRows[0])}\n${JSON.stringify(duplicateSeqRow)}\n`,
  );
  assert.throws(() => FileBackgroundTaskLedgerV2.open({
    file: invalidSequenceFile,
    processEpoch: 'invalid-seq-after-snapshot',
  }));
});

test('compact honors explicit retention options, retains announcement-referenced tasks, and rejects invalid values', (t) => {
  const { file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'compact-explicit-retention' });

  for (let index = 0; index < 6; index += 1) {
    const taskId = `cont-${index}`;
    const ref = recordCompletedTask(ledger, taskId, 100 + index * 10, {
      continuable: true,
    });
    const announceId = enqueueFor(ledger, [ref], `cont-announcement-${index}`, 104 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 105 + index * 10);
  }

  let oldestNormalRef: AttemptRef | undefined;
  for (let index = 0; index < 5; index += 1) {
    const taskId = `norm-${index}`;
    const ref = recordCompletedTask(ledger, taskId, 200 + index * 10);
    if (index === 0) oldestNormalRef = ref;
    const announceId = enqueueFor(ledger, [ref], `norm-announcement-${index}`, 204 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 205 + index * 10);
  }
  assert.ok(oldestNormalRef !== undefined);

  // Newest terminal announcement references norm-0 (otherwise pruned), exercising mandatory rule #3.
  const latestTerminalAnnounceId = enqueueFor(ledger, [oldestNormalRef], 'latest-terminal', 900);
  ledger.outbox.recordAttempt(latestTerminalAnnounceId, { kind: 'spoken' }, 901);

  const result = ledger.compact({
    retainContinuableRefs: 3,
    retainCompletedTasks: 2,
    retainTerminalAnnouncements: 1,
    atMs: 1_000,
  });
  assert.equal(result.compacted, true);
  assert.equal(result.announcementsAfter, 1);
  assert.equal(ledger.outbox.listAll()[0]?.announceId, latestTerminalAnnounceId);
  assert.equal(result.tasksAfter, 6);
  assert.deepEqual(
    taskIds(ledger.list()),
    ['cont-3', 'cont-4', 'cont-5', 'norm-0', 'norm-3', 'norm-4'],
  );

  for (const options of [
    { retainCompletedTasks: -1 },
    { retainCompletedTasks: 1.5 },
    { retainCompletedTasks: Number.NaN },
    { retainContinuableRefs: -1 },
    { retainContinuableRefs: 2.5 },
    { retainTerminalAnnouncements: -1 },
    { retainTerminalAnnouncements: 0.25 },
  ] satisfies CompactLedgerV2Options[]) {
    assert.throws(() => ledger.compact(options));
  }
});

test('compact writeTempSync failure preserves WAL, memory, lock, and writability', (t) => {
  const { dir, file, ledgers } = setUp(t);
  const initial = openTracked(file, ledgers, { processEpoch: 'write-temp-failure' });
  let firstRef: AttemptRef | undefined;
  for (let index = 0; index < 4; index += 1) {
    const ref = recordCompletedTask(initial, `task-${index}`, 10 + index * 10);
    if (index === 0) firstRef = ref;
  }
  assert.ok(firstRef !== undefined);
  const keyedAnnounceId = enqueueFor(initial, [firstRef], 'write-temp-keyed', 90, 'key-write-temp');
  initial.close();

  const originalBytes = readFileSync(file);
  const io: LedgerV2Io = {
    writeTempSync() {
      throw new Error('ENOSPC');
    },
  };
  const ledger = openTracked(file, ledgers, { processEpoch: 'write-temp-failure', io });
  const tasksBefore = ledger.list();
  const announcementsBefore = ledger.outbox.listAll();
  const sequenceBefore = ledger.ledgerSeq;

  assert.throws(() => ledger.compact(), /ENOSPC/);
  assert.deepEqual(readFileSync(file), originalBytes);
  assert.deepEqual(ledger.list(), tasksBefore);
  assert.deepEqual(ledger.outbox.listAll(), announcementsBefore);
  assert.equal(ledger.ledgerSeq, sequenceBefore);
  assert.equal(
    ledger.outbox.enqueue({
      sourceRefs: [firstRef],
      payload: { speech: 'dup after writeTemp failure' },
      idempotencyKey: 'key-write-temp',
      atMs: 499,
    }).announceId,
    keyedAnnounceId,
  );
  assert.ok(readdirSync(dir).every((name) => !name.includes('.compact.') || !name.endsWith('.tmp')));
  assert.ok(readFileSync(`${file}.lock`).byteLength > 0);
  assert.throws(() => FileBackgroundTaskLedgerV2.open({
    file,
    processEpoch: 'write-temp-concurrent-open',
  }));

  const ref = ledger.create({
    taskId: 'after-failed-compact',
    query: 'still writable',
    source: SOURCE,
    silent: true,
    atMs: 500,
  });
  assert.equal(ref.taskId, 'after-failed-compact');
  assert.equal(ledger.ledgerSeq, sequenceBefore + 1);
  ledger.close();
  const reopened = openTracked(file, ledgers, {
    processEpoch: 'write-temp-reopened',
    autoCompact: { enabled: false },
  });
  assert.equal(reopened.get('after-failed-compact')?.taskId, 'after-failed-compact');
  assert.equal(reopened.ledgerSeq, sequenceBefore + 1);
});

test('compact renameSync failure preserves WAL, memory, lock, and writability', (t) => {
  const { dir, file, ledgers } = setUp(t);
  const initial = openTracked(file, ledgers, { processEpoch: 'rename-failure' });
  let firstRef: AttemptRef | undefined;
  for (let index = 0; index < 4; index += 1) {
    const ref = recordCompletedTask(initial, `task-${index}`, 10 + index * 10);
    if (index === 0) firstRef = ref;
  }
  assert.ok(firstRef !== undefined);
  const keyedAnnounceId = enqueueFor(initial, [firstRef], 'rename-keyed', 90, 'key-rename');
  initial.close();

  const originalBytes = readFileSync(file);
  const io: LedgerV2Io = {
    renameSync() {
      throw new Error('EACCES');
    },
  };
  const ledger = openTracked(file, ledgers, { processEpoch: 'rename-failure', io });
  const tasksBefore = ledger.list();
  const announcementsBefore = ledger.outbox.listAll();
  const sequenceBefore = ledger.ledgerSeq;

  assert.throws(() => ledger.compact(), /EACCES/);
  assert.deepEqual(readFileSync(file), originalBytes);
  assert.deepEqual(ledger.list(), tasksBefore);
  assert.deepEqual(ledger.outbox.listAll(), announcementsBefore);
  assert.equal(ledger.ledgerSeq, sequenceBefore);
  assert.equal(
    ledger.outbox.enqueue({
      sourceRefs: [firstRef],
      payload: { speech: 'dup after rename failure' },
      idempotencyKey: 'key-rename',
      atMs: 499,
    }).announceId,
    keyedAnnounceId,
  );
  assert.ok(readdirSync(dir).every((name) => !name.includes('.compact.') || !name.endsWith('.tmp')));
  assert.ok(readFileSync(`${file}.lock`).byteLength > 0);
  assert.throws(() => FileBackgroundTaskLedgerV2.open({
    file,
    processEpoch: 'rename-concurrent-open',
  }));

  const ref = ledger.create({
    taskId: 'after-failed-rename',
    query: 'still writable',
    source: SOURCE,
    silent: true,
    atMs: 500,
  });
  assert.equal(ref.taskId, 'after-failed-rename');
  assert.equal(ledger.ledgerSeq, sequenceBefore + 1);
  ledger.close();
  const reopened = openTracked(file, ledgers, {
    processEpoch: 'rename-reopened',
    autoCompact: { enabled: false },
  });
  assert.equal(reopened.get('after-failed-rename')?.taskId, 'after-failed-rename');
  assert.equal(reopened.ledgerSeq, sequenceBefore + 1);
});

test('compact rejects calls after close and when ledger is readOnly', (t) => {
  const { dir, file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'compact-after-close' });
  ledger.close();
  assert.throws(() => ledger.compact());

  const readOnlyFile = join(dir, 'readonly.jsonl');
  const roLedger = openTracked(readOnlyFile, ledgers, {
    processEpoch: 'compact-readonly',
    io: {
      appendFileSync() {
        throw new Error('disk full');
      },
      truncateSync() {
        throw new Error('truncate failed');
      },
    },
  });
  assert.throws(() => roLedger.create({
    taskId: 'trigger-readonly',
    query: 'fail',
    source: SOURCE,
    silent: true,
    atMs: 1,
  }), /disk full/);
  assert.throws(() => roLedger.compact(), /read-only/i);
});

test('open auto-compacts after the event threshold and retains live and pending state', (t) => {
  const { file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'auto-events' });

  for (let index = 0; index < 6; index += 1) {
    const ref = recordCompletedTask(ledger, `completed-${index}`, 100 + index * 10);
    const announceId = enqueueFor(ledger, [ref], `completed-announcement-${index}`, 104 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 105 + index * 10);
  }
  const pendingRef = recordCompletedTask(ledger, 'pending-live', 300);
  enqueueFor(ledger, [pendingRef], 'pending-live-announcement', 304);
  const activeRef = ledger.create({
    taskId: 'active-live',
    query: 'active',
    source: SOURCE,
    silent: true,
    atMs: 310,
  });
  ledger.start(activeRef.taskId, activeRef.attemptId, 311);

  const nextSeqBefore = ledger.ledgerSeq;
  ledger.close();
  const reopened = openTracked(file, ledgers, {
    processEpoch: 'auto-events-reopened',
    autoCompact: { maxEvents: 5 },
  });

  const rows = lineEvents(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.type, 'ledger.snapshot');
  assert.equal(rows[0]?.schema, 2);
  assert.ok(Number(rows[0]?.ledgerSeq) > 1);
  assert.equal(rows[0]?.ledgerSeq, nextSeqBefore);
  assert.equal(reopened.ledgerSeq, nextSeqBefore + 1);
  assert.ok(!taskIds(reopened.list()).includes('completed-0'));
  assert.ok(taskIds(reopened.list()).includes('pending-live'));
  assert.ok(taskIds(reopened.list()).includes('active-live'));
  assert.equal(reopened.outbox.listPending().length, 1);
});

test('open auto-compacts when maxBytes is exceeded', (t) => {
  const { file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'auto-bytes' });

  for (let index = 0; index < 5; index += 1) {
    const ref = recordCompletedTask(ledger, `byte-task-${index}`, 100 + index * 10);
    const announceId = enqueueFor(ledger, [ref], `byte-announcement-${index}`, 104 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 105 + index * 10);
  }
  ledger.close();

  const reopened = openTracked(file, ledgers, {
    processEpoch: 'auto-bytes-reopened',
    autoCompact: { maxBytes: 256, maxEvents: 0 },
  });
  const rows = lineEvents(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.type, 'ledger.snapshot');
  assert.ok(reopened.ledgerSeq > 1);
});

test('open honors autoCompact enabled false', (t) => {
  const { file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'auto-disabled' });

  for (let index = 0; index < 4; index += 1) {
    const ref = recordCompletedTask(ledger, `disabled-${index}`, 100 + index * 10);
    const announceId = enqueueFor(ledger, [ref], `disabled-announcement-${index}`, 104 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 105 + index * 10);
  }
  ledger.close();

  const before = readFileSync(file);
  openTracked(file, ledgers, {
    processEpoch: 'auto-disabled-reopened',
    autoCompact: { enabled: false, maxEvents: 1, maxBytes: 1 },
  });
  assert.deepEqual(readFileSync(file), before);
});

test('open logs auto-compaction failures and keeps the replayed ledger writable', (t) => {
  const { file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'auto-failure' });

  for (let index = 0; index < 5; index += 1) {
    const ref = recordCompletedTask(ledger, `failure-${index}`, 100 + index * 10);
    const announceId = enqueueFor(ledger, [ref], `failure-announcement-${index}`, 104 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 105 + index * 10);
  }
  ledger.close();

  const originalBytes = readFileSync(file);
  const expectedLedger = openTracked(file, ledgers, {
    processEpoch: 'auto-failure-reference',
    autoCompact: { enabled: false },
  });
  const expectedTasks = expectedLedger.list();
  const expectedAnnouncements = expectedLedger.outbox.listAll();
  const expectedSequence = expectedLedger.ledgerSeq;
  expectedLedger.close();

  const logged: string[] = [];
  const io: LedgerV2Io = {
    renameSync() {
      throw new Error('EACCES');
    },
  };
  const reopened = openTracked(file, ledgers, {
    processEpoch: 'auto-failure-reopened',
    io,
    log(line) {
      logged.push(line);
    },
    autoCompact: { maxEvents: 1 },
  });

  assert.deepEqual(readFileSync(file), originalBytes);
  assert.deepEqual(reopened.list(), expectedTasks);
  assert.deepEqual(reopened.outbox.listAll(), expectedAnnouncements);
  assert.equal(reopened.ledgerSeq, expectedSequence);
  assert.ok(logged.some((line) => line.includes('EACCES')));

  const ref = reopened.create({
    taskId: 'after-auto-failure',
    query: 'still writable',
    source: SOURCE,
    silent: true,
    atMs: 1_000,
  });
  assert.equal(ref.taskId, 'after-auto-failure');
  assert.equal(reopened.ledgerSeq, expectedSequence + 1);
});

test('open enforces strict > thresholds, 0=disabled, forwards retain options, and rejects invalid autoCompact options', (t) => {
  const { file, ledgers } = setUp(t);
  const ledger = openTracked(file, ledgers, { processEpoch: 'auto-boundaries' });

  for (let index = 0; index < 4; index += 1) {
    const ref = recordCompletedTask(ledger, `bound-${index}`, 100 + index * 10);
    const announceId = enqueueFor(ledger, [ref], `bound-announcement-${index}`, 104 + index * 10);
    ledger.outbox.recordAttempt(announceId, { kind: 'spoken' }, 105 + index * 10);
  }
  ledger.close();

  const originalBytes = readFileSync(file);
  const exactEventCount = lineEvents(file).length;
  const exactByteSize = originalBytes.byteLength;

  // 0 disables each dimension; neither maxEvents=0 nor maxBytes=0 triggers compaction.
  const disabledBoth = openTracked(file, ledgers, {
    processEpoch: 'auto-zero-disabled',
    autoCompact: { maxEvents: 0, maxBytes: 0 },
  });
  assert.deepEqual(readFileSync(file), originalBytes);
  disabledBoth.close();

  // Exact equality at threshold must NOT trigger compaction (strict >).
  const atBoundary = openTracked(file, ledgers, {
    processEpoch: 'auto-exact-boundary',
    autoCompact: { maxEvents: exactEventCount, maxBytes: exactByteSize },
  });
  assert.deepEqual(readFileSync(file), originalBytes);
  atBoundary.close();

  // Invalid autoCompact options fail fast and release the single-writer lock.
  for (const invalid of [
    { maxBytes: -1 },
    { maxEvents: 1.5 },
    { retainCompletedTasks: -1, maxEvents: 1 },
    { retainContinuableRefs: 2.5, maxEvents: 1 },
    { retainTerminalAnnouncements: -1, maxEvents: 1 },
    { atMs: Number.NaN, maxEvents: 1 },
  ]) {
    assert.throws(() => FileBackgroundTaskLedgerV2.open({
      file,
      processEpoch: 'auto-invalid',
      autoCompact: invalid,
    }));
  }

  // Forwarding CompactLedgerV2Options retains the requested terminal tasks and announcements.
  const forwarded = openTracked(file, ledgers, {
    processEpoch: 'auto-forward-retain',
    autoCompact: {
      maxEvents: exactEventCount - 1,
      maxBytes: 0,
      retainCompletedTasks: 2,
      retainTerminalAnnouncements: 1,
      atMs: 9_999,
    },
  });
  const rows = lineEvents(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.type, 'ledger.snapshot');
  assert.equal((rows[0]?.payload as Record<string, unknown>)?.atMs, 9_999);
  assert.equal(forwarded.outbox.listAll().length, 1);
  // bound-3 is mandatory via the retained terminal announcement; retainCompletedTasks=2 adds bound-2 & bound-1.
  assert.deepEqual(taskIds(forwarded.list()), ['bound-1', 'bound-2', 'bound-3']);
});
