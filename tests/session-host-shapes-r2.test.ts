import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { AnnounceEvidence, AskResult, DshSession } from '../src/session.ts';
import type { DshChild } from '../src/session/sdk-process.ts';
import type {
  ContinuationInput,
  SessionToolReceipt,
  SubagentContinuationHost,
} from '../src/subagent-continuation.ts';

const PARENT = 'host-shapes-parent';
const CHILD = 'host-shapes-child';

interface Rpc {
  readonly id: number;
  readonly method: string;
  readonly params: {
    readonly sessionId?: string;
    readonly contentBlocks?: readonly { readonly text?: string }[];
  };
}

interface ToolEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

interface PromptPlan {
  readonly turn: number;
  readonly text?: string;
  readonly emit?: (sdk: FakeSdk, sessionId: string) => void;
  readonly afterEnd?: readonly ToolEvent[];
}

/** 通过 JSON-RPC stdio fake 驱动真实 DshSession 的事件路由。 */
class FakeSdk extends EventEmitter implements DshChild {
  readonly stdout = new EventEmitter();
  readonly stderr = null;
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (line: string) => this.handle(JSON.parse(line) as Rpc),
    end: () => this.exit(),
  });
  private seq = 0;
  private readonly records: Rpc[];
  private readonly plans: ReadonlyMap<string, PromptPlan>;

  constructor(
    records: Rpc[],
    plans: ReadonlyMap<string, PromptPlan>,
  ) {
    super();
    this.records = records;
    this.plans = plans;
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
      params: { sessionId, event: { seq: ++this.seq, type, data } },
    });
  }

  start(sessionId: string, turn: number): void {
    this.status(sessionId, 'running');
    this.event(sessionId, 'turn/start', { turn });
  }

  finish(sessionId: string, plan: PromptPlan): void {
    this.event(sessionId, 'assistant/message', {
      turn: plan.turn,
      message: { content: [{ type: 'text', text: plan.text ?? '[ASYNC]' }] },
    });
    this.event(sessionId, 'turn/end', {
      turn: plan.turn,
      reason: { kind: 'completed' },
    });
    for (const event of plan.afterEnd ?? []) {
      this.event(sessionId, event.type, event.data);
    }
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
        this.finish(sessionId, plan);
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

  const dir = mkdtempSync(join(tmpdir(), 'session-host-shapes-r2-'));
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
  return { session, plans, processes };
}

async function ask(session: DshSession, text: string): Promise<AskResult> {
  let result: AskResult | undefined;
  await assert.doesNotReject(async () => {
    result = await session.ask(text);
  }, `DshSession.ask should complete for ${text}`);
  assert.ok(result, `DshSession.ask should return a result for ${text}`);
  return result;
}

function latestSdk(harness: Awaited<ReturnType<typeof makeHarness>>): FakeSdk {
  const sdk = harness.processes.at(-1);
  assert.ok(sdk, 'fake SDK must be running');
  return sdk;
}

function sendMessageCall(sdk: FakeSdk, sessionId: string, turn: number, callId: string, agentId: string): void {
  sdk.event(sessionId, 'tool/call', {
    turn,
    step: 1,
    callId,
    name: 'send_message',
    arguments: JSON.stringify({ agent_id: agentId, message: '请继续处理' }),
  });
}

function toolResult(
  sdk: FakeSdk,
  sessionId: string,
  turn: number,
  callId: string,
  options: { readonly messageIsError?: boolean; readonly error?: boolean } = {},
): void {
  sdk.event(sessionId, 'tool/result', {
    turn,
    step: 2,
    message: {
      role: 'tool',
      toolCallId: callId,
      ...(options.messageIsError === true ? { isError: true } : {}),
      content: [{ type: 'text', text: JSON.stringify({ messageId: `message-${callId}` }) }],
      source: { kind: 'tool', callId },
    },
    ...(options.error === true
      ? { error: { name: 'ToolError', code: 'SEND_FAILED', reason: 'fixture error' } }
      : {}),
  });
}

