/**
 * Live effect 的提交边界：意图执行失败不能把「已经写进状态」当成「已经送达外部」。
 *
 * 这里只用真实的 `LiveOrchestrator`（内部走 `reduceLiveSession` / `BackgroundTaskBus`），
 * 车道是假的：假车道可以按需抛错、记录收到的快照 / 工具回执 / 删除项。
 * 断言都落在可观察的外部事实上，不读编排器私有字段。
 *
 * 最小行为契约：
 * 1. 同一批 effect 彼此独立：`sync_omni_snapshot` 失败不能挡住 `deliver_report`。
 * 2. `desired snapshot` 与「已成功发送」分开记：失败值在后续触发时补发一次，
 *    成功后同值不再重发；换代际后只发当前代际的期望值，旧代际不得泄漏。
 * 3. `deliver_report` 首次失败可在后续触发补投，成功一次后不再重复。
 * 4. `send_tool_output` / `delete_omni_items` 失败不能永久记完成；
 *    工具回执按 callId 去重，换 callId 照发；补投只补失败的那一类，不整批重放。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type {
  AgentAnnouncer,
  AgentAudioAnswer,
  AgentProvider,
  AgentReplyView,
  BackgroundTaskReport,
  DelegateReason,
} from '../src/providers.ts';

const PCM = Buffer.from([1, 2, 3, 4]);

/** 让总线工人和微任务队列都走完一步；不使用真实计时器。 */
async function settle(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function turnOf(no: number, text: string): TurnInput {
  const turnNo = asTurnNo(no);
  return {
    no: turnNo,
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
    ticket: { no: turnNo, gen: asTurnGen(1) },
  };
}

interface AudioExtra {
  readonly delegate?: { readonly reason: DelegateReason; readonly text: string | null };
  readonly callId?: string | null;
  readonly userItemId?: string | null;
  readonly assistantItemIds?: readonly string[];
}

/** 一份只产一块音频的活流；每次都新建，读完不会污染下一次认领。 */
function audioAnswer(text: string, extra: AudioExtra = {}): AgentAudioAnswer {
  const delegate = extra.delegate;
  const callId = extra.callId;
  const userItemId = extra.userItemId;
  const assistantItemIds = extra.assistantItemIds;
  return {
    sampleRate: 24_000,
    transcript: () => text,
    ...(delegate === undefined
      ? {}
      : {
        delegateReason: () => delegate.reason,
        delegateText: () => delegate.text,
      }),
    ...(callId === undefined ? {} : { delegateCallId: () => callId }),
    ...(userItemId === undefined ? {} : { userItemId: () => userItemId }),
    ...(assistantItemIds === undefined ? {} : { assistantItemIds: () => [...assistantItemIds] }),
    chunks: (async function* oneChunk() {
      yield PCM;
    })(),
  };
}

interface LaneHooks {
  /** 第 `index` 次认领（从 1 起）。不传就是一条普通直答。 */
  readonly claim?: (index: number) => AgentAudioAnswer | null;
  /** 快照已经记进 `snapshots` 之后再调用，便于「收到第几次时失败」。 */
  readonly onSnapshot?: (snapshot: string, index: number) => void;
  /** 工具回执已经记进 `toolAttempts` 之后再调用。 */
  readonly onToolOutput?: (callId: string, output: string, index: number) => void;
  /** 删除项已经记进 `deleteAttempts` 之后再调用。 */
  readonly onDelete?: (itemIds: readonly string[], index: number) => void;
}

interface ToolAttempt {
  readonly callId: string;
  readonly output: string;
}

interface LaneProbe {
  readonly snapshots: string[];
  readonly toolAttempts: ToolAttempt[];
  readonly deleteAttempts: string[][];
  claims: number;
}

type ProbeLane = LiveAudioLane & LaneProbe;

function probeLane(hooks: LaneHooks = {}): ProbeLane {
  const snapshots: string[] = [];
  const toolAttempts: ToolAttempt[] = [];
  const deleteAttempts: string[][] = [];
  const lane: ProbeLane = {
    snapshots,
    toolAttempts,
    deleteAttempts,
    claims: 0,
    willServe: () => true,
    claim(): AgentAudioAnswer | null {
      lane.claims += 1;
      if (hooks.claim !== undefined) return hooks.claim(lane.claims);
      return audioAnswer('在的。');
    },
    discard(): void {},
    canSpeakBackground: () => true,
    enqueueSpeech: () => null,
    updateDynamicContext(snapshot: string): void {
      const index = snapshots.length;
      snapshots.push(snapshot);
      hooks.onSnapshot?.(snapshot, index);
    },
    sendFunctionCallOutput(callId: string, output: string): void {
      const index = toolAttempts.length;
      toolAttempts.push({ callId, output });
      hooks.onToolOutput?.(callId, output, index);
    },
    deleteItems(itemIds: readonly string[]): void {
      const index = deleteAttempts.length;
      deleteAttempts.push([...itemIds]);
      hooks.onDelete?.(itemIds, index);
    },
  };
  return lane;
}

interface FakeDsh {
  readonly agent: AgentProvider;
  announce(text: string, emotion?: string): void;
}

/**
 * 假 dsh。`reply` 默认永不 settle：这样后台任务停在 running，
 * 测试不会被无关的完成汇报干扰；需要完成时显式传一个 resolve 的 reply。
 */
function fakeDsh(reply?: () => Promise<AgentReplyView>): FakeDsh {
  let announcer: AgentAnnouncer | null = null;
  const agent: AgentProvider = {
    name: 'dsh',
    sessionId: 'sess-live',
    setAnnouncer(cb): void {
      announcer = cb;
    },
    reply(): Promise<AgentReplyView> {
      return reply?.() ?? new Promise<AgentReplyView>(() => {});
    },
  };
  return {
    agent,
    announce(text, emotion): void {
      assert.ok(announcer !== null, '构造时必须把 announcer 接到 dsh');
      announcer(text, emotion);
    },
  };
}

function makeHost(dsh: FakeDsh, lane: LiveAudioLane): LiveOrchestrator {
  const host = new LiveOrchestrator({ inner: dsh.agent, log: () => {} });
  host.attachAudioLane(lane);
  return host;
}

async function runTurn(
  host: LiveOrchestrator,
  no: number,
  text: string,
): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of host.toEngine().respond(turnOf(no, text), new AbortController().signal)) {
    events.push(event);
  }
  return events;
}

