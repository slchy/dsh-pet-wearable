import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { AskResult, DshSession } from '../src/session.ts';
import type { DshChild } from '../src/session/sdk-process.ts';

const PARENT = 'r3-parent-session';
const CHILD = 'r3-child';

interface Rpc {
  readonly id: number;
  readonly method: string;
  readonly params: {
    readonly sessionId?: string;
    readonly contentBlocks?: readonly { readonly text?: string }[];
  };
}

interface HostEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

interface PromptPlan {
  readonly turn: number;
  readonly text?: string;
  readonly emit?: (sdk: FakeSdk, sessionId: string) => void;
  readonly afterEnd?: readonly HostEvent[];
  readonly hold?: boolean;
}

interface ContinuationToolReceipt {
  readonly callId?: string;
  readonly name: string;
  readonly targetId?: string;
  readonly resultObserved: boolean;
  readonly isError?: boolean;
  readonly accepted?: boolean;
}

interface ContinuationAskResult {
  readonly text: string;
  readonly sessionId: string | null;
  readonly resumed: boolean;
  readonly toolReceipts: readonly ContinuationToolReceipt[];
}

interface ContinuationResumeResult {
  readonly sessionId: string | null;
  readonly resumed: boolean;
  readonly leaseId?: string;
}

interface ContinuationHostShape {
  resumeForContinuation(expectedParentSessionId: string): Promise<ContinuationResumeResult>;
  askContinuation(prompt: string, leaseId?: string): Promise<ContinuationAskResult>;
}

/** 通过真实 JSON-RPC stdio 入口驱动 DshSession。 */
class FakeSdk extends EventEmitter implements DshChild {
  readonly stdout = new EventEmitter();
  readonly stderr = null;
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (line: string) => this.handle(JSON.parse(line) as Rpc),
    end: () => this.exit(),
  });

  private sequence = 0;
  private held: { readonly sessionId: string; readonly plan: PromptPlan } | null = null;
  readonly records: Rpc[];
  readonly plans: ReadonlyMap<string, PromptPlan>;
  readonly resumeFailures: ReadonlySet<string>;

  constructor(
    records: Rpc[],
    plans: ReadonlyMap<string, PromptPlan>,
    resumeFailures: ReadonlySet<string>,
  ) {
    super();
    this.records = records;
    this.plans = plans;
    this.resumeFailures = resumeFailures;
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

  event(sessionId: string, type: string, data: Record<string, unknown>): void {
    this.send({
      method: 'session.event',
      params: { sessionId, event: { seq: ++this.sequence, type, data } },
    });
  }

  start(sessionId: string, turn: number): void {
    this.status(sessionId, 'running');
    this.event(sessionId, 'turn/start', { turn });
  }

  releaseHeld(): void {
    const held = this.held;
    this.held = null;
    if (held !== null) this.finish(held.sessionId, held.plan);
  }

  private finish(sessionId: string, plan: PromptPlan): void {
    this.event(sessionId, 'assistant/message', {
      turn: plan.turn,
      message: { content: [{ type: 'text', text: plan.text ?? '[ASYNC]' }] },
    });
    this.event(sessionId, 'turn/end', {
      turn: plan.turn,
      reason: { kind: 'completed' },
    });
    for (const event of plan.afterEnd ?? []) this.event(sessionId, event.type, event.data);
    this.status(sessionId, 'idle');
  }

  status(sessionId: string, status: string): void {
    this.send({ method: 'session.status', params: { sessionId, status } });
  }

  private send(frame: object): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
  }

  private handle(rpc: Rpc): void {
    this.records.push(rpc);
    const { id, method, params } = rpc;
    const { sessionId } = params;
    switch (method) {
      case 'initialize':
      case 'session/fork':
        this.send({ id, result: {} });
        return;
      case 'session/cancel':
        this.send({ id, result: { accepted: false } });
        return;
      case 'session/resume':
        if (sessionId !== undefined && this.resumeFailures.has(sessionId)) {
          this.send({ id, error: { code: -32001, message: 'fixture resume failure' } });
        } else {
          this.send({ id, result: { sessionId } });
        }
        return;
      case 'session/prompt': {
        const text = params.contentBlocks?.[0]?.text;
        const plan = text === undefined ? undefined : this.plans.get(text);
        if (sessionId === undefined || plan === undefined) {
          this.send({ id, error: { code: -32000, message: 'unplanned fixture prompt' } });
          return;
        }
        this.send({ id, result: {} });
        this.start(sessionId, plan.turn);
        plan.emit?.(this, sessionId);
        if (plan.hold === true) this.held = { sessionId, plan };
        else this.finish(sessionId, plan);
        return;
      }
      case 'shutdown':
        this.exit();
        return;
      default:
        this.send({ id, error: { code: -32000, message: `unplanned fixture RPC ${method}` } });
    }
  }
}

