import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import type { BackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import {
  BackgroundTaskBus,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { initialTurnState, transition, type TurnEvent, type TurnRouterState } from '../src/session/turn-state.ts';
import { SentencePump } from '../src/sentence-pump.ts';
import type { AgentProvider, AgentReplyView, TtsProvider } from '../src/providers.ts';
import type { TurnInput } from '../src/engine-contract.ts';
import type {
  CreateTaskV2Input,
  LedgerV2CommittedListener,
  LedgerV2Event,
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
  PersistedExecutionResult,
  PersistedHandoffBinding,
  RecordResultV2Options,
  RecordResultV2Outcome,
  RejectCancelV2Outcome,
} from '../src/background-task-ledger-v2.ts';

type SpokenItem = Parameters<LiveOrchestrator['speakBackgroundReport']>[0];

function pendingLedger(outbox: InMemoryAnnouncementOutbox): BackgroundTaskLedgerV2 {
  return {
    file: 'fixture-ledger.jsonl',
    processEpoch: 'fixture-process',
    get ledgerSeq() { return 0; },
    outbox,
    subscribe: () => () => {},
  } as unknown as BackgroundTaskLedgerV2;
}

class TerminalWriteOutbox extends InMemoryAnnouncementOutbox {
  override recordAttempt(
    announceId: string,
    outcome: Parameters<InMemoryAnnouncementOutbox['recordAttempt']>[1],
    atMs?: number,
  ) {
    const status = this.get(announceId)?.status;
    if (outcome.kind === 'interrupted' && (status === 'dismissed' || status === 'delivered')) {
      throw new Error('terminal outbox entry');
    }
    return super.recordAttempt(announceId, outcome, atMs);
  }
}

class PendingWriteFailureOutbox extends InMemoryAnnouncementOutbox {
  override recordAttempt(
    announceId: string,
    outcome: Parameters<InMemoryAnnouncementOutbox['recordAttempt']>[1],
    atMs?: number,
  ) {
    if (outcome.kind === 'interrupted' && this.get(announceId)?.status === 'pending') {
      throw new Error('fixture I/O error');
    }
    return super.recordAttempt(announceId, outcome, atMs);
  }
}

function liveHarness(outbox: InMemoryAnnouncementOutbox) {
  const logs: string[] = [];
  const audits: Array<{ readonly name: string; readonly data: Record<string, unknown> }> = [];
  const inner = { reply: async () => ({ text: '', speech: '' }) } as unknown as AgentProvider;
  const orchestrator = new LiveOrchestrator({
    inner,
    ledger: pendingLedger(outbox),
    log: (line) => logs.push(line),
    audit: (name, data) => audits.push({ name, data }),
  });
  const answer = { sampleRate: 24_000, wasCancelled: () => false };
  orchestrator.attachAudioLane({
    enqueueSpeech: () => answer,
    canSpeakBackground: () => true,
  } as unknown as Parameters<LiveOrchestrator['attachAudioLane']>[0]);
  return { orchestrator, logs, audits };
}

const interruptedPlayback = {
  spokenBytes: 4_800,
  interrupted: true,
  transcript: '后台播报内容',
  spokenMs: 100,
  totalMs: 1_000,
};

for (const terminal of ['dismissed', 'delivered'] as const) {
  test(`S9.1a 已 ${terminal} 的在途打断视为已结算，记审计并同步部分注记`, async (t) => {
    const outbox = new TerminalWriteOutbox();
    const { orchestrator, logs, audits } = liveHarness(outbox);
    t.after(() => orchestrator.dispose());
    const partial = outbox.enqueue({
      sourceRefs: [],
      payload: { speech: '未播完的旧播报', query: '旧查询', emotion: 'neutral' },
    });
    outbox.recordAttempt(partial.announceId, {
      kind: 'interrupted',
      progress: 'substantial',
      spokenText: '未播完的',
      remainingText: '旧播报',
    });
    assert.equal(outbox.get(partial.announceId)?.status, 'partially_delivered');
    const partialNotesBefore = (
      orchestrator as unknown as { state: { readonly partialNotes: readonly { readonly announceId: string }[] } }
    ).state.partialNotes;
    assert.equal(partialNotesBefore.length, 0);

    const item: SpokenItem = { speech: '后台播报内容', query: '查询结果' };
    let targetId = '';

    const result = await orchestrator.speakBackgroundReport(item, async () => {
      const announcement = outbox.listAll().find((entry) => entry.announceId !== partial.announceId);
      assert.ok(announcement);
      targetId = announcement.announceId;
      if (terminal === 'dismissed') {
        outbox.recordAttempt(targetId, { kind: 'dismissed', reason: 'fixture_cancel' });
      } else {
        outbox.recordAttempt(targetId, { kind: 'spoken', spokenText: '后台播报内容' });
      }
      return interruptedPlayback;
    });

    assert.equal(outbox.get(targetId)?.status, terminal);
    assert.equal(result, 'spoken');
    assert.equal(logs.some((line) => line.includes('记录打断失败')), false);
    const retries = (orchestrator as unknown as { unbackedCancelRetries: WeakMap<object, number> }).unbackedCancelRetries;
    assert.equal(retries.get(item), undefined);
    assert.equal(
      audits.some((event) =>
        event.data.announce_id === targetId
        && event.data.outcome === 'interrupted_settled'
        && event.data.interrupted === true),
      true,
    );
    const partialNotes = (
      orchestrator as unknown as { state: { readonly partialNotes: readonly { readonly announceId: string }[] } }
    ).state.partialNotes;
    assert.equal(partialNotes.some((note) => note.announceId === partial.announceId), true);
  });
}

test('S9.1b pending 写入失败仍首次 defer 并记录错误及重试计数', async (t) => {
  const outbox = new PendingWriteFailureOutbox();
  const { orchestrator, logs } = liveHarness(outbox);
  t.after(() => orchestrator.dispose());
  const item: SpokenItem = { speech: '后台播报内容', query: '查询结果' };

  const result = await orchestrator.speakBackgroundReport(item, async () => interruptedPlayback);

  assert.equal(outbox.listAll()[0]?.status, 'pending');
  assert.equal(result, 'defer');
  assert.equal(logs.some((line) => line.includes('记录打断失败')), true);
  const retries = (orchestrator as unknown as { unbackedCancelRetries: WeakMap<object, number> }).unbackedCancelRetries;
  assert.equal(retries.get(item), 1);
});

function simpleCascade(inner: AgentProvider): CascadeAgent {
  return new CascadeAgent({
    inner,
    apiKey: '',
    speculate: false,
    prefetch: false,
    partialSpeculate: false,
  });
}

test('S10.1/S10.2 旧 liveSink 属主不能解绑新槽，显式与无参解绑仍生效', () => {
  const inner = {
    sink: null as ((text: string) => void) | null,
  };
  const provider = {
    reply: async () => ({ text: '', speech: '' }),
    attachLiveSink(sink: ((text: string) => void) | null) { inner.sink = sink; },
  } as unknown as AgentProvider;
  const agent = simpleCascade(provider);
  const received1: string[] = [];
  const received2: string[] = [];
  const sink1 = (text: string) => received1.push(text);
  const sink2 = (text: string) => received2.push(text);

  agent.attachLiveSink(sink1);
  agent.attachLiveSink(sink2);
  agent.attachLiveSink(null, sink1);
  inner.sink?.('turn-two-token');
  assert.deepEqual(received1, []);
  assert.deepEqual(received2, ['turn-two-token']);

  agent.attachLiveSink(null, sink2);
  inner.sink?.('after-owned-clear');
  assert.deepEqual(received2, ['turn-two-token']);
  agent.attachLiveSink(sink2);
  agent.attachLiveSink(null);
  inner.sink?.('after-unconditional-clear');
  assert.deepEqual(received2, ['turn-two-token']);
});

test('S10.2 旧 AbortSignal 属主不能解绑新轮信号', () => {
  const inner = { reply: async () => ({ text: '', speech: '' }) } as unknown as AgentProvider;
  const agent = simpleCascade(inner);
  const ac1 = new AbortController();
  const ac2 = new AbortController();

  agent.bindTurnAbort(ac2.signal);
  agent.bindTurnAbort(null, ac1.signal);
  const current = (agent as unknown as { turnAbort: AbortSignal | null }).turnAbort;
  assert.strictEqual(current, ac2.signal);

  agent.bindTurnAbort(null, ac2.signal);
  assert.equal((agent as unknown as { turnAbort: AbortSignal | null }).turnAbort, null);
  agent.bindTurnAbort(ac2.signal);
  agent.bindTurnAbort(null);
  assert.equal((agent as unknown as { turnAbort: AbortSignal | null }).turnAbort, null);
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('S10.3 Turn 1 的迟到 finally 不摘掉 Turn 2 的流式槽', async (t) => {
  const calls: Array<{ readonly text: string; readonly reply: Deferred<AgentReplyView> }> = [];
  const stream = { sink: null as ((text: string) => void) | null };
  const inner = {
    reply(text: string) {
      const reply = deferred<AgentReplyView>();
      calls.push({ text, reply });
      return reply.promise;
    },
    attachLiveSink(sink: ((text: string) => void) | null) { stream.sink = sink; },
    cancelTurn() {},
  } as unknown as AgentProvider;
  const agent = simpleCascade(inner);
  const tts = {
    sampleRate: 24_000,
    synthesize: async function* () { yield Buffer.alloc(2); },
  } as unknown as TtsProvider;
  const engine = agent.toEngine(tts);
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  t.after(async () => {
    ac1.abort();
    ac2.abort();
    for (const call of calls) call.reply.resolve({ text: '', speech: '' });
    await flush();
    await flush();
  });
  const firstTurn = { text: 'turn one', note: '' } as unknown as TurnInput;
  const firstIterator = engine.respond(firstTurn, ac1.signal)[Symbol.asyncIterator]();
  const firstNext = firstIterator.next();

  await flush();
  assert.equal(calls.length, 1);
  ac1.abort();
  await firstNext;

  const secondTurn = { text: 'turn two', note: '' } as unknown as TurnInput;
  const secondIterator = engine.respond(secondTurn, ac2.signal)[Symbol.asyncIterator]();
  const secondNext = secondIterator.next();
  await flush();
  assert.equal(calls.length, 2);

  calls[0]?.reply.resolve({ text: 'turn one final', speech: 'turn one final' });
  await flush();
  await flush();
  assert.equal((agent as unknown as { turnAbort: AbortSignal | null }).turnAbort, ac2.signal);
  stream.sink?.('turn-two-token');
  await flush();
  ac2.abort();
  const event = await secondNext;

  assert.equal(event.done, false);
  assert.deepEqual(event.value, { type: 'text', delta: 'turn-two-token' });
  calls[1]?.reply.resolve({ text: 'turn two final', speech: 'turn two final' });
  await flush();
  await firstIterator.return?.();
  await secondIterator.return?.();
  assert.equal((agent as unknown as { turnAbort: AbortSignal | null }).turnAbort, null);
});

interface BusLedgerOptions {
  readonly recordResultFailures?: number;
  readonly markUnknownFails?: boolean;
  readonly rejectCancelFails?: boolean;
}

function busLedgerFixture(options: BusLedgerOptions = {}) {
  const outbox = new InMemoryAnnouncementOutbox();
  const tasks = new Map<string, PersistedBackgroundTaskV2>();
  const listeners = new Set<LedgerV2CommittedListener>();
  const markUnknownCalls: Array<readonly [string, string, string]> = [];
  const rejectCancelCalls: Array<readonly [string, string, string]> = [];
  let ledgerSeq = 1;
  let nextId = 1;
  let recordResultFailures = options.recordResultFailures ?? 0;

  function find(taskId: string, attemptId: string) {
    const task = tasks.get(taskId);
    const attempt = task?.attempts.find((entry) => entry.attemptId === attemptId);
    if (task === undefined || attempt === undefined) throw new Error('fixture attempt missing');
    return { task, attempt };
  }

  function patch(taskId: string, attemptId: string, fields: Partial<PersistedAttemptV2>): void {
    const task = tasks.get(taskId);
    if (task === undefined) return;
    tasks.set(taskId, {
      ...task,
      updatedAtMs: task.updatedAtMs + 1,
      attempts: task.attempts.map((attempt) =>
        attempt.attemptId === attemptId ? { ...attempt, ...fields } : attempt),
    });
  }

  function emit(event: LedgerV2Event): void {
    for (const listener of [...listeners]) listener([event]);
  }

  const ledger = {
    file: 'fixture-ledger.jsonl',
    processEpoch: 'fixture-process',
    get ledgerSeq() { return ledgerSeq; },
    outbox,
    subscribe(listener: LedgerV2CommittedListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    create(input: CreateTaskV2Input) {
      const index = nextId++;
      const taskId = `fixture-task-${index}`;
      const attemptId = `fixture-attempt-${index}`;
      tasks.set(taskId, {
        taskId,
        activeAttemptId: attemptId,
        query: input.query,
        source: input.source,
        silent: input.silent,
        createdAtMs: 0,
        updatedAtMs: 0,
        attempts: [{ attemptId, state: 'queued', processEpoch: 'fixture-process' }],
      });
      return { taskId, attemptId };
    },
    start(taskId: string, attemptId: string) { patch(taskId, attemptId, { state: 'running' }); },
    bindHandoff(taskId: string, attemptId: string, binding: PersistedHandoffBinding) {
      patch(taskId, attemptId, { binding });
    },
    requestCancel(taskId: string, attemptId: string) {
      const { attempt } = find(taskId, attemptId);
      if (attempt.state !== 'queued' && attempt.state !== 'running' && attempt.state !== 'unknown') return false;
      patch(taskId, attemptId, { cancelRequested: true });
      return true;
    },
    confirmCancelled(taskId: string, attemptId: string) {
      patch(taskId, attemptId, { state: 'cancelled', cancelRequested: false });
      const eventSeq = ledgerSeq++;
      emit({
        schema: 2,
        ledgerSeq: eventSeq,
        type: 'attempt.cancelled',
        taskId,
        attemptId,
        processEpoch: 'fixture-process',
        payload: { atMs: 0 },
      });
    },
    rejectCancel(taskId: string, attemptId: string, code: string): RejectCancelV2Outcome {
      rejectCancelCalls.push([taskId, attemptId, code]);
      if (options.rejectCancelFails === true) throw new Error('fixture rejectCancel I/O error');
      patch(taskId, attemptId, { cancelRequested: false });
      return { outcome: 'rejected' };
    },
    markUnknown(taskId: string, attemptId: string, reason: string) {
      markUnknownCalls.push([taskId, attemptId, reason]);
      if (options.markUnknownFails === true) throw new Error('fixture markUnknown I/O error');
      patch(taskId, attemptId, { state: 'unknown', cancelRequested: false });
      const eventSeq = ledgerSeq++;
      emit({
        schema: 2,
        ledgerSeq: eventSeq,
        type: 'attempt.unknown',
        taskId,
        attemptId,
        processEpoch: 'fixture-process',
        payload: { reason, atMs: 0 },
      });
    },
    recordResult(
      taskId: string,
      attemptId: string,
      result: PersistedExecutionResult,
      _recordOptions?: RecordResultV2Options,
    ): RecordResultV2Outcome {
      if (recordResultFailures > 0) {
        recordResultFailures -= 1;
        throw new Error('fixture recordResult I/O error');
      }
      const { attempt } = find(taskId, attemptId);
      if (attempt.cancelRequested === true) {
        patch(taskId, attemptId, { deferredResult: result });
        return { outcome: 'deferred' };
      }
      patch(taskId, attemptId, { state: result.status, cancelRequested: false, result });
      return { outcome: 'recorded' };
    },
    get(taskId: string) { return tasks.get(taskId); },
    list() { return [...tasks.values()]; },
    canContinue() { return false; },
    markRecoveredUnknown() { throw new Error('unexpected markRecoveredUnknown'); },
    retry() { throw new Error('unexpected retry'); },
    prune() { throw new Error('unexpected prune'); },
    close() {},
  } as unknown as BackgroundTaskLedgerV2;

  return { ledger, markUnknownCalls, rejectCancelCalls, getAttempt: (key: TaskKey) =>
    ledger.get(key[0])?.attempts.find((entry) => entry.attemptId === key[1]) };
}

type TaskKey = readonly [taskId: string, attemptId: string];

function busHarness(t: TestContext, runner: BackgroundTaskRunner, options: BusLedgerOptions = {}) {
  const fixture = busLedgerFixture(options);
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: unknown[] = [];
  const logs: string[] = [];
  const bus = new BackgroundTaskBus({
    ledger: fixture.ledger,
    runner,
    onLifecycle: (event) => lifecycle.push(event),
    onReport: (report) => reports.push(report),
    log: (line) => logs.push(line),
  });
  t.after(async () => {
    bus.dispose();
    await flush();
  });
  function dispatch(options: { readonly silent?: boolean } = {}) {
    const handle = bus.dispatch({
      source: options.silent === true ? 'memory_silent' : 'tool_call',
      query: 'fixture task',
      ...(options.silent === true ? { silent: true } : {}),
    });
    assert.ok(handle.attemptId);
    return { handle, key: [handle.taskId, handle.attemptId] as const };
  }
  return { ...fixture, bus, lifecycle, reports, logs, dispatch };
}

type RunnerOutput = Awaited<ReturnType<BackgroundTaskRunner['execute']>>;

for (const finishKind of ['finishOk', 'finishErr'] as const) {
  test(`S11.1a ${finishKind} 的 WAL 结果写失败由 markUnknown 收敛`, async (t) => {
    let resolveRunner!: (value: RunnerOutput) => void;
    let rejectRunner!: (error: unknown) => void;
    const runner: BackgroundTaskRunner = {
      execute: () => new Promise<RunnerOutput>((resolve, reject) => {
        resolveRunner = resolve;
        rejectRunner = reject;
      }),
    };
    const fixture = busHarness(t, runner, { recordResultFailures: 1 });
    const { handle, key } = fixture.dispatch();
    await flush();
    if (finishKind === 'finishOk') resolveRunner({ text: 'fixture result' });
    else rejectRunner(new Error('fixture runner failure'));
    await flush();
    await flush();

    assert.deepEqual(
      fixture.markUnknownCalls,
      [[key[0], key[1], 'result_record_failed']],
      JSON.stringify({ state: handle.state(), lifecycle: fixture.lifecycle, logs: fixture.logs }),
    );
    assert.equal(handle.state(), 'unknown');
    assert.equal(fixture.getAttempt(key)?.state, 'unknown');
    assert.deepEqual(fixture.lifecycle.map((event) => event.type), ['queued', 'running', 'unknown']);
    assert.equal(fixture.reports.length, 0);
  });

  test(`S11.1b ${finishKind} 与 markUnknown 同时失败时保留 running 投影`, async (t) => {
    let resolveRunner!: (value: RunnerOutput) => void;
    let rejectRunner!: (error: unknown) => void;
    const runner: BackgroundTaskRunner = {
      execute: () => new Promise<RunnerOutput>((resolve, reject) => {
        resolveRunner = resolve;
        rejectRunner = reject;
      }),
    };
    const fixture = busHarness(t, runner, { recordResultFailures: 1, markUnknownFails: true });
    const { handle, key } = fixture.dispatch();
    await flush();
    if (finishKind === 'finishOk') resolveRunner({ text: 'fixture result' });
    else rejectRunner(new Error('fixture runner failure'));
    await flush();
    await flush();

    assert.equal(handle.state(), 'running');
    assert.equal(fixture.getAttempt(key)?.state, 'running');
    assert.equal(fixture.lifecycle.some((event) => event.type === 'unknown'), false);
    assert.equal(fixture.reports.length, 0);
  });
}

test('S11.1a 静默异步移交的结果写失败由 markUnknown 收敛', async (t) => {
  const fixture = busHarness(t, handoffRunner(), { recordResultFailures: 1 });
  const { handle, key } = fixture.dispatch({ silent: true });
  await flush();
  await flush();

  assert.deepEqual(fixture.markUnknownCalls, [[key[0], key[1], 'result_record_failed']]);
  assert.equal(handle.state(), 'unknown');
  assert.equal(fixture.getAttempt(key)?.state, 'unknown');
  assert.deepEqual(fixture.lifecycle.map((event) => event.type), ['queued', 'running', 'unknown']);
  assert.equal(fixture.reports.length, 0);
});

test('S11.1b 静默异步移交的 markUnknown 失败时保留 running 投影', async (t) => {
  const fixture = busHarness(t, handoffRunner(), {
    recordResultFailures: 1,
    markUnknownFails: true,
  });
  const { handle, key } = fixture.dispatch({ silent: true });
  await flush();
  await flush();

  assert.deepEqual(fixture.markUnknownCalls, [[key[0], key[1], 'result_record_failed']]);
  assert.equal(handle.state(), 'running');
  assert.equal(fixture.getAttempt(key)?.state, 'running');
  assert.equal(fixture.lifecycle.some((event) => event.type === 'unknown'), false);
  assert.equal(fixture.reports.length, 0);
});

function handoffRunner(): BackgroundTaskRunner {
  return {
    async execute() {
      return {
        text: '',
        asyncDispatched: true,
        asyncKind: 'continuable_subagent',
        asyncTargetId: 'fixture-child',
        asyncChildId: 'fixture-child',
      };
    },
    cancelRunning() { throw new Error('fixture host refused cancellation'); },
  };
}

function internalPhase(bus: BackgroundTaskBus, taskId: string): string | undefined {
  const tasks = (bus as unknown as { tasks: Map<string, { phase: { kind: string } }> }).tasks;
  return tasks.get(taskId)?.phase.kind;
}

for (const markUnknownFails of [false, true]) {
  test(`S11.2${markUnknownFails ? 'b' : 'a'} rejectCancel 失败${markUnknownFails ? '且 markUnknown 失败' : '后以 markUnknown 收敛'}`, async (t) => {
    const fixture = busHarness(t, handoffRunner(), { rejectCancelFails: true, markUnknownFails });
    const { handle, key } = fixture.dispatch();
    await flush();
    assert.equal(fixture.getAttempt(key)?.binding?.asyncTargetId, 'fixture-child');

    assert.equal(fixture.bus.cancelAll('fixture_cancel'), false);

    assert.deepEqual(fixture.rejectCancelCalls, [[key[0], key[1], 'cancel_refused_by_host']]);
    assert.equal(fixture.reports.length, 0);
    if (markUnknownFails) {
      assert.deepEqual(fixture.markUnknownCalls, [[key[0], key[1], 'cancel_reject_failed']]);
      assert.equal(handle.state(), 'running');
      assert.equal(internalPhase(fixture.bus, key[0]), 'cancelling');
      assert.equal(fixture.getAttempt(key)?.state, 'running');
      assert.equal(fixture.getAttempt(key)?.cancelRequested, true);
      assert.equal(fixture.lifecycle.some((event) => event.type === 'unknown'), false);
      assert.equal(fixture.lifecycle.map((event) => String(event.type)).includes('cancel_rejected'), false);
    } else {
      assert.deepEqual(fixture.markUnknownCalls, [[key[0], key[1], 'cancel_reject_failed']]);
      assert.equal(handle.state(), 'unknown');
      assert.equal(fixture.getAttempt(key)?.state, 'unknown');
      assert.equal(fixture.lifecycle.at(-1)?.type, 'unknown');
    }
  });
}

function apply(state: TurnRouterState, event: TurnEvent) {
  return transition(state, event);
}

test('S12.1a 连续 detach 保留旧尾屏障，Q1 的迟到文本与 turn_end 不结算 Q2', () => {
  let state = initialTurnState();
  state = apply(state, { type: 'arm', ticket: null }).state;
  state = apply(state, { type: 'turn_start', turn: 1, generation: null }).state;
  state = apply(state, { type: 'detach', userText: 'Q1', text: '' }).state;
  state = apply(state, { type: 'finish' }).state;
  state = apply(state, { type: 'arm', ticket: null }).state;
  state = apply(state, { type: 'detach', userText: 'Q2', text: '' }).state;

  assert.deepEqual(state.lease, { kind: 'unbound', userText: 'Q2', text: '' });
  assert.deepEqual(state.tail, { kind: 'awaiting_old_idle', turn: 1 });
  const oldText = apply(state, { type: 'assistant_text', text: 'A1_final', turn: 1 });
  assert.deepEqual(oldText.output, { type: 'assistant_routed', to: 'dropped' });
  state = oldText.state;
  const oldEnd = apply(state, { type: 'turn_end', turn: 1 });
  assert.equal(oldEnd.output?.type, undefined);
  assert.deepEqual(oldEnd.state.lease, { kind: 'unbound', userText: 'Q2', text: '' });

  state = apply(oldEnd.state, { type: 'turn_start', turn: 2, generation: null }).state;
  const newText = apply(state, { type: 'assistant_text', text: 'A2', turn: 2 });
  assert.deepEqual(newText.output, { type: 'assistant_routed', to: 'lease' });
  const newEnd = apply(newText.state, { type: 'turn_end', turn: 2 });
  assert.deepEqual(newEnd.output, {
    type: 'lease_settled',
    lease: { userText: 'Q2', text: 'A2' },
    newerForeground: false,
  });
});

test('S12.1b lease 为 none 时 detach 仍回退绑定 currentTurn', () => {
  let state = initialTurnState();
  state = apply(state, { type: 'turn_start', turn: 7, generation: null }).state;
  state = apply(state, { type: 'arm', ticket: null }).state;
  state = apply(state, { type: 'detach', userText: 'Q', text: '' }).state;
  assert.deepEqual(state.lease, { kind: 'bound', turn: 7, userText: 'Q', text: '' });
});

test('S12.1c 三连 detach 不把 Q3 绑定到仍未结束的旧轮', () => {
  let state = initialTurnState();
  state = apply(state, { type: 'arm', ticket: null }).state;
  state = apply(state, { type: 'turn_start', turn: 1, generation: null }).state;
  state = apply(state, { type: 'detach', userText: 'Q1', text: '' }).state;
  state = apply(state, { type: 'finish' }).state;

  state = apply(state, { type: 'arm', ticket: null }).state;
  state = apply(state, { type: 'detach', userText: 'Q2', text: '' }).state;
  assert.deepEqual(state.lease, { kind: 'unbound', userText: 'Q2', text: '' });
  assert.deepEqual(state.tail, { kind: 'awaiting_old_idle', turn: 1 });
  state = apply(state, { type: 'finish' }).state;

  state = apply(state, { type: 'arm', ticket: null }).state;
  state = apply(state, { type: 'detach', userText: 'Q3', text: '' }).state;
  assert.equal(state.lease.kind, 'unbound');
  if (state.lease.kind === 'unbound') assert.equal(state.lease.userText, 'Q3');
  assert.deepEqual(state.tail, { kind: 'awaiting_old_idle', turn: 1 });

  const oldText = apply(state, { type: 'assistant_text', text: 'T1 late reply', turn: 1 });
  assert.deepEqual(oldText.output, { type: 'assistant_routed', to: 'dropped' });
  const oldEnd = apply(oldText.state, { type: 'turn_end', turn: 1 });
  assert.equal(oldEnd.output?.type, undefined);
  assert.equal(oldEnd.state.lease.kind, 'unbound');
  if (oldEnd.state.lease.kind === 'unbound') assert.equal(oldEnd.state.lease.userText, 'Q3');

  const q3Start = apply(oldEnd.state, { type: 'turn_start', turn: 3, generation: null });
  const q3Text = apply(q3Start.state, { type: 'assistant_text', text: 'Q3 reply', turn: 3 });
  const q3End = apply(q3Text.state, { type: 'turn_end', turn: 3 });
  assert.deepEqual(q3End.output, {
    type: 'lease_settled',
    lease: { userText: 'Q3', text: 'Q3 reply' },
    newerForeground: false,
  });
});

function sentencePumpFixture(synthesized: string[], logs: string[] = []) {
  return new SentencePump({
    synthesize: (text) => (async function* () {
      synthesized.push(text);
      yield Buffer.alloc(2);
    })(),
    onChunk: () => {},
    clean: (text) => text.replace(/\[开心\]/gu, '').trim(),
    resolveEmotion: () => undefined,
    log: (line) => logs.push(line),
  });
}

test('S13.1a drain 补播流式无标点尾句', async () => {
  const streamed: string[] = [];
  const first = sentencePumpFixture(streamed);
  first.push('前半句。好');
  await first.drain('前半句。好');
  assert.deepEqual(streamed, ['前半句。', '好']);
});

test('S13.1b 整段无标点的流式回复在 drain 时完整合成', async () => {
  const wholeReply: string[] = [];
  const second = sentencePumpFixture(wholeReply);
  second.push('你好');
  await second.drain('你好');
  assert.deepEqual(wholeReply, ['你好']);
});

test('S13.2 清洗为空的尾部不合成或告警，非流式回复仍一次整段合成', async () => {
  const synthesized: string[] = [];
  const logs: string[] = [];
  const whitespace = sentencePumpFixture(synthesized, logs);
  whitespace.push('你好。');
  await whitespace.drain('你好。   ');

  const emotionOnly = sentencePumpFixture(synthesized, logs);
  emotionOnly.push('你好。');
  await emotionOnly.drain('你好。 [开心] ');
  assert.deepEqual(synthesized, ['你好。', '你好。']);
  assert.equal(logs.length, 0);

  const nonStreamed: string[] = [];
  const whole = sentencePumpFixture(nonStreamed);
  await whole.drain('整段没有断句标点');
  assert.deepEqual(nonStreamed, ['整段没有断句标点']);
});