/**
 * 效果执行失败是否从 `respond()` 外抛，由实现自己决定：
 * 旧实现会直接炸断这一轮，修好之后通常吞掉并转成待补投。测试只关心外部副作用，
 * 所以这里允许两种形状，但不能是别的错误。
 */
async function runTurnAllowingEffectFailure(
  host: LiveOrchestrator,
  no: number,
  text: string,
  expected: RegExp,
): Promise<void> {
  try {
    await runTurn(host, no, text);
  } catch (error) {
    assert.match(String(error), expected);
  }
}

function closeHost(host: LiveOrchestrator): void {
  try {
    host.dispose();
  } catch {
    // 清理阶段的失败不改变本测试要断言的事实。
  }
}

test('sync_omni_snapshot 失败不得挡住同一批的 deliver_report', async (t) => {
  const dsh = fakeDsh(async () => ({ text: '后台结论', speech: '后台结论' }));
  const lane = probeLane({
    claim: () => audioAnswer('我查查。', {
      delegate: { reason: 'delegate', text: null },
    }),
    onSnapshot: (snapshot) => {
      // 只让任务 completed 那一次失败；queued / running 必须放行。
      if (snapshot.includes('状态=completed')) throw new Error('snapshot down');
    },
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));
  const reports: BackgroundTaskReport[] = [];
  host.setTaskReporter((report) => {
    reports.push(report);
  });

  await runTurn(host, 1, '帮我查天气');
  await settle(4);

  assert.equal(lane.snapshots.length >= 3, true, '前置：完成前已经有 queued / running 快照');
  assert.equal(lane.snapshots.at(-1)?.includes('状态=completed'), true, '完成快照确实尝试过并失败');
  assert.equal(reports.length, 1, '快照执行失败不得让同一批的 deliver_report 永久丢失');
  assert.equal(reports[0]?.summary, '后台结论');
});