async function makeHarness(t: TestContext) {
  const [{ DshSession }, { SdkProcess }, { LiveSideband }] = await Promise.all([
    import('../src/session.ts'),
    import('../src/session/sdk-process.ts'),
    import('../src/session/live-sideband.ts'),
  ]);
  assert.equal(typeof DshSession, 'function', 'DshSession runtime export');
  assert.equal(typeof SdkProcess, 'function', 'SdkProcess runtime export');
  assert.equal(typeof LiveSideband, 'function', 'LiveSideband runtime export');

  const directory = mkdtempSync(join(tmpdir(), 'session-r3-'));
  const sessionFile = join(directory, 'session.json');
  const records: Rpc[] = [];
  const plans = new Map<string, PromptPlan>();
  const resumeFailures = new Set<string>();
  const processes: FakeSdk[] = [];
  let session: DshSession | undefined;

  t.after(() => {
    try {
      for (const sdk of processes) sdk.exit();
      if (session !== undefined) {
        session.onAnnounce = null;
        session.stop();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const sdk = new FakeSdk(records, plans, resumeFailures);
    processes.push(sdk);
    return sdk;
  });

  writeFileSync(sessionFile, JSON.stringify({ id: PARENT }));
  session = new DshSession({
    program: 'fake-sdk',
    mode: 'sdk',
    workDir: directory,
    sessionFile,
  });
  return { session, plans, records, processes, resumeFailures, sessionFile };
}

async function settled<T>(action: () => Promise<T>, description: string): Promise<T> {
  let value!: T;
  await assert.doesNotReject(async () => { value = await action(); }, description);
  return value;
}

function ask(session: DshSession, text: string): Promise<AskResult> {
  return settled(() => session.ask(text), `ask should complete for ${text}`);
}

function latestSdk(harness: Awaited<ReturnType<typeof makeHarness>>): FakeSdk {
  const sdk = harness.processes.at(-1);
  assert.ok(sdk, 'fake SDK must be running');
  return sdk;
}

function hostFor(session: DshSession): ContinuationHostShape {
  const raw = session as unknown as Partial<ContinuationHostShape>;
  const resumeForContinuation = raw.resumeForContinuation;
  const askContinuation = raw.askContinuation;
  assert.equal(typeof resumeForContinuation, 'function', 'resumeForContinuation runtime method');
  assert.equal(typeof askContinuation, 'function', 'askContinuation runtime method');
  if (typeof resumeForContinuation !== 'function' || typeof askContinuation !== 'function') {
    throw new TypeError('continuation host methods are unavailable');
  }
  return {
    resumeForContinuation: resumeForContinuation.bind(session),
    askContinuation: askContinuation.bind(session),
  };
}

function promptTexts(records: readonly Rpc[]): string[] {
  return records.flatMap((record) => {
    if (record.method !== 'session/prompt') return [];
    const text = record.params.contentBlocks?.[0]?.text;
    return text === undefined ? [] : [text];
  });
}

function sendMessageCall(
  sdk: FakeSdk,
  sessionId: string,
  turn: number,
  targetId: string,
  callId?: string,
): void {
  sdk.event(sessionId, 'tool/call', {
    turn,
    step: 1,
    ...(callId === undefined ? {} : { callId }),
    name: 'send_message',
    arguments: JSON.stringify({ agent_id: targetId, message: '继续处理' }),
  });
}

function genericToolCall(sdk: FakeSdk, sessionId: string, turn: number, callId: string): void {
  sdk.event(sessionId, 'tool/call', {
    turn,
    step: 1,
    callId,
    name: 'bash',
    arguments: JSON.stringify({ command: 'echo fixture' }),
  });
}

function toolResult(
  sdk: FakeSdk,
  sessionId: string,
  turn: number,
  callId?: string,
): void {
  sdk.event(sessionId, 'tool/result', {
    turn,
    step: 2,
    accepted: true,
    message: {
      role: 'tool',
      ...(callId === undefined ? {} : { toolCallId: callId }),
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
      source: { kind: 'tool', ...(callId === undefined ? {} : { callId }) },
    },
  });
}

function registerJob(
  sdk: FakeSdk,
  sessionId: string,
  jobId: string,
  callId: string,
): void {
  sdk.event(sessionId, 'job/registered', {
    jobId,
    owner: sessionId,
    kind: 'background',
    label: `fixture ${jobId}`,
    startedAt: 1,
    toolCall: { callId },
  });
}

function settleJob(sdk: FakeSdk, sessionId: string, jobId: string, owner: string): void {
  sdk.event(sessionId, 'job/settled', {
    jobId,
    owner,
    kind: 'background',
    label: `fixture ${jobId}`,
    startedAt: 1,
    finishedAt: 2,
    status: 'completed',
    cause: 'producer',
    producerReported: true,
  });
}

function spontaneousNotice(
  sdk: FakeSdk,
  sessionId: string,
  turn: number,
  text: string,
  jobId?: string,
): void {
  const noticeBody = jobId === undefined
    ? `后台作业完成 ${turn}`
    : `background job ${jobId} finished (${turn})`;
  sdk.start(sessionId, turn);
  sdk.event(sessionId, 'user/message', {
    id: `notice-${turn}`,
    role: 'user',
    content: [{ type: 'text', text: noticeBody }],
    source: { kind: 'tool-jobs', form: 'notice', summary: noticeBody },
  });
  sdk.event(sessionId, 'assistant/message', {
    turn,
    message: { content: [{ type: 'text', text }] },
  });
  sdk.event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
  sdk.status(sessionId, 'idle');
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('S22 A/B 续作租约独立且换主会话后旧 lease 不发送 prompt', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  const host = hostFor(h.session);
  h.plans.set('A continuation before switch', {
    turn: 1,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 1, CHILD, 'lease-send');
      toolResult(sdk, sessionId, 1, 'lease-send');
    },
  });
  h.plans.set('ordinary replacement', { turn: 2, text: '普通答复' });
  h.plans.set('A continuation after switch', {
    turn: 3,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 3, CHILD, 'stale-lease-send');
      toolResult(sdk, sessionId, 3, 'stale-lease-send');
    },
  });

  const a = await settled(() => host.resumeForContinuation(PARENT), 'A resume should complete');
  const aAgain = await settled(() => host.resumeForContinuation(PARENT), 'second A resume should complete');
  const b = await settled(
    () => host.resumeForContinuation('different-parent'),
    'B resume mismatch should return a failed result',
  );
  const leaseForRetention = typeof a.leaseId === 'string' ? a.leaseId : 'missing-first-lease';
  const retained = await settled(
    () => host.askContinuation('A continuation before switch', leaseForRetention),
    'A continuation should remain available after B fails',
  );

  // 普通 ask 恢复不同的已保存会话，切换当前主会话但不重置 DshSession。
  writeFileSync(h.sessionFile, JSON.stringify({ id: 'replacement-parent' }));
  const ordinary = await ask(h.session, 'ordinary replacement');
  const staleLease = await settled(
    () => host.askContinuation(
      'A continuation after switch',
      typeof aAgain.leaseId === 'string' ? aAgain.leaseId : 'missing-second-lease',
    ),
    'A continuation after a session switch should return a result',
  );

  assert.equal(b.leaseId, undefined, 'failed B resume must not create a lease');
  assert.equal(b.resumed, false, 'failed B resume must be explicit');
  assert.equal(typeof a.leaseId, 'string', 'successful resume must return an opaque leaseId');
  assert.equal(typeof aAgain.leaseId, 'string', 'each successful resume must return a leaseId');
  assert.equal(retained.resumed, true, 'A lease must remain valid after B resume fails');
  assert.equal(retained.toolReceipts.some((item) => item.name === 'send_message' && item.resultObserved), true);
  assert.notEqual(ordinary.sessionId, PARENT, 'ordinary ask must open the replacement session');
  assert.equal(staleLease.resumed, false, 'A lease cannot send after its parent changed');
  assert.equal(staleLease.text, '', 'rejected lease continuation has empty text');
  assert.deepEqual(staleLease.toolReceipts, [], 'rejected lease continuation has no receipts');
  assert.equal(promptTexts(h.records).includes('A continuation before switch'), true);
  assert.equal(promptTexts(h.records).includes('A continuation after switch'), false);
});

