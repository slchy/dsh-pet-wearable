import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';

import {
  BackgroundTaskBus,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import {
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { assembleStreamingAgent } from '../src/runtime/pipeline-assembly.ts';
import { silentTts } from '../src/providers.ts';
import type {
  AgentProvider,
  AgentReplyView,
  BackgroundTaskReport,
} from '../src/providers.ts';
import type { HostCancelledEvent } from '../src/session/types.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flushCallbacks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await setImmediate();
  }
}

function taskAttempt(
  ledger: BackgroundTaskLedgerV2,
  ref: { readonly taskId: string; readonly attemptId?: string },
) {
  const attemptId = ref.attemptId;
  assert.ok(attemptId, `task handle ${ref.taskId} must carry a ledger attemptId`);
  const task = ledger.get(ref.taskId);
  assert.ok(task, `ledger must retain task ${ref.taskId}`);
  const attempt = task.attempts.find((item) => item.attemptId === attemptId);
  assert.ok(attempt, `ledger must retain attempt ${ref.taskId}:${attemptId}`);
  return attempt;
}

interface AgentFixture {
  readonly agent: AgentProvider;
  readonly cancelCalls: number[];
  readonly cancelledHandlers: Array<((event: HostCancelledEvent) => void) | null>;
}

function agentFixture(reply: AgentProvider['reply']): AgentFixture {
  const result: AgentFixture = {
    cancelCalls: [],
    cancelledHandlers: [],
    agent: {
      name: 'slice-r3-agent',
      reply(userText, image, note, turn) {
        return reply(userText, image, note, turn);
      },
      cancelTurn(ticket) {
        result.cancelCalls.push(ticket?.no ?? 0);
      },
      setNativeCancelledHandler(handler) {
        result.cancelledHandlers.push(handler);
      },
    },
  };
  return result;
}

function liveInternals(host: LiveOrchestrator): {
  readonly ledger: BackgroundTaskLedgerV2;
  readonly bus: BackgroundTaskBus;
} {
  return host as unknown as {
    readonly ledger: BackgroundTaskLedgerV2;
    readonly bus: BackgroundTaskBus;
  };
}

test('R3.2 dispatch and adoption persist real identities before their lifecycle advances', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      async execute() {
        return { text: '完成', speech: '完成' };
      },
    },
    onReport: () => {},
    onLifecycle: (event) => lifecycle.push(event),
    clock,
    now: () => clock.now(),
    log: () => {},
  });
  try {
    const dispatched = bus.dispatch({ source: 'tool_call', query: '派单任务', turnNo: 1 });
    assert.equal(dispatched.accepted, true);
    assert.ok(dispatched.attemptId);
    assert.equal(taskAttempt(ledger, dispatched).attemptId, dispatched.attemptId);
    await clock.drain();
    assert.equal(taskAttempt(ledger, dispatched).state, 'completed');

    const adopted = bus.adoptDispatched(
      { source: 'tool_call', query: '外部移交任务', turnNo: 2 },
      { asyncTargetId: 'adopted-target', asyncKind: 'job' },
    );
    assert.equal(adopted.accepted, true);
    assert.ok(adopted.attemptId);
    assert.equal(taskAttempt(ledger, adopted).state, 'running');
    assert.deepEqual(taskAttempt(ledger, adopted).binding, {
      kind: 'job', asyncTargetId: 'adopted-target', delegated: true,
    });
    assert.ok(lifecycle.some((event) => event.type === 'running' && event.attemptId === adopted.attemptId));
  } finally {
    bus.dispose();
    ledger.close();
  }
});

