import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BackgroundTaskBus,
  HANDED_OFF_JOB_PROGRESS_STAGE,
  HANDED_OFF_PROGRESS_STAGE,
  type BackgroundTaskBusOptions,
  type BackgroundTaskHandle,
  type BackgroundTaskProgressEvent,
  type BackgroundTaskRunner,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2, type BackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentAudioAnswer, AgentProvider, AnnounceMeta } from '../src/providers.ts';
import { assembleStreamingAgent, type AssembleStreamingAgentDeps } from '../src/runtime/pipeline-assembly.ts';
import { newActivityState } from '../src/keepalive.ts';
import type { PipelinePlan } from '../src/pipeline-mode.ts';
import { silentTts } from '../src/providers.ts';
import type { AsyncDispatchTarget } from '../src/session/types.ts';
import type { TaskControlRouter } from '../src/task-control-router.ts';

const TIMEOUT_DEFAULT_MS = 180_000;
const TIMEOUT_OVERRIDE_MS = 5_000;
const QUERY = '查一下这项后台资料';

const LIVE_PLAN: PipelinePlan = {
  mode: 'live',
  useOmniPlayback: true,
  useOmniProbeOnly: false,
  useCascadeFastLane: false,
  cascadeKey: '',
  explicit: true,
  notes: [],
};

function turn(text: string, no: number): TurnInput {
  return {
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
  };
}

async function collect(source: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of source) {
    // 消费完整前台轮，后台移交由总线的账本与时钟单独检查。
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function advance(clock: VirtualClock, ms: number): Promise<void> {
  assert.ok(Number.isFinite(ms) && ms >= 0);
  await clock.runUntil(clock.now() + ms);
}

function attemptState(
  ledger: InMemoryBackgroundTaskLedgerV2,
  taskId: string,
  attemptId?: string,
): string | undefined {
  const task = ledger.get(taskId);
  const resolvedAttemptId = attemptId ?? task?.activeAttemptId;
  return task?.attempts.find((attempt) => attempt.attemptId === resolvedAttemptId)?.state;
}

function asyncAgent(targetId: string): AgentProvider {
  return {
    name: 's5-async-agent',
    async reply() {
      return {
        text: '',
        speech: '',
        asyncDispatched: true,
        asyncTargetId: targetId,
        asyncChildId: targetId,
        asyncKind: 'continuable_subagent',
      };
    },
  };
}

function assembleLive(
  clock: VirtualClock,
  env: Record<string, string | undefined> = {},
  ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() }),
) {
  const deps: AssembleStreamingAgentDeps = {
    plan: LIVE_PLAN,
    env: { OMNI_ANSWER: 'off', ...env },
    dshAgent: asyncAgent('s5-assembled-child'),
    tts: silentTts(24_000),
    activity: newActivityState(0),
    memory: () => '',
    taskStatus: () => '',
    audit: () => {},
    speculate: false,
    ledger,
    log: () => {},
    refineAsr: null,
    taskControlRouter: null,
    clock,
  };
  return { pipeline: assembleStreamingAgent(deps), ledger };
}

async function dispatchPipeline(pipeline: ReturnType<typeof assembleLive>['pipeline']): Promise<void> {
  const engine = pipeline.engine;
  assert.ok(engine, 'Pure Live 装配必须提供统一引擎');
  await collect(engine.respond(turn(QUERY, 1), new AbortController().signal));
}

function soleTask(ledger: InMemoryBackgroundTaskLedgerV2) {
  const tasks = ledger.list();
  assert.equal(tasks.length, 1, '前台异步移交必须建立唯一后台 attempt');
  return tasks[0]!;
}