test('S22 缺失租约被拒绝且未知 lease 不发送 prompt', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  const host = hostFor(h.session);
  h.plans.set('seed', { turn: 1, text: 'seed' });
  h.plans.set('no-lease continuation', {
    turn: 2,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 2, CHILD, 'no-lease-send');
      toolResult(sdk, sessionId, 2, 'no-lease-send');
    },
  });
  h.plans.set('unknown continuation', {
    turn: 3,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 3, CHILD, 'unknown-send');
      toolResult(sdk, sessionId, 3, 'unknown-send');
    },
  });
  h.plans.set('reset continuation', {
    turn: 4,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 4, CHILD, 'reset-send');
      toolResult(sdk, sessionId, 4, 'reset-send');
    },
  });

  await ask(h.session, 'seed');
  // S9.3：没有 leaseId 一律拒绝，绝不再走无租约的旧兼容路径。
  const noLease = await settled(
    () => host.askContinuation('no-lease continuation'),
    'missing lease should return a rejected result',
  );
  const resume = await settled(() => host.resumeForContinuation(PARENT), 'resume should complete');
  const unknown = await settled(
    () => host.askContinuation('unknown continuation', 'unknown-lease'),
    'unknown lease should return a non-throwing result',
  );
  h.session.reset();
  writeFileSync(h.sessionFile, JSON.stringify({ id: PARENT }));
  const afterReset = await settled(
    () => host.askContinuation('reset continuation', typeof resume.leaseId === 'string' ? resume.leaseId : 'old-lease'),
    'reset lease should return a non-throwing result',
  );

  assert.equal(noLease.resumed, false, 'missing lease must not resume a continuation');
  assert.equal(noLease.text, '', 'missing lease must return empty text');
  assert.deepEqual(noLease.toolReceipts, [], 'missing lease must return no tool receipts');
  assert.equal(promptTexts(h.records).includes('no-lease continuation'), false);
  assert.equal(typeof resume.leaseId, 'string', 'new resume must create a lease for later guarded calls');
  assert.equal(unknown.resumed, false, 'unknown lease must not be accepted');
  assert.equal(unknown.text, '', 'unknown lease must return empty text');
  assert.deepEqual(unknown.toolReceipts, [], 'unknown lease must return no tool receipts');
  assert.equal(promptTexts(h.records).includes('unknown continuation'), false);
  assert.equal(afterReset.resumed, false, 'reset must clear the old lease');
  assert.equal(afterReset.text, '');
  assert.deepEqual(afterReset.toolReceipts, []);
  assert.equal(promptTexts(h.records).includes('reset continuation'), false);
});