test('desired snapshot 与已发送分开：失败值补发一次，成功后同值不再发', async (t) => {
  const dsh = fakeDsh();
  let failedOnce = false;
  const lane = probeLane({
    claim: (index) => (index === 1
      ? audioAnswer('我查查。', { delegate: { reason: 'delegate', text: null } })
      : audioAnswer('在的。')),
    onSnapshot: (snapshot) => {
      if (!failedOnce && snapshot.includes('状态=running')) {
        failedOnce = true;
        throw new Error('snapshot down');
      }
    },
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));

  await runTurn(host, 1, '帮我查天气');
  await settle(4);

  const failedIndex = lane.snapshots.findIndex((snapshot) => snapshot.includes('状态=running'));
  assert.ok(failedIndex >= 0, 'running 快照确实尝试过');
  const failedSnapshot = lane.snapshots[failedIndex];
  assert.ok(failedSnapshot !== undefined);

  // 补发可以发生在失败后的同一次 flush，也可以等到下一次外部触发；
  // 契约只要求「一定补一次」，不把重试时点钉死在某个 apply 里。
  if (lane.snapshots.filter((snapshot) => snapshot === failedSnapshot).length === 1) {
    await runTurn(host, 2, '在吗');
    await settle(2);
  }
  assert.equal(
    lane.snapshots.filter((snapshot) => snapshot === failedSnapshot).length,
    2,
    '失败的同值快照必须补发一次，且只补这一次',
  );

  const attemptsAfterRetry = lane.snapshots.length;
  await runTurn(host, 3, '嗯');
  await settle(2);
  assert.equal(
    lane.snapshots.length,
    attemptsAfterRetry,
    '已经成功发送的同值不得重复发送',
  );
});

test('deliver_report 首次失败可补投，成功后不重复，且不重发已成功的快照', async (t) => {
  const dsh = fakeDsh(async () => ({ text: '后台结论', speech: '后台结论' }));
  const lane = probeLane({
    claim: (index) => (index === 1
      ? audioAnswer('我查查。', { delegate: { reason: 'delegate', text: null } })
      : audioAnswer('在的。')),
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));
  const reports: BackgroundTaskReport[] = [];
  let failFirst = true;
  host.setTaskReporter((report) => {
    reports.push(report);
    if (failFirst) {
      failFirst = false;
      throw new Error('report down');
    }
  });

  await runTurn(host, 1, '帮我查天气');
  await settle(4);

  assert.equal(reports.length >= 1, true, '首次投递确实发生过（并在记录后失败）');
  const first = reports[0];
  assert.ok(first !== undefined);

  // 补投可以紧跟着发生，也可以等下一次触发；两种都接受，但只能补一次。
  if (reports.length === 1) {
    await runTurn(host, 2, '在吗');
    await settle(2);
  }
  assert.equal(reports.length, 2, '首次失败后必须补投同一份报告');
  assert.equal(reports[1]?.taskId, first.taskId, '补投的必须仍是同一条任务');
  assert.equal(reports[1]?.summary, first.summary);
  assert.equal(
    new Set(lane.snapshots).size,
    lane.snapshots.length,
    '补投汇报不得重放已经成功的快照',
  );

  await runTurn(host, 3, '嗯');
  await settle(2);
  assert.equal(reports.length, 2, '成功投递后不得重复');
});

test('工具回执按 callId 去重：同 callId 不重复，换 callId 照发', async (t) => {
  const dsh = fakeDsh();
  const lane = probeLane({
    claim: (index) => {
      if (index === 1 || index === 2) {
        return audioAnswer('我查查。', {
          delegate: { reason: 'delegate', text: null },
          callId: 'call-same',
        });
      }
      if (index === 3) {
        return audioAnswer('我再查。', {
          delegate: { reason: 'delegate', text: null },
          callId: 'call-other',
        });
      }
      return audioAnswer('在的。');
    },
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));

  await runTurn(host, 1, '帮我查天气');
  assert.deepEqual(lane.toolAttempts.map((attempt) => attempt.callId), ['call-same']);

  await runTurn(host, 2, '帮我查天气');
  assert.deepEqual(
    lane.toolAttempts.map((attempt) => attempt.callId),
    ['call-same'],
    '同一个 callId 再出现时不得重复回执',
  );

  await runTurn(host, 3, '帮我查路况');
  assert.deepEqual(
    lane.toolAttempts.map((attempt) => attempt.callId),
    ['call-same', 'call-other'],
    '去重只按 callId，换了 callId 仍要回执',
  );

  await runTurn(host, 4, '在吗');
  assert.deepEqual(
    lane.toolAttempts.map((attempt) => attempt.callId),
    ['call-same', 'call-other'],
    '普通轮不得盲目重放已成功的工具回执',
  );
});