test('S5-1 live assembly defaults to 180000 ms and settles an overdue handoff as unknown', async () => {
  const clock = new VirtualClock();
  const { pipeline, ledger } = assembleLive(clock);
  try {
    await dispatchPipeline(pipeline);
    const task = soleTask(ledger);
    const attemptId = task.activeAttemptId;
    assert.ok(attemptId);
    assert.equal(task.attempts.find((attempt) => attempt.attemptId === attemptId)?.binding?.asyncTargetId,
      's5-assembled-child');
    assert.equal(attemptState(ledger, task.taskId, attemptId), 'running');
    assert.equal(clock.pending, 1);
    assert.equal(clock.nextDue(clock.now() + TIMEOUT_DEFAULT_MS - 1), null);
    assert.equal(clock.nextDue(clock.now() + TIMEOUT_DEFAULT_MS), TIMEOUT_DEFAULT_MS);

    await advance(clock, TIMEOUT_DEFAULT_MS - 1);
    assert.equal(attemptState(ledger, task.taskId, attemptId), 'running');
    assert.equal(clock.pending, 1);

    await advance(clock, 1);
    assert.equal(attemptState(ledger, task.taskId, attemptId), 'unknown');
    assert.notEqual(attemptState(ledger, task.taskId, attemptId), 'failed');
    assert.equal(clock.pending, 0);
    assert.equal(ledger.outbox.listAll().length, 0, 'unknown 不得产生失败播报');
  } finally {
    pipeline.dispose();
  }
});

test('S5-1 VOICE_ASYNC_TIMEOUT_MS=5000 overrides the live assembly timeout', async () => {
  const clock = new VirtualClock();
  const { pipeline, ledger } = assembleLive(clock, { VOICE_ASYNC_TIMEOUT_MS: '5000' });
  try {
    await dispatchPipeline(pipeline);
    const task = soleTask(ledger);
    assert.equal(attemptState(ledger, task.taskId), 'running');
    assert.equal(clock.pending, 1);
    assert.equal(clock.nextDue(clock.now() + TIMEOUT_OVERRIDE_MS - 1), null);
    assert.equal(clock.nextDue(clock.now() + TIMEOUT_OVERRIDE_MS), TIMEOUT_OVERRIDE_MS);

    await advance(clock, TIMEOUT_OVERRIDE_MS - 1);
    assert.equal(attemptState(ledger, task.taskId), 'running');
    await advance(clock, 1);
    assert.equal(attemptState(ledger, task.taskId), 'unknown');
    assert.equal(ledger.outbox.listAll().length, 0);
    assert.equal(clock.pending, 0);
  } finally {
    pipeline.dispose();
  }
});

test('S5-1 VOICE_ASYNC_TIMEOUT_MS=0 disables the live assembly hard timeout', async () => {
  const clock = new VirtualClock();
  const { pipeline, ledger } = assembleLive(clock, { VOICE_ASYNC_TIMEOUT_MS: '0' });
  try {
    await dispatchPipeline(pipeline);
    const task = soleTask(ledger);
    assert.equal(attemptState(ledger, task.taskId), 'running');
    assert.equal(clock.pending, 0);

    await advance(clock, 1_000_000);
    assert.equal(attemptState(ledger, task.taskId), 'running');
    assert.equal(clock.pending, 0);
    assert.equal(ledger.outbox.listAll().length, 0);
  } finally {
    pipeline.dispose();
  }
});

test('S5-1 direct LiveOrchestrator construction passes its timeout and clock to the bus', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const host = new LiveOrchestrator({
    inner: asyncAgent('s5-direct-child'),
    ledger,
    clock,
    asyncTimeoutMs: TIMEOUT_OVERRIDE_MS,
  });
  try {
    await collect(host.toEngine().respond(turn(QUERY, 1), new AbortController().signal));
    const tasks = ledger.list();
    assert.equal(tasks.length, 1);
    const task = tasks[0]!;
    assert.equal(attemptState(ledger, task.taskId), 'running');
    assert.equal(clock.pending, 1);

    await advance(clock, TIMEOUT_OVERRIDE_MS - 1);
    assert.equal(attemptState(ledger, task.taskId), 'running');
    await advance(clock, 1);
    assert.equal(attemptState(ledger, task.taskId), 'unknown');
    assert.equal(ledger.outbox.listAll().length, 0);
    assert.equal(clock.pending, 0);
  } finally {
    host.dispose();
  }
});