test('S22 两条租约未给 leaseId 时归属不明并拒绝发送', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  const host = hostFor(h.session);
  h.plans.set('ambiguous continuation', {
    turn: 1,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 1, CHILD, 'ambiguous-send');
      toolResult(sdk, sessionId, 1, 'ambiguous-send');
    },
  });

  const first = await settled(() => host.resumeForContinuation(PARENT), 'first resume should complete');
  const second = await settled(() => host.resumeForContinuation(PARENT), 'second resume should complete');
  const result = await settled(
    () => host.askContinuation('ambiguous continuation'),
    'ambiguous continuation should return a result',
  );

  assert.equal(typeof first.leaseId, 'string');
  assert.equal(typeof second.leaseId, 'string');
  assert.notEqual(first.leaseId, second.leaseId, 'each successful resume needs a distinct lease');
  assert.equal(result.resumed, false, 'no-lease call with multiple leases must be rejected');
  assert.equal(result.text, '');
  assert.deepEqual(result.toolReceipts, []);
  assert.equal(promptTexts(h.records).includes('ambiguous continuation'), false);
});

test('S22 stop 清除租约且旧 lease 不再发送', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  const host = hostFor(h.session);
  h.plans.set('after stop', {
    turn: 1,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 1, CHILD, 'after-stop-call');
      toolResult(sdk, sessionId, 1, 'after-stop-call');
    },
  });
  const resumed = await settled(() => host.resumeForContinuation(PARENT), 'resume should complete');
  const leaseId = typeof resumed.leaseId === 'string' ? resumed.leaseId : 'missing-lease';

  h.session.stop();
  const result = await settled(
    () => host.askContinuation('after stop', leaseId),
    'stopped lease should be rejected without throwing',
  );

  assert.equal(result.resumed, false, 'stop must invalidate existing leases');
  assert.equal(result.text, '');
  assert.deepEqual(result.toolReceipts, []);
  assert.equal(promptTexts(h.records).includes('after stop'), false);
});

