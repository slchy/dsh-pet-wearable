import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import {
  findAwaitingSpeechCandidates,
  isAttemptAwaitingSpeech,
  LedgerSpontaneousSettlement,
  settleNativeCandidateToLedger,
  type SettleNativeCandidateOutcome,
} from '../src/ledger-spontaneous-bridge.ts';
import {
  CascadeLedgerBridge as ReexportedCascadeLedgerBridge,
  wrapCascadeWithLedger as reexportedWrapCascadeWithLedger,
  type CascadeLedgerBridgeOptions as ReexportedCascadeLedgerBridgeOptions,
  type CascadeLedgerTurnKey as ReexportedCascadeLedgerTurnKey,
} from '../src/pipelines/cascade-agent.ts';
import {
  CascadeLedgerBridge as DirectCascadeLedgerBridge,
  wrapCascadeWithLedger as directWrapCascadeWithLedger,
  type CascadeLedgerBridgeOptions as DirectCascadeLedgerBridgeOptions,
  type CascadeLedgerTurnKey as DirectCascadeLedgerTurnKey,
} from '../src/pipelines/cascade-ledger-bridge.ts';
import type { AgentAnnouncer, AgentProvider } from '../src/providers.ts';
import type { HostSettledEvent, HostSettledStatus } from '../src/session/types.ts';

type TaskKind = 'job' | 'continuable_subagent';

function openLedger(t: TestContext): FileBackgroundTaskLedgerV2 {
  const directory = mkdtempSync(join(tmpdir(), 'tb-s2-attribution-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
    processEpoch: 'epoch-1',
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

function seedDelegatedTask(
  ledger: BackgroundTaskLedgerV2,
  options: {
    targetId: string;
    kind?: TaskKind;
    childId?: string;
  },
): { taskId: string; attemptId: string } {
  const { taskId, attemptId } = ledger.create({
    query: `query for ${options.targetId}`,
    source: 'tool_call',
    silent: false,
  });

  ledger.start(taskId, attemptId);
  ledger.bindHandoff(taskId, attemptId, {
    kind: options.kind ?? 'job',
    asyncTargetId: options.targetId,
    delegated: true,
    ...(options.childId === undefined ? {} : { childId: options.childId }),
  });

  return { taskId, attemptId };
}

function nativeEvent(
  targetId: string,
  options: {
    kind?: TaskKind;
    status?: HostSettledStatus;
    detail?: string;
  } = {},
): HostSettledEvent {
  return {
    targetId,
    kind: options.kind ?? 'job',
    status: options.status ?? 'completed',
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  };
}

test('TB-G2.1 derives all Phase A settlements without a capacity limit', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'epoch-capacity' });
  const settlement = new LedgerSpontaneousSettlement();
  const refs = Array.from({ length: 270 }, (_, index) => {
    const targetId = `job-capacity-${index}`;
    const ref = seedDelegatedTask(ledger, { targetId });
    assert.equal(settlement.recordNativeSettled(ledger, nativeEvent(targetId)), true);
    return ref;
  });

  assert.equal(ledger.outbox.listAll().length, 0);
  const candidates = findAwaitingSpeechCandidates(ledger);
  assert.equal(candidates.length, refs.length);
  assert.deepEqual(
    new Set(candidates.map(({ taskId, attemptId }) => `${taskId}:${attemptId}`)),
    new Set(refs.map(({ taskId, attemptId }) => `${taskId}:${attemptId}`)),
  );
  for (const ref of refs) {
    assert.equal(isAttemptAwaitingSpeech(ledger, ref), true);
  }
});

test('TB-G2.1 derives awaiting speech from the active attempt and excludes superseded attempts', (t) => {
  const ledger = openLedger(t);
  const ref = seedDelegatedTask(ledger, {
    targetId: 'job-live',
  });
  const { taskId, attemptId } = ref;

  assert.equal(isAttemptAwaitingSpeech(ledger, ref), false);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);

  ledger.recordResult(
    taskId,
    attemptId,
    { attemptId, status: 'completed', summary: 'done' },
    { enqueue: false },
  );

  assert.equal(isAttemptAwaitingSpeech(ledger, ref), true);
  assert.equal(isAttemptAwaitingSpeech(ledger, { taskId: 'unknown-task', attemptId }), false);
  assert.equal(isAttemptAwaitingSpeech(ledger, { taskId, attemptId: 'unknown-attempt' }), false);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger, { targetId: 'different-target' }), []);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger, { kind: 'continuable_subagent' }), []);
  const candidates = findAwaitingSpeechCandidates(ledger, { targetId: 'job-live', kind: 'job' });
  assert.deepEqual(candidates.map(({ taskId, attemptId }) => ({ taskId, attemptId })), [ref]);

  ledger.retry(taskId, 'explicit_retry');

  const retriedTask = ledger.get(taskId);
  assert.ok(retriedTask !== undefined);
  assert.notEqual(retriedTask.activeAttemptId, attemptId);
  assert.equal(retriedTask.attempts[0]?.supersededBy, retriedTask.activeAttemptId);
  assert.equal(isAttemptAwaitingSpeech(ledger, ref), false);
  assert.deepEqual(findAwaitingSpeechCandidates(ledger), []);
});