test('S5-1 direct BackgroundTaskBus construction has no default hard timeout', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    runner: {
      async execute() {
        return {
          text: '',
          asyncDispatched: true,
          asyncTargetId: 's5-direct-bus-child',
          asyncChildId: 's5-direct-bus-child',
          asyncKind: 'continuable_subagent',
        };
      },
    },
    onReport: () => {},
  });
  try {
    const handle = bus.dispatch({ query: QUERY, source: 'tool_call' });
    await settle();
    assert.equal(handle.state(), 'running');
    assert.equal(clock.pending, 0);
    await advance(clock, 1_000_000);
    assert.equal(handle.state(), 'running');
    assert.equal(clock.pending, 0);
  } finally {
    bus.dispose();
  }
});

function makeBus(
  clock: VirtualClock,
  runner: BackgroundTaskRunner,
  options: Omit<BackgroundTaskBusOptions, 'clock' | 'ledger' | 'onReport' | 'runner'> = {},
) {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const bus = new BackgroundTaskBus({
    ...options,
    ledger,
    clock,
    runner,
    onReport: () => {},
  });
  return { bus, ledger };
}

function immediateAsyncRunner(
  targetId: string,
  kind: 'job' | 'continuable_subagent',
): BackgroundTaskRunner {
  return {
    async execute() {
      return {
        text: '',
        asyncDispatched: true,
        asyncTargetId: targetId,
        ...(kind === 'continuable_subagent' ? { asyncChildId: targetId } : {}),
        asyncKind: kind,
      };
    },
  };
}

async function dispatchRunnerHandoff(
  bus: BackgroundTaskBus,
  query: string,
  silent = false,
): Promise<BackgroundTaskHandle> {
  const handle = bus.dispatch({ query, source: silent ? 'memory_silent' : 'tool_call', silent });
  await settle();
  assert.equal(handle.state(), 'running');
  return handle;
}

function adopt(
  bus: BackgroundTaskBus,
  targetId: string,
  kind: 'job' | 'continuable_subagent',
  options: { readonly silent?: boolean } = {},
): BackgroundTaskHandle {
  const handoffToken = bus.beginExternalHandoff();
  try {
    return bus.adoptDispatched(
      {
        query: QUERY,
        source: options.silent === true ? 'memory_silent' : 'tool_call',
        ...(options.silent === true ? { silent: true } : {}),
      },
      {
        handoffToken,
        asyncTargetId: targetId,
        ...(kind === 'continuable_subagent' ? { asyncChildId: targetId } : {}),
        asyncKind: kind,
      },
    );
  } finally {
    bus.endExternalHandoff(handoffToken);
  }
}

for (const { kind, targetId, stage } of [
  { kind: 'continuable_subagent', targetId: 's5-runner-child', stage: HANDED_OFF_PROGRESS_STAGE },
  { kind: 'job', targetId: 's5-runner-job', stage: HANDED_OFF_JOB_PROGRESS_STAGE },
] as const) {
  test(`S5-2 runner handoff immediately reports the default ${kind} progress stage`, async () => {
    const clock = new VirtualClock();
    const progress: BackgroundTaskProgressEvent[] = [];
    const { bus, ledger } = makeBus(clock, immediateAsyncRunner(targetId, kind), {
      onProgress: (event) => progress.push(event),
    });
    try {
      const handle = await dispatchRunnerHandoff(bus, `runner ${kind}`);
      assert.equal(ledger.get(handle.taskId)?.attempts[0]?.binding?.asyncTargetId, targetId);
      assert.deepEqual(progress.map((event) => event.stage), [stage]);
      assert.equal(progress[0]?.taskId, handle.taskId);
    } finally {
      bus.dispose();
    }
  });
}

for (const { kind, targetId, stage } of [
  { kind: 'continuable_subagent', targetId: 's5-adopt-child', stage: HANDED_OFF_PROGRESS_STAGE },
  { kind: 'job', targetId: 's5-adopt-job', stage: HANDED_OFF_JOB_PROGRESS_STAGE },
] as const) {
  test(`S5-2 adoptDispatched immediately reports the default ${kind} progress stage`, () => {
    const clock = new VirtualClock();
    const progress: BackgroundTaskProgressEvent[] = [];
    const { bus, ledger } = makeBus(clock, { async execute() { return { text: '' }; } }, {
      onProgress: (event) => progress.push(event),
    });
    try {
      const handle = adopt(bus, targetId, kind);
      assert.equal(handle.state(), 'running');
      assert.equal(ledger.get(handle.taskId)?.attempts[0]?.binding?.asyncTargetId, targetId);
      assert.deepEqual(progress.map((event) => event.stage), [stage]);
      assert.equal(progress[0]?.taskId, handle.taskId);
    } finally {
      bus.dispose();
    }
  });
}

