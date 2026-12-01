import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { BackgroundTaskLedger, HandoffInput, PersistentTaskLedger } from '../src/background-task-ledger.ts';
import type { AgentProvider, BackgroundRetryOutcome } from '../src/providers.ts';

const QUERY = 'fixture query that must not enter logs';
const CHILD = 'fixture-child';
const PARENT = 'fixture-parent';
const TASK = 'retry-unknown-r4';

type LedgerOverrides = Partial<Pick<BackgroundTaskLedger,
  'start' | 'markUnknown' | 'get' | 'canContinue' | 'bindHandoff' | 'recordResult'>>;

async function loadModules() {
  let ledgerModule: typeof import('../src/background-task-ledger.ts') | undefined;
  let busModule: typeof import('../src/background-task-bus.ts') | undefined;
  try {
    [ledgerModule, busModule] = await Promise.all([
      import('../src/background-task-ledger.ts'),
      import('../src/background-task-bus.ts'),
    ]);
  } catch (error) {
    throw new Error('S28.2 test runtime module import failed', { cause: error });
  }
  assert.equal(typeof ledgerModule.PersistentTaskLedger, 'function');
  assert.equal(typeof busModule.BackgroundTaskRetrier, 'function');
  return { ledgerModule, busModule };
}

async function fixture(t: TestContext): Promise<{
  readonly ledger: PersistentTaskLedger;
  readonly Retrier: typeof import('../src/background-task-bus.ts')['BackgroundTaskRetrier'];
}> {
  const { ledgerModule, busModule } = await loadModules();
  const dir = mkdtempSync(join(tmpdir(), 'retry-unknown-r4-'));
  const ledger = ledgerModule.PersistentTaskLedger.open({
    file: join(dir, 'tasks.jsonl'),
    processEpoch: 'retry-unknown-r4',
  });
  t.after(() => {
    try {
      ledger.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { ledger, Retrier: busModule.BackgroundTaskRetrier };
}

function seedRetryable(ledger: BackgroundTaskLedger, taskId: string, handoff?: HandoffInput) {
  const old = ledger.create({ taskId, attemptId: `${taskId}-old`, query: QUERY, source: 'tool_call', silent: false });
  ledger.start(old.taskId, old.attemptId);
  if (handoff !== undefined) ledger.bindHandoff(old.taskId, old.attemptId, handoff);
  ledger.markUnknown(old.taskId, old.attemptId, 'fixture previous attempt lost');
  return old;
}

function handoff(overrides: Partial<HandoffInput> = {}): HandoffInput {
  return {
    kind: 'continuable_subagent',
    asyncTargetId: CHILD,
    delegated: true,
    childId: CHILD,
    parentSessionId: PARENT,
    dshSessionId: PARENT,
    ...overrides,
  };
}

function wrappedLedger(ledger: PersistentTaskLedger, overrides: LedgerOverrides = {}): BackgroundTaskLedger {
  const replacement = overrides as Partial<Record<PropertyKey, unknown>>;
  return new Proxy(ledger, {
    get(target, property) {
      if (Object.hasOwn(replacement, property)) return replacement[property];
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function stateOf(ledger: BackgroundTaskLedger, taskId: string, attemptId: string): string | undefined {
  return ledger.get(taskId)?.attempts.find((attempt) => attempt.attemptId === attemptId)?.state;
}

function retryWithoutThrowing(promise: Promise<BackgroundRetryOutcome>): Promise<BackgroundRetryOutcome> {
  return promise.catch((error: unknown) => {
    assert.fail(`retry() must return a structured outcome, but threw ${String(error)}`);
  });
}

function assertUnknown(
  result: BackgroundRetryOutcome,
  taskId: string,
  oldAttemptId: string,
  ledger: BackgroundTaskLedger,
): Extract<BackgroundRetryOutcome, { readonly outcome: 'unknown' }> {
  assert.ok(result.outcome === 'unknown');
  assert.equal(result.taskId, taskId);
  assert.ok(result.attemptId);
  assert.notEqual(result.attemptId, oldAttemptId);
  assert.equal(stateOf(ledger, taskId, result.attemptId), 'unknown');
  return result;
}

test('S28.2.1 start failure marks the fresh attempt unknown', async (t) => {
  const f = await fixture(t);
  const old = seedRetryable(f.ledger, TASK);
  const ledger = wrappedLedger(f.ledger, {
    start(taskId, attemptId) {
      if (attemptId !== old.attemptId) throw new Error('fixture start failure');
      f.ledger.start(taskId, attemptId);
    },
  });
  const retrier = new f.Retrier({ ledger, inner: {} as AgentProvider, dispatch: async () => ({
    outcome: 'dispatched', taskId: TASK, attemptId: 'unexpected',
  }) });

  const result = await retryWithoutThrowing(retrier.retry(TASK));

  const unknown = assertUnknown(result, TASK, old.attemptId, f.ledger);
  assert.match(unknown.reason, /start failure/u);
});

// Main（2026-12-01，规格 S28.7.4）：S28.2.2–S28.2.4 无具体复现，作者原稿中的这三条测试已由 Main 在锁定前删除；其余测试一字未改。原稿：repair-logs/r4/codex/retry-unknown-r4.original.test.ts

test('S28.2.5 non-accepted dispatch settles only a still-active fresh attempt as unknown', async (t) => {
  const f = await fixture(t);
  for (const [index, outcome] of (['rejected', 'unknown'] as const).entries()) {
    const activeTaskId = `${TASK}-active-${index}`;
    const activeOld = seedRetryable(f.ledger, activeTaskId);
    const activeRetrier = new f.Retrier({
      ledger: f.ledger,
      inner: {} as AgentProvider,
      dispatch: async ({ taskId, attemptId }) => ({ outcome, taskId, attemptId, reason: 'fixture declined' }),
    });
    const activeResult = await retryWithoutThrowing(activeRetrier.retry(activeTaskId));
    const activeUnknown = assertUnknown(activeResult, activeTaskId, activeOld.attemptId, f.ledger);
    assert.match(activeUnknown.reason, /fixture declined/u);
  }

  const settledTaskId = `${TASK}-settled`;
  const settledOld = seedRetryable(f.ledger, settledTaskId);
  const settledRetrier = new f.Retrier({
    ledger: f.ledger,
    inner: {} as AgentProvider,
    dispatch: async ({ taskId, attemptId }) => {
      f.ledger.recordResult(taskId, attemptId, { attemptId, status: 'failed', summary: 'settled by dispatch' });
      return { outcome: 'rejected', taskId, attemptId, reason: 'already settled' };
    },
  });
  const settledResult = await retryWithoutThrowing(settledRetrier.retry(settledTaskId));
  assert.ok(settledResult.outcome === 'rejected');
  assert.equal(stateOf(f.ledger, settledTaskId, settledResult.attemptId ?? ''), 'failed');
  assert.equal(settledResult.reason, 'already settled');
  assert.notEqual(settledResult.attemptId, settledOld.attemptId);

  const unreadableTaskId = `${TASK}-unreadable`;
  const unreadableOld = seedRetryable(f.ledger, unreadableTaskId);
  let getCalls = 0;
  const unreadableLedger = wrappedLedger(f.ledger, {
    get(taskId) {
      getCalls += 1;
      if (taskId === unreadableTaskId && getCalls > 1) throw new Error('fixture read failure');
      return f.ledger.get(taskId);
    },
  });
  const unreadableRetrier = new f.Retrier({
    ledger: unreadableLedger,
    inner: {} as AgentProvider,
    dispatch: async ({ taskId, attemptId }) => ({ outcome: 'rejected', taskId, attemptId, reason: 'unconfirmed' }),
  });
  const unreadableResult = await retryWithoutThrowing(unreadableRetrier.retry(unreadableTaskId));
  assertUnknown(unreadableResult, unreadableTaskId, unreadableOld.attemptId, f.ledger);
});

test('S28.2.6 established continuation exits retain their outcomes and close the fresh attempt', async (t) => {
  const f = await fixture(t);
  const scenarios: ReadonlyArray<{
    readonly suffix: string;
    readonly continuation?: AgentProvider['continueSubagent'];
    readonly bindFails?: boolean;
    readonly expected: 'unknown' | 'rejected';
    readonly expectedState: 'unknown' | 'failed';
  }> = [
    { suffix: 'throws', continuation: async () => { throw new Error('fixture continuation failure'); }, expected: 'unknown', expectedState: 'unknown' },
    { suffix: 'mismatched-target', continuation: async () => ({ outcome: 'accepted', targetId: 'other-child' }), expected: 'unknown', expectedState: 'unknown' },
    { suffix: 'bind-fails', continuation: async () => ({ outcome: 'accepted', targetId: CHILD }), bindFails: true, expected: 'unknown', expectedState: 'unknown' },
    { suffix: 'unsupported', expected: 'rejected', expectedState: 'failed' },
  ];

  for (const scenario of scenarios) {
    const taskId = `${TASK}-${scenario.suffix}`;
    const old = seedRetryable(f.ledger, taskId, handoff());
    const ledger = scenario.bindFails
      ? wrappedLedger(f.ledger, { bindHandoff() { throw new Error('fixture bind failure'); } })
      : f.ledger;
    const retrier = new f.Retrier({
      ledger,
      inner: (scenario.continuation === undefined
        ? {}
        : { continueSubagent: scenario.continuation }) as AgentProvider,
      dispatch: async () => ({ outcome: 'dispatched', taskId, attemptId: 'unexpected' }),
    });

    const result = await retryWithoutThrowing(retrier.retry(taskId));

    assert.equal(result.outcome, scenario.expected);
    assert.equal(result.taskId, taskId);
    assert.ok(result.attemptId);
    assert.notEqual(result.attemptId, old.attemptId);
    assert.equal(stateOf(f.ledger, taskId, result.attemptId), scenario.expectedState);
    if (scenario.suffix === 'unsupported') {
      assert.ok('reason' in result);
      assert.match(result.reason, /不支持续作/u);
    }
  }
});