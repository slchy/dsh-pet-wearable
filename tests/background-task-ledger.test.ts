import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, existsSync, fstatSync, mkdtempSync, readFileSync, rmSync,
  statSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

import { AnnounceStore } from '../src/announce-store.ts';
import type {
  BackgroundTaskLedger, CreateTaskInput, HandoffInput, PersistedAttempt, PersistedBackgroundTask,
  PersistedResult, TaskLedgerEvent, TaskResultEnvelope,
} from '../src/background-task-ledger.ts';

type Ledger = BackgroundTaskLedger & { readonly processEpoch: string; close(): void };
type Identity = ReturnType<BackgroundTaskLedger['create']>;

interface LedgerRuntime {
  readonly PersistentTaskLedger: {
    open(options: { file: string; processEpoch: string }): Ledger;
  };
  readonly parseTaskResultEnvelope: (raw: string) => TaskResultEnvelope | null;
  readonly recoverPendingAnnouncements: (ledger: BackgroundTaskLedger, store: AnnounceStore | null) => number;
  readonly reduceTaskLedger: (events: readonly TaskLedgerEvent[]) => Readonly<Record<string, PersistedBackgroundTask>>;
}

interface Scratch {
  readonly file: string;
  readonly lock: string;
  readonly queue: string;
  readonly runtime: LedgerRuntime;
  open(epoch?: string): Ledger;
  close(ledger: Ledger): void;
  reopen(ledger: Ledger, epoch: string): Ledger;
}