test('S5-2 fanout parent and adopted sibling each report the stage for their own target kind', () => {
  const clock = new VirtualClock();
  const progress: BackgroundTaskProgressEvent[] = [];
  const { bus, ledger } = makeBus(clock, { async execute() { return { text: '' }; } }, {
    onProgress: (event) => progress.push(event),
  });
  const targets: readonly AsyncDispatchTarget[] = [
    { targetId: 's5-fanout-child', childId: 's5-fanout-child', kind: 'continuable_subagent' },
    { targetId: 's5-fanout-job', kind: 'job' },
  ];
  try {
    const handoffToken = bus.beginExternalHandoff();
    const parent = bus.adoptDispatched(
      { query: QUERY, source: 'tool_call' },
      { handoffToken, asyncDispatches: targets },
    );
    bus.endExternalHandoff(handoffToken);

    const parentTask = ledger.get(parent.taskId);
    assert.ok(parentTask?.activeAttemptId);
    const siblingTask = ledger.list().find((task) =>
      task.attempts.some((attempt) => attempt.binding?.asyncTargetId === 's5-fanout-job'));
    assert.ok(siblingTask, '扇出 job 必须作为独立 sibling attempt 收编');
    assert.deepEqual(
      progress.map(({ taskId, stage }) => ({ taskId, stage })),
      [
        { taskId: parent.taskId, stage: HANDED_OFF_PROGRESS_STAGE },
        { taskId: siblingTask.taskId, stage: HANDED_OFF_JOB_PROGRESS_STAGE },
      ],
    );
    assert.equal(parentTask.attempts.find((attempt) => attempt.attemptId === parentTask.activeAttemptId)?.state,
      'running');
    assert.equal(siblingTask.attempts[0]?.state, 'running');
  } finally {
    bus.dispose();
  }
});

test('S5-2 host and agent-message progress replace the initial handoff stage', async () => {
  const clock = new VirtualClock();
  const targetId = 's5-progress-child';
  const progress: BackgroundTaskProgressEvent[] = [];
  const { bus, ledger } = makeBus(clock, immediateAsyncRunner(targetId, 'continuable_subagent'), {
    onProgress: (event) => progress.push(event),
  });
  try {
    const handle = await dispatchRunnerHandoff(bus, QUERY);
    assert.deepEqual(progress.map((event) => event.stage), [HANDED_OFF_PROGRESS_STAGE]);

    assert.equal(bus.reportNativeProgress({ targetId, stage: '查到两份资料' }), true);
    assert.deepEqual(progress.map((event) => event.stage), [HANDED_OFF_PROGRESS_STAGE, '查到两份资料']);

    const meta: AnnounceMeta = {
      targetId,
      sourceKind: 'agent-message',
      noticeId: 's5-agent-message-progress',
      isProgress: true,
      evidences: [{
        targetId,
        kind: 'continuable_subagent',
        sourceKind: 'agent-message',
        noticeId: 's5-agent-message-progress',
        isProgress: true,
      }],
    };
    bus.ingestExternalAnnouncement('正在核验引用', undefined, QUERY, targetId, meta);
    assert.deepEqual(progress.map((event) => event.stage), [
      HANDED_OFF_PROGRESS_STAGE,
      '查到两份资料',
      '正在核验引用',
    ]);
    assert.equal(attemptState(ledger, handle.taskId, handle.attemptId), 'running');
    assert.equal(ledger.outbox.listAll().length, 0, '阶段进度不结算 attempt 或入 Outbox');
  } finally {
    bus.dispose();
  }
});