test('TB-G2.1 excludes Outbox coverage and prior process epochs after ledger replay', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'tb-s2-attribution-replay-'));
  const file = join(directory, 'ledger.jsonl');
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'epoch-before-replay' });
  const covered = seedDelegatedTask(ledger, { targetId: 'job-covered' });
  const awaiting = seedDelegatedTask(ledger, { targetId: 'job-awaiting' });
  try {
    const settlement = new LedgerSpontaneousSettlement();
    assert.equal(settlement.recordNativeSettled(ledger, nativeEvent('job-covered')), true);
    assert.equal(settlement.recordNativeSettled(ledger, nativeEvent('job-awaiting', { status: 'failed' })), true);
    assert.equal(isAttemptAwaitingSpeech(ledger, covered), true);

    const announcement = ledger.outbox.enqueue({
      sourceRefs: [covered],
      payload: { speech: 'Already announced' },
    });
    assert.equal(isAttemptAwaitingSpeech(ledger, covered), false);
    ledger.outbox.recordAttempt(announcement.announceId, { kind: 'spoken' });
    assert.equal(ledger.outbox.get(announcement.announceId)?.status, 'delivered');
    assert.equal(isAttemptAwaitingSpeech(ledger, covered), false);
    assert.equal(isAttemptAwaitingSpeech(ledger, awaiting), true);
    assert.deepEqual(
      findAwaitingSpeechCandidates(ledger).map(({ taskId, attemptId }) => ({ taskId, attemptId })),
      [awaiting],
    );
  } finally {
    ledger.close();
  }

  const reopened = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'epoch-after-replay' });
  try {
    const attempt = reopened.get(awaiting.taskId)?.attempts.find((entry) => entry.attemptId === awaiting.attemptId);
    assert.equal(attempt?.state, 'failed');
    assert.equal(attempt?.processEpoch, 'epoch-before-replay');
    assert.equal(isAttemptAwaitingSpeech(reopened, awaiting), false);
    assert.deepEqual(findAwaitingSpeechCandidates(reopened), []);
  } finally {
    reopened.close();
  }
});

test('TB-G1.2 settleNativeCandidateToLedger reports no_match for zero or ambiguous matches', (t) => {
  const ledger = openLedger(t);
  const event = nativeEvent('job-no-match');

  const noMatches: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    event,
  );
  assert.deepEqual(noMatches, { kind: 'no_match', matchCount: 0 });

  seedDelegatedTask(ledger, { targetId: 'job-no-match' });
  seedDelegatedTask(ledger, { targetId: 'job-no-match' });

  const ambiguous: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    event,
  );
  assert.deepEqual(ambiguous, { kind: 'no_match', matchCount: 2 });
});

test('TB-G1.2 settleNativeCandidateToLedger records explicit and fallback summaries without outbox entries', (t) => {
  const ledger = openLedger(t);

  const explicitTask = seedDelegatedTask(ledger, { targetId: 'job-explicit' });
  const explicit: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent('job-explicit', {
      status: 'failed',
      detail: 'explicit detail',
    }),
  );

  assert.equal(explicit.kind, 'recorded');
  if (explicit.kind === 'recorded') {
    assert.equal(explicit.task.taskId, explicitTask.taskId);
    assert.equal(explicit.attemptId, explicitTask.attemptId);
    assert.equal(explicit.summary, 'explicit detail');
  }

  const failedTask = seedDelegatedTask(ledger, { targetId: 'job-failed' });
  const failed: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent('job-failed', { status: 'failed', detail: '   ' }),
  );

  assert.equal(failed.kind, 'recorded');
  if (failed.kind === 'recorded') {
    assert.equal(failed.task.taskId, failedTask.taskId);
    assert.equal(failed.attemptId, failedTask.attemptId);
    assert.equal(failed.summary, '后台任务失败');
  }

  const completedTask = seedDelegatedTask(ledger, { targetId: 'job-completed' });
  const completed: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent('job-completed', { status: 'completed', detail: '' }),
  );

  assert.equal(completed.kind, 'recorded');
  if (completed.kind === 'recorded') {
    assert.equal(completed.task.taskId, completedTask.taskId);
    assert.equal(completed.attemptId, completedTask.attemptId);
    assert.equal(completed.summary, '后台任务已完成');
  }

  assert.equal(ledger.outbox.listAll().length, 0);
});