function ledgerTest(name: string, run: (scratch: Scratch, context: TestContext) => void): void {
  test(name, async (context) => {
    const dir = mkdtempSync(join(tmpdir(), 'background-task-ledger-'));
    const opened = new Set<Ledger>();
    try {
      const runtime = await import('../src/background-task-ledger.ts') as unknown as LedgerRuntime;
      const file = join(dir, 'tasks.jsonl');
      const scratch: Scratch = {
        file,
        lock: `${file}.lock`,
        queue: join(dir, 'announce.jsonl'),
        runtime,
        open(epoch = 'epoch-1') {
          assert.equal(typeof runtime.PersistentTaskLedger, 'function', 'PersistentTaskLedger runtime export');
          assert.equal(typeof runtime.PersistentTaskLedger.open, 'function', 'PersistentTaskLedger.open runtime method');
          const ledger = runtime.PersistentTaskLedger.open({ file, processEpoch: epoch });
          opened.add(ledger);
          return ledger;
        },
        close(ledger) {
          ledger.close();
          opened.delete(ledger);
        },
        reopen(ledger, epoch) {
          // The prefix observed before close is what an abrupt exit leaves behind.
          const checkpoint = readFileSync(file);
          scratch.close(ledger);
          assert.deepEqual(readFileSync(file), checkpoint, 'close only releases the lock');
          return scratch.open(epoch);
        },
      };
      run(scratch, context);
    } finally {
      try {
        for (const ledger of [...opened].reverse()) ledger.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}

function eventLines(file: string): TaskLedgerEvent[] {
  const raw = readFileSync(file, 'utf8');
  assert.ok(raw.endsWith('\n'), 'each successfully appended event must end with a newline');
  return raw.trimEnd().split('\n').map((line) => JSON.parse(line) as TaskLedgerEvent);
}

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

function task(ledger: Ledger, taskId: string): PersistedBackgroundTask {
  return required(ledger.get(taskId));
}

function attempt(ledger: Ledger, ids: Identity): PersistedAttempt {
  return required(task(ledger, ids.taskId).attempts.find((entry) => entry.attemptId === ids.attemptId));
}

function create(ledger: Ledger, label: string, fields: Partial<CreateTaskInput> = {}): Identity {
  const input: CreateTaskInput = {
    taskId: `task-${label}`, attemptId: `attempt-${label}`, query: `查询 ${label}`,
    source: 'tool_call', silent: false, ...fields,
  };
  const ids = ledger.create(input);
  assert.deepEqual(ids, { taskId: input.taskId, attemptId: input.attemptId });
  return ids;
}

function start(ledger: Ledger, ids: Identity): void {
  ledger.start(ids.taskId, ids.attemptId);
}

function result(ids: Identity, summary: string, status: PersistedResult['status'] = 'completed'): PersistedResult {
  return { attemptId: ids.attemptId, status, summary };
}

function deliveryId(ids: Identity): string {
  return `${ids.taskId}:${ids.attemptId}`;
}

function complete(ledger: Ledger, ids: Identity, value: PersistedResult): void {
  assert.deepEqual(ledger.recordResult(ids.taskId, ids.attemptId, value), {
    outcome: 'recorded', deliveryId: deliveryId(ids),
  });
}

function assertNoEvent(s: Scratch, ledger: Ledger, action: () => void): void {
  const before = readFileSync(s.file);
  const view = structuredClone(ledger.list());
  action();
  assert.deepEqual(readFileSync(s.file), before);
  assert.deepEqual(ledger.list(), view);
}

// For rejected writes with no specified throw/no-op contract, assert their observable effect.
function refused(action: () => unknown): void {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof Error);
  }
}

function pendingIds(ledger: Ledger): string[] {
  return ledger.listPendingDeliveries().map(({ task, attempt, result, delivery }) => {
    assert.equal(attempt.attemptId, result.attemptId);
    assert.equal(delivery.attemptId, result.attemptId);
    assert.equal(delivery.state, 'pending');
    assert.equal(delivery.deliveryId, deliveryId({ taskId: task.taskId, attemptId: attempt.attemptId }));
    return delivery.deliveryId;
  }).sort();
}

function openQueue(s: Scratch, maxItems = 20): AnnounceStore {
  const store = AnnounceStore.open({ file: s.queue, maxItems });
  assert.ok(store);
  return store;
}

function recover(s: Scratch, ledger: Ledger, store: AnnounceStore | null): void {
  const { recoverPendingAnnouncements } = s.runtime;
  assert.equal(typeof recoverPendingAnnouncements, 'function', 'recoverPendingAnnouncements runtime export');
  recoverPendingAnnouncements(ledger, store);
}

const child: HandoffInput = {
  kind: 'continuable_subagent', asyncTargetId: 'child-21', childId: 'child-21', delegated: true,
  childLabel: '门牌查询', childCreatedAt: 1234, parentSessionId: 'parent-21', dshSessionId: 'dsh-21',
};

ledgerTest('lock is published complete after fsync and excludes a second writer', (s, t) => {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const { appendFileSync: append, fsyncSync: fsync, linkSync: link, writeFileSync: write } = fs;
  const flushed: Stats[] = [];
  const lockAtLink: unknown[] = [];
  const ledgerSizes: number[] = [];
  function noteFlush(stat: Stats): void {
    flushed.push(stat);
    const ledgerStat = existsSync(s.file) ? statSync(s.file) : undefined;
    if (ledgerStat && stat.ino === ledgerStat.ino && stat.dev === ledgerStat.dev) {
      ledgerSizes.push(stat.size);
    }
  }
  function noteFlushOption(target: Parameters<typeof write>[0], options: unknown): void {
    // Node's synchronous helpers also fsync internally when called with { flush: true }.
    if (options && typeof options === 'object' && 'flush' in options && options.flush === true) {
      noteFlush(typeof target === 'number' ? fstatSync(target) : statSync(target));
    }
  }
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    fsync(fd);
    noteFlush(fstatSync(fd));
  });
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    noteFlushOption(args[0], args[2]);
  });
  t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof append>) => {
    append(...args);
    noteFlushOption(args[0], args[2]);
  });
  t.mock.method(fs, 'linkSync', (from: Parameters<typeof link>[0], to: Parameters<typeof link>[1]) => {
    if (resolve(String(to)) === s.lock) {
      const stat = statSync(from);
      assert.equal(dirname(resolve(String(from))), dirname(s.lock));
      assert.ok(flushed.some((row) => row.ino === stat.ino && row.dev === stat.dev && row.size === stat.size));
      lockAtLink.push(JSON.parse(readFileSync(from, 'utf8')));
    }
    link(from, to);
  });
  syncBuiltinESMExports();
  let ledger: Ledger;
  try {
    ledger = s.open();
    const expected = { processEpoch: ledger.processEpoch, pid: process.pid, hostname: hostname() };
    assert.equal(ledger.processEpoch, 'epoch-1');
    assert.deepEqual(lockAtLink, [expected]);
    assert.deepEqual(JSON.parse(readFileSync(s.lock, 'utf8')), expected);
    ledgerSizes.length = 0;
    create(ledger, 'held');
    assert.equal(ledgerSizes.at(-1), statSync(s.file).size, 'create must fsync the full append before returning');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  const lockBefore = readFileSync(s.lock);
  assert.throws(() => s.open('same-process-contender'));
  assert.throws(() => s.open(ledger.processEpoch));
  const competitor = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    const [url, file] = process.argv.slice(1);
    const { PersistentTaskLedger } = await import(url);
    assert.equal(typeof PersistentTaskLedger, 'function');
    assert.equal(typeof PersistentTaskLedger.open, 'function');
    let second;
    try { second = PersistentTaskLedger.open({ file, processEpoch: 'other-process' }); }
    catch (error) { assert.ok(error instanceof Error); process.stdout.write('lock refused'); }
    if (second) { second.close(); assert.fail('second writer opened'); }
  `, new URL('../src/background-task-ledger.ts', import.meta.url).href, s.file], {
    encoding: 'utf8', timeout: 30_000,
  });
  assert.ifError(competitor.error);
  assert.equal(competitor.status, 0, competitor.stderr);
  assert.equal(competitor.stdout, 'lock refused');
  assert.deepEqual(readFileSync(s.lock), lockBefore);
  assert.equal(s.reopen(ledger, 'new-owner').list().length, 1);
});

ledgerTest('close releases only its epoch and existing stale or malformed locks require removal', (s) => {
  const ledger = s.open();
  create(ledger, 'retained');
  s.close(ledger);
  assert.equal(existsSync(s.lock), false);

  const owner = s.open('owner');
  unlinkSync(s.lock);
  const foreign = JSON.stringify({ processEpoch: 'foreign-epoch', pid: 2147483647, hostname: hostname() });
  const ledgerBefore = readFileSync(s.file);
  writeFileSync(s.lock, foreign);
  s.close(owner);
  assert.equal(readFileSync(s.lock, 'utf8'), foreign, 'close must preserve the replacement lock');
  for (const occupied of [foreign, '{partial-lock']) {
    writeFileSync(s.lock, occupied);
    assert.throws(() => s.open('contender'));
    assert.equal(readFileSync(s.lock, 'utf8'), occupied);
    assert.deepEqual(readFileSync(s.file), ledgerBefore);
  }
  unlinkSync(s.lock); // Simulate the operator removing a lock from a dead process.
  assert.equal(s.open('manual-recovery').list().length, 1);
});

ledgerTest('replay ignores an unterminated tail and remains appendable on the next write', (s) => {
  const writer = s.open();
  const first = create(writer, 'whole');
  const before = structuredClone(attempt(writer, first));
  s.close(writer);
  appendFileSync(s.file, '{"schema":1,"ledgerSeq":');

  const recovered = s.open('epoch-2');
  assert.deepEqual(recovered.list().map(({ taskId }) => taskId), [first.taskId]);
  assert.deepEqual(attempt(recovered, first), before);
  const second = create(recovered, 'after-tail');
  const again = s.reopen(recovered, 'epoch-3');
  assert.deepEqual(again.list().map(({ taskId }) => taskId).sort(), [first.taskId, second.taskId].sort());
  assert.deepEqual(eventLines(s.file).map(({ type }) => type), ['task.created', 'task.created']);
});

ledgerTest('open rejects bad complete rows, bad schema, duplicate or reversed seq and illegal transitions', (s) => {
  const writer = s.open();
  const ids = create(writer, 'valid');
  start(writer, ids);
  s.close(writer);
  const good = readFileSync(s.file, 'utf8');
  const [created, started] = eventLines(s.file);
  assert.ok(created && started);
  const invalidFiles = [
    ['invalid JSON followed by a valid row', `${JSON.stringify(created)}\n{broken\n${JSON.stringify(started)}\n`],
    ['schema', `${JSON.stringify({ ...created, schema: 42 })}\n`],
    ['duplicate seq', `${JSON.stringify(created)}\n${JSON.stringify({ ...started, ledgerSeq: created.ledgerSeq })}\n`],
    ['reversed seq', `${JSON.stringify({ ...created, ledgerSeq: started.ledgerSeq })}\n${JSON.stringify({ ...started, ledgerSeq: created.ledgerSeq })}\n`],
    ['illegal second start', `${good}${JSON.stringify({ ...started, ledgerSeq: started.ledgerSeq + 1 })}\n`],
  ] as const;
  for (const [label, bytes] of invalidFiles) {
    writeFileSync(s.file, bytes);
    assert.throws(() => s.open('must-fail'), label);
    assert.equal(readFileSync(s.file, 'utf8'), bytes, `${label}: preserve the log`);
    assert.equal(existsSync(s.lock), false, `${label}: failed opening releases its own lock`);
  }
  writeFileSync(s.file, good);
  assert.equal(attempt(s.open('valid-again'), ids).state, 'running');
});

ledgerTest('failed append leaves the view and bytes intact and does not consume a sequence', (s, t) => {
  const ledger = s.open();
  const ids = create(ledger, 'write-failure');
  const first = required(eventLines(s.file)[0]);
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const { appendFileSync: append, writeFileSync: writeFile, writeSync: write } = fs;
  const fileStat = statSync(s.file);
  const failure = Object.assign(new Error('injected ledger append failure'), { code: 'ENOSPC' });
  let failures = 0;
  function failLedgerWrite(target: unknown): void {
    const fd = typeof target === 'number' ? fstatSync(target) : undefined;
    if (String(target) === s.file || (fd && fd.ino === fileStat.ino && fd.dev === fileStat.dev)) {
      failures += 1;
      throw failure;
    }
  }
  t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof append>) => {
    failLedgerWrite(args[0]);
    return append(...args);
  });
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFile>) => {
    failLedgerWrite(args[0]);
    return writeFile(...args);
  });
  t.mock.method(fs, 'writeSync', (fd: number, ...args: unknown[]) => {
    failLedgerWrite(fd);
    return Reflect.apply(write, fs, [fd, ...args]);
  });
  syncBuiltinESMExports();
  try {
    assertNoEvent(s, ledger, () => assert.throws(() => start(ledger, ids)));
    assert.ok(failures > 0, 'the real append must reach the injected write failure');
    assert.equal(attempt(ledger, ids).state, 'queued');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  start(ledger, ids);
  assert.deepEqual(eventLines(s.file).map(({ ledgerSeq }) => ledgerSeq), [first.ledgerSeq, first.ledgerSeq + 1]);
  assert.equal(attempt(s.reopen(ledger, 'after-repair'), ids).state, 'running');
});

ledgerTest('create, start, handoff and result durably advance one event at a time', (s) => {
  const ledger = s.open();
  const ids = create(ledger, 'atomic', { dshSessionId: child.dshSessionId });
  assert.equal(attempt(ledger, ids).state, 'queued');
  assert.equal(task(ledger, ids.taskId).activeAttemptId, ids.attemptId);
  assert.equal(task(ledger, ids.taskId).dshSessionId, child.dshSessionId);
  assert.deepEqual(eventLines(s.file).map(({ type }) => type), ['task.created']);
  start(ledger, ids);
  assert.equal(attempt(ledger, ids).state, 'running');
  assert.equal(eventLines(s.file).length, 2);
  ledger.bindHandoff(ids.taskId, ids.attemptId, child);
  assert.equal(attempt(ledger, ids).state, 'running');
  assert.equal(attempt(ledger, ids).asyncTargetId, child.asyncTargetId);
  assert.equal(attempt(ledger, ids).delegated, true);
  assert.deepEqual(pendingIds(ledger), []);
  assert.equal(eventLines(s.file).length, 3);

  const value: PersistedResult = {
    ...result(ids, '查到门牌'), verbatim: '门牌是 2107。', speech: '已经查到门牌。',
    query: '门牌是几号？', canonicalUser: '查门牌号', emotion: 'happy',
  };
  complete(ledger, ids, value);
  const events = eventLines(s.file);
  assert.deepEqual(events.map(({ type }) => type), ['task.created', 'attempt.started', 'attempt.handoff', 'attempt.result']);
  for (const event of events) {
    assert.equal(event.schema, 1);
    assert.equal(event.taskId, ids.taskId);
    assert.equal(event.attemptId, ids.attemptId);
    assert.equal(event.processEpoch, 'epoch-1');
  }
  const final = required(events.at(-1));
  assert.deepEqual(final.payload, { result: value, deliveryId: deliveryId(ids), deliveryState: 'pending' });
  assert.deepEqual(attempt(ledger, ids).delivery, {
    deliveryId: deliveryId(ids), attemptId: ids.attemptId, state: 'pending', updatedSeq: final.ledgerSeq,
  });
  const view = structuredClone(task(ledger, ids.taskId));
  assert.equal(attempt(ledger, ids).state, 'completed');
  assert.deepEqual(attempt(ledger, ids).result, value);
  assert.deepEqual(task(s.reopen(ledger, 'epoch-2'), ids.taskId), view);
});

ledgerTest('reducer folds persisted identities and rejects a result or delivery for another attempt', (s) => {
  const { reduceTaskLedger } = s.runtime;
  assert.equal(typeof reduceTaskLedger, 'function', 'reduceTaskLedger runtime export');
  const ids = { taskId: 'fixture-task', attemptId: 'fixture-attempt' };
  const processEpoch = 'fixture-epoch';
  const envelope = { schema: 1, ...ids, processEpoch } as const;
  const created: TaskLedgerEvent<'task.created'> = {
    ...envelope, ledgerSeq: 1, type: 'task.created', payload: { task: {
      taskId: ids.taskId, activeAttemptId: ids.attemptId, query: 'fixture query', source: 'tool_call', silent: false,
      attempts: [{ attemptId: ids.attemptId, processEpoch, state: 'queued' }],
    } },
  };
  const started: TaskLedgerEvent<'attempt.started'> = {
    ...envelope, ledgerSeq: 2, type: 'attempt.started', payload: {},
  };
  const value = result(ids, 'fixture result', 'failed');
  const final: TaskLedgerEvent<'attempt.result'> = {
    ...envelope, ledgerSeq: 3, type: 'attempt.result',
    payload: { result: value, deliveryId: deliveryId(ids), deliveryState: 'pending' },
  };
  const settled: TaskLedgerEvent<'delivery.interrupted'> = {
    ...envelope, ledgerSeq: 4, type: 'delivery.interrupted',
    payload: { deliveryId: deliveryId(ids), outcome: 'interrupted' },
  };
  const view = reduceTaskLedger([created, started, final, settled]);
  const folded = required(view[ids.taskId]);
  assert.equal(folded.activeAttemptId, ids.attemptId);
  assert.equal(folded.attempts.length, 1);
  const execution = required(folded.attempts[0]);
  assert.equal(execution.state, 'failed');
  assert.deepEqual(execution.result, value);
  assert.deepEqual(execution.delivery, {
    deliveryId: deliveryId(ids), attemptId: ids.attemptId, state: 'interrupted', updatedSeq: 4,
  });
  assert.throws(() => reduceTaskLedger([created, started, {
    ...final, payload: { ...final.payload, result: { ...value, attemptId: 'other-attempt' } },
  }]));
  assert.throws(() => reduceTaskLedger([created, started, {
    ...final, payload: { ...final.payload, deliveryId: 'fixture-task:other-attempt' },
  }]));
  assert.throws(() => reduceTaskLedger([created, started, final, {
    ...settled, payload: { ...settled.payload, deliveryId: 'fixture-task:other-attempt' },
  }]));
});

ledgerTest('retry is limited to unknown, completed, failed or cancelled without pending cancel', (s) => {
  const writer = s.open();
  const queued = create(writer, 'queued');
  assertNoEvent(s, writer, () => assert.throws(() => writer.retry(queued.taskId, 'queued')));
  start(writer, queued);
  assertNoEvent(s, writer, () => assert.throws(() => writer.retry(queued.taskId, 'running')));
  assert.equal(writer.requestCancel(queued.taskId, queued.attemptId, 'cancel'), true);
  const ledger = s.reopen(writer, 'epoch-2');
  ledger.markRecoveredUnknown(ledger.processEpoch);
  assert.equal(attempt(ledger, queued).state, 'unknown');
  assertNoEvent(s, ledger, () => assert.throws(() => ledger.retry(queued.taskId, 'cancel pending')));
  ledger.confirmCancelled(queued.taskId, queued.attemptId);

  const unknown = create(ledger, 'unknown');
  start(ledger, unknown);
  ledger.markUnknown(unknown.taskId, unknown.attemptId, 'no final host receipt');
  const completed = create(ledger, 'completed');
  start(ledger, completed);
  complete(ledger, completed, result(completed, 'success'));
  const failed = create(ledger, 'failed');
  start(ledger, failed);
  complete(ledger, failed, result(failed, 'error', 'failed'));

  for (const [old, state] of [[queued, 'cancelled'], [unknown, 'unknown'], [completed, 'completed'], [failed, 'failed']] as const) {
    const before = structuredClone(attempt(ledger, old));
    assert.equal(before.state, state);
    const next = ledger.retry(old.taskId, 'user_retry');
    assert.equal(next.taskId, old.taskId);
    assert.ok(next.attemptId);
    assert.notEqual(next.attemptId, old.attemptId);
    assert.equal(task(ledger, old.taskId).activeAttemptId, next.attemptId);
    assert.deepEqual(attempt(ledger, old), { ...before, supersededBy: next.attemptId });
    assert.equal(attempt(ledger, next).state, 'queued');
    assert.equal(attempt(ledger, next).result, undefined);
    assert.equal(attempt(ledger, next).delivery, undefined);
  }
});

ledgerTest('continuation retry copies the descriptor before dispatch and rejects rebinding or late old results', (s) => {
  const original = s.open();
  const old = create(original, 'continuable', { source: 'early_rule', dshSessionId: child.dshSessionId });
  start(original, old);
  original.bindHandoff(old.taskId, old.attemptId, child);
  original.markUnknown(old.taskId, old.attemptId, 'lost host');
  const ledger = s.reopen(original, 'epoch-2');
  const before = structuredClone(task(ledger, old.taskId));
  assert.equal(ledger.canContinue(old.taskId, old.attemptId), true);
  const next = ledger.retry(old.taskId, 'user_retry');
  const after = task(ledger, old.taskId);
  assert.equal(after.activeAttemptId, next.attemptId);
  assert.equal(after.query, before.query);
  assert.equal(after.source, before.source);
  assert.equal(after.dshSessionId, before.dshSessionId);
  assert.equal(attempt(ledger, old).supersededBy, next.attemptId);

  const fresh = attempt(ledger, next);
  assert.equal(fresh.state, 'queued');
  assert.equal(fresh.processEpoch, 'epoch-2');
  assert.equal(fresh.handoff, child.kind);
  assert.equal(fresh.childId, child.childId);
  assert.equal(fresh.asyncTargetId, child.childId);
  assert.equal(fresh.parentSessionId, child.parentSessionId);
  assert.equal(fresh.dshSessionId, child.dshSessionId);
  assert.notEqual(fresh.delegated, true);
  assert.equal(fresh.result, undefined);
  assert.equal(fresh.delivery, undefined);
  const retryEvent = required(eventLines(s.file).at(-1));
  assert.equal(retryEvent.type, 'attempt.retry_started');
  const { handoff } = (retryEvent as TaskLedgerEvent<'attempt.retry_started'>).payload;
  assert.equal(handoff?.kind, child.kind);
  assert.equal(handoff?.asyncTargetId, child.childId);
  assert.equal(handoff?.parentSessionId, child.parentSessionId);
  assert.notEqual(handoff?.delegated, true);

  start(ledger, next);
  assertNoEvent(s, ledger, () => refused(() => ledger.bindHandoff(next.taskId, next.attemptId, {
    ...child, childId: 'different-child', asyncTargetId: 'different-child',
  })));
  ledger.bindHandoff(next.taskId, next.attemptId, child);
  assert.equal(attempt(ledger, next).delegated, true);
  assertNoEvent(s, ledger, () => refused(() => ledger.recordResult(old.taskId, old.attemptId, result(old, 'late'))));
  assert.equal(attempt(ledger, next).state, 'running');
  assert.equal(attempt(ledger, old).state, 'unknown');
  const expected = structuredClone(task(ledger, old.taskId));
  assert.deepEqual(task(s.reopen(ledger, 'epoch-3'), old.taskId), expected);
});

ledgerTest('pending deliveries survive retries and settle independently by attempt', (s) => {
  const writer = s.open();
  const first = create(writer, 'multi');
  start(writer, first);
  const firstResult = result(first, 'old attempt');
  complete(writer, first, firstResult);
  const second = writer.retry(first.taskId, 'user_retry');
  assert.notEqual(second.attemptId, first.attemptId);
  assert.deepEqual(pendingIds(writer), [deliveryId(first)]);
  start(writer, second);
  const secondResult = result(second, 'new attempt', 'failed');
  complete(writer, second, secondResult);
  const third = writer.retry(first.taskId, 'user_retry again');
  assert.equal(new Set([first.attemptId, second.attemptId, third.attemptId]).size, 3);
  start(writer, third);
  const thirdResult = result(third, 'third attempt');
  complete(writer, third, thirdResult);

  const ledger = s.reopen(writer, 'epoch-2');
  assert.deepEqual(pendingIds(ledger), [first, second, third].map(deliveryId).sort());
  assert.deepEqual(attempt(ledger, first).result, firstResult);
  assert.deepEqual(attempt(ledger, second).result, secondResult);
  assert.deepEqual(attempt(ledger, third).result, thirdResult);
  assertNoEvent(s, ledger, () => refused(() => ledger.recordDelivery(second.taskId, second.attemptId, deliveryId(first), 'spoken')));
  ledger.recordDelivery(first.taskId, first.attemptId, deliveryId(first), 'spoken');
  assert.equal(attempt(ledger, first).delivery?.state, 'spoken');
  assert.equal(attempt(ledger, second).delivery?.state, 'pending');
  assert.deepEqual(pendingIds(ledger), [second, third].map(deliveryId).sort());
  ledger.recordDelivery(second.taskId, second.attemptId, deliveryId(second), 'dropped');
  ledger.recordDelivery(third.taskId, third.attemptId, deliveryId(third), 'interrupted');
  const recovered = s.reopen(ledger, 'epoch-3');
  assert.equal(task(recovered, first.taskId).activeAttemptId, third.attemptId);
  assert.equal(attempt(recovered, first).delivery?.state, 'spoken');
  assert.equal(attempt(recovered, second).delivery?.state, 'dropped');
  assert.equal(attempt(recovered, third).delivery?.state, 'interrupted');
  assert.deepEqual(pendingIds(recovered), []);
});

ledgerTest('restart recovers pending results from every attempt, skips silent results and is idempotent', (s) => {
  const writer = s.open();
  const first = create(writer, 'recover');
  start(writer, first);
  const value = { ...result(first, 'old summary'), verbatim: '逐字播报 2107', emotion: 'happy', query: '查门牌' };
  complete(writer, first, value);
  const second = writer.retry(first.taskId, 'user_retry');
  start(writer, second);
  complete(writer, second, result(second, 'new summary'));

  const silent = create(writer, 'silent', { silent: true, source: 'memory_silent' });
  start(writer, silent);
  const silentResult = result(silent, 'private summary');
  const beforeSilent = eventLines(s.file).length;
  complete(writer, silent, silentResult);
  const silentEvents = eventLines(s.file).slice(beforeSilent);
  assert.equal(silentEvents.length, 1);
  assert.equal(silentEvents[0]?.type, 'attempt.result');
  assert.deepEqual(silentEvents[0]?.payload, {
    result: silentResult, deliveryId: deliveryId(silent), deliveryState: 'silent',
  });

  assert.equal(existsSync(s.queue), false, 'crash point precedes the first push');
  const ledger = s.reopen(writer, 'epoch-2');
  assert.equal(attempt(ledger, silent).delivery?.state, 'silent');
  assert.equal(attempt(ledger, first).supersededBy, second.attemptId);
  assert.deepEqual(pendingIds(ledger), [deliveryId(first), deliveryId(second)].sort());

  const queue = openQueue(s, 1);
  assertNoEvent(s, ledger, () => recover(s, ledger, null));
  assert.equal(queue.size, 0);
  assertNoEvent(s, ledger, () => recover(s, ledger, queue));
  const claimed = queue.claim();
  assert.equal(claimed.length, 2, 'recovery must preserve all pending deliveries above maxItems');
  const oldEntry = required(claimed.find((entry) => entry.deliveryId === deliveryId(first)));
  const newEntry = required(claimed.find((entry) => entry.deliveryId === deliveryId(second)));
  assert.equal(oldEntry.taskId, first.taskId);
  assert.equal(oldEntry.attemptId, first.attemptId);
  assert.equal(oldEntry.text, value.verbatim);
  assert.equal(oldEntry.verbatim, true);
  assert.equal(oldEntry.emotion, value.emotion);
  assert.equal(oldEntry.query, value.query);
  assert.equal(newEntry.taskId, second.taskId);
  assert.equal(newEntry.attemptId, second.attemptId);
  assert.equal(newEntry.text, 'new summary');
  const reopenedQueue = openQueue(s, 1);
  assertNoEvent(s, ledger, () => recover(s, ledger, reopenedQueue));
  assert.deepEqual(reopenedQueue.claim(), claimed);
});

ledgerTest('a committed handoff recovers until playback settlement is persisted', (s) => {
  const writer = s.open();
  const ids = create(writer, 'committed');
  start(writer, ids);
  complete(writer, ids, result(ids, 'still waiting to be heard'));
  const queue = openQueue(s);
  recover(s, writer, queue);
  assert.equal(queue.size, 1);
  const first = required(queue.claim()[0]);
  assert.equal(first.deliveryId, deliveryId(ids));
  queue.commit([first.id]);
  assert.equal(queue.size, 0);
  assert.deepEqual(pendingIds(writer), [deliveryId(ids)]);

  const ledger = s.reopen(writer, 'epoch-2');
  const reopenedQueue = openQueue(s);
  assert.equal(reopenedQueue.size, 0);
  recover(s, ledger, reopenedQueue);
  assert.equal(reopenedQueue.size, 1);
  const restored = required(reopenedQueue.claim()[0]);
  assert.equal(restored.deliveryId, first.deliveryId);
  assert.equal(restored.attemptId, first.attemptId);
  assert.equal(restored.text, first.text);

  reopenedQueue.commit([restored.id]);
  ledger.recordDelivery(ids.taskId, ids.attemptId, deliveryId(ids), 'spoken');
  const final = s.reopen(ledger, 'epoch-3');
  recover(s, final, reopenedQueue);
  assert.equal(reopenedQueue.size, 0);
  assert.equal(attempt(final, ids).delivery?.state, 'spoken');
});

ledgerTest('recovery keeps distinct job and child bindings and exposes missing handoff evidence', (s) => {
  const writer = s.open();
  const childTask = create(writer, 'child', { dshSessionId: child.dshSessionId });
  const jobTask = create(writer, 'job');
  const noHandoff = create(writer, 'no-handoff');
  const queued = create(writer, 'still-queued');
  for (const ids of [childTask, jobTask, noHandoff]) start(writer, ids);
  writer.bindHandoff(childTask.taskId, childTask.attemptId, child);
  writer.bindHandoff(jobTask.taskId, jobTask.attemptId, { kind: 'job', asyncTargetId: 'job-37', delegated: true });
  const ledger = s.reopen(writer, 'epoch-2');
  const current = create(ledger, 'current-epoch');
  const before = eventLines(s.file).length;
  ledger.markRecoveredUnknown(ledger.processEpoch);
  const recoveryEvents = eventLines(s.file).slice(before);
  assert.deepEqual(recoveryEvents.map(({ type }) => type), Array(4).fill('attempt.recovered_unknown'));
  assert.deepEqual(recoveryEvents.map(({ attemptId }) => attemptId).sort(),
    [childTask, jobTask, noHandoff, queued].map(({ attemptId }) => attemptId).sort());
  assert.equal(attempt(ledger, current).state, 'queued');
  assertNoEvent(s, ledger, () => ledger.markRecoveredUnknown(ledger.processEpoch));

  const childView = attempt(ledger, childTask);
  assert.equal(childView.state, 'unknown');
  assert.equal(childView.handoff, 'continuable_subagent');
  assert.equal(childView.childId, child.childId);
  assert.equal(childView.asyncTargetId, child.asyncTargetId);
  assert.equal(childView.childLabel, child.childLabel);
  assert.equal(childView.childCreatedAt, child.childCreatedAt);
  assert.equal(childView.parentSessionId, child.parentSessionId);
  assert.equal(childView.dshSessionId, child.dshSessionId);
  assert.equal(ledger.canContinue(childTask.taskId, childTask.attemptId), true);

  const jobView = attempt(ledger, jobTask);
  assert.equal(jobView.state, 'unknown');
  assert.equal(jobView.handoff, 'job');
  assert.equal(jobView.asyncTargetId, 'job-37');
  assert.equal(jobView.childId, undefined);
  assert.equal(ledger.canContinue(jobTask.taskId, jobTask.attemptId), false);

  const unbound = attempt(ledger, noHandoff);
  assert.equal(unbound.state, 'unknown');
  assert.equal(unbound.handoff, undefined);
  assert.equal(unbound.asyncTargetId, undefined);
  assert.equal(unbound.childId, undefined);
  assert.equal(unbound.result, undefined);
  assert.equal(ledger.canContinue(noHandoff.taskId, noHandoff.attemptId), false);
  assert.deepEqual(ledger.list({ state: 'unknown', canContinue: true }).map(({ taskId }) => taskId), [childTask.taskId]);
  assert.deepEqual(pendingIds(ledger), []);
});

ledgerTest('cancel confirmation keeps only the audit result and never creates a delivery', (s) => {
  const ledger = s.open();
  const ids = create(ledger, 'cancel-confirm');
  start(ledger, ids);
  assertNoEvent(s, ledger, () => refused(() => ledger.confirmCancelled(ids.taskId, ids.attemptId)));
  assert.equal(ledger.requestCancel(ids.taskId, ids.attemptId, 'user asked'), true);
  assert.equal(eventLines(s.file).at(-1)?.type, 'attempt.cancel_requested');
  assertNoEvent(s, ledger, () => ledger.requestCancel(ids.taskId, ids.attemptId, 'same request'));
  const beforeResult = eventLines(s.file).length;
  const value = result(ids, 'completed during cancel');
  assert.deepEqual(ledger.recordResult(ids.taskId, ids.attemptId, value), { outcome: 'deferred' });
  const deferred = eventLines(s.file).slice(beforeResult);
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0]?.type, 'attempt.result_deferred');
  const atCancel = attempt(ledger, ids);
  assert.equal(atCancel.state, 'running');
  assert.equal(atCancel.cancelRequested, true);
  assert.deepEqual(atCancel.deferredResult, value);
  assert.equal(atCancel.result, undefined);
  assert.equal(atCancel.delivery, undefined);
  assert.deepEqual(pendingIds(ledger), []);
  assertNoEvent(s, ledger, () => refused(() => ledger.recordResult(ids.taskId, ids.attemptId, result(ids, 'second'))));

  ledger.confirmCancelled(ids.taskId, ids.attemptId);
  assert.deepEqual(eventLines(s.file).slice(beforeResult).map(({ type }) => type), ['attempt.result_deferred', 'attempt.cancelled']);
  const recovered = s.reopen(ledger, 'epoch-2');
  assert.equal(attempt(recovered, ids).state, 'cancelled');
  assert.equal(attempt(recovered, ids).result, undefined);
  assert.equal(attempt(recovered, ids).delivery, undefined);
  assertNoEvent(s, recovered, () => refused(() => recovered.recordResult(ids.taskId, ids.attemptId, result(ids, 'late'))));
  assert.deepEqual(pendingIds(recovered), []);
});

ledgerTest('cancel rejection atomically accepts only the first deferred result and queues it once', (s) => {
  const ledger = s.open();
  const ids = create(ledger, 'cancel-reject');
  start(ledger, ids);
  assert.equal(ledger.requestCancel(ids.taskId, ids.attemptId, 'user asked'), true);
  const first = result(ids, 'host failed while cancel was pending', 'failed');
  assert.deepEqual(ledger.recordResult(ids.taskId, ids.attemptId, first), { outcome: 'deferred' });
  assertNoEvent(s, ledger, () => refused(() => ledger.recordResult(ids.taskId, ids.attemptId, result(ids, 'second'))));
  assert.deepEqual(attempt(ledger, ids).deferredResult, first);
  assert.deepEqual(pendingIds(ledger), []);

  const before = eventLines(s.file).length;
  assert.deepEqual(ledger.rejectCancel(ids.taskId, ids.attemptId, 'host explicitly refused'), {
    outcome: 'rejected', result: first, deliveryId: deliveryId(ids),
  });
  const appended = eventLines(s.file).slice(before);
  assert.equal(appended.length, 1);
  const rejected = required(appended[0]) as TaskLedgerEvent<'attempt.cancel_rejected'>;
  assert.equal(rejected.type, 'attempt.cancel_rejected');
  assert.deepEqual(rejected.payload, {
    reason: 'host explicitly refused', result: first, deliveryId: deliveryId(ids), deliveryState: 'pending',
  });

  const recovered = s.reopen(ledger, 'epoch-2');
  const view = attempt(recovered, ids);
  assert.equal(view.state, 'failed');
  assert.notEqual(view.cancelRequested, true);
  assert.deepEqual(view.result, first);
  assert.equal(view.delivery?.updatedSeq, rejected.ledgerSeq);
  assert.deepEqual(pendingIds(recovered), [deliveryId(ids)]);
  assertNoEvent(s, recovered, () => {
    assert.equal(recovered.requestCancel(ids.taskId, ids.attemptId, 'result already won'), false);
    refused(() => recovered.recordResult(ids.taskId, ids.attemptId, result(ids, 'duplicate')));
  });
  const queue = openQueue(s);
  recover(s, recovered, queue);
  recover(s, recovered, queue);
  assert.deepEqual(queue.claim().map(({ deliveryId, text }) => [deliveryId, text]), [[deliveryId(ids), first.summary]]);
});

ledgerTest('crash leaves cancellation unknown with the intent and deferred result until explicit resolution', (s) => {
  const writer = s.open();
  const confirm = create(writer, 'confirm-after-crash', { dshSessionId: child.dshSessionId });
  const reject = create(writer, 'reject-after-crash', { dshSessionId: child.dshSessionId });
  for (const ids of [confirm, reject]) {
    start(writer, ids);
    writer.bindHandoff(ids.taskId, ids.attemptId, child);
    assert.equal(writer.requestCancel(ids.taskId, ids.attemptId, 'in flight when process stopped'), true);
  }
  const deferred = result(confirm, 'received before crash');
  assert.deepEqual(writer.recordResult(confirm.taskId, confirm.attemptId, deferred), { outcome: 'deferred' });

  const ledger = s.reopen(writer, 'epoch-2');
  const before = eventLines(s.file).length;
  ledger.markRecoveredUnknown(ledger.processEpoch);
  assert.deepEqual(eventLines(s.file).slice(before).map(({ type }) => type), ['attempt.recovered_unknown', 'attempt.recovered_unknown']);
  for (const ids of [confirm, reject]) {
    assert.equal(attempt(ledger, ids).state, 'unknown');
    assert.equal(attempt(ledger, ids).cancelRequested, true);
    assert.equal(attempt(ledger, ids).result, undefined);
    assert.equal(attempt(ledger, ids).delivery, undefined);
    assertNoEvent(s, ledger, () => assert.throws(() => ledger.retry(ids.taskId, 'still cancelling')));
  }
  assert.deepEqual(attempt(ledger, confirm).deferredResult, deferred);
  assert.equal(attempt(ledger, reject).deferredResult, undefined);
  const late = result(reject, 'received after crash');
  assert.deepEqual(ledger.recordResult(reject.taskId, reject.attemptId, late), { outcome: 'deferred' });
  assert.deepEqual(attempt(ledger, reject).deferredResult, late);
  assert.deepEqual(pendingIds(ledger), []);

  ledger.confirmCancelled(confirm.taskId, confirm.attemptId);
  assert.deepEqual(ledger.rejectCancel(reject.taskId, reject.attemptId, 'user resolved the pending request'), {
    outcome: 'rejected', result: late, deliveryId: deliveryId(reject),
  });
  const replayed = s.reopen(ledger, 'epoch-3');
  assert.equal(attempt(replayed, confirm).state, 'cancelled');
  assert.equal(attempt(replayed, reject).state, 'completed');
  assert.deepEqual(attempt(replayed, reject).result, late);
  assert.deepEqual(pendingIds(replayed), [deliveryId(reject)]);
});

ledgerTest('result wins over later cancel and rejection without a result clears the intent', (s) => {
  const ledger = s.open();
  const ids = create(ledger, 'result-first');
  start(ledger, ids);
  assert.equal(ledger.requestCancel(ids.taskId, ids.attemptId, 'user asked'), true);
  const before = eventLines(s.file).length;
  assert.deepEqual(ledger.rejectCancel(ids.taskId, ids.attemptId, 'not accepted'), { outcome: 'rejected' });
  assert.deepEqual(eventLines(s.file).slice(before).map(({ type }) => type), ['attempt.cancel_rejected']);
  assert.notEqual(attempt(ledger, ids).cancelRequested, true);
  assert.equal(attempt(ledger, ids).state, 'running');
  assert.deepEqual(pendingIds(ledger), []);

  complete(ledger, ids, result(ids, 'normal result'));
  assertNoEvent(s, ledger, () => assert.equal(ledger.requestCancel(ids.taskId, ids.attemptId, 'too late'), false));
  assert.equal(attempt(ledger, ids).state, 'completed');
  assert.deepEqual(pendingIds(ledger), [deliveryId(ids)]);
});

ledgerTest('prune requires no active attempt, no historical pending delivery and no continuation index', (s) => {
  const ledger = s.open();
  const first = create(ledger, 'prunable');
  const cannotPrune = (ids: Identity) => assertNoEvent(s, ledger, () => refused(() => ledger.prune(ids.taskId)));
  cannotPrune(first); // queued, with no delivery or descriptor
  start(ledger, first);
  cannotPrune(first); // running, with no delivery or descriptor
  complete(ledger, first, result(first, 'old pending'));
  const second = ledger.retry(first.taskId, 'user_retry');
  start(ledger, second);
  complete(ledger, second, result(second, 'new already delivered'));
  ledger.recordDelivery(second.taskId, second.attemptId, deliveryId(second), 'spoken');
  assert.deepEqual(pendingIds(ledger), [deliveryId(first)]);
  cannotPrune(second); // only the historical pending delivery blocks deletion

  const indexed = create(ledger, 'still-indexed', { silent: true, dshSessionId: child.dshSessionId });
  start(ledger, indexed);
  ledger.bindHandoff(indexed.taskId, indexed.attemptId, child);
  complete(ledger, indexed, result(indexed, 'kept for continuation'));
  assert.equal(attempt(ledger, indexed).state, 'completed');
  assert.equal(attempt(ledger, indexed).delivery?.state, 'silent');
  cannotPrune(indexed); // no running execution or pending delivery, but child index remains

  ledger.recordDelivery(first.taskId, first.attemptId, deliveryId(first), 'interrupted');
  const before = eventLines(s.file).length;
  ledger.prune(first.taskId);
  const appended = eventLines(s.file).slice(before);
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.type, 'task.pruned');
  assert.equal(appended[0]?.taskId, first.taskId);
  assert.equal(appended[0]?.attemptId, second.attemptId);
  assert.equal(ledger.get(first.taskId), undefined);
  const reopened = s.reopen(ledger, 'epoch-2');
  assert.equal(reopened.get(first.taskId), undefined);
  assert.deepEqual(reopened.list().map(({ taskId }) => taskId), [indexed.taskId]);
});

ledgerTest('strict envelope extracts all identities and preserves multiline speech and the original-intent tag', (s) => {
  const { parseTaskResultEnvelope } = s.runtime;
  assert.equal(typeof parseTaskResultEnvelope, 'function', 'parseTaskResultEnvelope runtime export');
  const body = '[原意: 查门牌]\n[开心]门牌是 2107。\n请逐字读出。';
  assert.deepEqual(parseTaskResultEnvelope(`【TASK_RESULT】\ntaskId=task-1\nattemptId=attempt-2\nchildId=child-3\nbody=${body}`), {
    taskId: 'task-1', attemptId: 'attempt-2', childId: 'child-3', body,
  });
});

ledgerTest('strict envelope rejects absent, missing, empty, duplicate and forged identity rows', (s) => {
  const { parseTaskResultEnvelope } = s.runtime;
  assert.equal(typeof parseTaskResultEnvelope, 'function', 'parseTaskResultEnvelope runtime export');
  const marker = '【TASK_RESULT】';
  const fields = ['taskId=task-1', 'attemptId=attempt-2', 'childId=child-3', 'body=正文'];
  const invalid: [string, string][] = [
    ['legacy unframed text', '正文'],
    ['fields without marker', fields.join('\n')],
    ['unexpected target identity before body', [marker, ...fields.slice(0, 3), 'targetId=spoof', fields[3]].join('\n')],
    ['extra target identity after body', [marker, ...fields, 'targetId=spoof'].join('\n')],
  ];
  for (const [index, row] of fields.entries()) {
    const key = row.split('=')[0];
    invalid.push(
      [`missing ${key}`, [marker, ...fields.filter((_, i) => i !== index)].join('\n')],
      [`empty ${key}`, [marker, ...fields.map((line, i) => i === index ? `${key}=  ` : line)].join('\n')],
      [`duplicate ${key}`, [marker, ...fields.slice(0, index), row, ...fields.slice(index)].join('\n')],
    );
  }
  for (const key of ['taskId', 'attemptId', 'childId']) {
    invalid.push([`forged ${key} after body`, [marker, ...fields, `${key}=spoof`].join('\n')]);
  }
  for (const [label, raw] of invalid) assert.equal(parseTaskResultEnvelope(raw), null, label);
});

// S1 / L1–L4
// - lock is published complete after fsync and excludes a second writer
// - close releases only its epoch and existing stale or malformed locks require removal
// - replay ignores an unterminated tail and remains appendable on the next write
// - open rejects bad complete rows, bad schema, duplicate or reversed seq and illegal transitions
// - failed append leaves the view and bytes intact and does not consume a sequence
// S2 / L5–L8
// - create, start, handoff and result durably advance one event at a time
// - reducer folds persisted identities and rejects a result or delivery for another attempt
// - retry is limited to unknown, completed, failed or cancelled without pending cancel
// - continuation retry copies the descriptor before dispatch and rejects rebinding or late old results
// - pending deliveries survive retries and settle independently by attempt
// - prune requires no active attempt, no historical pending delivery and no continuation index
// S3 / L9–L12 (and S5 for the recovery queue cap)
// - create, start, handoff and result durably advance one event at a time
// - restart recovers pending results from every attempt, skips silent results and is idempotent
// - a committed handoff recovers until playback settlement is persisted
// - recovery keeps distinct job and child bindings and exposes missing handoff evidence
// S4 / L13–L17 (ledger facts and transitions)
// - cancel confirmation keeps only the audit result and never creates a delivery
// - cancel rejection atomically accepts only the first deferred result and queues it once
// - crash leaves cancellation unknown with the intent and deferred result until explicit resolution
// - result wins over later cancel and rejection without a result clears the intent
// S6 / C1–C8 (parser and ledger view, with external callback routing and legacy FIFO owned by the bus)
// - strict envelope extracts all identities and preserves multiline speech and the original-intent tag
// - strict envelope rejects absent, missing, empty, duplicate and forged identity rows
// - recovery keeps distinct job and child bindings and exposes missing handoff evidence
// - continuation retry copies the descriptor before dispatch and rejects rebinding or late old results
// - reducer folds persisted identities and rejects a result or delivery for another attempt