test('S22 SDK generation change 清除租约且旧 lease 不再发送', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  const host = hostFor(h.session);
  h.plans.set('after generation change', {
    turn: 1,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 1, CHILD, 'after-generation-call');
      toolResult(sdk, sessionId, 1, 'after-generation-call');
    },
  });
  const resumed = await settled(() => host.resumeForContinuation(PARENT), 'resume should complete');
  const leaseId = typeof resumed.leaseId === 'string' ? resumed.leaseId : 'missing-lease';

  latestSdk(h).exit();
  const result = await settled(
    () => host.askContinuation('after generation change', leaseId),
    'generation-expired lease should be rejected without throwing',
  );

  assert.equal(result.resumed, false, 'generation change must invalidate existing leases');
  assert.equal(result.text, '');
  assert.deepEqual(result.toolReceipts, []);
  assert.equal(promptTexts(h.records).includes('after generation change'), false);
});

test('S22 租约容量为 16 并淘汰最早租约', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  const host = hostFor(h.session);
  h.plans.set('evicted continuation', {
    turn: 1,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 1, CHILD, 'evicted-send');
      toolResult(sdk, sessionId, 1, 'evicted-send');
    },
  });
  h.plans.set('latest continuation', {
    turn: 2,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 2, CHILD, 'latest-send');
      toolResult(sdk, sessionId, 2, 'latest-send');
    },
  });

  const resumes: ContinuationResumeResult[] = [];
  for (let index = 0; index < 17; index += 1) {
    resumes.push(await settled(() => host.resumeForContinuation(PARENT), `resume ${index} should complete`));
  }
  const leaseIds = resumes.flatMap((item) => item.leaseId === undefined ? [] : [item.leaseId]);
  const oldest = leaseIds[0] ?? 'missing-oldest';
  const newest = leaseIds.at(-1) ?? 'missing-newest';
  const evicted = await settled(
    () => host.askContinuation('evicted continuation', oldest),
    'evicted lease should return a result',
  );
  const latest = await settled(
    () => host.askContinuation('latest continuation', newest),
    'latest lease should return a result',
  );

  assert.equal(leaseIds.length, 17, 'all successful resumes must return lease ids');
  assert.equal(new Set(leaseIds).size, 17, 'lease ids must be unique');
  assert.equal(evicted.resumed, false, 'the oldest lease must be rejected after capacity eviction');
  assert.equal(promptTexts(h.records).includes('evicted continuation'), false);
  assert.equal(latest.resumed, true, 'the newest lease must remain usable');
  assert.equal(promptTexts(h.records).includes('latest continuation'), true);
});