test('S5-2 silent handoff emits no progress event', async () => {
  const clock = new VirtualClock();
  const progress: BackgroundTaskProgressEvent[] = [];
  const targetId = 's5-silent-child';
  const { bus } = makeBus(clock, immediateAsyncRunner(targetId, 'continuable_subagent'), {
    onProgress: (event) => progress.push(event),
  });
  try {
    const handle = adopt(bus, targetId, 'continuable_subagent', { silent: true });
    assert.equal(handle.silent, true);
    assert.equal(handle.state(), 'running');
    assert.deepEqual(progress, []);
  } finally {
    bus.dispose();
  }
});

function audioAnswer(text: string): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => text,
    chunks: (async function* chunks() { yield Buffer.from([1, 2]); })(),
  };
}

test('S5-2 Live progress inquiry projects the handoff stage into the Omni prompt', async (t) => {
  const router: TaskControlRouter = {
    async resolve(input) {
      return input.utterance.includes('进度') ? { kind: 'status_inquiry' } : { kind: 'none' };
    },
  };
  const inner = asyncAgent('s5-live-progress-child');
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => 100 });
  const prompts: string[] = [];
  const answers = [
    {
      ...audioAnswer('我查一下。'),
      delegateReason: () => 'delegate' as const,
      delegateText: () => null,
    },
  ];
  const host = new LiveOrchestrator({ inner, ledger, taskControlRouter: router, now: () => 100 });
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => answers.shift() ?? audioAnswer(''),
    discard() {},
    updateDynamicContext() {},
    enqueueSpeech(prompt) {
      prompts.push(prompt);
      return audioAnswer('我继续查。');
    },
  };
  t.after(() => host.dispose());

  host.attachAudioLane(lane);
  await collect(host.toEngine().respond(turn(QUERY, 1), new AbortController().signal));
  await settle();
  assert.equal(ledger.list().length, 1, 'delegated foreground turn must establish the async task');
  await collect(host.toEngine().respond(turn('现在进度怎么样', 2), new AbortController().signal));

  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]?.includes(HANDED_OFF_PROGRESS_STAGE));
  assert.equal(prompts[0]?.includes('还在处理中（未写明当前阶段）'), false);
  const task = ledger.list().find((entry) => entry.attempts[0]?.binding?.asyncTargetId === 's5-live-progress-child');
  assert.ok(task);
  assert.equal(task.attempts[0]?.state, 'running');
});

