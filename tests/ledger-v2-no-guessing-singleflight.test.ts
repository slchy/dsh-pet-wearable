import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BackgroundTaskBus, BackgroundTaskRetrier } from '../src/background-task-bus.ts';
import type {
  BackgroundTaskBusOptions,
  BackgroundTaskLifecycleEvent,
  BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import type { LedgerV2Event, LedgerV2EventType } from '../src/background-task-ledger-v2.ts';
import type { AgentProvider } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import { LiveSideband } from '../src/session/live-sideband.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import { SubagentContinuationAdapter } from '../src/subagent-continuation.ts';
import type {
  ContinuationAskResult,
  ContinuationInput,
  SubagentContinuationHost,
} from '../src/subagent-continuation.ts';

type ExecutionRequest = Parameters<BackgroundTaskRunner['execute']>[0];
type ExecutionReply = Awaited<ReturnType<BackgroundTaskRunner['execute']>>;
type TaskReport = Parameters<BackgroundTaskBusOptions['onReport']>[0];

const parent = 'parent-session';
const firstQuery = 'Check the delivery schedule for the north warehouse.';
const secondQuery = 'Summarize the migration plan for the cobalt orchard.';
const childBusy = { outcome: 'rejected', reason: 'child_busy' };

function openLedger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-v2-singleflight-'));
  const file = join(dir, 'ledger.jsonl');
  const ledger = FileBackgroundTaskLedgerV2.open({ file });

  t.after(() => {
    try {
      ledger.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return { file, ledger };
}

function readEvents<T extends LedgerV2EventType>(
  bytes: Buffer,
  type: T,
): LedgerV2Event<T>[] {
  const events: LedgerV2Event<T>[] = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    if (line.trim() === '') continue;
    const parsed = JSON.parse(line) as LedgerV2Event | { readonly type: 'tx'; readonly events: readonly LedgerV2Event[] };
    if (parsed.type === 'tx') {
      for (const inner of parsed.events) {
        if (inner.type === type) events.push(inner as LedgerV2Event<T>);
      }
      continue;
    }
    if (parsed.type === type) events.push(parsed as LedgerV2Event<T>);
  }
  return events;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBus(
  handoff: (request: ExecutionRequest) => ExecutionReply,
  options: Partial<Pick<BackgroundTaskBusOptions, 'ledger' | 'asyncTimeoutMs'>> = {},
) {
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];
  const reports: TaskReport[] = [];
  const executions = new Map<string, Deferred<ExecutionRequest>>();

  const bus = new BackgroundTaskBus({
    ...options,
    ledger: options.ledger ?? new InMemoryBackgroundTaskLedgerV2(),
    runner: {
      async execute(request) {
        executions.get(request.query)?.resolve(request);
        return handoff(request);
      },
    },
    onLifecycle: (event) => { lifecycle.push(event); },
    onReport: (report) => { reports.push(report); },
  });

  return {
    bus,
    reports,
    stateOf(taskId: string) {
      for (let i = lifecycle.length - 1; i >= 0; i -= 1) {
        if (lifecycle[i]?.taskId === taskId) return lifecycle[i]?.type;
      }
      return undefined;
    },
    async dispatch(query: string) {
      const execution = deferred<ExecutionRequest>();
      executions.set(query, execution);
      bus.dispatch({ query, source: 'dsh_background', silent: false });
      const request = await execution.promise;
      await setImmediate();
      return request;
    },
  };
}

test('S8.1 ledger announcements require an explicit target and deduplicate notice replay', { timeout: 5_000 }, async (t) => {
  const { file, ledger } = openLedger(t);
  const firstTarget = 'job-north';
  const secondTarget = 'job-cobalt';
  const fixture = createBus((request) => ({
    text: '[ASYNC]',
    asyncDispatched: true,
    asyncKind: 'job',
    asyncTargetId: request.query === firstQuery ? firstTarget : secondTarget,
  }), { ledger });
  t.after(() => { fixture.bus.dispose(); });

  const first = await fixture.dispatch(firstQuery);
  const second = await fixture.dispatch(secondQuery);
  assert.ok(first.attemptId);
  assert.ok(second.attemptId);
  const started = readFileSync(file);
  for (const [request, targetId] of [[first, firstTarget], [second, secondTarget]] as const) {
    const handoff = readEvents(started, 'attempt.handoff').find((event) =>
      event.taskId === request.taskId && event.attemptId === request.attemptId);
    assert.equal(handoff?.payload.binding.asyncTargetId, targetId);
    assert.equal(fixture.stateOf(request.taskId), 'running');
  }

  fixture.bus.ingestExternalAnnouncement(secondQuery, undefined, secondQuery);
  await setImmediate();

  const afterUntargeted = readFileSync(file);
  assert.equal(fixture.stateOf(first.taskId), 'running');
  assert.equal(fixture.stateOf(second.taskId), 'running');
  assert.equal(readEvents(afterUntargeted, 'attempt.result').length, 0);
  assert.equal(readEvents(afterUntargeted, 'announce.enqueued').length, 0);
  assert.equal(fixture.reports.filter((report) =>
    report.taskId === first.taskId || report.taskId === second.taskId).length, 0);

  const meta = {
    targetId: secondTarget,
    sourceKind: 'tool-jobs',
    noticeId: '00000000-0000-4000-8000-000000000001',
  } as const;
  fixture.bus.ingestExternalAnnouncement(secondQuery, undefined, undefined, secondTarget, meta);
  await setImmediate();

  const afterTargeted = readFileSync(file);
  const results = readEvents(afterTargeted, 'attempt.result');
  assert.equal(results.length, 1);
  assert.equal(results[0]?.taskId, second.taskId);
  assert.equal(results[0]?.attemptId, second.attemptId);
  assert.equal(results[0]?.payload.result.status, 'completed');
  assert.equal(fixture.stateOf(first.taskId), 'running');

  const enqueued = readEvents(afterTargeted, 'announce.enqueued');
  assert.equal(enqueued.length, 1);
  assert.deepEqual(enqueued[0]?.payload.announcement.sourceRefs, [
    { taskId: second.taskId, attemptId: second.attemptId },
  ]);
  assert.equal(enqueued[0]?.payload.announcement.idempotencyKey, meta.noticeId);

  fixture.bus.ingestExternalAnnouncement(secondQuery, undefined, undefined, secondTarget, meta);
  await setImmediate();

  const afterReplay = readFileSync(file);
  assert.equal(readEvents(afterReplay, 'attempt.result').length, 1);
  assert.equal(readEvents(afterReplay, 'announce.enqueued').length, 1);
  assert.equal(fixture.stateOf(first.taskId), 'running');

  // Even with a SOLE remaining running task (`first`), an untargeted callback must never settle by singleton/FIFO guessing.
  fixture.bus.ingestExternalAnnouncement(firstQuery, undefined, firstQuery);
  await setImmediate();
  assert.equal(fixture.stateOf(first.taskId), 'running');
  assert.equal(readEvents(readFileSync(file), 'attempt.result').length, 1);
});

test('S15.5 unbound announcements require an explicit unique target and task identities settle exactly', { timeout: 5_000 }, async (t) => {
  const sharedHandoff = () => ({
    text: '[ASYNC]', asyncDispatched: true, asyncKind: 'job' as const, asyncTargetId: 'shared-job',
  });
  const multiple = createBus(sharedHandoff);
  const single = createBus((request) => ({
    text: '[ASYNC]', asyncDispatched: true, asyncKind: 'job',
    asyncTargetId: request.query === secondQuery ? 'single-job' : 'other-job',
  }));
  t.after(() => {
    multiple.bus.dispose();
    single.bus.dispose();
  });

  const first = await multiple.dispatch(firstQuery);
  const second = await multiple.dispatch(secondQuery);

  multiple.bus.ingestExternalAnnouncement(secondQuery, undefined, secondQuery);
  await setImmediate();

  assert.equal(multiple.stateOf(first.taskId), 'running');
  assert.equal(multiple.stateOf(second.taskId), 'running');
  assert.equal(multiple.reports.length, 0, '缺少 targetId 的公告只审计');

  multiple.bus.ingestExternalAnnouncement(secondQuery, undefined, undefined, 'shared-job');
  await setImmediate();
  assert.deepEqual([multiple.stateOf(first.taskId), multiple.stateOf(second.taskId)], ['running', 'running']);
  assert.equal(multiple.reports.length, 0, '重复目标不唯一时只审计');

  multiple.bus.ingestExternalAnnouncement('第二条严格匹配结果', undefined, undefined, 'shared-job', {
    taskId: second.taskId,
    attemptId: second.attemptId,
    targetId: 'shared-job',
  });
  await setImmediate();
  assert.equal(multiple.stateOf(first.taskId), 'running');
  assert.equal(multiple.stateOf(second.taskId), 'completed');
  assert.deepEqual(multiple.reports.map(({ taskId, attemptId }) => [taskId, attemptId]), [
    [second.taskId, second.attemptId],
  ]);
  multiple.bus.ingestExternalAnnouncement('重复结果不得二次播报', undefined, undefined, 'shared-job', {
    taskId: second.taskId,
    attemptId: second.attemptId,
    targetId: 'shared-job',
  });
  await setImmediate();
  assert.equal(multiple.reports.length, 1);

  const only = await single.dispatch(secondQuery);
  assert.equal(single.stateOf(only.taskId), 'running');

  single.bus.ingestExternalAnnouncement(secondQuery, undefined, undefined, 'single-job');
  await setImmediate();

  assert.equal(single.stateOf(only.taskId), 'completed');
  assert.equal(single.reports.length, 1);
  assert.equal(single.reports[0]?.taskId, only.taskId);
});

function continuationInput(taskId: string, childId: string): ContinuationInput {
  return {
    taskId,
    oldAttemptId: `${taskId}-old`,
    newAttemptId: `${taskId}-new`,
    childId,
    parentSessionId: parent,
    query: secondQuery,
    reason: 'user_retry',
  };
}

function delivered(childId: string): ContinuationAskResult {
  return {
    text: '[ASYNC]',
    sessionId: parent,
    resumed: true,
    toolReceipts: [{
      callId: `send-${childId}`,
      name: 'send_message',
      targetId: childId,
      resultObserved: true,
      accepted: true,
    }],
  };
}

test('S9.1 the adapter rejects a host-reported busy child before resuming or asking', async (t) => {
  const input = continuationInput('task-busy', 'child-X');
  const resume = t.mock.fn(async (sessionId: string) => ({
    sessionId,
    resumed: true,
    leaseId: 'valid-lease',
  }));
  const ask = t.mock.fn(async () => delivered(input.childId));
  const adapter = new SubagentContinuationAdapter({
    isChildBusy: (childId) => childId === input.childId,
    resumeForContinuation: resume,
    askContinuation: ask,
  });

  const result = await adapter.continue(input);

  assert.equal(resume.mock.callCount(), 0);
  assert.equal(ask.mock.callCount(), 0);
  assert.deepEqual(result, childBusy);
});

for (const firstThrows of [false, true]) {
  test(`S9.1 the adapter releases its per-child lock after ${firstThrows ? 'a host throw' : 'success'}`, { timeout: 5_000 }, async (t) => {
    const enteredAsk = deferred<void>();
    const releaseAsk = deferred<void>();
    const firstInput = continuationInput('task-first', 'child-X');
    const sameChild = continuationInput('task-contender', 'child-X');
    const otherChild = continuationInput('task-independent', 'child-Y');
    const nextInput = continuationInput('task-next', 'child-X');
    let leasesIssued = 0;

    const resume = t.mock.fn(async (sessionId: string) => ({
      sessionId,
      resumed: true,
      leaseId: `lease-${++leasesIssued}`,
    }));
    const ask = t.mock.fn(async (prompt: string, leaseId?: string) => {
      if (leaseId === 'lease-1') {
        enteredAsk.resolve();
        await releaseAsk.promise;
        if (firstThrows) throw new Error('The host disconnected during continuation');
      }
      return delivered(prompt.includes('childId=child-Y\n') ? 'child-Y' : 'child-X');
    });
    const adapter = new SubagentContinuationAdapter({
      resumeForContinuation: resume,
      askContinuation: ask,
    });

    const first = adapter.continue(firstInput);
    try {
      assert.equal(await Promise.race([
        enteredAsk.promise.then(() => 'asking'),
        first.then(() => 'settled'),
        setImmediate('next turn'),
      ]), 'asking');

      const rejected = await Promise.race([
        adapter.continue(sameChild),
        setImmediate('still pending'),
      ]);
      assert.equal(resume.mock.callCount(), 1);
      assert.equal(ask.mock.callCount(), 1);
      assert.deepEqual(rejected, childBusy);

      const independent = await Promise.race([
        adapter.continue(otherChild),
        setImmediate('still pending'),
      ]);
      assert.deepEqual(independent, { outcome: 'accepted', targetId: otherChild.childId });
      assert.equal(resume.mock.callCount(), 2);
      assert.equal(ask.mock.callCount(), 2);
    } finally {
      releaseAsk.resolve();
      await first;
    }

    assert.deepEqual(await first, firstThrows
      ? { outcome: 'unknown' }
      : { outcome: 'accepted', targetId: firstInput.childId });
    assert.deepEqual(await adapter.continue(nextInput), {
      outcome: 'accepted',
      targetId: nextInput.childId,
    });
    assert.equal(resume.mock.callCount(), 3);
    assert.equal(ask.mock.callCount(), 3);
  });
}

test('S9.1 the retrier leaves the ledger unchanged while another task is running on the same child', { timeout: 5_000 }, async (t) => {
  const { file, ledger } = openLedger(t);
  const childId = 'child-X';

  const second = ledger.create({ query: secondQuery, source: 'tool_call', silent: false });
  ledger.start(second.taskId, second.attemptId);
  ledger.bindHandoff(second.taskId, second.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: childId,
    childId,
    parentSessionId: parent,
    dshSessionId: parent,
    delegated: true,
    childCreatedAt: Date.now(),
  });
  ledger.markUnknown(second.taskId, second.attemptId, 'timed_out');

  const first = ledger.create({ query: firstQuery, source: 'tool_call', silent: false });
  ledger.start(first.taskId, first.attemptId);
  ledger.bindHandoff(first.taskId, first.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: childId,
    childId,
    parentSessionId: parent,
    dshSessionId: parent,
    delegated: true,
    childCreatedAt: Date.now(),
  });

  const beforeRetry = readFileSync(file);
  const continueSubagent = t.mock.fn(async () => {
    assert.fail('A busy child must receive no continuation');
  });
  const dispatch = t.mock.fn(() => {
    assert.fail('A busy child must cause no retry dispatch');
  });
  const inner: AgentProvider = {
    name: 'mock-retrier-inner',
    reply: async () => ({ text: 'ok', speech: 'ok', path: 'dsh' }),
    continueSubagent,
  };
  const retrier = new BackgroundTaskRetrier({ ledger, inner, dispatch });

  const result = await retrier.retry(second.taskId);

  assert.equal(continueSubagent.mock.callCount(), 0);
  assert.equal(dispatch.mock.callCount(), 0);
  assert.ok(readFileSync(file).equals(beforeRetry));
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.reason, 'child_busy');
});