test('S22 continuation adapter 把 resume 返回的 leaseId 传给 askContinuation', async () => {
  const { SubagentContinuationAdapter } = await import('../src/subagent-continuation.ts');
  assert.equal(typeof SubagentContinuationAdapter, 'function', 'SubagentContinuationAdapter runtime export');
  const calls: Array<{ readonly prompt: string; readonly leaseId: string | undefined }> = [];
  const host: ContinuationHostShape = {
    async resumeForContinuation() {
      return { sessionId: PARENT, resumed: true, leaseId: 'adapter-lease' };
    },
    async askContinuation(prompt, leaseId) {
      calls.push({ prompt, leaseId });
      return {
        text: '[ASYNC]',
        sessionId: PARENT,
        resumed: true,
        toolReceipts: [{
          callId: 'adapter-call',
          name: 'send_message',
          targetId: CHILD,
          resultObserved: true,
          accepted: true,
        }],
      };
    },
  };
  const adapter = new SubagentContinuationAdapter(host);
  const result = await settled(
    () => adapter.continue({
      taskId: 'r3-task',
      oldAttemptId: 'attempt-old',
      newAttemptId: 'attempt-new',
      childId: CHILD,
      parentSessionId: PARENT,
      query: '继续任务',
      reason: 'user_retry',
    }),
    'adapter should classify a successful continuation',
  );

  assert.deepEqual(calls, [{ prompt: calls[0]?.prompt, leaseId: 'adapter-lease' }]);
  assert.equal(calls[0]?.prompt.includes('r3-task'), true);
  assert.deepEqual(result, { outcome: 'accepted', targetId: CHILD });
});

test('S26.1 窗口内 toolCall.callId 不属于本轮调用的 job/registered 不得绑定目标', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  h.plans.set('wrong job call', {
    turn: 1,
    emit(sdk, sessionId) {
      genericToolCall(sdk, sessionId, 1, 'known-call');
      registerJob(sdk, sessionId, 'foreign-job', 'foreign-call');
      toolResult(sdk, sessionId, 1, 'known-call');
    },
  });

  const result = await ask(h.session, 'wrong job call');

  assert.equal(result.asyncTargetId, undefined, 'mismatched in-window toolCall.callId must not become a job target');
  assert.equal(result.asyncKind, undefined);
});

test('S26.2 一个带 callId 与一个无 callId 的 send_message 不得配对无 callId result', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  h.plans.set('mixed send calls', {
    turn: 1,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 1, 'child-with-id', 'with-call-id');
      sendMessageCall(sdk, sessionId, 1, 'child-without-id');
      toolResult(sdk, sessionId, 1);
    },
  });

  const result = await ask(h.session, 'mixed send calls');
  const successful = (result.toolReceipts ?? []).filter((item) => (
    item.name === 'send_message'
    && item.resultObserved === true
    && item.isError !== true
    && item.accepted !== false
  ));

  assert.deepEqual(successful, [], 'ambiguous no-callId result must not create a successful receipt');
  assert.equal(result.asyncTargetId, undefined, 'ambiguous result must not create a handoff target');
});

test('S26.2 continuation adapter 使用本轮全部 send_message 数量判断无 callId 回执歧义', async () => {
  const { SubagentContinuationAdapter } = await import('../src/subagent-continuation.ts');
  assert.equal(typeof SubagentContinuationAdapter, 'function', 'SubagentContinuationAdapter runtime export');
  const host: ContinuationHostShape = {
    async resumeForContinuation() {
      return { sessionId: PARENT, resumed: true, leaseId: 'adapter-lease' };
    },
    async askContinuation() {
      return {
        text: '[ASYNC]',
        sessionId: PARENT,
        resumed: true,
        toolReceipts: [
          {
            callId: 'with-call-id',
            name: 'send_message',
            targetId: 'other-child',
            resultObserved: false,
          },
          {
            name: 'send_message',
            targetId: CHILD,
            resultObserved: true,
            accepted: true,
          },
        ],
      };
    },
  };
  const adapter = new SubagentContinuationAdapter(host);
  const result = await settled(
    () => adapter.continue({
      taskId: 'r3-task',
      oldAttemptId: 'attempt-old',
      newAttemptId: 'attempt-new',
      childId: CHILD,
      parentSessionId: PARENT,
      query: '继续任务',
      reason: 'user_retry',
    }),
    'adapter should classify ambiguous continuation evidence',
  );

  assert.equal(result.outcome, 'rejected', 'ambiguous no-callId evidence cannot be accepted');
});