function trackedLedger(loggedCalls: string[]) {
  const source = new InMemoryBackgroundTaskLedgerV2({ now: () => 100 });
  const watched = new Set(['requestCancel', 'confirmCancelled', 'rejectCancel']);
  return new Proxy(source, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof property === 'string' && watched.has(property) && typeof value === 'function') {
        return (...args: unknown[]) => {
          loggedCalls.push(property);
          return Reflect.apply(value, target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as InMemoryBackgroundTaskLedgerV2;
}

test('S5-3 dispose abandons all local phases without ledger writes, cancellation, or abort and audits once', async () => {
  const clock = new VirtualClock();
  const logs: string[] = [];
  const cancelCalls: string[] = [];
  const ledger = trackedLedger(cancelCalls);
  let finishLocal: ((result: { readonly text: string }) => void) | undefined;
  const signals: AbortSignal[] = [];
  const runner: BackgroundTaskRunner = {
    execute({ signal }) {
      signals.push(signal);
      return new Promise((resolve) => { finishLocal = resolve; });
    },
  };
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    asyncTimeoutMs: 10_000,
    log: (line) => logs.push(line),
    runner,
    onReport: () => {},
  });

  const running = bus.dispatch({ query: '本地执行中', source: 'tool_call' });
  await settle();
  const queued = bus.dispatch({ query: '等待本地执行槽', source: 'tool_call' });
  const handedOff = adopt(bus, 's5-dispose-child', 'continuable_subagent');
  assert.equal(running.state(), 'running');
  assert.equal(queued.state(), 'queued');
  assert.equal(handedOff.state(), 'running');
  assert.equal(bus.activeCount(), 3);
  assert.equal(clock.pending, 1, '已移交 attempt 应持有一条超时计时器');
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, false);
  const ledgerSeqBeforeDispose = ledger.ledgerSeq;

  bus.dispose();

  assert.equal(ledger.ledgerSeq, ledgerSeqBeforeDispose, 'dispose 绝不追加任何账本事件');
  assert.deepEqual(cancelCalls, [], 'dispose 不调用 requestCancel / confirmCancelled / rejectCancel');
  assert.equal(signals[0]?.aborted, false, 'running_local 执行信号必须保持未中止');
  assert.equal(clock.pending, 0, '释放必须清除 handed_off 的超时计时器');
  assert.equal(bus.activeCount(), 0);
  assert.deepEqual(
    ledger.list().map((task) => task.attempts.find((attempt) => attempt.attemptId === task.activeAttemptId)?.state)
      .sort(),
    ['queued', 'running', 'running'],
    '持久账本保留原来的 queued 与 running attempt 状态',
  );

  const auditLines = logs.filter((line) => line.includes('释放时移交未终结任务'));
  assert.equal(auditLines.length, 1, '非终结任务必须生成一条释放审计日志');
  const jsonStart = auditLines[0]!.indexOf('{');
  assert.notEqual(jsonStart, -1, '释放审计内容必须是结构化 JSON');
  const audit = JSON.parse(auditLines[0]!.slice(jsonStart)) as {
    readonly total?: number;
    readonly phases?: Record<string, number>;
    readonly taskIds?: readonly string[];
  };
  assert.equal(audit.total, 3);
  assert.deepEqual(audit.phases, { queued: 1, running_local: 1, handed_off: 1 });
  assert.deepEqual(new Set(audit.taskIds), new Set([running.taskId, queued.taskId, handedOff.taskId]));

  bus.dispose();
  assert.equal(logs.filter((line) => line.includes('释放时移交未终结任务')).length, 1,
    '重复 dispose 不重复追加释放审计日志');
  finishLocal?.({ text: '' });
  await settle();
});

test('S5-3 dispose on an empty bus does not emit an abandoned-task audit line', () => {
  const clock = new VirtualClock();
  const logs: string[] = [];
  const { bus } = makeBus(clock, { async execute() { return { text: '' }; } }, {
    log: (line) => logs.push(line),
  });

  bus.dispose();

  assert.equal(logs.some((line) => line.includes('释放时移交未终结任务')), false);
});

test('S5-1/S5-2 continuation retry installs the hard timeout and projects its initial handoff stage', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const ref = ledger.create({
    query: '续作超时与阶段投影',
    source: 'tool_call',
    silent: false,
    atMs: clock.now(),
  });
  ledger.start(ref.taskId, ref.attemptId, clock.now());
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: 's5-cont-child',
    childId: 's5-cont-child',
    parentSessionId: 'parent-s5',
    dshSessionId: 'dsh-s5',
    delegated: true,
  }, clock.now());
  ledger.markUnknown(ref.taskId, ref.attemptId, 'executor_lost', clock.now());

  const snapshots: string[] = [];
  const orchestrator = new LiveOrchestrator({
    inner: {
      name: 's5-continuation-agent',
      async reply() {
        return { text: '', speech: '' };
      },
      async continueSubagent() {
        return { outcome: 'accepted' };
      },
    },
    asyncTimeoutMs: 5_000,
    clock,
    ledger,
  });
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => audioAnswer(''),
    discard() {},
    updateDynamicContext(snapshot) {
      snapshots.push(snapshot);
    },
  };

  try {
    assert.equal(orchestrator.seedRecoveredTasks(), 1);
    orchestrator.attachAudioLane(lane);

    const retry = await orchestrator.retryBackgroundTask(ref.taskId, 'continue');
    const retrySnapshot = snapshots.at(-1) ?? '';
    const retryTask = ledger.get(ref.taskId);
    const retryAttemptId = retryTask?.activeAttemptId;
    assert.ok(retryAttemptId);
    const stateAfterRetry = attemptState(ledger, ref.taskId, retryAttemptId);

    const pendingAfterRetry = clock.pending;
    await clock.runUntil(4_999);
    const stateAt4_999 = attemptState(ledger, ref.taskId, retryAttemptId);
    const pendingAt4_999 = clock.pending;
    await clock.runUntil(5_000);
    const stateAt5_000 = attemptState(ledger, ref.taskId, retryAttemptId);
    const pendingAt5_000 = clock.pending;
    const finalSnapshot = snapshots.at(-1) ?? '';

    assert.equal(retry.outcome, 'continuing');
    assert.equal(stateAfterRetry, 'running');
    assert.equal(stateAt4_999, 'running');
    assert.equal(pendingAfterRetry, 1, '续作重试必须挂上总线硬超时计时器');
    assert.equal(pendingAt4_999, 1);
    assert.ok(retrySnapshot.includes(HANDED_OFF_PROGRESS_STAGE), '续作重试必须投影初始阶段词');
    assert.equal(stateAt5_000, 'unknown');
    assert.equal(pendingAt5_000, 0);
    assert.ok(finalSnapshot.includes('状态=unknown'), '超时后的账本与 Omni 动态上下文必须同步收敛');
  } finally {
    orchestrator.dispose();
  }
});

