import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  AnnouncementIdempotencyConflictError,
  InMemoryAnnouncementOutbox,
  type PersistedAnnouncement,
} from '../src/announcement-outbox.ts';
import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import {
  AnnouncementIdempotencyConflictError as LedgerAnnouncementIdempotencyConflictError,
  FileBackgroundTaskLedgerV2,
  type RecordResultV2Outcome,
} from '../src/background-task-ledger-v2.ts';
import {
  enqueueWithConflictScope,
  recordResultWithConflictScope,
  scopedIdempotencyKey,
} from '../src/ledger-spontaneous-bridge.ts';
import type { AnnounceMeta } from '../src/providers.ts';
import { attemptRefKey } from '../src/task-identity.ts';

interface LedgerFixture {
  readonly directory: string;
  readonly file: string;
  ledger: FileBackgroundTaskLedgerV2;
}

function createLedgerFixture(
  t: TestContext,
  processEpoch = 'tb-s4-process',
): LedgerFixture {
  const directory = mkdtempSync(join(tmpdir(), 'tb-s4-'));
  const file = join(directory, 'ledger.jsonl');
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch });
  const fixture: LedgerFixture = { directory, file, ledger };

  t.after(() => {
    try {
      fixture.ledger.close();
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  return fixture;
}

function createRunningTask(
  ledger: FileBackgroundTaskLedgerV2,
  query: string,
): { taskId: string; attemptId: string } {
  const task = ledger.create({
    query,
    source: 'tool_call',
    silent: false,
  });
  ledger.start(task.taskId, task.attemptId);
  return task;
}

function taskResult(attemptId: string, status: 'completed' | 'failed') {
  return {
    attemptId,
    status,
    summary: `summary-${status}`,
    speech: `speech-${status}`,
    query: `query-${status}`,
  };
}

function recordOptions(idempotencyKey: string) {
  return {
    idempotencyKey,
    enqueue: true,
    atMs: 100,
  };
}

function expectRecordedAnnouncement(outcome: RecordResultV2Outcome): PersistedAnnouncement {
  assert.equal(outcome.outcome, 'recorded');
  if (outcome.outcome !== 'recorded' || outcome.announcement === undefined) {
    assert.fail('Expected recorded outcome with announcement');
  }
  return outcome.announcement;
}

function thrownBy(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  assert.fail('Expected the operation to throw');
}

function walBytes(file: string): Buffer {
  return readFileSync(file);
}

test('TB-E3.1a in-memory and file outboxes use source-set idempotency and reject cross-source keys atomically', (t) => {
  assert.equal(
    LedgerAnnouncementIdempotencyConflictError,
    AnnouncementIdempotencyConflictError,
  );

  const sourceA = { taskId: 'task-a', attemptId: 'attempt-a' };
  const sourceB = { taskId: 'task-b', attemptId: 'attempt-b' };
  const sourceC = { taskId: 'task-c', attemptId: 'attempt-c' };

  const inMemory = new InMemoryAnnouncementOutbox();

  const singleSourceFirst = inMemory.enqueue({
    sourceRefs: [sourceA],
    payload: { speech: 'single-source-first' },
    idempotencyKey: 'k-single',
    atMs: 1,
  });
  const singleSourceReplay = inMemory.enqueue({
    sourceRefs: [sourceA],
    payload: { speech: 'single-source-replay' },
    idempotencyKey: 'k-single',
    atMs: 2,
  });

  assert.equal(singleSourceReplay.announceId, singleSourceFirst.announceId);
  assert.equal(inMemory.listAll().length, 1);
  assert.equal(inMemory.listAll()[0]?.payload.speech, 'single-source-first');

  const pairFirst = inMemory.enqueue({
    sourceRefs: [sourceA, sourceB],
    payload: { speech: 'pair-first' },
    idempotencyKey: 'k-pair',
    atMs: 3,
  });
  const pairReplay = inMemory.enqueue({
    sourceRefs: [sourceB, sourceA],
    payload: { speech: 'pair-replay' },
    idempotencyKey: 'k-pair',
    atMs: 4,
  });

  assert.equal(pairReplay.announceId, pairFirst.announceId);
  assert.equal(inMemory.listAll().length, 2);
  assert.equal(
    inMemory.listAll().find((item) => item.announceId === pairFirst.announceId)?.payload.speech,
    'pair-first',
  );

  const inMemoryFirst = inMemory.enqueue({
    sourceRefs: [sourceA],
    payload: { speech: 'A' },
    idempotencyKey: 'k1',
    atMs: 5,
  });
  const inMemoryConflict = thrownBy(() =>
    inMemory.enqueue({
      sourceRefs: [sourceB],
      payload: { speech: 'B' },
      idempotencyKey: 'k1',
      atMs: 6,
    }),
  );

  assert.ok(inMemoryConflict instanceof AnnouncementIdempotencyConflictError);
  assert.equal(inMemoryConflict.idempotencyKey, 'k1');
  assert.equal(inMemoryConflict.existingAnnounceId, inMemoryFirst.announceId);
  assert.equal(inMemory.listAll().length, 3);

  // Set equality edge cases: partial overlap / subset rejected, duplicate refs & empty sets match.
  const subsetConflict = thrownBy(() =>
    inMemory.enqueue({
      sourceRefs: [sourceA],
      payload: { speech: 'subset-conflict' },
      idempotencyKey: 'k-pair',
      atMs: 6,
    }),
  );
  assert.ok(subsetConflict instanceof AnnouncementIdempotencyConflictError);
  const supersetConflict = thrownBy(() =>
    inMemory.enqueue({
      sourceRefs: [sourceA, sourceB],
      payload: { speech: 'superset-conflict' },
      idempotencyKey: 'k-single',
      atMs: 6,
    }),
  );
  assert.ok(supersetConflict instanceof AnnouncementIdempotencyConflictError);
  const dupReplay = inMemory.enqueue({
    sourceRefs: [sourceA, sourceA],
    payload: { speech: 'dup-replay' },
    idempotencyKey: 'k-single',
    atMs: 6,
  });
  assert.equal(dupReplay.announceId, singleSourceFirst.announceId);
  const emptyFirst = inMemory.enqueue({
    sourceRefs: [],
    payload: { speech: 'empty-first' },
    idempotencyKey: 'k-empty',
    atMs: 6,
  });
  const emptyReplay = inMemory.enqueue({
    sourceRefs: [],
    payload: { speech: 'empty-replay' },
    idempotencyKey: 'k-empty',
    atMs: 6,
  });
  assert.equal(emptyReplay.announceId, emptyFirst.announceId);
  const emptyVsNonEmpty = thrownBy(() =>
    inMemory.enqueue({
      sourceRefs: [sourceA],
      payload: { speech: 'non-empty' },
      idempotencyKey: 'k-empty',
      atMs: 6,
    }),
  );
  assert.ok(emptyVsNonEmpty instanceof AnnouncementIdempotencyConflictError);

  const fixture = createLedgerFixture(t);
  const ledgerOutbox = fixture.ledger.outbox;

  const ledgerSingleFirst = ledgerOutbox.enqueue({
    sourceRefs: [sourceA],
    payload: { speech: 'ledger-single-first' },
    idempotencyKey: 'k-ledger-single',
    atMs: 7,
  });
  const ledgerSingleReplay = ledgerOutbox.enqueue({
    sourceRefs: [sourceA],
    payload: { speech: 'ledger-single-replay' },
    idempotencyKey: 'k-ledger-single',
    atMs: 8,
  });

  assert.equal(ledgerSingleReplay.announceId, ledgerSingleFirst.announceId);
  assert.equal(ledgerOutbox.listAll().length, 1);
  assert.equal(ledgerOutbox.listAll()[0]?.payload.speech, 'ledger-single-first');

  const ledgerPairFirst = ledgerOutbox.enqueue({
    sourceRefs: [sourceA, sourceB],
    payload: { speech: 'ledger-pair-first' },
    idempotencyKey: 'k-ledger-pair',
    atMs: 9,
  });
  const ledgerPairReplay = ledgerOutbox.enqueue({
    sourceRefs: [sourceB, sourceA],
    payload: { speech: 'ledger-pair-replay' },
    idempotencyKey: 'k-ledger-pair',
    atMs: 10,
  });

  assert.equal(ledgerPairReplay.announceId, ledgerPairFirst.announceId);
  assert.equal(ledgerOutbox.listAll().length, 2);
  assert.equal(
    ledgerOutbox.listAll().find((item) => item.announceId === ledgerPairFirst.announceId)?.payload
      .speech,
    'ledger-pair-first',
  );

  const ledgerFirst = ledgerOutbox.enqueue({
    sourceRefs: [sourceA],
    payload: { speech: 'ledger-A' },
    idempotencyKey: 'k1',
    atMs: 11,
  });
  const seqBeforeConflict = fixture.ledger.ledgerSeq;
  const bytesBeforeConflict = walBytes(fixture.file);
  const ledgerConflict = thrownBy(() =>
    ledgerOutbox.enqueue({
      sourceRefs: [sourceC],
      payload: { speech: 'ledger-C' },
      idempotencyKey: 'k1',
      atMs: 12,
    }),
  );

  assert.ok(ledgerConflict instanceof AnnouncementIdempotencyConflictError);
  assert.equal(ledgerConflict.idempotencyKey, 'k1');
  assert.equal(ledgerConflict.existingAnnounceId, ledgerFirst.announceId);
  assert.equal(fixture.ledger.ledgerSeq, seqBeforeConflict);
  assert.equal(walBytes(fixture.file).byteLength, bytesBeforeConflict.byteLength);
  assert.deepEqual(walBytes(fixture.file), bytesBeforeConflict);
});

test('TB-E3.1b recordResult replays same-source results, reuses existing announcements, and rejects cross-task conflicts atomically', (t) => {
  const fixture = createLedgerFixture(t);
  const task = createRunningTask(fixture.ledger, 'same-source');

  const firstAnnouncement = expectRecordedAnnouncement(
    fixture.ledger.recordResult(
      task.taskId,
      task.attemptId,
      taskResult(task.attemptId, 'completed'),
      recordOptions('k-same'),
    ),
  );
  const seqAfterFirst = fixture.ledger.ledgerSeq;
  const bytesAfterFirst = walBytes(fixture.file);

  const replayAnnouncement = expectRecordedAnnouncement(
    fixture.ledger.recordResult(
      task.taskId,
      task.attemptId,
      taskResult(task.attemptId, 'completed'),
      recordOptions('k-same'),
    ),
  );

  assert.equal(replayAnnouncement.announceId, firstAnnouncement.announceId);
  assert.equal(fixture.ledger.ledgerSeq, seqAfterFirst);
  assert.equal(walBytes(fixture.file).byteLength, bytesAfterFirst.byteLength);
  assert.deepEqual(walBytes(fixture.file), bytesAfterFirst);
  assert.equal(fixture.ledger.outbox.listAll().length, 1);

  const statusConflict = thrownBy(() =>
    fixture.ledger.recordResult(
      task.taskId,
      task.attemptId,
      taskResult(task.attemptId, 'failed'),
      recordOptions('k-same'),
    ),
  );
  assert.ok(statusConflict instanceof Error);
  assert.match(statusConflict.message, /cannot change settled status/);
  assert.equal(fixture.ledger.ledgerSeq, seqAfterFirst);
  assert.deepEqual(walBytes(fixture.file), bytesAfterFirst);
  assert.equal(fixture.ledger.get(task.taskId)?.attempts[0]?.result?.status, 'completed');

  const runningTask = createRunningTask(fixture.ledger, 'existing-announcement');
  const existingAnnouncement = fixture.ledger.outbox.enqueue({
    sourceRefs: [{ taskId: runningTask.taskId, attemptId: runningTask.attemptId }],
    payload: { speech: 'already-announced' },
    idempotencyKey: 'k-existing',
    atMs: 20,
  });
  const reusedAnnouncement = expectRecordedAnnouncement(
    fixture.ledger.recordResult(
      runningTask.taskId,
      runningTask.attemptId,
      taskResult(runningTask.attemptId, 'completed'),
      recordOptions('k-existing'),
    ),
  );

  assert.equal(reusedAnnouncement.announceId, existingAnnouncement.announceId);
  assert.equal(fixture.ledger.outbox.listAll().length, 2);
  assert.equal(fixture.ledger.get(runningTask.taskId)?.attempts[0]?.state, 'completed');
  assert.equal(fixture.ledger.get(runningTask.taskId)?.attempts[0]?.result?.status, 'completed');

  const task1 = createRunningTask(fixture.ledger, 'cross-task-owner');
  const task2 = createRunningTask(fixture.ledger, 'cross-task-conflict');

  fixture.ledger.recordResult(
    task1.taskId,
    task1.attemptId,
    taskResult(task1.attemptId, 'completed'),
    recordOptions('k-cross'),
  );

  const seqBeforeConflict = fixture.ledger.ledgerSeq;
  const bytesBeforeConflict = walBytes(fixture.file);
  const crossTaskConflict = thrownBy(() =>
    fixture.ledger.recordResult(
      task2.taskId,
      task2.attemptId,
      taskResult(task2.attemptId, 'completed'),
      recordOptions('k-cross'),
    ),
  );

  assert.ok(crossTaskConflict instanceof AnnouncementIdempotencyConflictError);
  assert.equal(crossTaskConflict.idempotencyKey, 'k-cross');
  assert.equal(fixture.ledger.ledgerSeq, seqBeforeConflict);
  assert.equal(walBytes(fixture.file).byteLength, bytesBeforeConflict.byteLength);
  assert.deepEqual(walBytes(fixture.file), bytesBeforeConflict);
  assert.equal(fixture.ledger.get(task2.taskId)?.attempts[0]?.state, 'running');

  fixture.ledger.close();
  fixture.ledger = FileBackgroundTaskLedgerV2.open({
    file: fixture.file,
    processEpoch: 'tb-s4-process',
  });

  assert.equal(fixture.ledger.get(task2.taskId)?.attempts[0]?.state, 'running');
});

test('TB-E3.2 scoped keys are deterministic and conflict-scope helpers preserve bare keys, isolate conflicts, and propagate I/O errors', (t) => {
  const firstRef = { taskId: 't1', attemptId: 'a1' };
  const secondRef = { taskId: 't2', attemptId: 'a2' };
  const inverseOrder = [secondRef, firstRef];
  const forwardOrder = [firstRef, secondRef];

  const sortedRefKeys = [attemptRefKey(firstRef), attemptRefKey(secondRef)].sort();
  const expectedScopedKey = `n1#${sortedRefKeys.join('|')}`;

  assert.equal(expectedScopedKey, 'n1#["t1","a1"]|["t2","a2"]');
  assert.equal(scopedIdempotencyKey('n1', inverseOrder), 'n1#["t1","a1"]|["t2","a2"]');
  assert.equal(scopedIdempotencyKey('n1', forwardOrder), 'n1#["t1","a1"]|["t2","a2"]');
  assert.equal(scopedIdempotencyKey('n1', [firstRef, firstRef, secondRef]), 'n1#["t1","a1"]|["t2","a2"]');
  assert.equal(scopedIdempotencyKey('n1', []), 'n1');

  const fixture = createLedgerFixture(t);
  const bareTask = createRunningTask(fixture.ledger, 'bare-key');
  const bareAnnouncement = expectRecordedAnnouncement(
    recordResultWithConflictScope(
      fixture.ledger,
      bareTask.taskId,
      bareTask.attemptId,
      taskResult(bareTask.attemptId, 'completed'),
      recordOptions('k-bare'),
    ),
  );
  assert.equal(bareAnnouncement.idempotencyKey, 'k-bare');

  const task1 = createRunningTask(fixture.ledger, 'scoped-owner');
  const task2 = createRunningTask(fixture.ledger, 'scoped-replay');

  const firstScopedAnnouncement = expectRecordedAnnouncement(
    recordResultWithConflictScope(
      fixture.ledger,
      task1.taskId,
      task1.attemptId,
      taskResult(task1.attemptId, 'completed'),
      recordOptions('k-scoped'),
    ),
  );
  const secondScopedAnnouncement = expectRecordedAnnouncement(
    recordResultWithConflictScope(
      fixture.ledger,
      task2.taskId,
      task2.attemptId,
      taskResult(task2.attemptId, 'completed'),
      recordOptions('k-scoped'),
    ),
  );
  const replayedScopedAnnouncement = expectRecordedAnnouncement(
    recordResultWithConflictScope(
      fixture.ledger,
      task2.taskId,
      task2.attemptId,
      taskResult(task2.attemptId, 'completed'),
      recordOptions('k-scoped'),
    ),
  );

  const task2ScopedKey = scopedIdempotencyKey('k-scoped', [
    { taskId: task2.taskId, attemptId: task2.attemptId },
  ]);

  assert.equal(firstScopedAnnouncement.idempotencyKey, 'k-scoped');
  assert.equal(secondScopedAnnouncement.idempotencyKey, task2ScopedKey);
  assert.equal(replayedScopedAnnouncement.announceId, secondScopedAnnouncement.announceId);
  assert.equal(fixture.ledger.outbox.listAll().length, 3);

  const diskFull = new Error('disk full');
  let recordCalls = 0;
  const failingLedger = new Proxy(fixture.ledger, {
    get(target, property) {
      if (property === 'recordResult') {
        return () => {
          recordCalls += 1;
          throw diskFull;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const ioTask = createRunningTask(fixture.ledger, 'io-error');
  const ioError = thrownBy(() =>
    recordResultWithConflictScope(
      failingLedger,
      ioTask.taskId,
      ioTask.attemptId,
      taskResult(ioTask.attemptId, 'completed'),
      recordOptions('k-io'),
    ),
  );
  assert.equal(ioError, diskFull);
  assert.equal(recordCalls, 1);

  const outbox = new InMemoryAnnouncementOutbox();
  const outboxBare = enqueueWithConflictScope(outbox, {
    sourceRefs: [firstRef],
    payload: { speech: 'bare' },
    idempotencyKey: 'k-enqueue-bare',
    atMs: 30,
  });
  assert.equal(outboxBare.idempotencyKey, 'k-enqueue-bare');

  const outboxConflictOwner = outbox.enqueue({
    sourceRefs: [firstRef],
    payload: { speech: 'owner' },
    idempotencyKey: 'k-enqueue-cross',
    atMs: 31,
  });
  const outboxScoped = enqueueWithConflictScope(outbox, {
    sourceRefs: [secondRef],
    payload: { speech: 'scoped' },
    idempotencyKey: 'k-enqueue-cross',
    atMs: 32,
  });
  const outboxScopedReplay = enqueueWithConflictScope(outbox, {
    sourceRefs: [secondRef],
    payload: { speech: 'scoped-replay' },
    idempotencyKey: 'k-enqueue-cross',
    atMs: 33,
  });

  const expectedOutboxScopedKey = 'k-enqueue-cross#["t2","a2"]';
  assert.equal(outboxScoped.idempotencyKey, expectedOutboxScopedKey);
  assert.equal(outboxScopedReplay.announceId, outboxScoped.announceId);
  assert.notEqual(outboxScoped.announceId, outboxConflictOwner.announceId);
  assert.equal(outbox.listAll().length, 3);
});

test('TB-E3.2 two dispatched jobs sharing a host notice ID both settle and replay idempotently', (t) => {
  const fixture = createLedgerFixture(t, 'tb-s4-bus-process');
  const reports: Array<{ readonly taskId: string; readonly summary: string }> = [];
  const bus = new BackgroundTaskBus({
    runner: {
      async execute() {
        assert.fail('Dispatched jobs do not invoke the local runner');
      },
    },
    onReport: (report) => {
      reports.push({ taskId: report.taskId, summary: report.summary });
    },
    ledger: fixture.ledger,
    onLifecycle: () => {},
    log: () => {},
  });
  t.after(() => bus.dispose());

  const task1 = bus.adoptDispatched(
    { query: 'job-1 query', source: 'tool_call', turnNo: 1 },
    { asyncTargetId: 'job-1', asyncKind: 'job' },
  );
  const task2 = bus.adoptDispatched(
    { query: 'job-2 query', source: 'tool_call', turnNo: 1 },
    { asyncTargetId: 'job-2', asyncKind: 'job' },
  );

  const firstMeta: AnnounceMeta = {
    targetId: 'job-1',
    noticeId: 'shared-notice-1',
    status: 'completed',
    evidences: [
      {
        targetId: 'job-1',
        kind: 'job',
        sourceKind: 'tool-jobs',
        noticeId: 'shared-notice-1',
        isProgress: false,
        status: 'completed',
      },
    ],
  };

  bus.ingestExternalAnnouncement('任务一完成', 'calm', undefined, 'job-1', firstMeta);

  assert.equal(task1.state(), 'completed');
  assert.equal(reports.length, 1);
  assert.equal(fixture.ledger.outbox.listPending().length, 1);

  const secondMeta: AnnounceMeta = {
    targetId: 'job-2',
    noticeId: 'shared-notice-1',
    status: 'completed',
    evidences: [
      {
        targetId: 'job-2',
        kind: 'job',
        sourceKind: 'tool-jobs',
        noticeId: 'shared-notice-1',
        isProgress: false,
        status: 'completed',
      },
    ],
  };

  bus.ingestExternalAnnouncement('任务二完成', 'calm', undefined, 'job-2', secondMeta);

  assert.equal(task2.state(), 'completed');
  assert.equal(fixture.ledger.get(task2.taskId)?.attempts[0]?.state, 'completed');
  assert.equal(fixture.ledger.outbox.listPending().length, 2);
  assert.equal(reports.length, 2);
  assert.deepEqual(
    reports.map((report) => report.taskId),
    [task1.taskId, task2.taskId],
  );

  bus.ingestExternalAnnouncement('任务二完成', 'calm', undefined, 'job-2', secondMeta);
  assert.equal(fixture.ledger.outbox.listPending().length, 2);
  assert.equal(reports.length, 2);
});