test('R3.2 async timeout becomes unknown and a strictly matched late result is announced once', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      async execute() {
        return {
          text: '[ASYNC]',
          speech: '',
          asyncDispatched: true,
          asyncTargetId: 'late-target',
          asyncKind: 'job',
        };
      },
    },
    onReport: (report) => reports.push(report),
    onLifecycle: (event) => lifecycle.push(event),
    clock,
    now: () => clock.now(),
    asyncTimeoutMs: 60,
    log: () => {},
  });
  try {
    const handle = bus.dispatch({ source: 'tool_call', query: '迟到结果', turnNo: 3 });
    assert.ok(handle.attemptId);
    await clock.drain();
    assert.equal(taskAttempt(ledger, handle).state, 'running');
    assert.equal(taskAttempt(ledger, handle).binding?.asyncTargetId, 'late-target');

    await clock.runUntil(60);
    assert.equal(taskAttempt(ledger, handle).state, 'unknown');
    assert.equal(handle.state(), 'unknown');
    assert.equal(lifecycle.filter((event) => event.type === 'unknown').length, 1);
    assert.equal(lifecycle.some((event) => event.type === 'failed'), false);
    assert.equal(reports.length, 0);
    assert.equal(ledger.outbox.listAll().some((item) => item.payload.speech.includes('没跑成')), false);

    const callback = {
      taskId: handle.taskId,
      attemptId: handle.attemptId,
      targetId: 'late-target',
      status: 'completed' as const,
    };
    bus.ingestExternalAnnouncement('迟到但匹配的正文', undefined, undefined, 'late-target', callback);
    bus.ingestExternalAnnouncement('迟到但匹配的正文', undefined, undefined, 'late-target', callback);
    assert.equal(taskAttempt(ledger, handle).state, 'completed');
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.attemptId, handle.attemptId);
    assert.ok(reports[0]?.announceId);
    assert.equal(ledger.outbox.listAll().length, 1);
  } finally {
    bus.dispose();
    ledger.close();
  }
});

test('R3.2 disposing an in-flight bus preserves its running attempt and absorbs late completion', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const completion = deferred<Awaited<ReturnType<BackgroundTaskRunner['execute']>>>();
  const entered = deferred<void>();
  let executionSignal: AbortSignal | undefined;
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      execute(request) {
        executionSignal = request.signal;
        entered.resolve();
        return completion.promise;
      },
    },
    onReport: (report) => reports.push(report),
    onLifecycle: (event) => lifecycle.push(event),
    clock,
    now: () => clock.now(),
    log: () => {},
  });

  const handle = bus.dispatch({ source: 'tool_call', query: '释放中的执行', turnNo: 4 });
  assert.ok(handle.attemptId);
  await entered.promise;
  await clock.drain();
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  const beforeDispose = ledger.ledgerSeq;

  bus.dispose();
  assert.equal(executionSignal?.aborted, false);
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  completion.resolve({ text: '迟到完成', speech: '迟到完成' });
  await flushCallbacks();

  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  assert.deepEqual(reports, []);
  assert.equal(lifecycle.some((event) => event.type === 'completed' || event.type === 'failed'), false);
  assert.deepEqual(ledger.outbox.listAll(), []);
  ledger.close();
});

