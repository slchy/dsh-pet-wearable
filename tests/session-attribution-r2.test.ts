import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { AnnounceEvidence, AskResult, DshSession } from '../src/session.ts';
import type { DshChild } from '../src/session/sdk-process.ts';
import type {
  ContinuationAskResult, ContinuationInput, SessionToolReceipt, SubagentContinuationHost,
} from '../src/subagent-continuation.ts';

const INPUT: ContinuationInput = {
  taskId: 'task-17',
  oldAttemptId: 'attempt-old',
  newAttemptId: 'attempt-new',
  childId: 'child-7',
  parentSessionId: 'saved-parent',
  query: '把报告补完',
  reason: 'user_retry',
};
const { childId: CHILD, parentSessionId: PARENT } = INPUT;

interface Rpc {
  readonly id: number;
  readonly method: string;
  readonly params: {
    readonly sessionId?: string;
    readonly contentBlocks?: readonly { readonly text?: string }[];
  };
}

interface PromptPlan {
  readonly turn: number;
  readonly text?: string;
  readonly emit?: (sdk: FakeSdk, sessionId: string) => void;
}

/** 在可控的写入顺序里交付 JSON-RPC 帧，DshSession 仍走实际传输和轮次路由。 */
class FakeSdk extends EventEmitter implements DshChild {
  readonly stdout = new EventEmitter();
  readonly stderr = null;
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (line: string) => this.handle(JSON.parse(line) as Rpc),
    end: () => this.exit(),
  });
  private seq = 0;

  constructor(
    privateRecords: Rpc[],
    promptPlans: ReadonlyMap<string, PromptPlan>,
  ) {
    super();
    this.records = privateRecords;
    this.plans = promptPlans;
  }

  private readonly records: Rpc[];
  private readonly plans: ReadonlyMap<string, PromptPlan>;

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
      params: { sessionId, event: { seq: ++this.seq, type, data } },
    });
  }

  start(sessionId: string, turn: number): void {
    this.send({ method: 'session.status', params: { sessionId, status: 'running' } });
    this.event(sessionId, 'turn/start', { turn });
  }

  finish(sessionId: string, turn: number, text: string): void {
    this.event(sessionId, 'assistant/message', {
      turn, message: { content: [{ type: 'text', text }] },
    });
    this.event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
    this.send({ method: 'session.status', params: { sessionId, status: 'idle' } });
  }

  private send(frame: object): void {
    this.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'));
  }

  private handle(rpc: Rpc): void {
    this.records.push(rpc);
    const { id, method, params } = rpc;
    const { sessionId } = params;
    switch (method) {
      case 'initialize':
      case 'session/fork':
        this.send({ id, result: {} });
        break;
      case 'session/cancel':
        this.send({ id, result: { accepted: false } });
        break;
      case 'session/resume':
        this.send({ id, result: { sessionId } });
        break;
      case 'session/prompt': {
        const text = params.contentBlocks?.[0]?.text;
        const plan = text === undefined ? undefined : this.plans.get(text);
        if (sessionId === undefined || plan === undefined) {
          this.send({ id, error: { code: -32000, message: 'unplanned fixture prompt' } });
          break;
        }
        this.send({ id, result: {} });
        this.start(sessionId, plan.turn);
        plan.emit?.(this, sessionId);
        this.finish(sessionId, plan.turn, plan.text ?? '[ASYNC]');
        break;
      }
      case 'shutdown':
        this.exit();
        break;
      default:
        this.send({ id, error: { code: -32000, message: 'unplanned fixture RPC' } });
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

  const dir = mkdtempSync(join(tmpdir(), 'session-attribution-r2-'));
  const sessionFile = join(dir, 'session.json');
  const records: Rpc[] = [];
  const plans = new Map<string, PromptPlan>();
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
      rmSync(dir, { recursive: true, force: true });
    }
  });

  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const sdk = new FakeSdk(records, plans);
    processes.push(sdk);
    return sdk;
  });
  writeFileSync(sessionFile, JSON.stringify({ id: PARENT }));
  session = new DshSession({ program: 'fake-sdk', mode: 'sdk', workDir: dir, sessionFile });
  return { session, records, plans, processes };
}

function latestSdk(h: Awaited<ReturnType<typeof makeHarness>>): FakeSdk {
  const sdk = h.processes.at(-1);
  assert.ok(sdk, 'SDK must have started');
  return sdk;
}