for (const leaseId of [undefined, '   ']) {
  test(`S9.2 the adapter rejects a ${leaseId === undefined ? 'missing' : 'whitespace-only'} continuation lease`, async (t) => {
    const input = continuationInput('task-lease', 'child-X');
    const resume = t.mock.fn<SubagentContinuationHost['resumeForContinuation']>(
      async (sessionId) => ({
        sessionId,
        resumed: true,
        ...(leaseId === undefined ? {} : { leaseId }),
      }),
    );
    const ask = t.mock.fn(async () => delivered(input.childId));
    const adapter = new SubagentContinuationAdapter({
      resumeForContinuation: resume,
      askContinuation: ask,
    });

    const result = await adapter.continue(input);

    assert.equal(resume.mock.callCount(), 1);
    assert.equal(ask.mock.callCount(), 0);
    assert.deepEqual(result, { outcome: 'rejected', reason: 'missing_lease' });
  });
}

interface RpcRecord {
  readonly id: number;
  readonly method: string;
  readonly params?: {
    readonly sessionId?: string;
    readonly contentBlocks?: readonly { readonly text?: string }[];
  };
}

class FakeSdkChild extends EventEmitter implements DshChild {
  readonly stdout = new EventEmitter();
  readonly stderr = null;
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (line: string) => this.handle(JSON.parse(line) as RpcRecord),
    end: () => this.exit(),
  });

  private sequence = 0;
  private turn = 0;
  private readonly records: RpcRecord[];

  constructor(records: RpcRecord[]) {
    super();
    this.records = records;
  }

  exit(): void {
    if (!this.stdin.writable) return;
    this.stdin.writable = false;
    this.emit('close', 0);
  }

  kill(): boolean {
    this.exit();
    return true;
  }

  private send(message: Record<string, unknown>): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`));
  }

  private event(sessionId: string, type: string, data: Record<string, unknown> = {}): void {
    this.send({
      method: 'session.event',
      params: { sessionId, event: { seq: ++this.sequence, type, data } },
    });
  }

  private handle(request: RpcRecord): boolean {
    this.records.push(request);
    const sessionId = request.params?.sessionId ?? parent;
    switch (request.method) {
      case 'initialize':
        this.send({ id: request.id, result: { protocolVersion: 1, capabilities: {}, agentCapabilities: {}, authMethods: [] } });
        return true;
      case 'session/new':
      case 'session/resume':
        this.send({ id: request.id, result: { sessionId } });
        return true;
      case 'session/prompt': {
        this.send({ id: request.id, result: {} });
        const turn = ++this.turn;
        setImmediate().then(() => {
          this.send({ method: 'session.status', params: { sessionId, status: 'running' } });
          this.event(sessionId, 'turn/start', { turn });
          this.event(sessionId, 'assistant/message', {
            turn,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: '[ASYNC]' }],
            },
          });
          this.event(sessionId, 'turn/end', { turn, stopReason: 'end_turn' });
          this.send({ method: 'session.status', params: { sessionId, status: 'idle' } });
        });
        return true;
      }
      case 'shutdown':
        this.exit();
        return true;
      default:
        this.send({ id: request.id, result: {} });
        return true;
    }
  }
}

function assertRefusedContinuation(result: ContinuationAskResult) {
  assert.equal(result.text, '');
  assert.equal(result.resumed, false);
  assert.equal(result.toolReceipts.length, 0);
}

test('S9.3 SDK continuations require a fresh, single-use lease even when reset restores the same parent ID', { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-continuation-lease-'));
  const records: RpcRecord[] = [];
  const children: FakeSdkChild[] = [];
  let session: DshSession | undefined;

  t.after(() => {
    try {
      for (const child of children) child.exit();
      if (session !== undefined) {
        session.onAnnounce = null;
        session.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const child = new FakeSdkChild(records);
    children.push(child);
    return child;
  });

  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ id: parent }));

  session = new DshSession({
    program: 'fake-sdk',
    workDir: dir,
    sessionFile,
    mode: 'sdk',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 2_000,
  });

  function prompts() {
    return records.filter((rpc) => rpc.method === 'session/prompt');
  }

  assertRefusedContinuation(await session.askContinuation('no lease'));
  assert.equal(prompts().length, 0);

  const old = await session.resumeForContinuation(parent);
  assert.equal(old.resumed, true);
  assert.equal(old.sessionId, parent);
  const oldLeaseId = old.leaseId;
  assert.ok(oldLeaseId?.trim());

  session.reset();
  writeFileSync(sessionFile, JSON.stringify({ id: parent }));
  assert.equal(session.currentSessionId, parent);

  const missingAfterReset = await session.askContinuation('after reset no lease');
  const staleAfterReset = await session.askContinuation('after reset old lease', oldLeaseId);
  assertRefusedContinuation(missingAfterReset);
  assertRefusedContinuation(staleAfterReset);
  assert.equal(prompts().length, 0);

  const fresh = await session.resumeForContinuation(parent);
  assert.equal(fresh.resumed, true);
  assert.equal(fresh.sessionId, parent);
  const freshLeaseId = fresh.leaseId;
  assert.ok(freshLeaseId?.trim());
  assert.notEqual(freshLeaseId, oldLeaseId);

  const prompt = 'continue with the fresh lease';
  const accepted = await session.askContinuation(prompt, freshLeaseId);
  assert.equal(accepted.resumed, true);
  assert.equal(accepted.sessionId, parent);
  assert.equal(accepted.text, '[ASYNC]');

  assertRefusedContinuation(await session.askContinuation('reuse the fresh lease', freshLeaseId));
  const sent = prompts();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.params?.sessionId, parent);
  assert.ok(JSON.stringify(sent[0]?.params).includes(prompt));
});