function receiptFor(result: AskResult, callId: string): SessionToolReceipt {
  const receipt = result.toolReceipts?.find((item) => item.callId === callId);
  assert.ok(receipt, `missing receipt for tool call ${callId}`);
  return receipt;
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

const CONTINUATION: ContinuationInput = {
  taskId: 'task-host-shape',
  oldAttemptId: 'attempt-before',
  newAttemptId: 'attempt-after',
  childId: CHILD,
  parentSessionId: PARENT,
  query: '继续整理报告',
  reason: 'user_retry',
};

test('S19.1 真实 tool/result.message.toolCallId 配对 send_message 并产生 AskResult 宿主目标', async (t) => {
  const harness = await makeHarness(t);
  harness.plans.set('real send result', {
    turn: 1,
    emit(sdk, sessionId) {
      sendMessageCall(sdk, sessionId, 1, 'real-send', CHILD);
      toolResult(sdk, sessionId, 1, 'real-send');
    },
  });

  const result = await ask(harness.session, 'real send result');
  const receipt = receiptFor(result, 'real-send');
  assert.deepEqual({
    targetId: receipt.targetId,
    resultObserved: receipt.resultObserved,
    isError: receipt.isError,
    asyncTargetId: result.asyncTargetId,
    asyncChildId: result.asyncChildId,
    asyncKind: result.asyncKind,
  }, {
    targetId: CHILD,
    resultObserved: true,
    isError: undefined,
    asyncTargetId: CHILD,
    asyncChildId: CHILD,
    asyncKind: 'continuable_subagent',
  });
});

test('S19.1 真实 message.isError 与 data.error 都配对为失败且不产生移交目标', async (t) => {
  const harness = await makeHarness(t);
  const cases = [
    { prompt: 'message error result', turn: 1, callId: 'message-error', messageIsError: true },
    { prompt: 'top-level error result', turn: 2, callId: 'top-error', error: true },
  ] as const;
  for (const item of cases) {
    harness.plans.set(item.prompt, {
      turn: item.turn,
      emit(sdk, sessionId) {
        sendMessageCall(sdk, sessionId, item.turn, item.callId, CHILD);
        toolResult(sdk, sessionId, item.turn, item.callId, item);
      },
    });
  }

  const observed = [];
  for (const item of cases) {
    const result = await ask(harness.session, item.prompt);
    const receipt = receiptFor(result, item.callId);
    observed.push({
      targetId: receipt.targetId,
      resultObserved: receipt.resultObserved,
      isError: receipt.isError,
      asyncTargetId: result.asyncTargetId,
      asyncKind: result.asyncKind,
    });
  }
  assert.deepEqual(observed, [
    {
      targetId: CHILD,
      resultObserved: true,
      isError: true,
      asyncTargetId: undefined,
      asyncKind: undefined,
    },
    {
      targetId: CHILD,
      resultObserved: true,
      isError: true,
      asyncTargetId: undefined,
      asyncKind: undefined,
    },
  ]);
});

test('S19.1 非 JSON arguments 或缺 agent_id 的真实 send_message 回执没有目标', async (t) => {
  const harness = await makeHarness(t);
  const cases = [
    { prompt: 'malformed send arguments', turn: 1, callId: 'bad-json', arguments: '{not-json' },
    { prompt: 'missing send target', turn: 2, callId: 'no-agent-id', arguments: JSON.stringify({ message: '继续' }) },
  ] as const;
  for (const item of cases) {
    harness.plans.set(item.prompt, {
      turn: item.turn,
      emit(sdk, sessionId) {
        sdk.event(sessionId, 'tool/call', {
          turn: item.turn,
          step: 1,
          callId: item.callId,
          name: 'send_message',
          arguments: item.arguments,
        });
        toolResult(sdk, sessionId, item.turn, item.callId);
      },
    });
  }

  const observed = [];
  for (const item of cases) {
    const result = await ask(harness.session, item.prompt);
    const receipt = receiptFor(result, item.callId);
    observed.push({
      targetId: receipt.targetId,
      resultObserved: receipt.resultObserved,
      asyncTargetId: result.asyncTargetId,
      asyncKind: result.asyncKind,
    });
  }
  assert.deepEqual(observed, [
    { targetId: undefined, resultObserved: true, asyncTargetId: undefined, asyncKind: undefined },
    { targetId: undefined, resultObserved: true, asyncTargetId: undefined, asyncKind: undefined },
  ]);
});

test('S19.1 真实成功 send_message 回执使 continuation adapter 判 accepted', async (t) => {
  const harness = await makeHarness(t);
  const baseHost = continuationHost(harness.session);
  const host: SubagentContinuationHost = {
    resumeForContinuation: baseHost.resumeForContinuation,
    askContinuation(prompt, leaseId) {
      harness.plans.set(prompt, {
        turn: 1,
        emit(sdk, sessionId) {
          sendMessageCall(sdk, sessionId, 1, 'continuation-send', CHILD);
          toolResult(sdk, sessionId, 1, 'continuation-send');
        },
      });
      // S9.2/S9.3：租约必须原样透传，DshSession 只接受未消费的有效 leaseId。
      return baseHost.askContinuation(prompt, leaseId);
    },
  };
  const { SubagentContinuationAdapter } = await import('../src/subagent-continuation.ts');
  assert.equal(typeof SubagentContinuationAdapter, 'function', 'SubagentContinuationAdapter runtime export');
  const adapter = new SubagentContinuationAdapter(host);
  let outcome: Awaited<ReturnType<typeof adapter.continue>> | undefined;
  await assert.doesNotReject(async () => {
    outcome = await adapter.continue(CONTINUATION);
  }, 'continuation adapter should return a classified outcome');
  assert.deepEqual(outcome, { outcome: 'accepted', targetId: CHILD });
});

function settleJob(sdk: FakeSdk, sessionId: string, jobId: string, owner: string): void {
  sdk.event(sessionId, 'job/settled', {
    jobId,
    owner,
    kind: 'background',
    label: `job ${jobId}`,
    startedAt: 1,
    finishedAt: 2,
    status: 'completed',
    cause: 'producer',
    producerReported: true,
  });
}

function spontaneousJobNotice(
  sdk: FakeSdk,
  sessionId: string,
  turn: number,
  text: string,
  jobId?: string,
): void {
  const noticeBody = jobId === undefined
    ? `后台作业已完成 ${turn}`
    : `background job ${jobId} finished (${turn})`;
  sdk.start(sessionId, turn);
  sdk.event(sessionId, 'user/message', {
    id: `notice-${turn}`,
    role: 'user',
    content: [{ type: 'text', text: noticeBody }],
    source: {
      kind: 'tool-jobs',
      form: 'notice',
      summary: noticeBody,
    },
  });
  sdk.event(sessionId, 'assistant/message', {
    turn,
    message: { content: [{ type: 'text', text }] },
  });
  sdk.event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
  sdk.status(sessionId, 'idle');
}

test('S19.2 job/settled 候选只按正文点名绑定一次并按 owner、无 ID 零回退与 reset 清理', async (t) => {
  const harness = await makeHarness(t);
  harness.plans.set('open host session', { turn: 1, text: '会话已打开' });
  await ask(harness.session, 'open host session');
  const sdk = latestSdk(harness);
  const observed: [string, string | undefined][] = [];
  harness.session.onAnnounce = (text: string, evidence?: AnnounceEvidence) => {
    observed.push([text, evidence?.targetId]);
  };

  settleJob(sdk, PARENT, 'job-unique', PARENT);
  spontaneousJobNotice(sdk, PARENT, 9, 'missing id notice');
  spontaneousJobNotice(sdk, PARENT, 10, 'unique notice', 'job-unique');
  spontaneousJobNotice(sdk, PARENT, 11, 'repeat notice', 'job-unique');

  settleJob(sdk, PARENT, 'job-ambiguous-a', PARENT);
  settleJob(sdk, PARENT, 'job-ambiguous-b', PARENT);
  spontaneousJobNotice(sdk, PARENT, 12, 'ambiguous notice');

  settleJob(sdk, PARENT, 'job-other-owner', 'another-session');
  spontaneousJobNotice(sdk, PARENT, 13, 'foreign owner notice', 'job-other-owner');

  settleJob(sdk, PARENT, 'job-before-reset', PARENT);
  harness.session.reset();
  harness.plans.set('open session after reset', { turn: 2, text: '新会话已打开' });
  const resetResult = await ask(harness.session, 'open session after reset');
  assert.ok(resetResult.sessionId, 'reset must let the next ask open a session');
  spontaneousJobNotice(
    latestSdk(harness),
    resetResult.sessionId,
    14,
    'after reset notice',
    'job-before-reset',
  );

  assert.deepEqual(observed, [
    ['missing id notice', undefined],
    ['unique notice', 'job-unique'],
    ['repeat notice', undefined],
    ['ambiguous notice', undefined],
    ['foreign owner notice', undefined],
    ['after reset notice', undefined],
  ]);
});

test('S19.3 真实 job/registered.toolCall.callId 绑定本轮 call 并保留 job 目标', async (t) => {
  const harness = await makeHarness(t);
  harness.plans.set('register a background job', {
    turn: 1,
    emit(sdk, sessionId) {
      sdk.event(sessionId, 'tool/call', {
        turn: 1,
        step: 1,
        callId: 'background-call',
        name: 'bash',
        arguments: JSON.stringify({ command: 'run fixture job', run_in_background: true }),
      });
      sdk.event(sessionId, 'tool/result', {
        turn: 1,
        step: 2,
        message: {
          role: 'tool',
          toolCallId: 'background-call',
          content: [{ type: 'text', text: 'job started' }],
          source: { kind: 'tool', callId: 'background-call' },
        },
      });
    },
    afterEnd: [{
      type: 'job/registered',
      data: {
        jobId: 'job-from-call',
        owner: PARENT,
        kind: 'background',
        label: 'fixture job',
        startedAt: 1,
        toolCall: { callId: 'background-call', rootCallId: 'background-call' },
      },
    }],
  });

  const result = await ask(harness.session, 'register a background job');
  const receipt = receiptFor(result, 'background-call');
  assert.deepEqual({
    asyncKind: result.asyncKind,
    asyncTargetId: result.asyncTargetId,
    receiptName: receipt.name,
    resultObserved: receipt.resultObserved,
  }, {
    asyncKind: 'job',
    asyncTargetId: 'job-from-call',
    receiptName: 'bash',
    resultObserved: true,
  });
});

// 覆盖矩阵
// S19.1 → 真实 tool/result.message.toolCallId 配对 send_message 并产生 AskResult 宿主目标
// S19.1 → 真实 message.isError 与 data.error 都配对为失败且不产生移交目标
// S19.1 → 非 JSON arguments 或缺 agent_id 的真实 send_message 回执没有目标
// S19.1 → 真实成功 send_message 回执使 continuation adapter 判 accepted
// S19.2 → job/settled 候选只绑定唯一通知一次并按 owner、歧义与 reset 清理
// S19.3 / S19.4 → 真实 job/registered.toolCall.callId 绑定本轮 call 并保留 job 目标