test('TB-G1.2 settleNativeCandidateToLedger preserves continuable-subagent bindingChildId', (t) => {
  const ledger = openLedger(t);
  const { taskId, attemptId } = seedDelegatedTask(ledger, {
    targetId: 'subagent-target',
    kind: 'continuable_subagent',
    childId: 'child-1',
  });

  const outcome: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent('subagent-target', {
      kind: 'continuable_subagent',
      status: 'completed',
      detail: 'child finished',
    }),
  );

  assert.equal(outcome.kind, 'recorded');
  if (outcome.kind === 'recorded') {
    assert.equal(outcome.task.taskId, taskId);
    assert.equal(outcome.attemptId, attemptId);
    assert.equal(outcome.bindingChildId, 'child-1');
  }

  const task = ledger.get(taskId);
  assert.ok(task !== undefined);
  assert.equal(task.attempts[0]?.binding?.childId, 'child-1');
});

test('TB-G1.2 settleNativeCandidateToLedger defers results while cancellation is pending', (t) => {
  const ledger = openLedger(t);
  const { taskId, attemptId } = seedDelegatedTask(ledger, {
    targetId: 'job-cancel-pending',
  });

  ledger.requestCancel(taskId, attemptId, 'user_cancel');

  const outcome: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent('job-cancel-pending', {
      status: 'completed',
      detail: 'finished during cancellation',
    }),
  );

  assert.deepEqual(outcome, { kind: 'deferred', taskId, attemptId });

  const task = ledger.get(taskId);
  assert.ok(task !== undefined);
  assert.equal(task.attempts[0]?.state, 'running');
  assert.ok(task.attempts[0]?.deferredResult !== undefined);
});

test('TB-G1.2 settleNativeCandidateToLedger applies candidate dialect filters', (t) => {
  const ledger = openLedger(t);
  seedDelegatedTask(ledger, { targetId: 'job-filtered' });

  const outcome: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent('job-filtered'),
    { filterCandidate: () => false },
  );

  assert.deepEqual(outcome, { kind: 'no_match', matchCount: 0 });
});

test('TB-G1.2 settleNativeCandidateToLedger rejects non-unique ledger target history', (t) => {
  const ledger = openLedger(t);
  const older = seedDelegatedTask(ledger, { targetId: 'job-not-unique' });

  ledger.recordResult(
    older.taskId,
    older.attemptId,
    { attemptId: older.attemptId, status: 'completed', summary: 'older result' },
    { enqueue: false },
  );

  const current = seedDelegatedTask(ledger, { targetId: 'job-not-unique' });
  const outcome: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    ledger,
    nativeEvent('job-not-unique'),
    { requireUniqueInLedger: true },
  );

  assert.deepEqual(outcome, {
    kind: 'rejected_not_unique',
    taskId: current.taskId,
    attemptId: current.attemptId,
  });
  assert.equal(ledger.get(current.taskId)?.attempts[0]?.state, 'running');

  const webSettlement = new LedgerSpontaneousSettlement();
  assert.equal(
    webSettlement.recordNativeSettled(ledger, nativeEvent('job-not-unique')),
    false,
  );
  assert.equal(ledger.get(current.taskId)?.attempts[0]?.state, 'running');
  assert.equal(isAttemptAwaitingSpeech(ledger, older), true);
  assert.equal(isAttemptAwaitingSpeech(ledger, current), false);
});

