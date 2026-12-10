/**
 * A2 加固契约：队列拒绝、异步待决上限与 Live 数据面的有界终态。
 *
 * 队列拒绝必须同时反映在句柄、工具回执和 Live 账本上；异步移交与终态清理
 * 都只淘汰各自允许淘汰的最旧项，活跃与待播项不被误伤。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BackgroundTaskBus,
  type BackgroundTaskHandle,
  type BackgroundTaskLifecycleEvent,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import type { AgentAudioAnswer, AgentProvider, AgentReplyView } from '../src/providers.ts';

const PCM = Buffer.from([1, 2, 3, 4]);
const ACK_PCM = Buffer.from([9, 9]);
const MAX_TERMINAL_TASKS = 64;

interface LaneProbe {
  readonly toolOutputs: Array<{ readonly callId: string; readonly output: string }>;
  readonly snapshots: string[];
}

function must<T>(value: T | undefined, what: string): T {
  assert.ok(value !== undefined, what);
  return value;
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

type TurnInputOverrides = Omit<Partial<TurnInput>, 'no' | 'baseCommitSeq'> & {
  readonly no?: number;
  readonly baseCommitSeq?: number;
};

function turnOf(text: string, extra: TurnInputOverrides = {}): TurnInput {
  const { no = 1, baseCommitSeq = 0, ...rest } = extra;
  return {
    startedAtMs: 0,
    hasImage: false,
    ...rest,
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(baseCommitSeq),
    text,
  };
}

async function collect(source: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function audioAnswer(
  transcript: string,
  options: {
    readonly chunks?: readonly Buffer[];
    readonly delegate?: boolean;
    readonly callId?: string;
    readonly assistantItemIds?: readonly string[];
  } = {},
): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => transcript,
    delegateReason: () => (options.delegate === true ? 'delegate' : null),
    delegateText: () => null,
    delegateCallId: () => options.callId ?? null,
    assistantItemIds: () => [...(options.assistantItemIds ?? [])],
    chunks: (async function* chunks() {
      for (const chunk of options.chunks ?? []) yield chunk;
    })(),
  };
}

function probeLane(): { readonly lane: LiveAudioLane; readonly probe: LaneProbe } {
  const probe: LaneProbe = { toolOutputs: [], snapshots: [] };
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => audioAnswer('我查查。', {
      chunks: [PCM],
      delegate: true,
      callId: 'call-busy',
      assistantItemIds: ['asst-busy'],
    }),
    discard: () => {},
    enqueueSpeech: () => audioAnswer('好，我查查。', { chunks: [ACK_PCM] }),
    canSpeakBackground: () => true,
    sendFunctionCallOutput(callId, output) {
      probe.toolOutputs.push({ callId, output });
    },
    updateDynamicContext(snapshot) {
      probe.snapshots.push(snapshot);
    },
  };
  return { lane, probe };
}

function heldDsh(): { readonly agent: AgentProvider; readonly calls: string[] } {
  const calls: string[] = [];
  const agent: AgentProvider = {
    name: 'dsh',
    sessionId: 'sess-live-hardening',
    reply(text) {
      calls.push(text);
      return new Promise<AgentReplyView>(() => {});
    },
  };
  return { agent, calls };
}

function stateOf(host: LiveOrchestrator): LiveSessionState {
  return (host as unknown as { readonly state: LiveSessionState }).state;
}

function busOf(host: LiveOrchestrator): BackgroundTaskBus {
  return (host as unknown as { readonly bus: BackgroundTaskBus }).bus;
}

/** 一个执行槽 + 排队位；直到总线按自身上限拒收，不复制默认容量。 */
async function saturateQueue(host: LiveOrchestrator): Promise<void> {
  const bus = busOf(host);
  const running = bus.dispatch({
    query: '占住唯一执行槽',
    source: 'early_rule',
    turnNo: 100,
  });
  await flush();
  assert.equal(running.state(), 'running');
  for (let i = 0; i <= 1_024; i += 1) {
    const queued = bus.dispatch({
      query: `队列占位 ${i}`,
      source: 'early_rule',
      turnNo: 101 + i,
    });
    if (!queued.accepted) {
      assert.equal(queued.state(), 'cancelled');
      return;
    }
    assert.equal(queued.state(), 'queued');
  }
  assert.fail('总线在测试容量保护范围内仍未拒收任务');
}

async function dispatchAsync(
  bus: BackgroundTaskBus,
  query: string,
  turnNo: number,
): Promise<BackgroundTaskHandle> {
  const handle = bus.dispatch({ query, source: 'tool_call', turnNo });
  assert.equal(handle.accepted, true);
  await flush();
  assert.equal(handle.state(), 'running');
  return handle;
}