async function resolved<T>(action: () => Promise<T>, description: string): Promise<T> {
  let result!: T;
  await assert.doesNotReject(async () => { result = await action(); }, description);
  return result;
}

function ask(session: DshSession, text: string): Promise<AskResult> {
  return resolved(() => session.ask(text), text);
}

function continuationHost(session: DshSession): SubagentContinuationHost {
  const { resumeForContinuation, askContinuation } = session as unknown as Partial<SubagentContinuationHost>;
  assert.ok(typeof resumeForContinuation === 'function', 'DshSession.resumeForContinuation runtime method');
  assert.ok(typeof askContinuation === 'function', 'DshSession.askContinuation runtime method');
  return {
    resumeForContinuation: resumeForContinuation.bind(session),
    askContinuation: askContinuation.bind(session),
  };
}

async function continueChild(host: SubagentContinuationHost) {
  const { SubagentContinuationAdapter } = await import('../src/subagent-continuation.ts');
  assert.equal(typeof SubagentContinuationAdapter, 'function', 'SubagentContinuationAdapter runtime export');
  const adapter = new SubagentContinuationAdapter(host);
  return await resolved(() => adapter.continue(INPUT), 'adapter should return a continuation outcome');
}

function asyncIdentity(result: AskResult) {
  const { asyncTargetId, asyncChildId, asyncKind } = result;
  return { asyncTargetId, asyncChildId, asyncKind };
}

const NO_ASYNC_IDENTITY = { asyncTargetId: undefined, asyncChildId: undefined, asyncKind: undefined };

function sendCall(sdk: FakeSdk, sessionId: string, callId: string, turn?: number): void {
  sdk.event(sessionId, 'tool/call', { turn, callId, name: 'send_message', targetId: CHILD });
}

function isSuccessful(receipt: SessionToolReceipt): boolean {
  return receipt.resultObserved && receipt.isError !== true && receipt.accepted !== false;
}

const unsuccessfulResults: readonly { name: string; result?: Record<string, unknown> }[] = [
  { name: '只有 send_message call' },
  { name: 'send_message result 为 error', result: { isError: true, accepted: true } },
  { name: 'send_message result 明确拒绝', result: { accepted: false } },
];

for (const { name, result } of unsuccessfulResults) {
  test('S14.1 ' + name + '时不提供异步移交身份', async (t) => {
    const h = await makeHarness(t);
    h.plans.set('successful delivery', {
      turn: 1,
      emit(sdk, sessionId) {
        sendCall(sdk, sessionId, 'success', 1);
        sdk.event(sessionId, 'tool/result', { turn: 1, callId: 'success', accepted: true });
      },
    });
    h.plans.set('unsuccessful delivery', {
      turn: 2,
      emit(sdk, sessionId) {
        sendCall(sdk, sessionId, 'unsuccessful', 2);
        if (result !== undefined) {
          sdk.event(sessionId, 'tool/result', { turn: 2, callId: 'unsuccessful', ...result });
        }
      },
    });

    const success = await ask(h.session, 'successful delivery');
    const unsuccessful = await ask(h.session, 'unsuccessful delivery');
    assert.deepEqual(asyncIdentity(success), {
      asyncTargetId: CHILD, asyncChildId: CHILD, asyncKind: 'continuable_subagent',
    });
    assert.equal(unsuccessful.text, '[ASYNC]');
    assert.deepEqual(asyncIdentity(unsuccessful), NO_ASYNC_IDENTITY, name);
  });
}