test('R3.3 an orchestrator without an injected ledger shares its ledger outbox and supports retry and native cancellation', async () => {
  let replyCount = 0;
  const fixture = agentFixture(async (text): Promise<AgentReplyView> => {
    replyCount += 1;
    if (text === '需要重试' && replyCount === 2) throw new Error('temporary failure');
    return { text: `答复 ${text}`, speech: `答复 ${text}` };
  });
  const host = new LiveOrchestrator({ inner: fixture.agent, log: () => {} });
  const { ledger, bus } = liveInternals(host);
  const reports: BackgroundTaskReport[] = [];
  host.setTaskReporter((report) => reports.push(report));
  try {
    assert.ok(ledger instanceof InMemoryBackgroundTaskLedgerV2);
    assert.equal(host.outbox, ledger.outbox);
    assert.equal(typeof host.retryBackgroundTask, 'function');
    assert.equal(typeof fixture.cancelledHandlers.at(-1), 'function');

    const announced = bus.dispatch({ source: 'tool_call', query: '生成待播结果' });
    assert.ok(announced.attemptId);
    await flushCallbacks();
    const report = reports.find((item) => item.taskId === announced.taskId);
    assert.ok(report?.attemptId);
    assert.ok(report?.announceId);
    assert.equal(report.attemptId, announced.attemptId);
    assert.equal(ledger.outbox.get(report.announceId)?.status, 'pending');

    const failed = bus.dispatch({ source: 'tool_call', query: '需要重试' });
    assert.ok(failed.attemptId);
    await flushCallbacks();
    assert.equal(taskAttempt(ledger, failed).state, 'failed');
    const retry = await host.retryBackgroundTask?.(failed.taskId, 'explicit retry');
    assert.equal(retry?.outcome, 'dispatched');
    assert.ok(retry?.attemptId);
    await flushCallbacks();
    assert.equal(ledger.get(failed.taskId)?.activeAttemptId, retry?.attemptId);
    assert.equal(taskAttempt(ledger, { taskId: failed.taskId, attemptId: retry?.attemptId ?? '' }).state, 'completed');

    const adopted = bus.adoptDispatched(
      { source: 'tool_call', query: '原生取消' },
      { asyncTargetId: 'native-cancel-target', asyncKind: 'job' },
    );
    const cancelHandler = fixture.cancelledHandlers.at(-1);
    assert.ok(cancelHandler);
    cancelHandler({ targetId: 'native-cancel-target', kind: 'job', reason: 'host cancelled' });
    assert.equal(taskAttempt(ledger, adopted).state, 'cancelled');
    assert.equal(adopted.state(), 'cancelled');
  } finally {
    host.dispose();
  }
  assert.equal(fixture.cancelledHandlers.at(-1), null);
});

test('R3.3 orchestrator disposal does not cancel a reply already executing', async () => {
  const reply = deferred<AgentReplyView>();
  const entered = deferred<void>();
  const fixture = agentFixture(() => {
    entered.resolve();
    return reply.promise;
  });
  const host = new LiveOrchestrator({ inner: fixture.agent, log: () => {} });
  const { ledger, bus } = liveInternals(host);
  const handle = bus.dispatch({ source: 'tool_call', query: '已进入回复' });
  assert.ok(handle.attemptId);
  await entered.promise;
  await flushCallbacks();
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  const beforeDispose = ledger.ledgerSeq;

  host.dispose();
  assert.deepEqual(fixture.cancelCalls, []);
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  reply.resolve({ text: '释放后的迟到答复', speech: '释放后的迟到答复' });
  await flushCallbacks();
  assert.equal(ledger.ledgerSeq, beforeDispose);
  assert.equal(taskAttempt(ledger, handle).state, 'running');
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('R3.4 streaming assembly keeps its default live ledger and outbox on one instance', async () => {
  const fixture = agentFixture(async (text) => ({ text, speech: text }));
  const pipeline = assembleStreamingAgent({
    plan: {
      mode: 'live',
      useOmniPlayback: true,
      useOmniProbeOnly: false,
      useCascadeFastLane: false,
      cascadeKey: '',
      explicit: true,
      notes: [],
    },
    env: { LIVE_API_KEY: 'fixture-key', VOICE_REFINE_ASR_CORPUS: '0' },
    dshAgent: fixture.agent,
    tts: silentTts(24_000),
    activity: { last: 0, inflight: 0 },
    memory: () => '',
    taskStatus: () => '',
    audit: () => {},
    speculate: false,
    refineAsr: null,
    log: () => {},
  });
  try {
    const internals = pipeline.agent as unknown as {
      readonly ledger: BackgroundTaskLedgerV2;
      readonly bus: BackgroundTaskBus;
    };
    assert.ok(internals.ledger instanceof InMemoryBackgroundTaskLedgerV2);
    assert.equal(pipeline.outbox, internals.ledger.outbox);
    const handle = internals.bus.dispatch({ source: 'tool_call', query: '装配结果' });
    assert.ok(handle.attemptId);
    await flushCallbacks();
    assert.equal(pipeline.outbox.listPending().length, 1);
  } finally {
    pipeline.dispose();
  }
});