function step(state: LiveSessionState, event: LiveSessionEvent): LiveSessionState {
  return reduceLiveSession(state, event).state;
}

test('maxQueue 满时 dispatch 返回 accepted:false，句柄是 cancelled', () => {
  const bus = new BackgroundTaskBus({
    ledger: new InMemoryBackgroundTaskLedgerV2(),
    runner: {
      async execute() {
        return { text: '不该执行' };
      },
    },
    onReport: () => {},
    maxQueue: 1,
  });
  const accepted = bus.dispatch({ query: '先到', source: 'early_rule', turnNo: 1 });
  const rejected = bus.dispatch({ query: '溢出', source: 'tool_call', turnNo: 2 });

  assert.equal(accepted.accepted, true);
  assert.equal(accepted.state(), 'queued');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.state(), 'cancelled');
  bus.dispose();
});

test('tool_call 委派被队列拒绝时不记 queued，并回 rejected_busy', async () => {
  const dsh = heldDsh();
  const { lane, probe } = probeLane();
  const host = new LiveOrchestrator({ inner: dsh.agent, log: () => {} });
  host.attachAudioLane(lane);
  await saturateQueue(host);

  const query = '帮我打开客厅的空调';
  await collect(host.toEngine().respond(
    turnOf(query, { no: 2 }),
    new AbortController().signal,
  ));
  await flush();

  const matched = Object.values(stateOf(host).tasks).filter((task) => task.query === query);
  assert.equal(matched.length, 0, '被总线拒绝的 tool_call 任务不得写入账本');

  const outputs = probe.toolOutputs.filter((item) => item.callId === 'call-busy');
  assert.equal(outputs.length, 1);
  const body = JSON.parse(must(outputs[0], '工具回执').output) as {
    readonly status?: string;
    readonly reason?: string;
  };
  assert.equal(body.status, 'rejected_busy');
  assert.equal(body.reason, 'background_queue_full');
  assert.equal(
    probe.toolOutputs.some((item) =>
      item.callId === 'call-busy' && item.output.includes('accepted_running')),
    false,
  );
  host.dispose();
});

test('early_rule 与 image 委派被队列拒绝时不记 queued 且不发虚假已交办回执', async () => {
  const dsh = heldDsh();
  const { lane } = probeLane();
  const host = new LiveOrchestrator({ inner: dsh.agent, log: () => {} });
  host.attachAudioLane(lane);
  await saturateQueue(host);

  const query = '现在几点了';
  const earlyEvents = await collect(host.toEngine().respond(
    turnOf(query, { no: 3 }),
    new AbortController().signal,
  ));
  await flush();

  const state = stateOf(host);
  const matched = Object.values(state.tasks).filter((task) => task.query === query);
  assert.equal(matched.length, 0, '被拒绝的 early_rule 不得写入账本');
  const turn = state.turns.find((item) => item.epoch === state.epoch && item.turnNo === 3);
  assert.equal(turn?.taskId, undefined);
  assert.equal(
    earlyEvents.some((ev) => ev.type === 'meta' && ev.nonBlocking === true),
    false,
    'early_rule 被拒绝不得发出 nonBlocking 委派元数据',
  );

  // image 委派被拒绝同样不得写入账本或发虚假已交办元数据
  const imgQuery = '帮我看看这是什么';
  const imgEvents = await collect(host.toEngine().respond(
    turnOf(imgQuery, {
      no: 4,
      hasImage: true,
      image: { bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg' },
    }),
    new AbortController().signal,
  ));
  await flush();
  const imgMatched = Object.values(stateOf(host).tasks).filter((task) => task.query === imgQuery);
  assert.equal(imgMatched.length, 0, '被拒绝的 image 委派不得写入账本');
  assert.equal(
    imgEvents.some((ev) => ev.type === 'meta' && ev.nonBlocking === true),
    false,
    'image 委派被拒绝不得发出虚假 nonBlocking 已交办元数据',
  );
  host.dispose();
});

test('maxAsyncPending 超限将最早任务记为 unknown，迟到结果只接受严格身份匹配', async () => {
  const events: BackgroundTaskLifecycleEvent[] = [];
  const reports: string[] = [];
  const bus = new BackgroundTaskBus({
    ledger: new InMemoryBackgroundTaskLedgerV2(),
    maxAsyncPending: 2,
    runner: {
      async execute(req) {
        return {
          text: '',
          asyncDispatched: true,
          asyncTargetId: `target-${req.taskId}`,
        };
      },
    },
    onReport: (report) => { reports.push(report.summary); },
    onLifecycle: (event) => { events.push(event); },
  });

  const first = await dispatchAsync(bus, '最早未决', 1);
  const second = await dispatchAsync(bus, '第二未决', 2);
  const third = await dispatchAsync(bus, '最新未决', 3);

  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);
  assert.equal(third.accepted, true);
  assert.equal(first.state(), 'unknown');
  assert.equal(second.state(), 'running');
  assert.equal(third.state(), 'running');
  assert.equal(bus.activeCount(), 2);

  assert.ok(first.attemptId);
  const unknown = events.find((event) =>
    event.type === 'unknown' && event.taskId === first.taskId);
  assert.ok(unknown !== undefined, '最早未决任务必须按 unknown 生命周期收口');

  // 没有执行身份的迟到回调只审计，不能变成独立外部播报。
  const reportsBeforeUnmatched = reports.length;
  bus.ingestExternalAnnouncement('迟到的旧结论', undefined, '最早未决', `target-${first.taskId}`);
  assert.equal(reports.length, reportsBeforeUnmatched, '无身份回调不得变成幽灵播报');
  bus.ingestExternalAnnouncement('迟到的旧结论', undefined, '最早未决', `target-${first.taskId}`, {
    taskId: first.taskId,
    attemptId: first.attemptId,
    targetId: `target-${first.taskId}`,
    sourceKind: 'tool-jobs',
    isProgress: false,
  });
  assert.equal(first.state(), 'completed', '严格匹配的迟到结果应从 unknown 结算');
  assert.deepEqual(reports, ['迟到的旧结论']);
  bus.dispose();
});