test('S14.2 上一轮及旧 SDK 的作业与 child 事实不能绑定本轮移交', async (t) => {
  const h = await makeHarness(t);
  h.plans.set('old SDK', { turn: 1 });
  await ask(h.session, 'old SDK');
  const retired = latestSdk(h);
  retired.exit();

  const results: Record<string, ReturnType<typeof asyncIdentity>> = {};
  for (const fact of [
    { type: 'job/registered', kind: 'job', key: 'jobId', turn: 2 },
    { type: 'subagent/catalog', kind: 'continuable_subagent', key: 'childId', turn: 5 },
  ] as const) {
    const { type, kind, key, turn } = fact;
    const fresh = 'fresh ' + kind;
    const late = 'late ' + kind;
    const oldSdk = 'old SDK ' + kind;
    h.plans.set(fresh, {
      turn,
      emit: (sdk, id) => sdk.event(id, type, { turn, [key]: fresh }),
    });
    h.plans.set(late, {
      turn: turn + 1,
      emit: (sdk, id) => sdk.event(id, type, { turn, [key]: fresh }),
    });
    h.plans.set(oldSdk, {
      turn: turn + 2,
      // 轮号和会话 id 都匹配，只有接收帧的 SDK 代次能识别它过期。
      emit: (_sdk, id) => retired.event(id, type, { turn: turn + 2, [key]: oldSdk }),
    });

    const current = await ask(h.session, fresh);
    assert.notEqual(latestSdk(h), retired);
    assert.equal(current.sessionId, PARENT);
    assert.deepEqual(asyncIdentity(current), {
      asyncTargetId: fresh,
      asyncChildId: kind === 'continuable_subagent' ? fresh : undefined,
      asyncKind: kind,
    });
    results[late] = asyncIdentity(await ask(h.session, late));
    results[oldSdk] = asyncIdentity(await ask(h.session, oldSdk));
  }
  assert.deepEqual(results, {
    'late job': NO_ASYNC_IDENTITY,
    'old SDK job': NO_ASYNC_IDENTITY,
    'late continuable_subagent': NO_ASYNC_IDENTITY,
    'old SDK continuable_subagent': NO_ASYNC_IDENTITY,
  });
});

test('S14.2 上一轮及旧 SDK 的 user/message.source 不能归属后续自发播报', async (t) => {
  const h = await makeHarness(t);
  h.plans.set('before restart', { turn: 1 });
  h.plans.set('after restart', { turn: 2 });
  await ask(h.session, 'before restart');
  const retired = latestSdk(h);
  retired.exit();
  assert.equal((await ask(h.session, 'after restart')).sessionId, PARENT);
  const current = latestSdk(h);
  assert.notEqual(current, retired);

  const callbacks: [string, AnnounceEvidence['targetId'] | undefined][] = [];
  h.session.onAnnounce = (text, evidence) => { callbacks.push([text, evidence?.targetId]); };

  current.start(PARENT, 3);
  current.event(PARENT, 'user/message', { turn: 3, source: { kind: 'tool-jobs', jobId: 'job-3' } });
  current.finish(PARENT, 3, '本轮作业汇报');

  current.start(PARENT, 4);
  current.event(PARENT, 'user/message', { turn: 3, source: { kind: 'tool-jobs', jobId: 'job-3' } });
  current.finish(PARENT, 4, '后续汇报');

  current.start(PARENT, 5);
  retired.event(PARENT, 'user/message', {
    turn: 5, source: { kind: 'agent-message', senderSessionId: 'retired-child' },
  });
  current.finish(PARENT, 5, '换代后的汇报');

  assert.deepEqual(callbacks, [
    ['本轮作业汇报', 'job-3'],
    ['后续汇报', undefined],
    ['换代后的汇报', undefined],
  ]);
});

test('S14.3 缺轮号的 call 和 result 不能与本轮带轮号的对侧事件配对', async (t) => {
  const h = await makeHarness(t);
  h.plans.set('unscoped call', {
    turn: 1,
    emit(sdk, id) {
      sendCall(sdk, id, 'unscoped-call');
      sdk.event(id, 'tool/result', { turn: 1, callId: 'unscoped-call', accepted: true });
    },
  });
  h.plans.set('unscoped result', {
    turn: 2,
    emit(sdk, id) {
      sendCall(sdk, id, 'scoped-call', 2);
      sdk.event(id, 'tool/result', { callId: 'scoped-call', accepted: true });
    },
  });

  const noCall = await ask(h.session, 'unscoped call');
  const noResult = await ask(h.session, 'unscoped result');
  assert.deepEqual({
    unscopedCall: (noCall.toolReceipts ?? []).map(({ callId }) => callId),
    unscopedResult: (noResult.toolReceipts ?? []).map(({ callId, resultObserved }) => ({ callId, resultObserved })),
  }, {
    unscopedCall: [],
    unscopedResult: [{ callId: 'scoped-call', resultObserved: false }],
  });
});

