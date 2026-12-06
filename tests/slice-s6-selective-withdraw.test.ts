/**
 * S6 选择性撤回契约：目标身份贯穿轮次机、宿主 RPC、后台账本、Omni 工具与 Live 回执。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import {
  BackgroundTaskBus,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { AgentAudioAnswer, AgentProvider, AgentReplyView } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import { VoiceAgent } from '../src/agent.ts';
import {
  CANCEL_TASK_TOOL,
  DELEGATE_TOOL,
  buildSessionUpdate,
  parseCancelTaskCall,
} from '../src/omni/protocol.ts';
import { OmniShadow } from '../src/omni-shadow.ts';
import type { OmniShadowOptions } from '../src/omni/types.ts';
import type { RealtimeSocket } from '../src/qwen-realtime-asr.ts';
import { streamLiveAnswer } from '../src/engines/live-voice-engine.ts';
import {
  LiveOrchestrator,
  decideLiveTurn,
  type LiveTurnFacts,
} from '../src/pipelines/live-orchestrator.ts';
import {
  buildLiveAckPrompt,
  buildLiveCancelReceiptPrompt,
} from '../src/persona.ts';
import {
  isReferentialCancelRequest,
  resolveSelectiveCancelTargets,
  type ActiveTaskCandidate,
} from '../src/selective-cancel.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';

const CHILDREN = ['child-a', 'child-b'] as const;
const JOB = 'job-1';
const MAIN_SESSION = 'main-session';
const PCM = Buffer.from([1, 2, 3, 4]);

function ticket(no: number, gen = 1) {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

function activeRouter(withForeground = false): TurnRouter {
  const router = new TurnRouter();
  for (const childSessionId of CHILDREN) {
    router.observeSubagentLifecycle(
      { kind: 'subagent_started', parentSessionId: MAIN_SESSION, childSessionId },
      MAIN_SESSION,
    );
  }
  if (withForeground) {
    router.armForeground(ticket(1), '前台问题');
    router.noteTurnStart(asTurnNo(1));
    router.observeHostFact(
      { type: 'job/registered', data: { jobId: JOB } },
      MAIN_SESSION,
      MAIN_SESSION,
    );
  } else {
    router.armForeground(ticket(1), '前台问题');
    router.noteTurnStart(asTurnNo(1));
    router.observeHostFact(
      { type: 'job/registered', data: { jobId: JOB } },
      MAIN_SESSION,
      MAIN_SESSION,
    );
    router.finishForeground();
  }
  return router;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function collect(source: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

interface RunnerSlot {
  readonly taskId: string;
  readonly signal: AbortSignal;
  readonly resolve: (value: {
    readonly text: string;
    readonly speech?: string;
    readonly asyncDispatched?: boolean;
    readonly asyncTargetId?: string;
    readonly asyncChildId?: string;
    readonly asyncParentSessionId?: string;
    readonly asyncKind?: 'job' | 'continuable_subagent';
  }) => void;
  readonly reject: (error: unknown) => void;
}

function heldRunner() {
  const slots: RunnerSlot[] = [];
  const cancels: Array<{ reason: string; target?: unknown }> = [];
  const runner: BackgroundTaskRunner = {
    execute(req) {
      return new Promise((resolve, reject) => {
        slots.push({ taskId: req.taskId, signal: req.signal, resolve, reject });
      });
    },
    cancelRunning(reason, target) {
      cancels.push({ reason, ...(target === undefined ? {} : { target }) });
    },
  };
  return { runner, slots, cancels };
}

function newBus(runner: BackgroundTaskRunner, ledger = new InMemoryBackgroundTaskLedgerV2()) {
  return {
    ledger,
    bus: new BackgroundTaskBus({ runner, ledger, onReport: () => {} }),
  };
}

function asyncChild(childId: string) {
  return {
    text: '',
    speech: '',
    asyncDispatched: true,
    asyncTargetId: childId,
    asyncChildId: childId,
    asyncParentSessionId: MAIN_SESSION,
    asyncKind: 'continuable_subagent' as const,
  };
}

function liveBase(text: string): LiveTurnFacts {
  return {
    text,
    hasImage: false,
    cancelActive: false,
    photoHandOff: false,
    laneCanAnswer: true,
    willServe: true,
    canTryText: false,
  };
}

function emptyAnswer(extra: Partial<AgentAudioAnswer> = {}): AgentAudioAnswer {
  return {
    chunks: (async function* chunks() {})(),
    sampleRate: 24_000,
    transcript: () => '',
    ...extra,
  };
}

function turn(text: string, no = 1): TurnInput {
  return {
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
  };
}

function taskIdsByQuery(ledger: InMemoryBackgroundTaskLedgerV2): Map<string, string> {
  return new Map(ledger.list().map((task) => [task.query, task.taskId]));
}

test('S6-1 子集取消仅下发指定目标并保留主轮放手租约', () => {
  const router = activeRouter(true);
  router.detachTurn(undefined, true);
  router.finishForeground();
  const before = router.view();

  const childOnly = router.cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: false, childIds: ['child-a'] },
  });
  assert.deepEqual(childOnly, {
    type: 'cancel',
    sessionId: MAIN_SESSION,
    graceWaiter: null,
    droppedLease: false,
    cancelMain: false,
    childIds: ['child-a'],
    jobIds: [],
  });
  assert.equal(router.view().turnPhase, before.turnPhase);
  assert.deepEqual(router.view().detachedLease, before.detachedLease);

  const jobOnly = router.cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: false, jobIds: ['job-1', 'job-1', ' '] },
  });
  assert.equal(jobOnly.type, 'cancel');
  if (jobOnly.type === 'cancel') {
    assert.equal(jobOnly.cancelMain, false);
    assert.deepEqual(jobOnly.childIds, []);
    assert.deepEqual(jobOnly.jobIds, ['job-1']);
  }
  assert.equal(router.view().turnPhase, before.turnPhase);
  assert.deepEqual(router.view().detachedLease, before.detachedLease);

  const mainOnlyRouter = activeRouter(true);
  const mainOnly = mainOnlyRouter.cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: true, childIds: [], jobIds: [] },
  });
  assert.equal(mainOnly.type, 'cancel');
  if (mainOnly.type === 'cancel') {
    assert.equal(mainOnly.cancelMain, true);
    assert.deepEqual(mainOnly.childIds, []);
    assert.deepEqual(mainOnly.jobIds, []);
  }

  assert.deepEqual(router.cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: false, childIds: [], jobIds: [] },
  }), { type: 'noop' });
  assert.deepEqual(router.cancelTurn({
    hasProc: false,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: false, childIds: ['child-a'] },
  }), { type: 'noop' });
  assert.deepEqual(router.cancelTurn({
    hasProc: true,
    sessionId: null,
    targets: { cancelMain: false, childIds: ['child-a'] },
  }), { type: 'noop' });
  assert.deepEqual(router.cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    supported: false,
    targets: { cancelMain: false, childIds: ['child-a'] },
  }), { type: 'unsupported' });
});

test('S6-1 job 子集去重后不携带活跃 child 或其他 job', () => {
  const result = activeRouter(false).cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: false, jobIds: ['job-1', 'job-1', ' '] },
  });
  assert.deepEqual(result, {
    type: 'cancel', sessionId: MAIN_SESSION, graceWaiter: null, droppedLease: false,
    cancelMain: false, childIds: [], jobIds: ['job-1'],
  });
});

test('S6-1 主轮目标不附带后台目标，全空子集返回 noop', () => {
  const active = activeRouter(true).cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: true, childIds: [], jobIds: [] },
  });
  assert.equal(active.type, 'cancel');
  if (active.type === 'cancel') {
    assert.equal(active.cancelMain, true);
    assert.deepEqual(active.childIds, []);
    assert.deepEqual(active.jobIds, []);
  }

  const empty = activeRouter(false).cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: false, childIds: [], jobIds: [] },
  });
  assert.deepEqual(empty, { type: 'noop' });
});

test('S6-1 子集取消在进程/会话缺失时 noop，在宿主不支持时 unsupported', () => {
  const router = activeRouter(false);
  assert.deepEqual(router.cancelTurn({
    hasProc: false,
    sessionId: MAIN_SESSION,
    targets: { cancelMain: false, childIds: ['child-a'] },
  }), { type: 'noop' });
  assert.deepEqual(router.cancelTurn({
    hasProc: true,
    sessionId: null,
    targets: { cancelMain: false, childIds: ['child-a'] },
  }), { type: 'noop' });
  assert.deepEqual(router.cancelTurn({
    hasProc: true,
    sessionId: MAIN_SESSION,
    supported: false,
    targets: { cancelMain: false, childIds: ['child-a'] },
  }), { type: 'unsupported' });
});

test('S6-1 兼容无 targets 的全量与带票前台取消语义', () => {
  const all = activeRouter(false).cancelTurn({ hasProc: true, sessionId: MAIN_SESSION });
  assert.equal(all.type, 'cancel');
  if (all.type === 'cancel') {
    assert.equal(all.cancelMain, false);
    assert.deepEqual(all.childIds, [...CHILDREN]);
    assert.deepEqual(all.jobIds, [JOB]);
  }

  const main = activeRouter(true);
  const ticketed = main.cancelTurn({
    ticket: ticket(1),
    hasProc: true,
    sessionId: MAIN_SESSION,
  });
  assert.equal(ticketed.type, 'cancel');
  if (ticketed.type === 'cancel') {
    assert.equal(ticketed.cancelMain, true);
    assert.deepEqual(ticketed.childIds, []);
    assert.deepEqual(ticketed.jobIds, []);
  }
});

test('既有 session/cancel 工具配置缺省与关闭开关只发送委派工具', () => {
  const names = (update: Record<string, unknown>): string[] => {
    const session = update['session'] as Record<string, unknown>;
    return (session['tools'] as Array<{ name: string }>).map((tool) => tool.name);
  };
  for (const dialect of ['dashscope', 'openai-beta', 'openai-ga'] as const) {
    assert.deepEqual(names(buildSessionUpdate({ instructions: 'i', serve: true, dialect })), [DELEGATE_TOOL.name]);
    assert.deepEqual(
      names(buildSessionUpdate({ instructions: 'i', serve: true, enableCancelTool: false, dialect })),
      [DELEGATE_TOOL.name],
    );
  }
});

test('S6-1 DshSession 发精确 RPC 目标并仅遗忘宿主确认的 child', async () => {
  const router = activeRouter(false);
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const session = Object.create(DshSession.prototype) as DshSession;
  const state = session as unknown as {
    router: TurnRouter;
    openSessionId: string;
    sdk: {
      hasProc: boolean;
      cancelSupported: boolean;
      noteCancelSupported(): void;
      rpc(method: string, params: Record<string, unknown>): Promise<unknown>;
    };
  };
  state.router = router;
  state.openSessionId = MAIN_SESSION;
  state.sdk = {
    hasProc: true,
    cancelSupported: true,
    noteCancelSupported() {},
    rpc(method, params) {
      rpcCalls.push({ method, params });
      return Promise.resolve({ interruptedChildren: ['child-a'] });
    },
  };

  session.cancelTargets({ cancelMain: false, childIds: ['child-a'] });
  await settle();
  assert.deepEqual(rpcCalls, [{
    method: 'session/cancel',
    params: { sessionId: MAIN_SESSION, cancelMain: false, childIds: ['child-a'] },
  }]);
  assert.equal(router.isChildActive('child-a'), false);
  assert.equal(router.isChildActive('child-b'), true);

  const forwarded: unknown[] = [];
  const agent = Object.create(VoiceAgent.prototype) as VoiceAgent;
  (agent as unknown as { session: Pick<DshSession, 'cancelTargets'> }).session = {
    cancelTargets(targets) { forwarded.push(targets); },
  };
  agent.cancelTargets({ cancelMain: false, childIds: ['child-a'] });
  assert.deepEqual(forwarded, [{ cancelMain: false, childIds: ['child-a'] }]);
});

test('S6-1 VoiceAgent 将 cancelTargets 原样交给 session', () => {
  const forwarded: unknown[] = [];
  const agent = Object.create(VoiceAgent.prototype) as VoiceAgent;
  (agent as unknown as { session: Pick<DshSession, 'cancelTargets'> }).session = {
    cancelTargets(targets) { forwarded.push({ ...targets }); },
  };
  agent.cancelTargets({ cancelMain: false, childIds: ['child-a'] });
  assert.deepEqual(forwarded, [{ cancelMain: false, childIds: ['child-a'] }]);
});

test('S6-2 排队、本地运行與 handoff 取消隔离各自 attempt', async (t) => {
  const local = heldRunner();
  const { bus, ledger } = newBus(local.runner);
  t.after(() => bus.dispose());

  const handed = bus.dispatch({ query: 'handoff child', source: 'tool_call' });
  await settle();
  local.slots[0]?.resolve(asyncChild('child-c'));
  await settle();
  assert.equal(ledger.get(handed.taskId)?.attempts[0]?.binding?.asyncTargetId, 'child-c');
  assert.equal(bus.hasHandedOffWork(), true);

  const running = bus.dispatch({ query: 'local task', source: 'tool_call' });
  await settle();
  const queued = bus.dispatch({ query: 'queued task', source: 'tool_call' });
  assert.equal(running.state(), 'running');
  assert.equal(queued.state(), 'queued');

  const queuedResult = bus.cancelTask(queued.taskId);
  assert.equal(queuedResult.taskId, queued.taskId);
  assert.equal(queuedResult.status, 'cancelled');
  assert.equal(queuedResult.phase, 'queued');
  assert.equal(local.cancels.length, 0);
  assert.equal(running.state(), 'running');
  assert.equal(handed.state(), 'running');
  assert.equal(bus.hasHandedOffWork(), true);
  assert.equal(ledger.get(queued.taskId)?.attempts[0]?.state, 'cancelled');

  const runningSlot = local.slots.find((slot) => slot.taskId === running.taskId);
  assert.ok(runningSlot);
  const runningResult = bus.cancelTask(running.taskId);
  assert.equal(runningResult.status, 'cancelled');
  assert.equal(runningResult.phase, 'running_local');
  assert.equal(runningSlot.signal.aborted, true);
  assert.equal(ledger.get(running.taskId)?.attempts[0]?.state, 'cancelled');
  assert.equal(bus.hasHandedOffWork(), true);
  assert.deepEqual(local.cancels, [{
    reason: 'user_cancel',
    target: {
      taskId: running.taskId,
      attemptId: running.attemptId,
      phase: 'running_local',
    },
  }]);

  runningSlot.resolve({ text: 'late local result' });
  await settle();
  assert.equal(queued.state(), 'cancelled');
  assert.equal(handed.state(), 'running');
});

test('S6-2 handoff 取消携带具体 child/job 身份，失败与缺目标回滚账本', async (t) => {
  const held = heldRunner();
  const { bus, ledger } = newBus(held.runner);
  t.after(() => bus.dispose());

  const sibling = bus.dispatch({ query: 'sibling child target', source: 'tool_call' });
  await settle();
  held.slots[0]?.resolve(asyncChild('child-sibling'));
  await settle();
  const child = bus.dispatch({ query: 'child target', source: 'tool_call' });
  await settle();
  held.slots[1]?.resolve(asyncChild('child-c'));
  await settle();
  const job = bus.dispatch({ query: 'job target', source: 'tool_call' });
  await settle();
  held.slots[2]?.resolve({
    text: '', speech: '', asyncDispatched: true, asyncTargetId: 'job-d', asyncKind: 'job',
  });
  await settle();
  assert.equal(bus.hasHandedOffWork(), true);

  const childResult = bus.cancelTask(child.taskId);
  assert.equal(childResult.status, 'cancelled');
  assert.equal(childResult.phase, 'handed_off');
  assert.deepEqual(held.cancels.at(-1), {
    reason: 'user_cancel',
    target: {
      taskId: child.taskId,
      attemptId: child.attemptId,
      phase: 'handed_off',
      asyncTargetId: 'child-c',
      asyncChildId: 'child-c',
      asyncKind: 'continuable_subagent',
    },
  });
  assert.equal(ledger.get(child.taskId)?.attempts[0]?.state, 'cancelled');
  assert.equal(job.state(), 'running');
  assert.equal(sibling.state(), 'running');

  const jobResult = bus.cancelTask(job.taskId);
  assert.equal(jobResult.status, 'cancelled');
  assert.equal(jobResult.phase, 'handed_off');
  assert.deepEqual(held.cancels.at(-1), {
    reason: 'user_cancel',
    target: {
      taskId: job.taskId,
      attemptId: job.attemptId,
      phase: 'handed_off',
      asyncTargetId: 'job-d',
      asyncKind: 'job',
    },
  });
  assert.equal(ledger.get(job.taskId)?.attempts[0]?.state, 'cancelled');
  assert.equal(sibling.state(), 'running');
  assert.equal(bus.hasHandedOffWork(), true);

  const rejectedRunner = heldRunner();
  rejectedRunner.runner.cancelRunning = (_reason, target) => {
    rejectedRunner.cancels.push({ reason: 'user_cancel', target });
    throw new Error('host refused');
  };
  const refused = newBus(rejectedRunner.runner);
  t.after(() => refused.bus.dispose());
  const refusedHandle = refused.bus.dispatch({ query: 'refused child', source: 'tool_call' });
  await settle();
  rejectedRunner.slots[0]?.resolve(asyncChild('child-refused'));
  await settle();
  const refusedResult = refused.bus.cancelTask(refusedHandle.taskId);
  assert.equal(refusedResult.status, 'rejected');
  assert.equal(refusedResult.phase, 'handed_off');
  assert.equal(refused.ledger.get(refusedHandle.taskId)?.attempts[0]?.state, 'running');
  assert.equal(refused.ledger.get(refusedHandle.taskId)?.attempts[0]?.cancelRequested, undefined);

  let noTargetCancelCalled = false;
  const noTargetRunner: BackgroundTaskRunner = {
    execute: () => Promise.resolve({
      text: '', speech: '', asyncDispatched: true, asyncKind: 'job',
    }),
    cancelRunning: () => {
      noTargetCancelCalled = true;
      throw new Error('must not cancel without target identity');
    },
  };
  const noTarget = newBus(noTargetRunner);
  t.after(() => noTarget.bus.dispose());
  const unknown = noTarget.bus.dispatch({ query: 'missing host id', source: 'tool_call' });
  await settle();
  const noTargetResult = noTarget.bus.cancelTask(unknown.taskId);
  assert.equal(noTargetCancelCalled, false);
  assert.equal(noTargetResult.status, 'rejected');
  assert.ok(noTargetResult.phase === 'handed_off' || noTargetResult.phase === 'unknown');
  assert.equal(noTarget.ledger.get(unknown.taskId)?.attempts[0]?.state, 'unknown');
  assert.equal(noTarget.ledger.get(unknown.taskId)?.attempts[0]?.cancelRequested, undefined);
});

test('S6-2 unknown handoff 取消仍按账本 binding 的 jobId 定向', async (t) => {
  const calls: unknown[] = [];
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const bus = new BackgroundTaskBus({
    ledger,
    asyncTimeoutMs: 2,
    onReport: () => {},
    runner: {
      execute: async () => ({
        text: '', speech: '', asyncDispatched: true, asyncTargetId: 'job-unknown', asyncKind: 'job',
      }),
      cancelRunning(_reason, target) { calls.push(target); },
    },
  });
  t.after(() => bus.dispose());
  const handle = bus.dispatch({ query: 'unknown handoff', source: 'tool_call' });
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 8));
  assert.equal(ledger.get(handle.taskId)?.attempts[0]?.state, 'unknown');
  const result = bus.cancelTask(handle.taskId);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.phase, 'unknown');
  assert.deepEqual(calls, [{
    taskId: handle.taskId,
    attemptId: handle.attemptId,
    phase: 'unknown',
    asyncTargetId: 'job-unknown',
    asyncKind: 'job',
  }]);
});

test('S6-2 同一任务正在取消时返回 cancelling 拒绝结果', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  let bus!: BackgroundTaskBus;
  let nested: ReturnType<BackgroundTaskBus['cancelTask']> | undefined;
  bus = new BackgroundTaskBus({
    ledger,
    onReport: () => {},
    runner: {
      execute: async () => ({
        text: '', speech: '', asyncDispatched: true, asyncTargetId: 'child-reentrant',
        asyncChildId: 'child-reentrant', asyncParentSessionId: MAIN_SESSION,
        asyncKind: 'continuable_subagent',
      }),
      cancelRunning(_reason, target) {
        if (target !== undefined) nested = bus.cancelTask(target.taskId);
      },
    },
  });
  t.after(() => bus.dispose());
  const handle = bus.dispatch({ query: 'reentrant cancellation', source: 'tool_call' });
  await settle();
  const outer = bus.cancelTask(handle.taskId);
  assert.equal(nested?.taskId, handle.taskId);
  assert.equal(nested?.status, 'rejected');
  assert.equal(nested?.phase, 'cancelling');
  assert.equal(outer.status, 'cancelled');
  assert.equal(ledger.get(handle.taskId)?.attempts[0]?.state, 'cancelled');
});

test('S6-2 终态、不存在與已释放任务返回精确结果且不触碰账本或宿主', async (t) => {
  const held = heldRunner();
  const { bus, ledger } = newBus(held.runner);
  t.after(() => bus.dispose());
  const completed = bus.dispatch({ query: 'complete', source: 'tool_call' });
  await settle();
  held.slots[0]?.resolve({ text: 'done', speech: 'done' });
  await settle();
  const failed = bus.dispatch({ query: 'failure', source: 'tool_call' });
  await settle();
  held.slots[1]?.reject(new Error('failed'));
  await settle();
  const cancelled = bus.dispatch({ query: 'cancelled', source: 'tool_call' });
  await settle();
  assert.equal(bus.cancelAll(), true);
  await settle();

  const callsBefore = held.cancels.length;
  const seqBefore = ledger.ledgerSeq;
  assert.equal(bus.cancelTask(completed.taskId).status, 'already_completed');
  assert.equal(bus.cancelTask(failed.taskId).status, 'already_failed');
  assert.equal(bus.cancelTask(cancelled.taskId).status, 'already_cancelled');
  assert.deepEqual(bus.cancelTask('missing-task'), { taskId: 'missing-task', status: 'not_found' });
  assert.equal(ledger.ledgerSeq, seqBefore);
  assert.equal(held.cancels.length, callsBefore);

  bus.dispose();
  const disposedSeq = ledger.ledgerSeq;
  const disposedCalls = held.cancels.length;
  assert.deepEqual(bus.cancelTask('after-dispose'), {
    taskId: 'after-dispose', status: 'rejected', reason: 'disposed',
  });
  assert.equal(ledger.ledgerSeq, disposedSeq);
  assert.equal(held.cancels.length, disposedCalls);
});

test('S6-3 Live 按 taskId 定向取消并只清理专属 Outbox 公告', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const hostCalls: unknown[] = [];
  let reply: AgentReplyView = asyncChild('child-weather') as AgentReplyView;
  let resolveLocal: ((value: AgentReplyView) => void) | undefined;
  let cancelTurns = 0;
  const inner: AgentProvider = {
    name: 'dsh',
    sessionId: MAIN_SESSION,
    reply() {
      if (reply.text === 'hold local') {
        return new Promise<AgentReplyView>((resolve) => { resolveLocal = resolve; });
      }
      return Promise.resolve(reply);
    },
    cancelTurn() { cancelTurns += 1; },
    cancelTargets(targets) { hostCalls.push(targets); },
  };
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({
      chunks: (async function* chunks() { yield PCM; })(),
      transcript: () => '我来处理。',
      delegateReason: () => 'delegate',
    }),
    discard() {},
    enqueueSpeech: () => emptyAnswer(),
  };
  const host = new LiveOrchestrator({ inner, ledger, tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} } });
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  const engine = host.toEngine();

  await collect(engine.respond(turn('查天气'), new AbortController().signal));
  await settle();
  reply = { text: 'completed stock result', speech: 'completed stock result' };
  await collect(engine.respond(turn('查股价', 2), new AbortController().signal));
  await settle();
  reply = { text: 'hold local', speech: 'hold local' };
  await collect(engine.respond(turn('查订单', 3), new AbortController().signal));
  await settle();

  const ids = taskIdsByQuery(ledger);
  const weather = ids.get('查天气');
  const stock = ids.get('查股价');
  const localTask = ids.get('查订单');
  assert.ok(weather && stock && localTask);
  const weatherAttempt = ledger.get(weather)?.activeAttemptId;
  const stockAttempt = ledger.get(stock)?.activeAttemptId;
  assert.ok(weatherAttempt && stockAttempt);
  const weatherPending = host.outbox.enqueue({
    sourceRefs: [{ taskId: weather, attemptId: weatherAttempt }],
    payload: { speech: '天气公告' },
  });
  const weatherPartial = host.outbox.enqueue({
    sourceRefs: [{ taskId: weather, attemptId: weatherAttempt }],
    payload: { speech: '天气部分公告' },
  });
  host.outbox.recordAttempt(weatherPartial.announceId, {
    kind: 'interrupted', progress: 'substantial', spokenText: '天气', remainingText: '预报',
  });
  const stockPending = host.outbox.listPending().find((announcement) =>
    announcement.sourceRefs.some((ref) => ref.taskId === stock && ref.attemptId === stockAttempt));
  assert.ok(stockPending, '已完成的股价任务应有独立 pending 公告');

  const weatherResult = host.cancelBackgroundTask(weather);
  assert.equal(weatherResult.status, 'cancelled');
  assert.equal(host.outbox.get(weatherPending.announceId)?.status, 'dismissed');
  assert.equal(host.outbox.get(weatherPartial.announceId)?.status, 'dismissed');
  assert.equal(host.outbox.get(stockPending.announceId)?.status, 'pending');
  assert.deepEqual(hostCalls, [{ cancelMain: false, childIds: ['child-weather'] }]);
  assert.equal(cancelTurns, 0);
  assert.equal(ledger.get(localTask)?.attempts[0]?.state, 'running');
  assert.equal(ledger.get(stock)?.attempts[0]?.state, 'completed');

  const localResult = host.cancelBackgroundTask(localTask);
  assert.equal(localResult.status, 'cancelled');
  assert.deepEqual(hostCalls.at(-1), {
    cancelMain: true, childIds: [], jobIds: [],
  });
  assert.equal(ledger.get(weather)?.attempts[0]?.state, 'cancelled');
  resolveLocal?.({ text: 'late reply', speech: 'late reply' });
  await settle();
  assert.equal(ledger.get(localTask)?.attempts[0]?.state, 'cancelled');
});

test('S6-3 缺少 cancelTargets 时 handoff 取消 fail-closed', async (t) => {
  let cancelTurns = 0;
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const inner: AgentProvider = {
    name: 'dsh',
    reply: async () => asyncChild('child-no-port') as AgentReplyView,
    cancelTurn() { cancelTurns += 1; },
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({ delegateReason: () => 'delegate' }),
    discard() {},
    enqueueSpeech: () => emptyAnswer(),
  };
  host.attachAudioLane(lane);
  t.after(() => host.dispose());
  await collect(host.toEngine().respond(turn('查天气'), new AbortController().signal));
  await settle();
  const activeId = ledger.list()[0]?.taskId;
  assert.ok(activeId);
  const result = host.cancelBackgroundTask(activeId);
  assert.equal(result.status, 'rejected');
  assert.equal(cancelTurns, 0);
});

const TASKS: readonly ActiveTaskCandidate[] = [
  { taskId: 'task-weather', query: '查明天天气', state: 'running' },
  { taskId: 'task-stock', query: '查英伟达股价', state: 'queued' },
  { taskId: 'task-order', query: '查订单物流', state: 'running' },
];

test('S6-4 只有多任务的特指取消请求进入解析，不改变全量取消、问句與否定', () => {
  const none = (text: string, tasks: readonly ActiveTaskCandidate[] = TASKS) => {
    assert.deepEqual(resolveSelectiveCancelTargets(text, tasks), { kind: 'none' }, text);
    if (tasks.length >= 2) assert.equal(isReferentialCancelRequest(text), false, text);
  };
  none('把查天气那个取消掉', []);
  none('把查天气那个取消掉', [TASKS[0]!]);
  for (const phrase of ['别查了', '算了', '取消任务', '全部取消', '都不要了']) none(phrase);
  for (const phrase of ['为什么取消天气任务？', '天气取消了吗？', '别取消天气', '不要取消第二个']) none(phrase);

  const matched = (text: string, taskIds: readonly string[]) => {
    assert.equal(isReferentialCancelRequest(text), true, text);
    assert.deepEqual(resolveSelectiveCancelTargets(text, TASKS), { kind: 'matched', taskIds }, text);
  };
  matched('取消 task-stock', ['task-stock']);
  matched('把第一个任务取消掉', ['task-weather']);
  matched('取消第二个', ['task-stock']);
  matched('最后一个不要了', ['task-order']);
  matched('把查天气那个取消掉，股价继续', ['task-weather']);
  matched('别查英伟达股价了，天气留着', ['task-stock']);
  matched('把天气和股价都取消，订单留着', ['task-weather', 'task-stock']);
  matched('除了天气都取消', ['task-stock', 'task-order']);

  assert.deepEqual(resolveSelectiveCancelTargets('把那个取消掉', TASKS.slice(0, 2)), {
    kind: 'ambiguous',
    candidates: TASKS.slice(0, 2),
  });
});

test('既有取消请求边界在零/单任务、全量取消、问句與否定时保持 none', () => {
  for (const phrase of ['把查天气那个取消掉', '别查了', '算了', '取消任务', '全部取消', '都不要了']) {
    assert.deepEqual(resolveSelectiveCancelTargets(phrase, []), { kind: 'none' }, phrase);
  }
  for (const phrase of ['把查天气那个取消掉', '别查了', '算了', '取消任务']) {
    assert.deepEqual(resolveSelectiveCancelTargets(phrase, [TASKS[0]!]), { kind: 'none' }, phrase);
  }
  for (const phrase of ['为什么取消天气任务？', '天气取消了吗？', '别取消天气', '不要取消第二个']) {
    assert.equal(isReferentialCancelRequest(phrase), false, phrase);
    assert.deepEqual(resolveSelectiveCancelTargets(phrase, TASKS), { kind: 'none' }, phrase);
  }
});

test('S6-5 cancel tool 协议按显式开关和方言加入，参数解析去空去重', () => {
  assert.equal(CANCEL_TASK_TOOL.name, 'cancel_background_task');
  assert.equal(DELEGATE_TOOL.name, 'delegate_to_assistant');
  assert.deepEqual(Object.keys(CANCEL_TASK_TOOL.parameters.properties).sort(), ['reason', 'task_id', 'task_ids']);
  const names = (update: Record<string, unknown>): string[] => {
    const session = update['session'] as Record<string, unknown>;
    const tools = session['tools'] as Array<{ name: string }> | undefined;
    return tools?.map((tool) => tool.name) ?? [];
  };
  assert.deepEqual(names(buildSessionUpdate({ instructions: 'i', serve: true })), [DELEGATE_TOOL.name]);
  assert.deepEqual(names(buildSessionUpdate({ instructions: 'i', serve: true, enableCancelTool: false })), [DELEGATE_TOOL.name]);
  for (const dialect of ['dashscope', 'openai-beta', 'openai-ga'] as const) {
    assert.deepEqual(
      names(buildSessionUpdate({ instructions: 'i', serve: true, enableCancelTool: true, dialect })),
      [DELEGATE_TOOL.name, CANCEL_TASK_TOOL.name],
    );
    assert.deepEqual(
      names(buildSessionUpdate({ instructions: 'i', serve: false, enableCancelTool: true, dialect })),
      [],
    );
  }

  assert.deepEqual(parseCancelTaskCall(JSON.stringify({
    task_id: 'task-stock',
    task_ids: ['task-stock', ' task-weather ', '  '],
    reason: '用户明确取消',
  })), { taskIds: ['task-stock', 'task-weather'], reason: '用户明确取消' });
  assert.equal(parseCancelTaskCall('{broken'), null);
  assert.equal(parseCancelTaskCall({ task_id: '  ', task_ids: [''] }), null);
  assert.deepEqual(parseCancelTaskCall({ task_id: 'task-order' }), { taskIds: ['task-order'] });
});

test('既有 Omni 会话更新缺省只包含 DELEGATE_TOOL', () => {
  const session = buildSessionUpdate({ instructions: 'i', serve: true })['session'] as {
    tools: Array<{ name: string }>;
  };
  assert.deepEqual(session.tools.map((tool) => tool.name), ['delegate_to_assistant']);
});

class ProtocolSocket {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.readyState = 3; this.emit('close'); }
  on(event: string, callback: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(callback as (...args: unknown[]) => void);
    this.handlers.set(event, list);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const callback of this.handlers.get(event) ?? []) callback(...args);
  }
  open(): void { this.readyState = 1; this.emit('open'); }
  message(value: unknown): void { this.emit('message', Buffer.from(JSON.stringify(value))); }
}

function omniForCancel() {
  const socket = new ProtocolSocket();
  const options: OmniShadowOptions = {
    apiKey: 'test-key',
    serve: 'full',
    emit: () => {},
    socketFactory: () => socket as unknown as RealtimeSocket,
  };
  const shadow = new OmniShadow(options);
  shadow.start();
  socket.open();
  socket.message({ type: 'session.updated' });
  shadow.restart([Buffer.alloc(3_200)]);
  shadow.seal(1, 10);
  socket.message({
    type: 'response.output_item.added',
    item: { id: 'cancel-item', type: 'function_call', name: 'cancel_background_task', call_id: 'cancel-call' },
  });
  socket.message({
    type: 'response.function_call_arguments.delta',
    call_id: 'cancel-call',
    delta: '{"task_ids":',
  });
  socket.message({
    type: 'response.function_call_arguments.done',
    call_id: 'cancel-call',
    arguments: JSON.stringify({ task_ids: ['task-weather', 'task-stock'], reason: '只取消天气和股价' }),
  });
  socket.message({
    type: 'response.done',
    response: {
      status: 'completed',
      output: [{ id: 'cancel-item', type: 'function_call', name: 'cancel_background_task', call_id: 'cancel-call' }],
    },
  });
  return { shadow, socket };
}

test('S6-5 OmniShadow 按 function name 分派取消工具，不伪装成 delegate', async (t) => {
  const { shadow } = omniForCancel();
  t.after(() => shadow.stop());
  const answer = shadow.claim();
  assert.ok(answer);
  assert.equal(answer.delegateReason?.(), null);
  assert.deepEqual(answer.cancelTaskCall?.(), {
    callId: 'cancel-call',
    taskIds: ['task-weather', 'task-stock'],
    reason: '只取消天气和股价',
  });
  const events: EngineEvent[] = [];
  for await (const event of streamLiveAnswer(answer, new AbortController().signal)) events.push(event);
  assert.deepEqual(events.filter((event) => (event as { type: string }).type === 'cancel_task'), [{
    type: 'cancel_task',
    taskIds: ['task-weather', 'task-stock'],
    reason: '只取消天气和股价',
    callId: 'cancel-call',
  }]);
  assert.equal(events.some((event) => event.type === 'delegate'), false);
});

test('S6-5 finishLive 逐项执行工具取消、回发结果與剩余任务且不派新查询', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const calls: unknown[] = [];
  const outputs: Array<{ callId: string; output: string }> = [];
  const receiptPrompts: string[] = [];
  let result: AgentReplyView = asyncChild('child-weather') as AgentReplyView;
  const inner: AgentProvider = {
    name: 'dsh',
    reply() { return Promise.resolve(result); },
    cancelTurn() { calls.push('cancelTurn'); },
    cancelTargets(targets) {
      calls.push(targets);
      if (targets.childIds?.[0] === 'child-stock') throw new Error('host refused stock cancellation');
    },
  };
  const answers: AgentAudioAnswer[] = [];
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => answers.shift() ?? emptyAnswer({
      chunks: (async function* chunks() { yield PCM; })(),
      delegateReason: () => 'delegate',
    }),
    discard() {},
    enqueueSpeech(promptText) {
      receiptPrompts.push(promptText);
      return emptyAnswer({ chunks: (async function* chunks() { yield PCM; })() });
    },
    sendFunctionCallOutput(callId, output) { outputs.push({ callId, output }); },
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  const engine = host.toEngine();
  await collect(engine.respond(turn('查天气'), new AbortController().signal));
  await settle();
  result = asyncChild('child-stock') as AgentReplyView;
  await collect(engine.respond(turn('查股价', 2), new AbortController().signal));
  await settle();
  const taskIds = taskIdsByQuery(ledger);
  const weather = taskIds.get('查天气');
  const stock = taskIds.get('查股价');
  assert.ok(weather && stock);

  answers.push(emptyAnswer({ cancelTaskCall: () => ({
    callId: 'tool-cancel-1', taskIds: [weather, stock], reason: '用户取消天气和股价查询',
  }) }));
  const events = await collect(engine.respond(turn('你好', 3), new AbortController().signal));
  assert.equal(calls.some((entry) => entry === 'cancelTurn'), false);
  assert.deepEqual(calls, [
    { cancelMain: false, childIds: ['child-weather'] },
    { cancelMain: false, childIds: ['child-stock'] },
  ]);
  assert.equal(ledger.get(weather)?.attempts[0]?.state, 'cancelled');
  assert.equal(ledger.get(stock)?.attempts[0]?.state, 'running');
  assert.equal(ledger.list().filter((task) => task.source === 'memory_silent').length, 0);
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]?.callId, 'tool-cancel-1');
  const body = JSON.parse(outputs[0]?.output ?? '{}') as {
    outcomes?: Array<{ taskId: string; status: string }>;
    remainingActive?: Array<{ taskId: string }>;
  };
  assert.deepEqual(body.outcomes, [
    { taskId: weather, status: 'cancelled' },
    { taskId: stock, status: 'rejected' },
  ]);
  assert.ok(body.remainingActive?.some((task) => task.taskId === stock));
  assert.equal(ledger.list().length, 2, 'cancel_task 不得派出后台查询');
  assert.match(receiptPrompts.at(-1) ?? '', /查天气/u);
  assert.match(receiptPrompts.at(-1) ?? '', /股价/u);
  assert.match(receiptPrompts.at(-1) ?? '', /继续|未停|拒绝/u);
  assert.equal(events.some((event) => event.type === 'audio'), true);
});

test('S6-6 路由优先级为全量取消、选择性取消、暂停、续播', () => {
  assert.equal(decideLiveTurn({
    ...liveBase('把那个取消掉'), cancelActive: true, selectiveCancelActive: true, pauseRequest: true,
  }), 'cancel_bg');
  assert.equal(decideLiveTurn({
    ...liveBase('把那个取消掉'), selectiveCancelActive: true, pauseRequest: true,
  }), 'cancel_selective');
  assert.equal(decideLiveTurn({
    ...liveBase('停一下'), pauseRequest: true, resumePartial: true,
  }), 'pause_hold');
  assert.equal(decideLiveTurn({
    ...liveBase('接着说'), resumePartial: true,
  }), 'resume_partial');
});

test('S6-7 取消回执逐项真实说明歧义、混合结果和仍在运行任务', () => {
  const ambiguous = buildLiveCancelReceiptPrompt({
    outcomes: [],
    ambiguousCandidates: [
      { taskId: 'task-weather', query: '查明天天气' },
      { taskId: 'task-stock', query: '查英伟达股价' },
    ],
  });
  assert.match(ambiguous, /查明天天气/u);
  assert.match(ambiguous, /查英伟达股价/u);
  assert.match(ambiguous, /哪一条|哪条/u);
  assert.doesNotMatch(ambiguous, /已经停掉|已取消|已经取消/u);

  const mixed = buildLiveCancelReceiptPrompt({
    outcomes: [
      { taskId: 'task-weather', query: '查天气', status: 'cancelled' },
      { taskId: 'task-stock', query: '查股价', status: 'already_completed' },
      { taskId: 'task-failed', query: '查订单', status: 'already_failed' },
      { taskId: 'task-stopped', query: '查物流', status: 'already_cancelled' },
      { taskId: 'task-missing', query: '查航班', status: 'not_found' },
      { taskId: 'task-order', query: '查订单', status: 'rejected', reason: '宿主拒绝' },
    ],
  });
  for (const expected of ['task-weather', 'task-stock', 'task-failed', 'task-stopped', 'task-missing', 'task-order']) {
    assert.ok(mixed.includes(expected), `回执缺少 ${expected}`);
  }
  for (const query of ['查天气', '查股价', '查物流', '查航班']) {
    assert.ok(mixed.includes(query), `回执缺少任务查询 ${query}`);
  }
  assert.match(mixed, /取消/u);
  assert.match(mixed, /完成/u);
  assert.match(mixed, /没有停|未停|拒绝/u);
  assert.doesNotMatch(mixed, /全部停掉|都已经停掉/u);

  const remaining = buildLiveCancelReceiptPrompt({
    outcomes: [{ taskId: 'task-weather', query: '查天气', status: 'cancelled' }],
    remainingActive: [{ taskId: 'task-stock', query: '查股价' }],
  });
  assert.match(remaining, /task-weather/u);
  assert.match(remaining, /task-stock/u);
  assert.match(remaining, /查股价/u);
  assert.match(remaining, /继续/u);
});

test('S6-6 Live 选择性路由按主题只取消一条并保留兄弟任务', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const hostTargets: unknown[] = [];
  const dshResults: AgentReplyView[] = [
    asyncChild('child-weather') as AgentReplyView,
    asyncChild('child-stock') as AgentReplyView,
  ];
  const inner: AgentProvider = {
    name: 'dsh',
    reply() { return Promise.resolve(dshResults.shift() ?? { text: 'ordinary answer', speech: 'ordinary answer' }); },
    cancelTargets(targets) { hostTargets.push({ ...targets }); },
  };
  const answers: AgentAudioAnswer[] = [];
  const prompts: string[] = [];
  let discards = 0;
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => answers.shift() ?? emptyAnswer({
      chunks: (async function* chunks() { yield PCM; })(),
      transcript: () => '我来处理。',
      delegateReason: () => 'delegate',
    }),
    discard() { discards += 1; },
    enqueueSpeech(promptText) {
      prompts.push(promptText);
      return emptyAnswer({ chunks: (async function* chunks() { yield PCM; })() });
    },
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  const engine = host.toEngine();
  await collect(engine.respond(turn('查明天天气'), new AbortController().signal));
  await settle();
  await collect(engine.respond(turn('查英伟达股价', 2), new AbortController().signal));
  await settle();
  const ids = taskIdsByQuery(ledger);
  const weather = ids.get('查明天天气');
  const stock = ids.get('查英伟达股价');
  assert.ok(weather && stock);

  const beforeDiscards = discards;
  const selected = await collect(engine.respond(
    turn('把查天气那个取消掉，股价继续', 3), new AbortController().signal,
  ));
  assert.deepEqual(hostTargets, [{ cancelMain: false, childIds: ['child-weather'] }]);
  assert.equal(ledger.get(weather)?.attempts[0]?.state, 'cancelled');
  assert.equal(ledger.get(stock)?.attempts[0]?.state, 'running');
  assert.equal(discards > beforeDiscards, true);
  assert.ok(prompts.some((prompt) => /查明天天气/u.test(prompt) && /查英伟达股价/u.test(prompt) && /继续/u.test(prompt)));
  assert.equal(selected.some((event) => event.type === 'delegate'), false);
  assert.equal(ledger.list().filter((task) => task.source === 'memory_silent').length, 0);

  const singleLedger = new InMemoryBackgroundTaskLedgerV2();
  const singleTargets: unknown[] = [];
  const singleInner: AgentProvider = {
    name: 'dsh',
    reply: async () => asyncChild('single-child') as AgentReplyView,
    cancelTargets(targets) { singleTargets.push(targets); },
  };
  const singleLane: LiveAudioLane = {
    ...lane,
    claim: () => emptyAnswer({ chunks: (async function* chunks() { yield PCM; })(), delegateReason: () => 'delegate' }),
  };
  const singleHost = new LiveOrchestrator({
    inner: singleInner,
    ledger: singleLedger,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  singleHost.attachAudioLane(singleLane);
  singleHost.setTaskReporter(() => {});
  t.after(() => singleHost.dispose());
  await collect(singleHost.toEngine().respond(turn('查明天天气'), new AbortController().signal));
  await settle();
  const singleBefore = singleTargets.length;
  await collect(singleHost.toEngine().respond(
    turn('把查天气那个取消掉', 2), new AbortController().signal,
  ));
  assert.equal(singleTargets.length, singleBefore);
  assert.equal(singleLedger.list()[0]?.attempts[0]?.state, 'running');
});

test('S6-6 两条活跃任务下的歧义指代不取消并询问用户', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const cancelTargets: unknown[] = [];
  const results: AgentReplyView[] = [
    asyncChild('child-weather') as AgentReplyView,
    asyncChild('child-stock') as AgentReplyView,
  ];
  const inner: AgentProvider = {
    name: 'dsh',
    reply() { return Promise.resolve(results.shift() ?? { text: 'ordinary answer', speech: 'ordinary answer' }); },
    cancelTargets(targets) { cancelTargets.push(targets); },
  };
  const prompts: string[] = [];
  let discards = 0;
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({
      chunks: (async function* chunks() { yield PCM; })(),
      delegateReason: () => 'delegate',
    }),
    discard() { discards += 1; },
    enqueueSpeech(promptText) {
      prompts.push(promptText);
      return emptyAnswer({ chunks: (async function* chunks() { yield PCM; })() });
    },
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  const engine = host.toEngine();
  await collect(engine.respond(turn('查明天天气'), new AbortController().signal));
  await settle();
  await collect(engine.respond(turn('查英伟达股价', 2), new AbortController().signal));
  await settle();
  const ids = taskIdsByQuery(ledger);
  const weather = ids.get('查明天天气');
  const stock = ids.get('查英伟达股价');
  assert.ok(weather && stock);

  const beforeDiscards = discards;
  const events = await collect(engine.respond(turn('把那个取消掉', 3), new AbortController().signal));
  assert.deepEqual(cancelTargets, []);
  assert.equal(ledger.get(weather)?.attempts[0]?.state, 'running');
  assert.equal(ledger.get(stock)?.attempts[0]?.state, 'running');
  assert.ok(discards > beforeDiscards);
  assert.match(prompts.at(-1) ?? '', /查明天天气/u);
  assert.match(prompts.at(-1) ?? '', /查英伟达股价/u);
  assert.match(prompts.at(-1) ?? '', /哪一条|哪条/u);
  assert.equal(events.some((event) => event.type === 'delegate'), false);
});

test('只有一条活跃任务时特指取消请求不走 cancel_selective', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const targets: unknown[] = [];
  const decisions: unknown[] = [];
  const inner: AgentProvider = {
    name: 'dsh',
    reply: async () => asyncChild('single-weather') as AgentReplyView,
    cancelTargets(value) { targets.push(value); },
  };
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({
      chunks: (async function* chunks() { yield PCM; })(),
      delegateReason: () => 'delegate',
    }),
    discard() {},
    enqueueSpeech: () => emptyAnswer(),
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    audit: (_name, data) => { decisions.push(data['decision']); },
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  host.attachAudioLane(lane);
  t.after(() => host.dispose());
  const engine = host.toEngine();
  await collect(engine.respond(turn('查明天天气'), new AbortController().signal));
  await settle();
  const originalTask = ledger.list()[0]?.taskId;
  assert.ok(originalTask);
  await collect(engine.respond(turn('把查天气那个取消掉', 2), new AbortController().signal));
  assert.equal(decisions.includes('cancel_selective'), false);
  assert.deepEqual(targets, []);
  assert.equal(ledger.get(originalTask)?.attempts[0]?.state, 'running');
});

test('S6-7 全量取消宿主拒绝時照实回执，全部成功仍使用兼容短确认', async (t) => {
  const dsh = asyncChild('child-rejected') as AgentReplyView;
  const inner: AgentProvider = {
    name: 'dsh',
    reply: async () => dsh,
    cancelTurn() { throw new Error('host refused cancellation'); },
  };
  const prompts: string[] = [];
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({ chunks: (async function* chunks() { yield PCM; })(), delegateReason: () => 'delegate' }),
    discard() {},
    enqueueSpeech(promptText) {
      prompts.push(promptText);
      return emptyAnswer({ chunks: (async function* chunks() { yield PCM; })() });
    },
  };
  const host = new LiveOrchestrator({
    inner,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  const engine = host.toEngine();
  await collect(engine.respond(turn('查天气'), new AbortController().signal));
  await settle();
  await collect(engine.respond(turn('别查了', 2), new AbortController().signal));
  assert.ok(prompts.at(-1)?.includes('查天气'));
  assert.match(prompts.at(-1) ?? '', /没能取消|没有停|未停|拒绝|仍在运行/u);
  assert.notEqual(prompts.at(-1), buildLiveAckPrompt('cancel', '别查了'));

  const successful: LiveAudioLane = {
    ...lane,
    enqueueSpeech(promptText) {
      prompts.push(promptText);
      return emptyAnswer({ chunks: (async function* chunks() { yield PCM; })() });
    },
  };
  const okInner: AgentProvider = {
    name: 'dsh',
    reply: async () => dsh,
    cancelTurn() {},
  };
  const okHost = new LiveOrchestrator({
    inner: okInner,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  okHost.attachAudioLane(successful);
  okHost.setTaskReporter(() => {});
  t.after(() => okHost.dispose());
  await collect(okHost.toEngine().respond(turn('查股价'), new AbortController().signal));
  await settle();
  await collect(okHost.toEngine().respond(turn('别查了', 2), new AbortController().signal));
  assert.equal(prompts.at(-1), buildLiveAckPrompt('cancel', '别查了'));
});

test('既有全量取消成功时仍播报兼容短确认', async (t) => {
  const inner: AgentProvider = {
    name: 'dsh',
    reply: async () => asyncChild('child-ok') as AgentReplyView,
    cancelTurn() {},
  };
  const prompts: string[] = [];
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({ chunks: (async function* chunks() { yield PCM; })(), delegateReason: () => 'delegate' }),
    discard() {},
    enqueueSpeech(promptText) {
      prompts.push(promptText);
      return emptyAnswer({ chunks: (async function* chunks() { yield PCM; })() });
    },
  };
  const host = new LiveOrchestrator({
    inner,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  const engine = host.toEngine();
  await collect(engine.respond(turn('查天气'), new AbortController().signal));
  await settle();
  await collect(engine.respond(turn('别查了', 2), new AbortController().signal));
  assert.equal(prompts.at(-1), buildLiveAckPrompt('cancel', '别查了'));
});

test('审计回归：hasHandedOffWork 账本读失败时 fail-closed 返回 true', (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const brokenLedger = Object.create(ledger) as InMemoryBackgroundTaskLedgerV2;
  brokenLedger.list = () => { throw new Error('ledger disk I/O error'); };
  const bus = new BackgroundTaskBus({
    ledger: brokenLedger,
    onReport: () => {},
    runner: { execute: async () => ({ text: 'ok', speech: 'ok' }) },
  });
  t.after(() => bus.dispose());
  assert.equal(bus.hasHandedOffWork(), true);
});

test('审计回归：选择性解析器拦截别删掉、保留子句含其他、显式全量取消、混排并列与歧义刚才那个', () => {
  assert.equal(isReferentialCancelRequest('别删掉天气'), false);
  assert.deepEqual(resolveSelectiveCancelTargets('别删掉天气', TASKS), { kind: 'none' });
  assert.deepEqual(resolveSelectiveCancelTargets('取消天气，其他照常，留着订单', TASKS), {
    kind: 'matched',
    taskIds: ['task-weather'],
  });
  assert.equal(isReferentialCancelRequest('取消全部正在运行的后台任务'), false);
  assert.deepEqual(resolveSelectiveCancelTargets('取消全部正在运行的后台任务', TASKS), { kind: 'none' });
  assert.deepEqual(resolveSelectiveCancelTargets('取消 task-stock 和第一个', TASKS), {
    kind: 'matched',
    taskIds: ['task-weather', 'task-stock'],
  });
  assert.deepEqual(resolveSelectiveCancelTargets('取消 task-stock 和不存在的主题', TASKS), {
    kind: 'ambiguous',
    candidates: TASKS,
  });
  assert.deepEqual(resolveSelectiveCancelTargets('刚才那个不要了', TASKS), {
    kind: 'ambiguous',
    candidates: TASKS,
  });
});

test('审计回归：OmniShadow 忽略未知工具名，并按 call_id 隔离取消与委派', async (t) => {
  const socket = new ProtocolSocket();
  const shadow = new OmniShadow({
    apiKey: 'test-key',
    serve: 'full',
    enableCancelTool: true,
    emit: () => {},
    socketFactory: () => socket as unknown as RealtimeSocket,
  });
  t.after(() => shadow.stop());
  shadow.start();
  socket.open();
  socket.message({ type: 'session.updated' });
  shadow.restart([Buffer.alloc(3_200)]);
  shadow.seal(1, 10);
  socket.message({
    type: 'response.output_item.added',
    item: { id: 'unk-item', type: 'function_call', name: 'unknown_future_tool', call_id: 'unk-call' },
  });
  socket.message({
    type: 'response.function_call_arguments.delta',
    call_id: 'unk-call',
    delta: '{"foo":1}',
  });
  socket.message({
    type: 'response.function_call_arguments.done',
    call_id: 'unk-call',
    arguments: '{"foo":1}',
  });
  socket.message({
    type: 'response.done',
    response: {
      status: 'completed',
      output: [{ id: 'unk-item', type: 'function_call', name: 'unknown_future_tool', call_id: 'unk-call' }],
    },
  });
  const answer = shadow.claim();
  assert.ok(answer);
  assert.equal(answer.delegateReason?.(), null);
  assert.equal(answer.delegateCallId?.(), null);
  assert.equal(answer.cancelTaskCall?.(), null);
});

test('审计回归：守卫轮带取消工具与垫音不误派 early_rule，且单任务/静默任务被工具入口拒绝', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const targets: unknown[] = [];
  const outputs: Array<{ callId: string; output: string }> = [];
  const inner: AgentProvider = {
    name: 'dsh',
    reply: async () => asyncChild('child-only') as AgentReplyView,
    cancelTargets(value) { targets.push(value); },
  };
  const answers: AgentAudioAnswer[] = [];
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => answers.shift() ?? emptyAnswer({
      chunks: (async function* chunks() { yield PCM; })(),
      delegateReason: () => 'delegate',
    }),
    discard() {},
    enqueueSpeech: () => emptyAnswer({ chunks: (async function* chunks() { yield PCM; })() }),
    sendFunctionCallOutput(callId, output) { outputs.push({ callId, output }); },
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  const engine = host.toEngine();
  await collect(engine.respond(turn('查明天天气'), new AbortController().signal));
  await settle();
  const onlyTaskId = ledger.list()[0]?.taskId;
  assert.ok(onlyTaskId);

  // 守卫轮（问天气/查）上 Omni 提前带了 cancelTaskCall 与垫音：不得抢跑 early_rule 派第二条任务，
  // 且因为当前活跃可汇报任务只有 1 条，cancel_task 工具入口必须按边界拒绝。
  answers.push(emptyAnswer({
    chunks: (async function* chunks() { yield PCM; })(),
    cancelTaskCall: () => ({ callId: 'call-single', taskIds: [onlyTaskId] }),
  }));
  const events = await collect(engine.respond(turn('帮我查下天气', 2), new AbortController().signal));
  await settle();
  assert.equal(events.some((event) => event.type === 'delegate'), false);
  assert.equal(ledger.list().length, 1);
  assert.deepEqual(targets, []);
  const parsed = JSON.parse(outputs.at(-1)?.output ?? '{}') as {
    outcomes: Array<{ taskId: string; status: string }>;
  };
  assert.deepEqual(parsed.outcomes, [{ taskId: onlyTaskId, status: 'rejected' }]);
});

test('审计回归：精转等待期间不误杀宿主主轮；已中止期间宿主的迟到异步移交立即定向收尾', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const targets: unknown[] = [];
  let releaseRefine!: (value: string | null) => void;
  let releaseReply!: (value: AgentReplyView) => void;
  let replyCount = 0;
  const inner: AgentProvider = {
    name: 'dsh',
    reply() {
      replyCount += 1;
      return new Promise<AgentReplyView>((resolve) => { releaseReply = resolve; });
    },
    cancelTargets(value) { targets.push(value); },
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    refineAsr: () => new Promise<string | null>((resolve) => { releaseRefine = resolve; }),
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({ chunks: (async function* chunks() { yield PCM; })(), delegateReason: () => 'delegate' }),
    discard() {},
    enqueueSpeech: () => emptyAnswer(),
  };
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());

  // 1) 任务 1 停在 ASR 精转阶段（尚未进入 inner.reply）：取消它绝不调用 cancelTargets({ cancelMain: true })。
  await collect(host.toEngine().respond(
    { ...turn('查天气', 1), utterancePcm: Buffer.alloc(3_200) },
    new AbortController().signal,
  ));
  await settle();
  const refineTaskId = ledger.list()[0]?.taskId;
  assert.ok(refineTaskId);
  const refineCancelled = host.cancelBackgroundTask(refineTaskId);
  assert.equal(refineCancelled.status, 'cancelled');
  assert.deepEqual(targets, []);
  releaseRefine('查天气');
  await settle();
  assert.equal(replyCount, 0);

  // 2) 任务 2 进入 inner.reply 后被取消，随后 inner.reply 迟到返回 asyncDispatched 子代理：立即定向收尾。
  await collect(host.toEngine().respond(turn('查股价', 2), new AbortController().signal));
  await settle();
  const stockTaskId = ledger.list().find((task) => task.query === '查股价')?.taskId;
  assert.ok(stockTaskId);
  host.cancelBackgroundTask(stockTaskId);
  assert.deepEqual(targets, [{ cancelMain: true, childIds: [], jobIds: [] }]);
  releaseReply(asyncChild('child-late-orphan') as AgentReplyView);
  await settle();
  assert.deepEqual(targets.at(-1), { cancelMain: false, childIds: ['child-late-orphan'] });
});

test('审计回归：带前后空白的 taskId 仍能清理专属 Outbox 公告且可重试清理', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const inner: AgentProvider = {
    name: 'dsh',
    reply: async () => asyncChild('child-padded') as AgentReplyView,
    cancelTargets() {},
  };
  const host = new LiveOrchestrator({
    inner,
    ledger,
    tts: { name: 'unused', sampleRate: 24_000, async *synthesize() {} },
  });
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => emptyAnswer({ chunks: (async function* chunks() { yield PCM; })(), delegateReason: () => 'delegate' }),
    discard() {},
    enqueueSpeech: () => emptyAnswer(),
  };
  host.attachAudioLane(lane);
  host.setTaskReporter(() => {});
  t.after(() => host.dispose());
  await collect(host.toEngine().respond(turn('查天气'), new AbortController().signal));
  await settle();
  const task = ledger.list()[0]!;
  const ann = ledger.outbox.enqueue({
    sourceRefs: [{ taskId: task.taskId, attemptId: task.activeAttemptId }],
    payload: { speech: '明天晴天', query: '查天气' },
  });
  const cancelled = host.cancelBackgroundTask(`  ${task.taskId}  `);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(ledger.outbox.get(ann.announceId)?.status, 'dismissed');
  // 再次调用（已 cancelled）：若仍有残留专属公告，重试清理照样生效。
  const lateAnn = ledger.outbox.enqueue({
    sourceRefs: [{ taskId: task.taskId, attemptId: task.activeAttemptId }],
    payload: { speech: '补发天气', query: '查天气' },
  });
  const retryCleanup = host.cancelBackgroundTask(` ${task.taskId} `);
  assert.equal(retryCleanup.status, 'already_cancelled');
  assert.equal(ledger.outbox.get(lateAnn.announceId)?.status, 'dismissed');
});