test('S21.9 ended 前台不接收 turn/end 后下一轮的回执与宿主事实', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  h.plans.set('ended foreground', {
    turn: 1,
    text: '[ASYNC]',
    afterEnd: [
      { type: 'turn/start', data: { turn: 2 } },
      {
        type: 'tool/call',
        data: {
          turn: 2,
          step: 1,
          callId: 'next-call',
          name: 'bash',
          arguments: JSON.stringify({ command: 'echo next' }),
        },
      },
      {
        type: 'tool/result',
        data: {
          turn: 2,
          step: 2,
          accepted: true,
          message: {
            role: 'tool',
            toolCallId: 'next-call',
            content: [{ type: 'text', text: 'ok' }],
            source: { kind: 'tool', callId: 'next-call' },
          },
        },
      },
      {
        type: 'job/registered',
        data: {
          jobId: 'next-job',
          owner: PARENT,
          kind: 'background',
          label: 'next job',
          startedAt: 1,
          toolCall: { callId: 'next-call' },
        },
      },
    ],
  });

  const result = await ask(h.session, 'ended foreground');

  assert.equal(result.toolReceipts?.some((item) => item.callId === 'next-call') ?? false, false);
  assert.equal(result.asyncTargetId, undefined);
  assert.equal(result.asyncKind, undefined);
});

test('S27.1 W1 owner 反例唯一候选与同 owner reset 后旧候选都不绑定', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  h.plans.set('seed owner', { turn: 1, text: 'seed' });
  h.plans.set('reopen same owner', { turn: 2, text: 'reopened' });
  const observed: Array<{ readonly text: string; readonly targetId: string | undefined }> = [];

  const first = await ask(h.session, 'seed owner');
  assert.equal(first.sessionId, PARENT);
  const sdk = latestSdk(h);
  h.session.onAnnounce = (text, evidence) => {
    observed.push({ text, targetId: evidence?.targetId });
  };

  // 只有这一条 foreign owner 候选，忽略 owner 的实现会在正文点名时绑定它。
  settleJob(sdk, PARENT, 'foreign-only', 'different-owner');
  spontaneousNotice(sdk, PARENT, 10, 'foreign owner notice', 'foreign-only');

  // reset 后重新打开同一 owner 的会话，旧候选不能穿过 reset。
  settleJob(sdk, PARENT, 'before-reset', PARENT);
  h.session.reset();
  writeFileSync(h.sessionFile, JSON.stringify({ id: PARENT }));
  await ask(h.session, 'reopen same owner');
  const reopenedSdk = latestSdk(h);
  spontaneousNotice(reopenedSdk, PARENT, 11, 'after reset notice', 'before-reset');

  // 即使只有唯一候选，无 jobId 通知也不回退消费，后续点名通知仍能正常绑定。
  settleJob(reopenedSdk, PARENT, 'named-only', PARENT);
  spontaneousNotice(reopenedSdk, PARENT, 12, 'missing id notice');
  spontaneousNotice(reopenedSdk, PARENT, 13, 'named after missing', 'named-only');

  assert.deepEqual(observed, [
    { text: 'foreign owner notice', targetId: undefined },
    { text: 'after reset notice', targetId: undefined },
    { text: 'missing id notice', targetId: undefined },
    { text: 'named after missing', targetId: 'named-only' },
  ]);
});