test('S14.4 同一 callId 的目标冲突时续作返回 unknown 且只发一次', async (t) => {
  const h = await makeHarness(t);
  const host = continuationHost(h.session);
  const outcome = await continueChild({
    ...host,
    askContinuation(prompt, leaseId) {
      h.plans.set(prompt, {
        turn: 1,
        emit(sdk, id) {
          sendCall(sdk, id, 'conflict', 1);
          sdk.event(id, 'tool/result', {
            turn: 1, callId: 'conflict', targetId: 'different-child', accepted: true,
          });
        },
      });
      // S9.2/S9.3：租约必须原样透传，DshSession 只接受未消费的有效 leaseId。
      return host.askContinuation(prompt, leaseId);
    },
  });

  assert.deepEqual(
    h.records.filter(({ method }) => method === 'session/prompt').map(({ params }) => params.sessionId),
    [PARENT],
  );
  assert.equal(outcome.outcome, 'unknown');
});

test('S14.5 显式恢复后普通 ask 换了主会话，续作 prompt 不发往任何会话', async (t) => {
  const h = await makeHarness(t);
  const host = continuationHost(h.session);
  const ordinaryPrompt = 'open replacement with an ordinary ask';
  h.plans.set(ordinaryPrompt, { turn: 1, text: '新主会话正常答复' });
  let resumed: Awaited<ReturnType<SubagentContinuationHost['resumeForContinuation']>> | undefined;
  let ordinary: AskResult | undefined;
  let attempted: ContinuationAskResult | undefined;
  const outcome = await continueChild({
    async resumeForContinuation(parent) {
      resumed = await host.resumeForContinuation(parent);
      return resumed;
    },
    async askContinuation(prompt, leaseId) {
      // Adapter 已收到成功的 resume。reset 只清指针，普通 ask 才真正打开新主会话。
      h.session.reset();
      ordinary = await h.session.ask(ordinaryPrompt);
      h.plans.set(prompt, {
        turn: 2,
        emit(sdk, id) {
          sendCall(sdk, id, 'delivery-to-wrong-session', 2);
          sdk.event(id, 'tool/result', { turn: 2, callId: 'delivery-to-wrong-session', accepted: true });
        },
      });
      // S9.3：把 adapter 收到的租约原样交给 DshSession，才能验证换会话后的租约屏障。
      attempted = await host.askContinuation(prompt, leaseId);
      return attempted;
    },
  });

  assert.deepEqual(resumed, { sessionId: PARENT, resumed: true });
  assert.ok(ordinary?.sessionId);
  assert.notEqual(ordinary.sessionId, PARENT);
  assert.equal(ordinary.text, '新主会话正常答复');
  assert.equal(h.session.currentSessionId, ordinary.sessionId);
  assert.deepEqual(
    h.records.flatMap(({ method, params }) => (
      method === 'session/resume' || method === 'session/prompt'
        ? [{ method, sessionId: params.sessionId, prompt: params.contentBlocks?.[0]?.text }]
        : []
    )),
    [
      { method: 'session/resume', sessionId: PARENT, prompt: undefined },
      { method: 'session/prompt', sessionId: ordinary.sessionId, prompt: ordinaryPrompt },
    ],
    'resume 与普通 ask 之后，两个主会话都不能收到续作 prompt',
  );
  assert.ok(attempted, 'askContinuation 应返回当前会话和无成功回执的结果');
  assert.equal(attempted.sessionId, ordinary.sessionId);
  assert.equal(attempted.toolReceipts.some(isSuccessful), false);
  assert.ok(outcome.outcome === 'rejected' || outcome.outcome === 'unknown');
});

// 覆盖矩阵
// S14.1 / R2-H3 → 只有 send_message call 时不提供异步移交身份（测试名中“call时”）
// S14.1 / R2-H3 → send_message result 为 error 时不提供异步移交身份（测试名中“error时”）
// S14.1 / R2-H3 → send_message result 明确拒绝时不提供异步移交身份
// S14.2 / R2-H3 → 上一轮及旧 SDK 的作业与 child 事实不能绑定本轮移交
// S14.2 / R2-H3 → 上一轮及旧 SDK 的 user/message.source 不能归属后续自发播报
// S14.3 / R2-H4 → 缺轮号的 call 和 result 不能与本轮带轮号的对侧事件配对
// S14.4 / R2-H4 → 同一 callId 的目标冲突时续作返回 unknown 且只发一次
// S14.5 / R2-H5 → 显式恢复后普通 ask 换了主会话，续作 prompt 不发往任何会话