test('TB-G1.2 settleNativeCandidateToLedger reports recordResult failures', (t) => {
  const ledger = openLedger(t);
  const { taskId, attemptId } = seedDelegatedTask(ledger, {
    targetId: 'job-ledger-error',
  });
  const expectedError = new Error('recordResult failed');
  const throwingLedger = new Proxy(ledger, {
    get(target, property) {
      if (property === 'recordResult') {
        return () => {
          throw expectedError;
        };
      }

      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const outcome: SettleNativeCandidateOutcome = settleNativeCandidateToLedger(
    throwingLedger,
    nativeEvent('job-ledger-error'),
  );

  assert.equal(outcome.kind, 'ledger_error');
  if (outcome.kind === 'ledger_error') {
    assert.equal(outcome.taskId, taskId);
    assert.equal(outcome.attemptId, attemptId);
    assert.equal(outcome.error, expectedError);
  }
});

test('TB-G3.1 and TB-G3.2 cascade ledger bridge is extracted and re-exported identically', async (t) => {
  assert.equal(DirectCascadeLedgerBridge, ReexportedCascadeLedgerBridge);
  assert.equal(directWrapCascadeWithLedger, reexportedWrapCascadeWithLedger);

  const cascadeAgentSource = readFileSync(
    new URL('../src/pipelines/cascade-agent.ts', import.meta.url),
    'utf8',
  );
  const cascadeLedgerBridgeSource = readFileSync(
    new URL('../src/pipelines/cascade-ledger-bridge.ts', import.meta.url),
    'utf8',
  );
  const backgroundTaskBusSource = readFileSync(
    new URL('../src/background-task-bus.ts', import.meta.url),
    'utf8',
  );
  const spontaneousBridgeSource = readFileSync(
    new URL('../src/ledger-spontaneous-bridge.ts', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(cascadeAgentSource, /\bclass\s+CascadeLedgerBridge\b/);
  assert.match(cascadeAgentSource, /from\s+['"]\.\/cascade-ledger-bridge\.ts['"]/);

  for (const source of [backgroundTaskBusSource]) {
    assert.match(source, /\bsettleNativeCandidateToLedger\s*\(/);
    assert.match(source, /import\s*\{[^}]*\bfindAwaitingSpeechCandidates\b[^}]*\bisAttemptAwaitingSpeech\b[^}]*\}\s*from\s*['"][^'"]*ledger-spontaneous-bridge\.ts['"]/);
  }

  for (const source of [backgroundTaskBusSource]) {
    assert.match(source, /\bfindAwaitingSpeechCandidates\s*\(/);
    assert.match(source, /\bisAttemptAwaitingSpeech\s*\(/);
    assert.doesNotMatch(source, /\b(?:AwaitingSpeechRegistry|isAwaitingAttemptLive|nativeSettledAwaitingSpeech|deliveredPreEnqueued)\b/);
  }
  const duplicatedBridgeState = /\b(?:UnboundHostEventInbox|settleNativeCandidateToLedger|findAwaitingSpeechCandidates|isAttemptAwaitingSpeech|trySettleNativeEvidenceAnnouncement|awaitingTurns|stagedTargetSeq)\b/;
  assert.ok(/\bnew\s+BackgroundTaskBus\s*\(/.test(cascadeLedgerBridgeSource));
  assert.ok(/\bformatTaskResultEnvelopeNote\s*\(/.test(cascadeLedgerBridgeSource));
  assert.equal(duplicatedBridgeState.test(cascadeLedgerBridgeSource), false);
  assert.ok(cascadeLedgerBridgeSource.split(/\r?\n/u).length <= 300);
  assert.match(spontaneousBridgeSource, /export function findAwaitingSpeechCandidates\s*\(/);
  assert.match(spontaneousBridgeSource, /export function isAttemptAwaitingSpeech\s*\(/);
  assert.doesNotMatch(spontaneousBridgeSource, /\b(?:AwaitingSpeechRegistry|isAwaitingAttemptLive)\b/);
  assert.doesNotMatch(backgroundTaskBusSource, /\bisNativeSettledEntryLive\b/);

  const ledger = openLedger(t);
  let nativeSettledHandler: ((event: HostSettledEvent) => void) | null = null;
  let announcer: AgentAnnouncer | null = null;

  const stubAgent: AgentProvider = {
    name: 'stub',
    async reply() {
      return { text: 'ok', speech: 'ok', path: 'dsh' };
    },
    setAnnouncer(callback) {
      announcer = callback;
    },
    setNativeSettledHandler(callback) {
      nativeSettledHandler = callback;
    },
  };

  const optionsCheck: ReexportedCascadeLedgerBridgeOptions = {
    ledger,
    inner: stubAgent,
    log: () => {},
  };
  const directOptionsCheck: DirectCascadeLedgerBridgeOptions = optionsCheck;
  const bridge = new DirectCascadeLedgerBridge(directOptionsCheck);

  const bridgeRuntime = bridge as unknown as {
    beginTurn(): ReexportedCascadeLedgerTurnKey;
    settleAsync(
      turn: DirectCascadeLedgerTurnKey,
      reply: Promise<Record<string, unknown>>,
      query: string,
    ): void;
    dispose(): void;
  };

  const turn = bridgeRuntime.beginTurn();
  bridgeRuntime.settleAsync(
    turn,
    Promise.resolve({
      text: '已交由后台处理',
      speech: '已交由后台处理',
      path: 'dsh',
      asyncDispatched: true,
      asyncTargetId: 'cascade-job',
      asyncKind: 'job',
    }),
    'start cascade turn',
  );
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(typeof announcer, 'function');
  assert.equal(typeof nativeSettledHandler, 'function');
  const fireNative = nativeSettledHandler as ((event: HostSettledEvent) => void) | null;
  assert.ok(fireNative !== null);
  fireNative(
    nativeEvent('cascade-job', {
      kind: 'job',
      status: 'completed',
      detail: 'native result',
    }),
  );

  const persisted = ledger.get(turn.taskId);
  assert.ok(persisted !== undefined);
  assert.equal(persisted.attempts[0]?.state, 'completed');
  assert.equal(persisted.attempts[0]?.result?.summary, 'native result');
  assert.equal(ledger.outbox.listAll().length, 0);

  bridgeRuntime.dispose();
});
