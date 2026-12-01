import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type {
  BackgroundTaskLedger, CreateTaskInput, HandoffInput, PersistedAttempt, PersistedResult,
  PersistentTaskLedger, TaskLedgerEvent,
} from '../src/background-task-ledger.ts';

type Ledger = PersistentTaskLedger;
type Key = ReturnType<BackgroundTaskLedger['create']>;
type OpenOptions = Parameters<typeof PersistentTaskLedger.open>[0] & {
  readonly testHooks?: { readonly beforeLockRemove?: () => void };
};

interface Scratch {
  readonly file: string;
  readonly lock: string;
  tryOpen(epoch: string, testHooks?: OpenOptions['testHooks']): Ledger;
  open(epoch: string, testHooks?: OpenOptions['testHooks']): Ledger;
  close(ledger: Ledger): void;
}

function ledgerTest(name: string, run: (scratch: Scratch, context: TestContext) => void | Promise<void>): void {
  test(name, async (t) => {
    const module = await import('../src/background-task-ledger.ts');
    assert.equal(typeof module.PersistentTaskLedger, 'function');
    assert.equal(typeof module.PersistentTaskLedger.open, 'function');
    const runtime = module.PersistentTaskLedger as unknown as { open(options: OpenOptions): Ledger };
    const dir = mkdtempSync(join(tmpdir(), 'background-task-ledger-r2-'));
    const file = join(dir, 'tasks.jsonl');
    const opened = new Set<Ledger>();
    try {
      await run({
        file,
        lock: `${file}.lock`,
        tryOpen(processEpoch, testHooks) {
          const ledger = runtime.open({ file, processEpoch, testHooks });
          opened.add(ledger);
          return ledger;
        },
        open(epoch, testHooks) {
          let ledger: Ledger | undefined;
          assert.doesNotThrow(() => { ledger = this.tryOpen(epoch, testHooks); });
          return required(ledger);
        },
        close(ledger) {
          assert.doesNotThrow(() => ledger.close());
          opened.delete(ledger);
        },
      }, t);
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
  assert.notEqual(value, undefined);
  return value as T;
}

function createInput(label: string, silent = false): CreateTaskInput {
  return { taskId: `task-${label}`, attemptId: `attempt-${label}`, query: label, source: 'tool_call', silent };
}

function create(ledger: Ledger, label: string, silent = false): Key {
  let key: Key | undefined;
  assert.doesNotThrow(() => { key = ledger.create(createInput(label, silent)); });
  return required(key);
}

function attempt(ledger: Ledger, key: Key): PersistedAttempt {
  return required(ledger.get(key.taskId)?.attempts.find(({ attemptId }) => attemptId === key.attemptId));
}

function result(key: Key): PersistedResult {
  return { attemptId: key.attemptId, status: 'completed', summary: 'fixture result' };
}

function deliveryId(key: Key): string {
  return `${key.taskId}:${key.attemptId}`;
}

function events(file: string): TaskLedgerEvent[] {
  const raw = readFileSync(file, 'utf8');
  assert.ok(raw.endsWith('\n'), 'all committed rows end with a newline');
  return raw.trimEnd().split('\n').map((line) => JSON.parse(line) as TaskLedgerEvent);
}

const child: HandoffInput = {
  kind: 'continuable_subagent', asyncTargetId: 'fixture-child', childId: 'fixture-child',
  parentSessionId: 'fixture-parent', dshSessionId: 'fixture-session', delegated: true,
};

type RollbackFault = 'truncate throws' | 'original length unavailable' | 'truncate leaves the wrong length';

function failAppend(s: Scratch, t: TestContext, ledger: Ledger, key: Key, fault: RollbackFault): void {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const { appendFileSync: append, writeSync: write, truncateSync: truncate, statSync: stat } = fs;
  const fileStat = stat(s.file);
  const appendFd = fs.openSync(s.file, 'a');
  const appendError = Object.assign(new Error('injected ledger append failure'), { code: 'ENOSPC' });
  const rollbackError = Object.assign(new Error('injected ledger rollback failure'), { code: 'EIO' });
  let appendAttempts = 0;
  const appendTargets: string[] = [];
  let sizeAttempts = 0;
  let rollbackAttempts = 0;

  function isLedger(target: unknown): boolean {
    return String(target) === s.file;
  }

  function writePartialRow(target: unknown): void {
    if (!isLedger(target)) return;
    appendAttempts += 1;
    const partial = Buffer.from('{"schema":1,"ledgerSeq":');
    write(appendFd, partial, 0, partial.length, null);
    throw appendError;
  }

  function truncateLength(target: unknown, length: number | undefined): number | undefined {
    if (!isLedger(target)) return length;
    rollbackAttempts += 1;
    if (fault === 'truncate throws') throw rollbackError;
    if (fault === 'truncate leaves the wrong length') return fileStat.size + 1;
    return length;
  }

  t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof append>) => {
    appendTargets.push(String(args[0]));
    writePartialRow(args[0]);
    return append(...args);
  });
  t.mock.method(fs, 'truncateSync', (target: Parameters<typeof truncate>[0], length?: number) => {
    return truncate(target, truncateLength(target, length));
  });
  if (fault === 'original length unavailable') {
    t.mock.method(fs, 'statSync', (target: Parameters<typeof stat>[0], ...args: unknown[]) => {
      if (isLedger(target)) {
        sizeAttempts += 1;
        throw rollbackError;
      }
      return Reflect.apply(stat, fs, [target, ...args]);
    });
  }
  syncBuiltinESMExports();
  let writeError: unknown;
  try {
    try {
      ledger.start(key.taskId, key.attemptId);
    } catch (error) {
      writeError = error;
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.closeSync(appendFd);
  }
  assert.ok(appendAttempts > 0, JSON.stringify({ appendTargets, appendAttempts }));
  assert.ok(writeError instanceof Error, 'the injected append error must escape to the caller');
  if (fault === 'original length unavailable') {
    // A failure to measure the file can stop the write before it reaches the filesystem.
    assert.ok(sizeAttempts > 0, 'the ledger must encounter the injected length failure');
  } else {
    assert.ok(appendAttempts > 0, 'the append must leave bytes before throwing');
    assert.ok(rollbackAttempts > 0, 'the rollback must encounter the injected fault');
  }
}

for (const fault of ['truncate throws', 'original length unavailable', 'truncate leaves the wrong length'] as const) {
  ledgerTest(`S13.1 makes the writer read-only when ${fault}`, (s, t) => {
    const ledger = s.open('first-writer');
    const queued = create(ledger, 'queued');
    const running = create(ledger, 'running');
    const resumable = create(ledger, 'resumable');
    const pending = create(ledger, 'pending');
    const cancelling = create(ledger, 'cancelling');
    const prunable = create(ledger, 'prunable', true);
    assert.doesNotThrow(() => {
      for (const key of [running, resumable, pending, cancelling, prunable]) ledger.start(key.taskId, key.attemptId);
      ledger.bindHandoff(resumable.taskId, resumable.attemptId, child);
      ledger.markUnknown(resumable.taskId, resumable.attemptId, 'host disconnected');
      ledger.recordResult(pending.taskId, pending.attemptId, result(pending));
      ledger.recordResult(prunable.taskId, prunable.attemptId, result(prunable));
      ledger.requestCancel(cancelling.taskId, cancelling.attemptId, 'user cancel');
    });
    const readView = () => ({
      task: ledger.get(queued.taskId), list: ledger.list(), pending: ledger.listPendingDeliveries(),
      canContinue: ledger.canContinue(resumable.taskId),
    });
    const before = structuredClone(readView());
    assert.equal(before.pending[0]?.delivery.deliveryId, deliveryId(pending));
    assert.equal(before.canContinue, true);
    const prefix = readFileSync(s.file);
    const previousSeq = required(events(s.file).at(-1)).ledgerSeq;

    failAppend(s, t, ledger, queued, fault);
    const afterFailure = readFileSync(s.file);
    assert.deepEqual(afterFailure.subarray(0, prefix.length), prefix);
    if (fault !== 'original length unavailable') {
      assert.ok(afterFailure.length > prefix.length, 'rollback fault must leave an unterminated tail');
      assert.notEqual(afterFailure.at(-1), 0x0a);
    }
    assert.deepEqual(readView(), before, 'the failed append must preserve all read APIs');

    const writes: ReadonlyArray<readonly [string, () => unknown]> = [
      ['start', () => ledger.start(queued.taskId, queued.attemptId)],
      ['create', () => ledger.create(createInput('blocked'))],
      ['bindHandoff', () => ledger.bindHandoff(running.taskId, running.attemptId, child)],
      ['recordResult', () => ledger.recordResult(running.taskId, running.attemptId, result(running))],
      ['recordDelivery', () => ledger.recordDelivery(pending.taskId, pending.attemptId, deliveryId(pending), 'spoken')],
      ['markRecoveredUnknown', () => ledger.markRecoveredUnknown(ledger.processEpoch)],
      ['markUnknown', () => ledger.markUnknown(running.taskId, running.attemptId, 'lost host')],
      ['requestCancel', () => ledger.requestCancel(running.taskId, running.attemptId, 'user cancel')],
      ['rejectCancel', () => ledger.rejectCancel(cancelling.taskId, cancelling.attemptId, 'host rejected')],
      ['confirmCancelled', () => ledger.confirmCancelled(cancelling.taskId, cancelling.attemptId)],
      ['retry', () => ledger.retry(resumable.taskId, 'user retry')],
      ['prune', () => ledger.prune(prunable.taskId)],
    ];
    for (const [operation, write] of writes) {
      assert.throws(write, `${operation} must throw synchronously after the rollback fault`);
      assert.deepEqual(readFileSync(s.file), afterFailure, `${operation} must preserve the remaining bytes`);
      assert.deepEqual(readView(), before, `${operation} must preserve the read view`);
    }
    s.close(ledger);
    assert.equal(existsSync(s.lock), false, 'the read-only writer can still release its lock');

    const recovered = s.open('recovered-writer');
    assert.deepEqual(recovered.list(), before.list);
    assert.doesNotThrow(() => recovered.start(queued.taskId, queued.attemptId));
    assert.equal(attempt(recovered, queued).state, 'running');
    const seqs = events(s.file).map(({ ledgerSeq }) => ledgerSeq);
    assert.equal(seqs.at(-1), previousSeq + 1);
    assert.equal(new Set(seqs).size, seqs.length, 'the failed attempt did not commit a sequence');
  });
}

ledgerTest('S13.2 rejects forbidden initial attempt fields on replay and premature public writes', async (s) => {
  const ledger = s.open('writer');
  const key = create(ledger, 'initial');
  const validBytes = readFileSync(s.file);
  const created = required(events(s.file)[0]) as TaskLedgerEvent<'task.created'>;
  const initial = required(created.payload.task.attempts[0]);
  const snapshot = structuredClone(ledger.get(key.taskId));
  const badFields: Record<string, Partial<PersistedAttempt>> = {
    state: { state: 'completed' },
    delegated: { delegated: true },
    'delegated=false': { delegated: false },
    cancelRequested: { cancelRequested: true },
    'cancelRequested=false': { cancelRequested: false },
    deferredResult: { deferredResult: result(key) },
    result: { result: result(key) },
    delivery: { delivery: { deliveryId: deliveryId(key), attemptId: key.attemptId, state: 'pending', updatedSeq: 1 } },
    supersededBy: { supersededBy: 'fixture-next' },
  };
  assert.equal(initial.state, 'queued');
  for (const field of ['delegated', 'cancelRequested', 'deferredResult', 'result', 'delivery', 'supersededBy']) {
    assert.equal(Object.hasOwn(initial, field), false, `create must omit ${field}`);
  }
  assert.throws(() => ledger.bindHandoff(key.taskId, key.attemptId, child));
  assert.throws(() => ledger.recordResult(key.taskId, key.attemptId, result(key)));
  assert.throws(() => ledger.recordDelivery(key.taskId, key.attemptId, deliveryId(key), 'spoken'));
  assert.deepEqual(readFileSync(s.file), validBytes);
  assert.deepEqual(ledger.get(key.taskId), snapshot);
  s.close(ledger);

  const replayAccepted: string[] = [];
  for (const [field, patch] of Object.entries(badFields)) {
    const forged = { ...created, payload: { task: { ...created.payload.task, attempts: [{ ...initial, ...patch }] } } };
    const badBytes = `${JSON.stringify(forged)}\n`;
    writeFileSync(s.file, badBytes);
    let replayed: Ledger | undefined;
    try {
      replayed = s.tryOpen('replay');
    } catch (error) {
      assert.ok(error instanceof Error);
    }
    if (replayed) {
      replayAccepted.push(field);
      s.close(replayed);
    }
    assert.equal(readFileSync(s.file, 'utf8'), badBytes);
    assert.equal(existsSync(s.lock), false);
  }

  const { reduceTaskLedger } = await import('../src/background-task-ledger.ts');
  assert.equal(typeof reduceTaskLedger, 'function', 'reduceTaskLedger runtime export');
  const reducerAccepted: string[] = [];
  for (const [field, patch] of Object.entries(badFields)) {
    const forged = { ...created, payload: { task: { ...created.payload.task, attempts: [{ ...initial, ...patch }] } } };
    try {
      reduceTaskLedger([forged]);
      reducerAccepted.push(field);
    } catch (error) {
      assert.ok(error instanceof Error);
    }
  }
  writeFileSync(s.file, validBytes);
  assert.deepEqual(s.open('valid-replay').get(key.taskId), snapshot);
  assert.deepEqual({ replayAccepted, reducerAccepted }, { replayAccepted: [], reducerAccepted: [] },
    'replay or reducer accepted forged task.created attempt fields');
});

ledgerTest('S13.2 retry with no old handoff writes no descriptor and rejects a forged retry handoff on replay', async (s) => {
  const ledger = s.open('writer');
  const old = create(ledger, 'no-handoff');
  assert.doesNotThrow(() => ledger.markUnknown(old.taskId, old.attemptId, 'no host evidence'));
  const prefix = readFileSync(s.file, 'utf8');
  assert.equal(attempt(ledger, old).handoff, undefined);
  let retried: Key | undefined;
  assert.doesNotThrow(() => { retried = ledger.retry(old.taskId, 'user retry'); });
  const fresh = required(retried);
  const retry = required(events(s.file).at(-1)) as TaskLedgerEvent<'attempt.retry_started'>;
  const cleanBytes = readFileSync(s.file);
  const snapshot = structuredClone(ledger.get(old.taskId));
  assert.equal(retry.type, 'attempt.retry_started');
  assert.equal(retry.payload.previousAttemptId, old.attemptId);
  assert.equal(retry.payload.handoff, undefined);
  assert.equal(attempt(ledger, old).supersededBy, fresh.attemptId);
  assert.equal(attempt(ledger, fresh).state, 'queued');
  assert.equal(attempt(ledger, fresh).asyncTargetId, undefined);
  assert.equal(attempt(ledger, fresh).handoff, undefined);
  assert.notEqual(attempt(ledger, fresh).delegated, true);
  assert.throws(() => ledger.bindHandoff(fresh.taskId, fresh.attemptId, child));
  assert.deepEqual(readFileSync(s.file), cleanBytes);
  assert.deepEqual(ledger.get(old.taskId), snapshot);
  s.close(ledger);

  const validReplay = s.open('valid-replay');
  assert.deepEqual(validReplay.get(old.taskId), snapshot);
  s.close(validReplay);

  const forged: TaskLedgerEvent<'attempt.retry_started'> = {
    ...retry, payload: { ...retry.payload, handoff: { ...child, delegated: false } },
  };
  const badBytes = `${prefix}${JSON.stringify(forged)}\n`;
  writeFileSync(s.file, badBytes);
  const replayAccepted = (() => {
    let reopened: Ledger | undefined;
    try {
      reopened = s.tryOpen('forged-replay');
      return true;
    } catch (error) {
      assert.ok(error instanceof Error);
      return false;
    } finally {
      if (reopened) s.close(reopened);
    }
  })();
  assert.equal(readFileSync(s.file, 'utf8'), badBytes);
  if (!replayAccepted) assert.equal(existsSync(s.lock), false);

  const { reduceTaskLedger } = await import('../src/background-task-ledger.ts');
  assert.equal(typeof reduceTaskLedger, 'function', 'reduceTaskLedger runtime export');
  let reducerAccepted = false;
  try {
    reduceTaskLedger(events(s.file));
    reducerAccepted = true;
  } catch (error) {
    assert.ok(error instanceof Error);
  }
  assert.deepEqual({ replayAccepted, reducerAccepted }, { replayAccepted: false, reducerAccepted: false },
    'retry replay or reducer accepted a descriptor absent on the previous attempt');
});

ledgerTest('S13.3 close hooks once before removing its lock and preserves a replacement epoch', (s) => {
  const ownerEpoch = 'original-owner';
  const replacement = `${JSON.stringify({ processEpoch: 'replacement-owner', pid: process.pid, hostname: hostname() })}\n`;
  let ownerBytes: Buffer | undefined;
  let calls = 0;
  const ledger = s.open(ownerEpoch, {
    beforeLockRemove() {
      calls += 1;
      assert.deepEqual(readFileSync(s.lock), ownerBytes, 'the owned lock must still be published in the hook');
      unlinkSync(s.lock);
      writeFileSync(s.lock, replacement, { flag: 'wx' });
    },
  });
  create(ledger, 'locked');
  const ledgerBytes = readFileSync(s.file);
  ownerBytes = readFileSync(s.lock);
  assert.equal(calls, 0, 'opening and writing do not trigger the close hook');
  s.close(ledger);
  assert.doesNotThrow(() => ledger.close());
  assert.equal(calls, 1, 'close calls beforeLockRemove synchronously, exactly once');
  assert.equal(existsSync(s.lock), true, 'the replacement lock survives close');
  assert.equal(readFileSync(s.lock, 'utf8'), replacement);
  assert.deepEqual(readFileSync(s.file), ledgerBytes);
});

// Coverage matrix
// S13.1 / R2-H9 → S13.1 makes the writer read-only when truncate throws
// S13.1 / R2-H9 → S13.1 makes the writer read-only when original length unavailable
// S13.1 / R2-H9 → S13.1 makes the writer read-only when truncate leaves the wrong length
// S13.2 / R2-H10 → S13.2 rejects forbidden initial attempt fields on replay and premature public writes
// S13.2 / R2-H10 → S13.2 retry with no old handoff writes no descriptor and rejects a forged retry handoff on replay
// S13.3 / R2-M5 → S13.3 close hooks once before removing its lock and preserves a replacement epoch