test('S27.2 W2 排队期间换主会话后 continuation 仍不得发送', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  const host = hostFor(h.session);
  h.plans.set('seed queue', { turn: 1, text: 'seed' });
  h.plans.set('blocking ordinary', { turn: 2, text: 'blocking', hold: true });
  h.plans.set('ordinary after replacement', { turn: 3, text: 'ordinary done' });
  h.plans.set('queued continuation', {
    turn: 4,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 4, CHILD, 'queued-send');
      toolResult(sdk, sessionId, 4, 'queued-send');
    },
  });

  await ask(h.session, 'seed queue');
  const resumed = await settled(() => host.resumeForContinuation(PARENT), 'resume should complete');
  const lease = typeof resumed.leaseId === 'string' ? resumed.leaseId : 'missing-lease';
  const blocking = h.session.ask('blocking ordinary');
  void blocking.catch(() => {});
  await flushMicrotasks();
  assert.equal(promptTexts(h.records).includes('blocking ordinary'), true, 'blocking ask must occupy the queue');

  h.resumeFailures.add('replacement-parent');
  writeFileSync(h.sessionFile, JSON.stringify({ id: 'replacement-parent' }));
  const ordinary = h.session.ask('ordinary after replacement');
  const continuation = host.askContinuation('queued continuation', lease);

  latestSdk(h).releaseHeld();
  const [blockingResult, ordinaryResult, continuationResult] = await Promise.all([
    blocking,
    ordinary,
    continuation,
  ]);

  assert.equal(blockingResult.text, 'blocking');
  assert.notEqual(ordinaryResult.sessionId, PARENT, 'ordinary ask must switch the main session');
  assert.equal(continuationResult.resumed, false, 'continuation must be non-accepted after the switch');
  assert.equal(continuationResult.text, '');
  assert.deepEqual(continuationResult.toolReceipts, []);
  assert.equal(promptTexts(h.records).includes('queued continuation'), false);
});

// 覆盖矩阵
// S22 / R3-H3 → A/B 租约独立、普通 ask 换会话后的 lease 拒绝：S22 A/B 续作租约独立且换主会话后旧 lease 不发送 prompt
// S22 / R3-H3 → 无租约拒绝、未知 lease 拒绝：S22 缺失租约被拒绝且未知 lease 不发送 prompt
// S22 / R3-H3 → reset 清除续作租约：S22 缺失租约被拒绝且未知 lease 不发送 prompt
// S22 / R3-H3 → 多租约无 leaseId 拒绝：S22 两条租约未给 leaseId 时归属不明并拒绝发送
// S22 / R3-H3 → stop 清空续作租约：S22 stop 清除租约且旧 lease 不再发送
// S22 / R3-H3 → SDK generation change 清空续作租约：S22 SDK generation change 清除租约且旧 lease 不再发送
// S22 / R3-H3 → 16 槽容量与最早淘汰：S22 租约容量为 16 并淘汰最早租约
// S22 / R3-H3 → adapter 透传 leaseId：S22 continuation adapter 把 resume 返回的 leaseId 传给 askContinuation
// S26.1 / R3-H1 → 窗口内 job/registered 的 toolCall.callId 归属校验：S26.1 窗口内 toolCall.callId 不属于本轮调用的 job/registered 不得绑定目标
// S26.2 / R3-H2 → 混合有无 callId 的 send_message 不配对：S26.2 一个带 callId 与一个无 callId 的 send_message 不得配对无 callId result
// S26.2 / G1-M2 → adapter 使用本轮全部 send_message 数量：S26.2 continuation adapter 使用本轮全部 send_message 数量判断无 callId 回执歧义
// S21.9 / R3-H4 → ended 前台隔离下一轮事件：S21.9 ended 前台不接收 turn/end 后下一轮的回执与宿主事实
// S27.1 / R3-W1 → 唯一 owner 反例与同 owner reset 清理：S27.1 W1 owner 反例唯一候选与同 owner reset 后旧候选都不绑定
// S27.2 / R3-W2 → 排队期间换主会话：S27.2 W2 排队期间换主会话后 continuation 仍不得发送
