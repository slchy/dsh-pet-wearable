import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { PersistedAnnouncement } from '../src/announcement-outbox.ts';
import { BackgroundTaskBus, BackgroundTaskRetrier } from '../src/background-task-bus.ts';
import type { BackgroundTaskRetrierDeps } from '../src/background-task-bus.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type {
  BackgroundTaskLedgerV2,
  LedgerV2Event,
  PersistedHandoffBinding,
} from '../src/background-task-ledger-v2.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-agent.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  AgentReplyView,
  AnnounceMeta,
  BackgroundTaskReport,
} from '../src/providers.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const query = 'Check the backup status.';
const answer = 'The backup completed successfully.';
const childId = 'backup-child';
const parentSessionId = 'backup-parent';

const continuationTarget = {
  kind: 'continuable_subagent',
  asyncTargetId: childId,
  delegated: true,
  dshSessionId: parentSessionId,
} as const;

async function withLedger<T>(
  exercise: (ledger: BackgroundTaskLedgerV2) => T | Promise<T>,
  verifyReplay?: (ledger: BackgroundTaskLedgerV2, result: T) => void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-v2-bus-cascade-'));
  try {
    const file = join(dir, 'background-tasks.jsonl');
    const ledger = await FileBackgroundTaskLedgerV2.open({ file });
    let result: T;
    try {
      result = await exercise(ledger);
    } finally {
      ledger.close();
    }

    if (verifyReplay !== undefined) {
      const reopened = await FileBackgroundTaskLedgerV2.open({ file });
      try {
        verifyReplay(reopened, result);
      } finally {
        reopened.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function activeAttempt(ledger: BackgroundTaskLedgerV2, taskId: string) {
  const task = ledger.get(taskId);
  return task?.attempts.find((attempt) => attempt.attemptId === task.activeAttemptId);
}

function journal(ledger: BackgroundTaskLedgerV2): LedgerV2Event[] {
  return readFileSync(ledger.file, 'utf8').trimEnd().split('\n')
    .map((line) => JSON.parse(line) as LedgerV2Event);
}

function assertResultTransaction(
  events: readonly LedgerV2Event[],
  ref: AttemptRef,
  announceId: string,
): void {
  const resultIndex = events.findIndex((event) =>
    event.type === 'attempt.result'
    && event.taskId === ref.taskId
    && event.attemptId === ref.attemptId);
  assert.notEqual(resultIndex, -1);

  const result = events[resultIndex];
  const enqueued = events[resultIndex + 1];
  assert.ok(result?.tx);
  assert.ok(enqueued);
  assert.equal(enqueued.type, 'announce.enqueued');
  assert.equal(result.tx.total, 2);
  assert.deepEqual(enqueued.tx, { ...result.tx, index: result.tx.index + 1 });
  assert.equal(enqueued.ledgerSeq, result.ledgerSeq + 1);
  assert.ok('announcement' in enqueued.payload);
  assert.equal(enqueued.payload.announcement.announceId, announceId);
}

function assertPendingAnnouncement(
  announcement: PersistedAnnouncement | undefined,
  ref: AttemptRef,
): asserts announcement is PersistedAnnouncement {
  assert.ok(announcement);
  assert.ok(announcement.announceId.trim());
  assert.notEqual(announcement.announceId, ref.taskId);
  assert.notEqual(announcement.announceId, ref.attemptId);
  assert.notEqual(announcement.announceId, `${ref.taskId}:${ref.attemptId}`);
  assert.deepEqual(announcement.sourceRefs, [ref]);
  assert.equal(announcement.status, 'pending');
  assert.equal(announcement.payload.speech, answer);
}

function seedRetryableAttempt(
  ledger: BackgroundTaskLedgerV2,
  binding?: PersistedHandoffBinding,
): AttemptRef {
  const ref = ledger.create({ query, source: 'dsh_background', silent: false, dshSessionId: parentSessionId });
  ledger.start(ref.taskId, ref.attemptId);
  if (binding !== undefined) {
    ledger.bindHandoff(ref.taskId, ref.attemptId, binding);
  }
  ledger.markUnknown(ref.taskId, ref.attemptId, 'Lost contact with the executor');
  return ref;
}

function assertUnknownRetry(ledger: BackgroundTaskLedgerV2, previous: AttemptRef): AttemptRef {
  const active = activeAttempt(ledger, previous.taskId);
  assert.ok(active);
  assert.notEqual(active.attemptId, previous.attemptId);
  assert.equal(active.state, 'unknown');

  const events = journal(ledger).filter((event) =>
    event.taskId === previous.taskId && event.attemptId === active.attemptId);
  const started = events.findIndex((event) => event.type === 'attempt.started');
  const unknown = events.findIndex((event) => event.type === 'attempt.unknown');
  assert.ok(started >= 0);
  assert.ok(unknown > started);
  return { taskId: previous.taskId, attemptId: active.attemptId };
}

function agentWithCallbacks(
  reply: AgentProvider['reply'] = async () => {
    throw new Error('Unexpected agent reply');
  },
  continueSubagent?: () => Promise<null | undefined>,
) {
  let hostAnnouncer: AgentAnnouncer | null = null;
  const inner = {
    name: 'ledger-test-agent',
    reply,
    setAnnouncer(callback: AgentAnnouncer | null): void {
      hostAnnouncer = callback;
    },
  } as AgentProvider;
  if (continueSubagent !== undefined) {
    Object.assign(inner, { continueSubagent });
  }

  return {
    inner,
    announce(speech: string, meta: AnnounceMeta): void {
      assert.ok(hostAnnouncer);
      hostAnnouncer(speech, undefined, meta);
    },
  };
}

test('BackgroundTaskBus commits each transition before projecting it and reports the committed announcement', async () => {
  await withLedger(async (ledger) => {
    const transitions: Array<readonly [string, string | undefined]> = [];
    const reports: Array<{
      report: BackgroundTaskReport;
      pending: readonly PersistedAnnouncement[];
    }> = [];
    const bus = new BackgroundTaskBus({
      ledger,
      runner: {
        async execute({ taskId }) {
          transitions.push(['execute', activeAttempt(ledger, taskId)?.state]);
          return { text: answer, speech: answer };
        },
      },
      onLifecycle(event) {
        transitions.push([event.type, activeAttempt(ledger, event.taskId)?.state]);
      },
      onReport(report) {
        reports.push({ report, pending: ledger.outbox.listPending() });
      },
    });

    const handle = bus.dispatch({ query, source: 'tool_call' });
    await nextTurn();

    assert.ok(handle.attemptId);
    const ref = { taskId: handle.taskId, attemptId: handle.attemptId };
    assert.deepEqual(transitions, [
      ['queued', 'queued'],
      ['running', 'running'],
      ['execute', 'running'],
      ['completed', 'completed'],
    ]);
    assert.equal(handle.state(), 'completed');
    const attempt = activeAttempt(ledger, ref.taskId);
    assert.ok(attempt);
    assert.equal(attempt.attemptId, ref.attemptId);
    assert.equal(attempt.result?.status, 'completed');
    assert.equal('delivery' in attempt, false);
    assert.equal('deliveryId' in attempt, false);

    assert.equal(reports.length, 1);
    const emission = reports[0];
    assert.ok(emission);
    assert.equal(emission.report.taskId, ref.taskId);
    assert.deepEqual(emission.report.sourceRefs, [ref]);
    assert.equal(emission.pending.length, 1);
    const announcement = emission.pending[0];
    assertPendingAnnouncement(announcement, ref);
    assert.equal(emission.report.announceId, announcement.announceId);
    assert.deepEqual(ledger.outbox.listPending(), emission.pending);

    const events = journal(ledger);
    assert.deepEqual(events.filter((event) => event.type !== 'ledger.snapshot').map((event) => event.type), [
      'task.created',
      'attempt.started',
      'attempt.result',
      'announce.enqueued',
    ]);
    assertResultTransaction(events, ref, announcement.announceId);
  });
});

test('BackgroundTaskBus keeps its projection consistent when ledger.start throws', async (t) => {
  await withLedger(async (ledger) => {
    const start = t.mock.method(ledger, 'start', () => {
      throw new Error('Cannot persist attempt start');
    });
    const lifecycle: string[] = [];
    const reports: BackgroundTaskReport[] = [];
    let executions = 0;
    const bus = new BackgroundTaskBus({
      ledger,
      runner: {
        async execute() {
          executions += 1;
          return { text: answer };
        },
      },
      onLifecycle: (event) => { lifecycle.push(event.type); },
      onReport: (report) => { reports.push(report); },
    });

    const handle = bus.dispatch({ query, source: 'tool_call' });
    await nextTurn();

    assert.ok(handle.attemptId);
    assert.deepEqual(start.mock.calls[0]?.arguments.slice(0, 2), [handle.taskId, handle.attemptId]);
    const attempt = activeAttempt(ledger, handle.taskId);
    assert.ok(attempt);
    assert.equal(attempt.attemptId, handle.attemptId);
    assert.notEqual(attempt.state, 'running');
    assert.equal(handle.state(), attempt.state);
    assert.equal(lifecycle.includes('running'), false);
    assert.equal(executions, 0);
    assert.deepEqual(reports, []);
    assert.deepEqual(ledger.outbox.listAll(), []);
  });
});

test('BackgroundTaskBus marks an async handoff with no target unknown', async (t) => {
  await withLedger(async (ledger) => {
    const markUnknown = t.mock.method(ledger, 'markUnknown');
    const reports: BackgroundTaskReport[] = [];
    const bus = new BackgroundTaskBus({
      ledger,
      runner: {
        async execute() {
          return { text: 'I handed off the backup check.', asyncDispatched: true };
        },
      },
      onReport: (report) => { reports.push(report); },
    });

    const handle = bus.dispatch({ query, source: 'tool_call' });
    await nextTurn();

    assert.ok(handle.attemptId);
    assert.deepEqual(markUnknown.mock.calls.map((call) => call.arguments.slice(0, 2)), [
      [handle.taskId, handle.attemptId],
    ]);
    const attempt = activeAttempt(ledger, handle.taskId);
    assert.ok(attempt);
    assert.equal(attempt.state, 'unknown');
    assert.equal(attempt.binding, undefined);
    assert.equal(handle.state(), 'unknown');
    assert.deepEqual(reports, []);
    assert.deepEqual(ledger.outbox.listAll(), []);
  });
});

const continuationFailures: ReadonlyArray<{
  description: string;
  run: () => Promise<null | undefined>;
}> = [
  { description: 'returns null', run: async () => null },
  { description: 'returns undefined', run: async () => undefined },
  {
    description: 'throws',
    run: () => { throw new Error('Continuation failed'); },
  },
];

for (const failure of continuationFailures) {
  test(`BackgroundTaskRetrier marks the new attempt unknown when continueSubagent ${failure.description}`, async (t) => {
    await withLedger(async (ledger) => {
      const previous = seedRetryableAttempt(ledger, {
        ...continuationTarget,
        childId,
        parentSessionId,
        childCreatedAt: Date.now(),
      });
      assert.equal(ledger.canContinue(previous.taskId, previous.attemptId), true);
      const markUnknown = t.mock.method(ledger, 'markUnknown');
      const continuedAttempts: Array<string | undefined> = [];
      let dispatches = 0;
      const { inner } = agentWithCallbacks(undefined, () => {
        const attempt = activeAttempt(ledger, previous.taskId);
        continuedAttempts.push(attempt?.state === 'running' ? attempt.attemptId : undefined);
        return failure.run();
      });
      const retrier = new BackgroundTaskRetrier({
        ledger,
        inner,
        async dispatch(input) {
          dispatches += 1;
          return { outcome: 'rejected', taskId: input.taskId, reason: 'Unexpected redispatch' };
        },
      });

      await retrier.retry(previous.taskId);

      const ref = assertUnknownRetry(ledger, previous);
      assert.deepEqual(continuedAttempts, [ref.attemptId]);
      assert.equal(dispatches, 0);
      assert.deepEqual(markUnknown.mock.calls.map((call) => call.arguments.slice(0, 2)), [
        [ref.taskId, ref.attemptId],
      ]);
    });
  });
}

for (const missing of ['childId', 'parentSessionId'] as const) {
  test(`BackgroundTaskRetrier leaves no running attempt when the continuation binding lacks ${missing}`, async (t) => {
    await withLedger(async (ledger) => {
      const previous = seedRetryableAttempt(ledger, missing === 'childId'
        ? {
          kind: 'job',
          asyncTargetId: childId,
          delegated: true,
          parentSessionId,
          dshSessionId: parentSessionId,
        }
        : {
          ...continuationTarget,
          childCreatedAt: Date.now(),
          childId,
        });
      if (missing === 'childId') {
        t.mock.method(ledger, 'canContinue', () => true);
      }
      const { inner } = agentWithCallbacks(undefined, async () => null);
      const retrier = new BackgroundTaskRetrier({
        ledger,
        inner,
        async dispatch(input) {
          return { outcome: 'rejected', taskId: input.taskId, reason: 'Fresh execution unavailable' };
        },
      });

      const outcome = await retrier.retry(previous.taskId);

      const attempt = activeAttempt(ledger, previous.taskId);
      assert.ok(attempt);
      assert.notEqual(attempt.state, 'running');
      if (attempt.attemptId === previous.attemptId) {
        assert.equal(outcome.outcome, 'rejected');
      }
    });
  });
}

const dispatchFailures: ReadonlyArray<{
  description: string;
  run: BackgroundTaskRetrierDeps['dispatch'];
}> = [
  {
    description: 'throws synchronously',
    run: () => { throw new Error('Cannot dispatch the retry'); },
  },
  {
    description: 'rejects',
    run: async () => { throw new Error('Cannot dispatch the retry'); },
  },
];

for (const failure of dispatchFailures) {
  test(`BackgroundTaskRetrier marks the new attempt unknown when dispatch ${failure.description}`, async (t) => {
    await withLedger(async (ledger) => {
      const previous = seedRetryableAttempt(ledger);
      const markUnknown = t.mock.method(ledger, 'markUnknown');
      const dispatches: AttemptRef[] = [];
      const retrier = new BackgroundTaskRetrier({
        ledger,
        inner: agentWithCallbacks().inner,
        dispatch(input) {
          dispatches.push({ taskId: input.taskId, attemptId: input.attemptId });
          return failure.run(input);
        },
      });

      await retrier.retry(previous.taskId);

      const ref = assertUnknownRetry(ledger, previous);
      assert.deepEqual(dispatches, [ref]);
      assert.deepEqual(markUnknown.mock.calls.map((call) => call.arguments.slice(0, 2)), [
        [ref.taskId, ref.attemptId],
      ]);
    });
  });
}

for (const mode of ['absent', 'throwing'] as const) {
  test(`CascadeLedgerBridge commits the child result and its pending announcement with an ${mode === 'absent' ? 'absent' : 'unavailable'} announcer`, async () => {
    await withLedger(async (ledger) => {
      const host = agentWithCallbacks(async () => ({
        text: 'I handed off the backup check.',
        speech: 'I handed off the backup check.',
        path: 'dsh',
        asyncDispatched: true,
        asyncKind: 'continuable_subagent',
        asyncTargetId: childId,
        asyncChildId: childId,
        asyncParentSessionId: parentSessionId,
      }));
      const bridge = new CascadeLedgerBridge({ ledger, inner: host.inner });
      const announceError = new Error('Playback unavailable');
      const emissions: Array<{
        speech: string;
        meta: AnnounceMeta | undefined;
        pending: readonly PersistedAnnouncement[];
      }> = [];

      try {
        bridge.setAnnouncer(mode === 'absent' ? null : (speech, _emotion, meta) => {
          emissions.push({ speech, meta, pending: ledger.outbox.listPending() });
          throw announceError;
        });
        const turn = bridge.beginTurn();
        const ref = { taskId: turn.taskId, attemptId: turn.attemptId };
        const reply = host.inner.reply(query);
        bridge.settleAsync(turn, reply, query);
        await reply;

        const handedOff = activeAttempt(ledger, ref.taskId);
        assert.equal(handedOff?.state, 'running');
        assert.equal(handedOff.binding?.asyncTargetId, childId);
        const callback = [
          '【TASK_RESULT】',
          `taskId=${ref.taskId}`,
          `attemptId=${ref.attemptId}`,
          `childId=${childId}`,
          `body=${answer}`,
        ].join('\n');

        try {
          host.announce(callback, { ...ref, targetId: childId, childId });
        } catch (error) {
          assert.equal(error, announceError);
        }

        const pending = ledger.outbox.listPending();
        assert.equal(pending.length, 1);
        const announcement = pending[0];
        assertPendingAnnouncement(announcement, ref);
        assert.equal(activeAttempt(ledger, ref.taskId)?.result?.status, 'completed');
        assertResultTransaction(journal(ledger), ref, announcement.announceId);

        if (mode === 'throwing') {
          assert.equal(emissions.length, 1);
          const emission = emissions[0];
          assert.ok(emission);
          assert.equal(emission.speech, answer);
          assert.equal(emission.meta?.announceId, announcement.announceId);
          assert.deepEqual(emission.meta?.sourceRefs, [ref]);
          assert.deepEqual(emission.pending, pending);
        }
        return { ref, announceId: announcement.announceId };
      } finally {
        bridge.dispose();
      }
    }, (ledger, { ref, announceId }) => {
      const pending = ledger.outbox.listPending();
      assert.equal(pending.length, 1);
      const announcement = pending[0];
      assertPendingAnnouncement(announcement, ref);
      assert.equal(announcement.announceId, announceId);
      assert.equal(activeAttempt(ledger, ref.taskId)?.result?.status, 'completed');
    });
  });
}

test('CascadeLedgerBridge skips and settles announcements by announceId even when they share a source', async () => {
  await withLedger((ledger) => {
    const ref = ledger.create({ query, source: 'dsh_background', silent: false });
    ledger.start(ref.taskId, ref.attemptId);
    ledger.recordResult(ref.taskId, ref.attemptId, {
      attemptId: ref.attemptId,
      status: 'completed',
      summary: answer,
      speech: answer,
    }, { enqueue: false });
    const first = ledger.outbox.enqueue({ sourceRefs: [ref], payload: { speech: answer } });
    const second = ledger.outbox.enqueue({ sourceRefs: [ref], payload: { speech: answer } });
    const spoken = { announceId: first.announceId, speech: answer };
    const dropped = { announceId: second.announceId, speech: answer };
    const bridge = new CascadeLedgerBridge({ ledger, inner: agentWithCallbacks().inner });

    try {
      assert.equal(bridge.shouldSkipAnnounce(spoken), false);
      assert.equal(bridge.shouldSkipAnnounce(dropped), false);

      bridge.onFallbackAnnounceSpoken(spoken, false);

      const delivered = ledger.outbox.get(spoken.announceId);
      assert.equal(delivered?.status, 'delivered');
      assert.equal(delivered.attempts.at(-1)?.outcome.kind, 'spoken');
      assert.equal(bridge.shouldSkipAnnounce(spoken), true);
      assert.equal(bridge.shouldSkipAnnounce(dropped), false);
      assert.equal(ledger.outbox.get(dropped.announceId)?.status, 'pending');

      bridge.onAnnounceDropped(dropped);

      const dismissed = ledger.outbox.get(dropped.announceId);
      assert.equal(dismissed?.status, 'dismissed');
      assert.equal(dismissed.attempts.at(-1)?.outcome.kind, 'dismissed');
      assert.equal(bridge.shouldSkipAnnounce(dropped), true);
      assert.equal(ledger.outbox.get(spoken.announceId)?.status, 'delivered');
      assert.deepEqual(ledger.outbox.listPending(), []);
    } finally {
      bridge.dispose();
    }
  });
});

for (const mode of ['dispose', 'defer'] as const) {
  const title = mode === 'dispose'
    ? 'CascadeLedgerBridge marks a started retry unknown when disposed while reply is pending'
    : 'CascadeLedgerBridge suppresses announcements for retry results deferred by cancellation';

  test(title, async () => {
    await withLedger(async (ledger) => {
      const previous = seedRetryableAttempt(ledger);
      const result: AgentReplyView = { text: answer, speech: answer, path: 'dsh' };
      let resolveReply!: (value: AgentReplyView) => void;
      const pendingReply = new Promise<AgentReplyView>((resolve) => { resolveReply = resolve; });
      let replies = 0;
      const { inner } = agentWithCallbacks(() => {
        replies += 1;
        return pendingReply;
      });
      const bridge = new CascadeLedgerBridge({ ledger, inner });
      const announcements: string[] = [];
      bridge.setAnnouncer((speech) => { announcements.push(speech); });

      const retry = bridge.retry(previous.taskId);
      try {
        await Promise.race([retry, nextTurn()]);
        assert.equal(replies, 1);
        const started = activeAttempt(ledger, previous.taskId);
        assert.ok(started);
        assert.notEqual(started.attemptId, previous.attemptId);
        assert.equal(started.state, 'running');

        if (mode === 'dispose') {
          bridge.dispose();
          assert.equal(activeAttempt(ledger, previous.taskId)?.state, 'unknown');
        } else {
          assert.equal(ledger.requestCancel(previous.taskId, started.attemptId, 'User requested cancellation'), true);
          assert.equal(activeAttempt(ledger, previous.taskId)?.cancelRequested, true);
        }

        resolveReply(result);
        await retry;

        if (mode === 'dispose') {
          assert.equal(assertUnknownRetry(ledger, previous).attemptId, started.attemptId);
        } else {
          const attempt = activeAttempt(ledger, previous.taskId);
          assert.equal(attempt?.attemptId, started.attemptId);
          assert.equal(attempt.deferredResult?.attemptId, started.attemptId);
          assert.equal(attempt.deferredResult?.status, 'completed');
          assert.equal(attempt.result, undefined);
        }
        assert.deepEqual(announcements, []);
        assert.deepEqual(ledger.outbox.listAll(), []);
      } finally {
        try {
          bridge.dispose();
        } finally {
          resolveReply(result);
          await retry.catch(() => {});
        }
      }
    });
  });
}


test('S6.1 silent ledger-backed tasks pass enqueue:false and never leave pending outbox entries', async () => {
  await withLedger(async (ledger) => {
    const reports: BackgroundTaskReport[] = [];
    const seenOptions: Array<{ readonly enqueue?: boolean } | undefined> = [];
    const wrapped: BackgroundTaskLedgerV2 = {
      ...ledger,
      get outbox() { return ledger.outbox; },
      get ledgerSeq() { return ledger.ledgerSeq; },
      create: (input) => ledger.create(input),
      start: (taskId, attemptId) => ledger.start(taskId, attemptId),
      bindHandoff: (taskId, attemptId, binding) => ledger.bindHandoff(taskId, attemptId, binding),
      claimAttemptSpeech: (taskId: string, attemptId: string, atMs?: number) =>
        ledger.claimAttemptSpeech(taskId, attemptId, atMs),
      recordResult: (taskId, attemptId, result, options) => {
        seenOptions.push(options);
        return ledger.recordResult(taskId, attemptId, result, options);
      },
      markUnknown: (taskId, attemptId, reason) => ledger.markUnknown(taskId, attemptId, reason),
      requestCancel: (taskId, attemptId, reason) => ledger.requestCancel(taskId, attemptId, reason),
      confirmCancelled: (taskId, attemptId, reason) => ledger.confirmCancelled(taskId, attemptId, reason),
      rejectCancel: (taskId, attemptId, reason) => ledger.rejectCancel(taskId, attemptId, reason),
      retry: (taskId, options) => ledger.retry(taskId, options),
      get: (taskId) => ledger.get(taskId),
      list: () => ledger.list(),
      markRecoveredUnknown: (epoch) => ledger.markRecoveredUnknown(epoch),
      subscribe: (listener) => ledger.subscribe(listener),
      close: () => ledger.close(),
    };
    const bus = new BackgroundTaskBus({
      ledger: wrapped,
      runner: {
        execute: async () => ({ text: '已静默写入记忆', speech: '已静默写入记忆' }),
      },
      onReport: (report) => { reports.push(report); },
    });
    try {
      const handle = bus.dispatch({
        source: 'memory_silent',
        query: '记住我喜欢喝美式',
        silent: true,
      });
      await nextTurn();
      assert.equal(handle.state(), 'completed');
      assert.equal(seenOptions.length, 1);
      assert.equal(seenOptions[0]?.enqueue, false);
      assert.deepEqual(reports, []);
      assert.deepEqual(ledger.outbox.listAll(), []);
    } finally {
      bus.dispose();
    }
  });
});

test('BackgroundTaskRetrier marks the new attempt unknown when continueSubagent returns an unrecognized outcome', async () => {
  await withLedger(async (ledger) => {
    const previous = seedRetryableAttempt(ledger, {
      ...continuationTarget,
      childId,
      parentSessionId,
      childCreatedAt: Date.now(),
    });
    const { inner } = agentWithCallbacks(undefined, async () => ({ outcome: 'mystery' }) as never);
    const retrier = new BackgroundTaskRetrier({
      ledger,
      inner,
      dispatch: () => { throw new Error('dispatch must not run for unrecognized continuation outcome'); },
    });
    const outcome = await retrier.retry(previous.taskId);
    assert.equal(outcome.outcome, 'unknown');
    assertUnknownRetry(ledger, previous);
  });
});