test('S5-2/S5-3 dispose from the initial fanout progress preserves both handed-off host targets', async () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const logs: string[] = [];
  let cancelRunningCalls = 0;
  let cancelTargetCalls = 0;
  let progressCalls = 0;
  let bus!: BackgroundTaskBus;
  const runner: BackgroundTaskRunner = {
    async execute() {
      return {
        text: '',
        asyncDispatched: true,
        asyncTargetId: 's5-fanout-parent',
        asyncKind: 'continuable_subagent',
        asyncChildId: 's5-fanout-parent',
        asyncDispatches: [
          {
            targetId: 's5-fanout-parent',
            childId: 's5-fanout-parent',
            kind: 'continuable_subagent',
          },
          {
            targetId: 's5-fanout-sibling',
            childId: 's5-fanout-sibling',
            kind: 'continuable_subagent',
          },
        ],
      };
    },
    cancelRunning(_reason, target) {
      cancelRunningCalls += 1;
      if (target !== undefined) cancelTargetCalls += 1;
    },
  };
  bus = new BackgroundTaskBus({
    ledger,
    clock,
    asyncTimeoutMs: 5_000,
    log: (line) => logs.push(line),
    runner,
    onReport: () => {},
    onProgress: () => {
      progressCalls += 1;
      if (progressCalls === 1) bus.dispose();
    },
  });

  bus.dispatch({ query: '并发查询两项资料', source: 'tool_call' });
  await settle();

  const tasks = ledger.list();
  const parentTask = tasks.find((task) => task.attempts.some(
    (attempt) => attempt.binding?.asyncTargetId === 's5-fanout-parent',
  ));
  const siblingTask = tasks.find((task) => task.attempts.some(
    (attempt) => attempt.binding?.asyncTargetId === 's5-fanout-sibling',
  ));
  const auditLines = logs.filter((line) => line.includes('释放时移交未终结任务'));

  assert.ok(progressCalls > 0, '扇出必须先发出触发同步释放的初始进度事件');
  assert.equal(cancelTargetCalls, 0, '释放不能按 target 定向取消已启动的宿主目标');
  assert.equal(cancelRunningCalls, 0, '释放不能调用宿主取消接口');
  assert.equal(tasks.length, 2, '父任务与扇出兄弟都必须持久化');
  assert.ok(parentTask);
  assert.ok(siblingTask);
  assert.deepEqual(
    [...parentTask.attempts, ...siblingTask.attempts].map((attempt) => attempt.state),
    ['running', 'running'],
  );
  assert.equal(clock.pending, 0, '释放必须清理父任务与兄弟任务的全部计时器');
  assert.equal(bus.activeCount(), 0);
  assert.equal(auditLines.length, 1);
  const jsonStart = auditLines[0]!.indexOf('{');
  assert.notEqual(jsonStart, -1, '释放审计内容必须是结构化 JSON');
  const audit = JSON.parse(auditLines[0]!.slice(jsonStart)) as {
    readonly total?: number;
    readonly phases?: Record<string, number>;
  };
  assert.equal(audit.total, 2);
  assert.equal(audit.phases?.handed_off, 2);
});