test('LiveSessionStore 只保留 64 条已结算终态，活跃与待播项不被淘汰', () => {
  let state = initialLiveSessionState();
  state = step(state, {
    type: 'task.lifecycle',
    taskId: 'active-queued',
    status: 'queued',
    turnNo: 1,
    source: 'tool_call',
    query: '排队中的任务',
  });
  state = step(state, {
    type: 'task.lifecycle',
    taskId: 'active-running',
    status: 'running',
    turnNo: 2,
    source: 'tool_call',
    query: '正在跑的任务',
  });
  state = step(state, {
    type: 'task.completed',
    report: {
      taskId: 'terminal-unspoken',
      source: 'tool_call',
      query: '待播任务',
      summary: '等前台播报',
    },
  });

  const terminalCount = MAX_TERMINAL_TASKS + 6;
  for (let i = 0; i < terminalCount; i += 1) {
    const suffix = String(i).padStart(2, '0');
    const taskId = `settled-${suffix}`;
    const query = `已结算任务 ${suffix}`;
    const summary = `结论 ${suffix}`;
    if (i % 3 === 1) {
      state = step(state, {
        type: 'task.failed',
        report: { taskId, source: 'tool_call', query, summary },
      });
      state = step(state, {
        type: 'announce.settled',
        taskId,
        outcome: 'dropped',
        query,
        summary,
      });
    } else if (i % 3 === 2) {
      state = step(state, {
        type: 'task.lifecycle',
        taskId,
        status: 'cancelled',
        turnNo: 20 + i,
        source: 'tool_call',
        query,
      });
    } else {
      state = step(state, {
        type: 'task.completed',
        report: { taskId, source: 'tool_call', query, summary },
      });
      state = step(state, {
        type: 'announce.settled',
        taskId,
        outcome: 'spoken',
        query,
        summary,
      });
    }
  }

  const settled = Object.values(state.tasks).filter((task) =>
    task.taskId.startsWith('settled-')
    && (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled')
    && task.delivered !== 'pending');
  assert.equal(settled.length, MAX_TERMINAL_TASKS);
  assert.equal(state.tasks['settled-00'], undefined);
  assert.equal(state.tasks['settled-05'], undefined);
  assert.ok(state.tasks['settled-06'] !== undefined, '第 7 条旧终态是保留区的起点');
  assert.ok(state.tasks['settled-69'] !== undefined, '最新终态必须保留');

  assert.equal(state.tasks['active-queued']?.state, 'queued');
  assert.equal(state.tasks['active-queued']?.delivered, 'pending');
  assert.equal(state.tasks['active-running']?.state, 'running');
  assert.equal(state.tasks['active-running']?.delivered, 'pending');
  assert.equal(state.tasks['terminal-unspoken']?.state, 'completed');
  assert.equal(state.tasks['terminal-unspoken']?.delivered, 'pending');

  assert.equal(Object.keys(state.tasks).length, MAX_TERMINAL_TASKS + 3);
  assert.equal(state.taskOrder.length, MAX_TERMINAL_TASKS + 3);
  assert.equal(new Set(state.taskOrder).size, state.taskOrder.length);
  for (const taskId of state.taskOrder) {
    assert.ok(state.tasks[taskId] !== undefined, taskId);
  }
  assert.equal(state.taskOrder.includes('active-queued'), true);
  assert.equal(state.taskOrder.includes('active-running'), true);
  assert.equal(state.taskOrder.includes('terminal-unspoken'), true);
});