test('send_tool_output 失败不永久记完成：同 callId 补发一次，成功后不再发', async (t) => {
  const dsh = fakeDsh();
  let failFirst = true;
  const lane = probeLane({
    // 同一 callId 连来三轮：第一轮失败，第二轮是补发/重复事件，第三轮必须被去重挡住。
    claim: () => audioAnswer('我查查。', {
      delegate: { reason: 'delegate', text: null },
      callId: 'call-X',
    }),
    onToolOutput: () => {
      if (failFirst) {
        failFirst = false;
        throw new Error('tool down');
      }
    },
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));

  await runTurnAllowingEffectFailure(host, 1, '帮我查天气', /tool down/u);
  await settle(4);
  assert.equal(lane.toolAttempts.length >= 1, true);

  // 第二轮给自动补发和「同一 callId 再触发一次」两条路都留机会；
  // 失败没有被记成已送达时，这里必然出现第二次尝试。
  await runTurn(host, 2, '再查一下天气');
  await settle(2);
  assert.deepEqual(
    lane.toolAttempts.map((attempt) => attempt.callId),
    ['call-X', 'call-X'],
    '首次失败的工具回执必须补发一次',
  );

  await runTurn(host, 3, '再查一下天气');
  await settle(2);
  assert.deepEqual(
    lane.toolAttempts.map((attempt) => attempt.callId),
    ['call-X', 'call-X'],
    '补发成功之后同一 callId 不得再重复',
  );
});

test('delete_omni_items 失败不永久记完成：补删同 ids，成功后不重复', async (t) => {
  const dsh = fakeDsh();
  let failFirst = true;
  let guardNext = true;
  const ids = ['hallucination-1', 'hallucination-2'];
  const lane = probeLane({
    claim: () => {
      if (!guardNext) return audioAnswer('在的。');
      guardNext = false;
      return audioAnswer('空调开好了。', {
        userItemId: 'user-1',
        assistantItemIds: ids,
      });
    },
    onDelete: () => {
      if (failFirst) {
        failFirst = false;
        throw new Error('delete down');
      }
    },
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));

  await runTurnAllowingEffectFailure(host, 1, '帮我打开空调', /delete down/u);
  await settle(4);
  assert.equal(lane.deleteAttempts.length >= 1, true);

  // 先给一次普通轮让自动补投落地；没有的话，再用**同一轮、同一批 ids** 重放守卫事件。
  // 当前实现把 unverifiedReplyCleared 和空 item 列表先写死，重放会被早退吞掉。
  if (lane.deleteAttempts.length === 1) {
    guardNext = false;
    await runTurn(host, 2, '在吗');
    await settle(2);
  }
  if (lane.deleteAttempts.length === 1) {
    guardNext = true;
    await runTurnAllowingEffectFailure(host, 1, '帮我打开空调', /delete down/u);
    await settle(2);
  }
  assert.deepEqual(
    lane.deleteAttempts,
    [[...ids], [...ids]],
    '删除失败不能被当成已清空，必须补删同一批 item 一次',
  );

  guardNext = false;
  await runTurn(host, 3, '嗯');
  await settle(2);
  assert.equal(lane.deleteAttempts.length, 2, '补删成功之后不得再重复');
});

test('重连换 epoch：失败快照不得泄进新车道，只发当前代际的 desired 值', async (t) => {
  const dsh = fakeDsh();
  let failRunning = true;
  const first = probeLane({
    claim: (index) => (index === 1
      ? audioAnswer('我查查。', { delegate: { reason: 'delegate', text: null } })
      : audioAnswer('在的。')),
    onSnapshot: (snapshot) => {
      // 换代际之前 running 快照一直失败，保证旧代际确实留着未送达的 desired 值。
      if (failRunning && snapshot.includes('状态=running')) throw new Error('snapshot down');
    },
  });
  const host = makeHost(dsh, first);
  t.after(() => closeHost(host));

  await runTurn(host, 1, '帮我查天气');
  await settle(4);
  const staleSnapshot = first.snapshots.find((snapshot) => snapshot.includes('状态=running'));
  assert.ok(staleSnapshot !== undefined, '前置：running 快照尝试过并失败');

  failRunning = false;
  const second = probeLane();
  host.attachAudioLane(second);

  assert.deepEqual(second.snapshots, [''], '换代际后当前 desired 是空快照，必须清掉服务端旧上下文');
  assert.equal(second.snapshots.includes(staleSnapshot), false);

  await runTurn(host, 2, '在吗');
  await settle(2);
  assert.deepEqual(second.snapshots, [''], '补发触发不得把上一代的失败快照搬到新车道');
});