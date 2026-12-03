/**
 * Slice B-Live 的写操作路由、后台待复判据、多轮守卫闭环与提示词契约。
 *
 * 这些用例只描述永久契约：外部业务写操作必须落到 dsh；后台追问参数或确认时，
 * 下一轮即使没有动作词也要继续守在守卫轮；前台未调工具时一字节未核实音频都不外放。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { DELEGATE_TOOL } from '../src/omni/protocol.ts';
import { OMNI_SHORT_INSTRUCTIONS, buildLiveAckPrompt } from '../src/persona.ts';
import {
  LiveOrchestrator,
  decideLiveTurn,
  type LiveTurnFacts,
} from '../src/pipelines/live-orchestrator.ts';
import {
  hasAwaitingBackendReply,
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import type {
  AgentAudioAnswer,
  AgentProvider,
  AgentReplyView,
  BackgroundTaskReport,
  TtsProvider,
  TurnContext,
} from '../src/providers.ts';
import {
  isActionRequest,
  looksMemorable,
  routeTurn,
  type RouteContext,
} from '../src/turn-router.ts';

const LEAKED_PCM = Buffer.from([7, 7, 7, 7]);
const ACK_PCM = Buffer.from([1, 2, 3, 4]);
const NATIVE_PCM = Buffer.from([5, 5, 5, 5]);

function must<T>(value: T | undefined, what: string): T {
  assert.ok(value !== undefined, what);
  return value;
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

type TurnExtra = Partial<Omit<TurnInput, 'no' | 'baseCommitSeq'>> & {
  readonly no?: number;
};

function turnOf(text: string, extra: TurnExtra = {}): TurnInput {
  const { no = 1, ...rest } = extra;
  return {
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    ...rest,
    text,
  };
}

async function collect(source: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function audioOf(events: readonly EngineEvent[]): Buffer[] {
  return events
    .filter((event): event is Extract<EngineEvent, { type: 'audio' }> => event.type === 'audio')
    .map((event) => event.pcm);
}

function metas(events: readonly EngineEvent[]): Array<Extract<EngineEvent, { type: 'meta' }>> {
  return events.filter((event): event is Extract<EngineEvent, { type: 'meta' }> => event.type === 'meta');
}

function doneOf(events: readonly EngineEvent[]): Extract<EngineEvent, { type: 'done' }> {
  const last = events[events.length - 1];
  assert.ok(last !== undefined && last.type === 'done', '最后一条必须是 done');
  return last;
}

// ---------------------------------------------------------------- B-L1

test('B-L1 外部业务写操作与变更请求交给 dsh', () => {
  const ctx: RouteContext = {
    live: 'ready',
    cascade: true,
    dshAwaiting: false,
    lastLane: null,
  };
  const positives = [
    '把订单W8665881的地址改成641室',
    '把地址改到江汉区新华路123号641室',
    '帮我修改收货地址',
    '帮我取消这个订单',
    '帮我把这个订单取消掉',
    '我要退货',
    '申请退款',
    '帮我换货',
    '帮我改签明天的航班',
    '帮我查一下订单物流',
    '查询订单物流',
    '重新下单',
    '把昨天的订单取消了吧',
    '我昨天已经退货了，今天申请退款',
    '我昨天已经退货了，今天我要退款',
  ] as const;
  for (const text of positives) {
    assert.equal(isActionRequest(text), true, `应判为动作请求：${text}`);
    const decided = routeTurn(text, ctx);
    assert.equal(decided.lane, 'dsh', `应路由到 dsh：${text}`);
    assert.equal(decided.why, 'action', `原因应为动作词：${text}`);
  }
});

test('B-L1 叙述、过去时、非业务问答和状态查询不误判', () => {
  const ctx: RouteContext = {
    live: 'ready',
    cascade: true,
    dshAwaiting: false,
    lastLane: null,
  };
  const negatives = [
    '电影里主角把地址改成假的了',
    '我昨天已经退货了',
    '我退货了',
    '我昨天已经退货了，请讲个笑话',
    '退款进度怎么样了？',
    '把牛奶换成豆浆会影响蛋糕口感吗？',
    '订单查到哪了',
    '你好呀',
    '你看过星球大战没？',
    '查好没？',
    '还没好吗',
    '水在标准大气压下多少度沸腾',
    '如果明天下午不下雨的话我们就去公园走一圈。',
  ] as const;
  for (const text of negatives) {
    assert.equal(isActionRequest(text), false, `不得判为动作请求：${text}`);
    assert.equal(routeTurn(text, ctx).lane, 'live', `应留在 live：${text}`);
  }
});

// ---------------------------------------------------------------- B-L2

interface CompletedFixture {
  readonly summary: string;
  readonly needsConfirm?: string;
  readonly taskId?: string;
}

type DeliveryFixture =
  | 'pending'
  | 'awaiting_speech'
  | 'spoken'
  | 'interrupted'
  | 'dropped';

function completedState(
  fixture: CompletedFixture,
  delivery: DeliveryFixture = 'pending',
): LiveSessionState {
  const taskId = fixture.taskId ?? 'bg-await';
  let state = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.completed',
    report: {
      taskId,
      source: 'tool_call',
      query: '把订单W8665881的地址改成641室',
      summary: fixture.summary,
      ...(fixture.needsConfirm === undefined ? {} : { needsConfirm: fixture.needsConfirm }),
    },
    ...(delivery === 'awaiting_speech' ? { awaitingSpeech: true } : {}),
  }).state;
  if (delivery === 'spoken' || delivery === 'interrupted' || delivery === 'dropped') {
    state = reduceLiveSession(state, {
      type: 'announce.settled',
      taskId,
      outcome: delivery,
    }).state;
  }
  return state;
}

function withSilentMemory(state: LiveSessionState, taskId = 'mem-1'): LiveSessionState {
  const queued = reduceLiveSession(state, {
    type: 'task.lifecycle',
    taskId,
    status: 'queued',
    source: 'memory_silent',
    query: '记住哥怕热',
  }).state;
  return reduceLiveSession(queued, {
    type: 'task.completed',
    report: {
      taskId,
      source: 'memory_silent',
      query: '记住哥怕热',
      summary: '已悄悄记下',
    },
  }).state;
}

const AWAITING_SUMMARY = '请提供一下你的姓名、邮编，并确认是否把订单W8665881改到641室？';
const DECLARATIVE_SUMMARY = '已经把订单W8665881的收货地址改到江汉区新华路123号641室了。';

test('B-L2 空会话与未完成的可播任务都不算等待后台回复', () => {
  assert.equal(hasAwaitingBackendReply(initialLiveSessionState()), false);

  const queued = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.lifecycle',
    taskId: 'bg-queued',
    status: 'queued',
    source: 'tool_call',
    query: '把订单W8665881的地址改成641室',
  }).state;
  assert.equal(hasAwaitingBackendReply(queued), false, 'queued');

  const running = reduceLiveSession(queued, {
    type: 'task.lifecycle',
    taskId: 'bg-queued',
    status: 'running',
  }).state;
  assert.equal(hasAwaitingBackendReply(running), false, 'running');

  const failed = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.failed',
    report: {
      taskId: 'bg-failed',
      source: 'tool_call',
      query: '帮我取消这个订单',
      summary: '订单没取消成功，请提供一下订单号？',
    },
  }).state;
  assert.equal(hasAwaitingBackendReply(failed), false, 'failed');
  const failedSpoken = reduceLiveSession(failed, {
    type: 'announce.settled',
    taskId: 'bg-failed',
    outcome: 'spoken',
  }).state;
  assert.equal(failedSpoken.tasks['bg-failed']?.delivered, 'spoken');
  assert.equal(hasAwaitingBackendReply(failedSpoken), false, 'failed 即使已播问句也不等待');

  const cancelled = reduceLiveSession(queued, {
    type: 'task.lifecycle',
    taskId: 'bg-queued',
    status: 'cancelled',
  }).state;
  assert.equal(hasAwaitingBackendReply(cancelled), false, 'cancelled');
});

test('B-L2 追问只有真正播到用户耳朵里才算等待，未播和已丢弃都不算', () => {
  for (const delivery of ['pending', 'awaiting_speech', 'dropped'] as const) {
    const state = completedState({ summary: AWAITING_SUMMARY }, delivery);
    assert.equal(hasAwaitingBackendReply(state), false, delivery);
  }
  assert.equal(
    hasAwaitingBackendReply(completedState({
      summary: DECLARATIVE_SUMMARY,
      needsConfirm: '确认把订单W8665881改到641室吗',
    })),
    false,
    '有 needsConfirm 但还没播，下一轮不能据此守卫',
  );
});

test('B-L2 已播或部分播出的追问与确认型结论保持 awaiting', () => {
  assert.equal(
    hasAwaitingBackendReply(completedState({
      summary: DECLARATIVE_SUMMARY,
      needsConfirm: '确认把订单W8665881改到641室吗',
    }, 'spoken')),
    true,
    'needsConfirm 非空且已播',
  );
  assert.equal(
    hasAwaitingBackendReply(completedState({
      summary: DECLARATIVE_SUMMARY,
      needsConfirm: '确认把订单W8665881改到641室吗',
    }, 'interrupted')),
    true,
    '部分听到也算',
  );

  const questionSummaries = [
    '请提供一下你的姓名、邮编，并确认是否把订单W8665881改到641室？',
    '还需要补充新地址吗?',
    '还需要你确认一下收货地址。',
    '请提供一下你的姓名。',
    '告诉我你的姓名和邮编。',
    '麻烦请确认是否改到641室。',
    '请核对一下订单号。',
    '订单号是多少',
    '新地址是什么',
    '邮编是多少',
  ] as const;
  for (const summary of questionSummaries) {
    assert.equal(
      hasAwaitingBackendReply(completedState({ summary }, 'spoken')),
      true,
      summary,
    );
  }

  assert.equal(
    hasAwaitingBackendReply(completedState({
      summary: DECLARATIVE_SUMMARY,
      needsConfirm: '   ',
    }, 'spoken')),
    false,
    '空白 needsConfirm 不算追问',
  );
  assert.equal(
    hasAwaitingBackendReply(completedState({ summary: DECLARATIVE_SUMMARY }, 'spoken')),
    false,
    '陈述句完成不再等用户补参',
  );
});

test('B-L2 静默任务不冲掉等待，新的可播任务或换代立刻清掉等待', () => {
  const awaiting = completedState({ summary: AWAITING_SUMMARY }, 'spoken');
  assert.equal(hasAwaitingBackendReply(awaiting), true);

  const remembered = withSilentMemory(awaiting);
  assert.equal(
    hasAwaitingBackendReply(remembered),
    true,
    'memory_silent 排在最新也不能顶掉上一条可播追问',
  );

  const silentOnly = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.completed',
    report: {
      taskId: 'bg-silent-only',
      source: 'tool_call',
      query: '记住哥怕热',
      summary: AWAITING_SUMMARY,
    },
    silent: true,
  }).state;
  assert.equal(
    hasAwaitingBackendReply(silentOnly),
    false,
    '只有 deliver 为 silent 的任务时不可播，也不能进入待复状态',
  );

  const silentTool = reduceLiveSession(awaiting, {
    type: 'task.completed',
    report: {
      taskId: 'bg-silent-tool',
      source: 'tool_call',
      query: '记住哥怕热',
      summary: '已悄悄记下',
    },
    silent: true,
  }).state;
  assert.equal(hasAwaitingBackendReply(silentTool), true, 'delivered=silent 同样不可播');

  const delegated = reduceLiveSession(awaiting, {
    type: 'turn.delegated',
    turnNo: 2,
    rawAsr: '帮我改签明天的航班',
    query: '帮我改签明天的航班',
    taskId: 'bg-next',
  }).state;
  assert.equal(hasAwaitingBackendReply(delegated), false, 'turn.delegated');

  const early = reduceLiveSession(awaiting, {
    type: 'turn.early_guarded',
    turnNo: 2,
    rawAsr: '帮我换货',
    query: '帮我换货',
    taskId: 'bg-next-early',
  }).state;
  assert.equal(hasAwaitingBackendReply(early), false, 'turn.early_guarded');

  const declarative = reduceLiveSession(awaiting, {
    type: 'task.completed',
    report: {
      taskId: 'bg-declarative',
      source: 'tool_call',
      query: '帮我修改收货地址',
      summary: DECLARATIVE_SUMMARY,
    },
  }).state;
  assert.equal(hasAwaitingBackendReply(declarative), false, '最新的陈述句完成');
  const declarativeSpoken = reduceLiveSession(declarative, {
    type: 'announce.settled',
    taskId: 'bg-declarative',
    outcome: 'spoken',
  }).state;
  assert.equal(hasAwaitingBackendReply(declarativeSpoken), false, '陈述句播完也不追问');

  const replaced = reduceLiveSession(awaiting, { type: 'lane.replaced' }).state;
  assert.equal(replaced.epoch, awaiting.epoch + 1);
  assert.equal(hasAwaitingBackendReply(replaced), false, '上一代际的追问不再算数');

  // 旧任务在较新的已播追问之后重试（复用了更早的 taskOrder 位置但 updatedSeq 更新），
  // 必须按最近更新任务清掉等待态，不能被旧 taskOrder 顺序卡住守卫。
  let withOlder = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.failed',
    report: {
      taskId: 'bg-older',
      attemptId: 'att-1',
      source: 'tool_call',
      query: '查订单',
      summary: '查询超时',
    },
  }).state;
  withOlder = reduceLiveSession(withOlder, {
    type: 'announce.settled',
    taskId: 'bg-older',
    outcome: 'spoken',
  }).state;
  withOlder = reduceLiveSession(withOlder, {
    type: 'task.completed',
    report: {
      taskId: 'bg-newer-question',
      attemptId: 'att-2',
      source: 'tool_call',
      query: '帮我修改订单地址',
      summary: AWAITING_SUMMARY,
    },
  }).state;
  withOlder = reduceLiveSession(withOlder, {
    type: 'announce.settled',
    taskId: 'bg-newer-question',
    outcome: 'spoken',
  }).state;
  assert.equal(hasAwaitingBackendReply(withOlder), true, '新追问播出后进入等待');
  const retriedOlder = reduceLiveSession(withOlder, {
    type: 'task.lifecycle',
    taskId: 'bg-older',
    attemptId: 'att-3',
    status: 'queued',
    query: '重试查订单',
  }).state;
  assert.equal(retriedOlder.tasks['bg-older']?.state, 'queued');
  assert.equal(retriedOlder.tasks['bg-older']?.attemptId, 'att-3');
  assert.equal(hasAwaitingBackendReply(retriedOlder), false, '旧任务重试后成为最新活跃任务，清除等待');
});

test('B-L2 恢复任务仅未播 pending 可跨换代保留', () => {
  let state = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.seeded',
    taskId: 'bg-recovered-pending',
    source: 'tool_call',
    query: '帮我修改订单地址',
    state: 'completed',
    executed: true,
    delivered: 'pending',
    recovered: true,
    summary: AWAITING_SUMMARY,
  }).state;
  state = reduceLiveSession(state, {
    type: 'task.seeded',
    taskId: 'bg-recovered-question',
    source: 'tool_call',
    query: '帮我修改订单地址',
    state: 'completed',
    executed: true,
    delivered: 'pending',
    recovered: true,
    summary: AWAITING_SUMMARY,
  }).state;

  const firstReplacement = reduceLiveSession(state, { type: 'lane.replaced' }).state;
  assert.equal(firstReplacement.epoch, state.epoch + 1);
  assert.equal(firstReplacement.tasks['bg-recovered-pending']?.epoch, firstReplacement.epoch);
  assert.equal(firstReplacement.tasks['bg-recovered-question']?.epoch, firstReplacement.epoch);
  assert.equal(hasAwaitingBackendReply(firstReplacement), false, '首次换代后追问尚未播出');

  const spokenQuestion = reduceLiveSession(firstReplacement, {
    type: 'announce.settled',
    taskId: 'bg-recovered-question',
    outcome: 'spoken',
  }).state;
  assert.equal(spokenQuestion.tasks['bg-recovered-question']?.delivered, 'spoken');
  assert.equal(hasAwaitingBackendReply(spokenQuestion), true, '恢复追问实际播出后等待补参');

  const secondReplacement = reduceLiveSession(spokenQuestion, { type: 'lane.replaced' }).state;
  const oldQuestion = secondReplacement.tasks['bg-recovered-question'];
  const stillPending = secondReplacement.tasks['bg-recovered-pending'];
  assert.equal(secondReplacement.epoch, firstReplacement.epoch + 1);
  assert.equal(oldQuestion?.epoch, firstReplacement.epoch, '已播恢复任务不再跨代续命');
  assert.equal(hasAwaitingBackendReply(secondReplacement), false, '旧恢复追问不再等待补参');
  assert.equal(stillPending?.epoch, secondReplacement.epoch, '未播恢复任务继续迁移到当前代');
  assert.equal(stillPending?.delivered, 'pending');
});

// ---------------------------------------------------------------- B-L3

const FACTS_BASE: LiveTurnFacts = {
  text: '你好呀',
  hasImage: false,
  cancelActive: false,
  photoHandOff: false,
  laneCanAnswer: true,
  willServe: true,
  canTryText: true,
};

test('B-L3 待补参/待确认轮即使没有动作词也进守卫轮', () => {
  for (const text of ['我叫朱娜，邮编430074', '好的，确认'] as const) {
    assert.equal(isActionRequest(text), false, `不是动作词：${text}`);
    assert.equal(
      decideLiveTurn({ ...FACTS_BASE, text, awaitingBackendReply: true }),
      'live_with_bg_guard',
      text,
    );
    assert.equal(
      decideLiveTurn({ ...FACTS_BASE, text, awaitingBackendReply: false }),
      'live_direct',
      text,
    );
  }

  assert.equal(
    decideLiveTurn({
      ...FACTS_BASE,
      text: '我叫朱娜，邮编430074',
      willServe: false,
      canTryText: true,
      awaitingBackendReply: true,
    }),
    'live_with_bg_guard',
    '没封段但能按文本答也要守',
  );
  assert.equal(
    decideLiveTurn({
      ...FACTS_BASE,
      text: '黄仁勋离职是怎么回事？',
      entityAlreadyVerified: true,
      awaitingBackendReply: true,
    }),
    'live_with_bg_guard',
    '等待补参优先于已核实实体放行',
  );
  assert.equal(
    decideLiveTurn({
      ...FACTS_BASE,
      text: '黄仁勋离职是怎么回事？',
      entityAlreadyVerified: true,
      awaitingBackendReply: false,
    }),
    'live_direct',
    '没有等待时已核实实体照旧直答',
  );
});

test('B-L3 等待后台回复不覆盖取消、识图、钟点和无车道兜底', () => {
  assert.equal(
    decideLiveTurn({ ...FACTS_BASE, text: '别查了', cancelActive: true, awaitingBackendReply: true }),
    'cancel_bg',
  );
  assert.equal(
    decideLiveTurn({
      ...FACTS_BASE,
      text: '这是什么',
      hasImage: true,
      photoHandOff: true,
      awaitingBackendReply: true,
    }),
    'photo_delegate',
  );
  assert.equal(
    decideLiveTurn({
      ...FACTS_BASE,
      text: '这是什么',
      hasImage: true,
      photoHandOff: false,
      awaitingBackendReply: true,
    }),
    'fallback_dsh',
  );
  assert.equal(
    decideLiveTurn({ ...FACTS_BASE, text: '现在几点了', awaitingBackendReply: true }),
    'clock_override',
  );
  assert.equal(
    decideLiveTurn({
      ...FACTS_BASE,
      text: '现在几点了',
      laneCanAnswer: false,
      awaitingBackendReply: true,
    }),
    'fallback_dsh',
  );
  assert.equal(
    decideLiveTurn({
      ...FACTS_BASE,
      text: '我叫朱娜，邮编430074',
      willServe: false,
      canTryText: false,
      laneCanAnswer: false,
      awaitingBackendReply: true,
    }),
    'fallback_dsh',
  );
});

// ---------------------------------------------------------------- B-L3 端到端

interface ReplyCall {
  readonly text: string;
  readonly note?: string;
  readonly turn?: TurnContext;
}

function fakeDsh(): {
  readonly agent: AgentProvider;
  readonly calls: ReplyCall[];
  hold(): void;
  release(): void;
  setResult(view: AgentReplyView): void;
} {
  const calls: ReplyCall[] = [];
  const pending: Array<(value: AgentReplyView) => void> = [];
  let holding = false;
  let result: AgentReplyView = { text: '后台结论', speech: '后台结论' };
  const agent: AgentProvider = {
    name: 'dsh',
    sessionId: 'sess-slice-b-live',
    cancelTurn() {},
    reply(text, _image, note, turn) {
      calls.push({
        text,
        ...(note === undefined ? {} : { note }),
        ...(turn === undefined ? {} : { turn }),
      });
      if (!holding) return Promise.resolve(result);
      return new Promise((resolve) => {
        pending.push(resolve);
      });
    },
  };
  return {
    agent,
    calls,
    hold() {
      holding = true;
    },
    release() {
      const waiters = pending.splice(0, pending.length);
      holding = false;
      for (const waiter of waiters) waiter(result);
    },
    setResult(view) {
      result = view;
    },
  };
}

function scriptedTts(): { readonly tts: TtsProvider; readonly texts: string[] } {
  const texts: string[] = [];
  const tts: TtsProvider = {
    name: 'fake-tts',
    sampleRate: 16_000,
    async *synthesize(text: string) {
      texts.push(text);
      yield Buffer.from([9, 9]);
    },
  };
  return { tts, texts };
}

function audioAnswer(chunks: readonly Buffer[], transcript: string): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => transcript,
    chunks: (async function* iterate() {
      for (const chunk of chunks) yield chunk;
    })(),
  };
}

interface SpeakCall {
  readonly prompt: string;
  readonly kind?: 'ack' | 'announce';
  readonly taskId?: string;
  readonly query?: string;
}

function fakeLane(
  answer: () => AgentAudioAnswer | null,
  options: { readonly ackAnswer?: AgentAudioAnswer } = {},
): LiveAudioLane & {
  readonly speaks: SpeakCall[];
  readonly snapshots: string[];
  discards: number;
  claims: number;
} {
  const speaks: SpeakCall[] = [];
  const snapshots: string[] = [];
  const lane = {
    speaks,
    snapshots,
    discards: 0,
    claims: 0,
    updateDynamicContext(text: string): boolean {
      snapshots.push(text);
      return true;
    },
    willServe(): boolean {
      return true;
    },
    claim(): AgentAudioAnswer | null {
      lane.claims += 1;
      return answer();
    },
    discard(): void {
      lane.discards += 1;
    },
    interrupt(): void {},
    canSpeakBackground(): boolean {
      return true;
    },
    enqueueSpeech(
      promptText: string,
      meta?: {
        readonly kind?: 'ack' | 'announce';
        readonly taskId?: string;
        readonly query?: string;
      },
    ): AgentAudioAnswer {
      speaks.push({
        prompt: promptText,
        ...(meta?.kind === undefined ? {} : { kind: meta.kind }),
        ...(meta?.taskId === undefined ? {} : { taskId: meta.taskId }),
        ...(meta?.query === undefined ? {} : { query: meta.query }),
      });
      if (meta?.kind === 'ack' && options.ackAnswer !== undefined) {
        return options.ackAnswer;
      }
      return audioAnswer(
        [ACK_PCM],
        meta?.kind === 'ack' ? '好，我查查。' : '说完了',
      );
    },
    cancelBackgroundSpeech(): void {},
  };
  return lane;
}

test('B-L3 三轮闭环：写操作先守、补参轮仍守、陈述完成后闲聊恢复直答', async () => {
  const dsh = fakeDsh();
  const voice = scriptedTts();
  let round = 0;
  const lane = fakeLane(() => {
    round += 1;
    if (round === 1) return audioAnswer([LEAKED_PCM], '好，我这就帮你改地址');
    if (round === 2) return audioAnswer([LEAKED_PCM], '行，这就帮你改到641室');
    return audioAnswer([NATIVE_PCM], '谢谢你呀，今天心情真不错。');
  });
  const reports: BackgroundTaskReport[] = [];
  const host = new LiveOrchestrator({
    inner: dsh.agent,
    tts: voice.tts,
    log: () => {},
  });
  host.attachAudioLane(lane);
  host.setTaskReporter((report) => {
    reports.push(report);
  });
  const engine = host.toEngine();

  // 第 1 轮：用户下令改地址；Omni 没调工具，只准备口头应承。
  const firstText = '帮我把订单W8665881的地址改成641室';
  dsh.hold();
  const first = await collect(engine.respond(
    turnOf(firstText, { no: 1 }),
    new AbortController().signal,
  ));
  assert.equal(
    first.some((event) => event.type === 'audio' && event.pcm.equals(LEAKED_PCM)),
    false,
    '未核实的口头应承一字节都不许外放',
  );
  assert.equal(
    first.some((event) => event.type === 'text' && event.delta.includes('帮你改地址')),
    false,
    '未核实的口头文案也不许外放',
  );
  assert.deepEqual(audioOf(first), [ACK_PCM]);
  assert.equal(lane.discards, 1);
  assert.equal(doneOf(first).speech, '好，我查查。');
  assert.ok(metas(first).some((meta) =>
    meta.path === 'omni' && meta.delegate === 'task' && meta.nonBlocking === true));
  await settle();
  assert.equal(dsh.calls.length, 1, 'early_rule 只派一次');
  assert.equal(must(dsh.calls[0], '第 1 轮派单').text, firstText);

  const followUp = '请提供一下你的姓名、邮编，并确认是否把订单W8665881改到641室？';
  dsh.setResult({ text: followUp, speech: followUp });
  dsh.release();
  await settle();
  await settle();
  assert.equal(reports.length, 1);
  const firstReport = must(reports[0], '第 1 轮汇报');
  const firstTaskId = firstReport.taskId;
  assert.match(firstTaskId, /^task-/u);
  assert.equal(firstReport.source, 'early_rule');
  assert.equal(firstReport.query, firstText);
  assert.equal(firstReport.summary, followUp);

  assert.equal(await host.speakBackgroundReport(
    {
      speech: firstReport.summary,
      taskId: firstReport.taskId,
      query: firstReport.query,
    },
    async (answer) => {
      let spokenBytes = 0;
      for await (const chunk of answer.chunks) spokenBytes += chunk.length;
      return {
        spokenBytes,
        interrupted: false,
        transcript: answer.transcript(),
      };
    },
  ), 'spoken');
  const firstReportPrompt = must(
    lane.speaks.find((call) => call.kind === 'announce' && call.taskId === firstTaskId),
    '第 1 轮追问汇报提示',
  );
  assert.ok(firstReportPrompt.prompt.includes(followUp), '汇报提示必须包含实际追问正文');

  // 第 2 轮：用户只补参数并确认，没有任何动作词。
  const secondText = '我叫朱娜，邮编430074，确认';
  assert.equal(looksMemorable(secondText), true);
  assert.equal(isActionRequest(secondText), false);
  dsh.hold();
  const second = await collect(engine.respond(
    turnOf(secondText, { no: 2 }),
    new AbortController().signal,
  ));
  assert.equal(
    second.some((event) => event.type === 'audio' && event.pcm.equals(LEAKED_PCM)),
    false,
    '补参轮仍不得外泄未核实音频',
  );
  assert.equal(
    second.some((event) => event.type === 'text' && event.delta.includes('帮你改到641室')),
    false,
    '补参轮仍不得外泄未核实文案',
  );
  assert.deepEqual(audioOf(second), [ACK_PCM]);
  assert.equal(lane.discards, 2);
  assert.equal(doneOf(second).speech, '好，我查查。');
  assert.ok(metas(second).some((meta) =>
    meta.path === 'omni' && meta.delegate === 'task' && meta.nonBlocking === true));
  await settle();
  assert.equal(dsh.calls.length, 2, '第 2 轮只派 early_rule，不额外提交 memory_silent');
  assert.ok(
    dsh.calls.some((call) => call.text === secondText),
    '第 2 轮必须把用户原话派给后台',
  );

  const finalSummary = DECLARATIVE_SUMMARY;
  dsh.setResult({ text: finalSummary, speech: finalSummary });
  dsh.release();
  await settle();
  await settle();
  assert.equal(reports.length, 2);
  assert.equal(dsh.calls.length, 2, '业务派单只有首轮与第二轮各一笔');
  const secondReport = must(reports[1], '第 2 轮汇报');
  const secondTaskId = secondReport.taskId;
  assert.match(secondTaskId, /^task-/u);
  assert.notEqual(secondTaskId, firstTaskId);
  assert.equal(secondReport.source, 'early_rule');
  assert.equal(secondReport.query, secondText);
  assert.equal(secondReport.summary, finalSummary);
  assert.equal(await host.speakBackgroundReport(
    {
      speech: secondReport.summary,
      taskId: secondReport.taskId,
      query: secondReport.query,
    },
    async () => ({
      spokenBytes: 80,
      interrupted: false,
      transcript: secondReport.summary,
    }),
  ), 'spoken');

  // 第 3 轮：后台已用陈述句交付，普通闲聊回到 live_direct 原声直出。
  const thirdText = '谢谢你呀，今天心情真不错';
  const third = await collect(engine.respond(
    turnOf(thirdText, { no: 3 }),
    new AbortController().signal,
  ));
  assert.deepEqual(audioOf(third), [NATIVE_PCM]);
  assert.equal(doneOf(third).speech, '谢谢你呀，今天心情真不错。');
  assert.deepEqual(metas(third).map((meta) => meta.path), ['omni']);
  assert.equal(lane.discards, 2, '闲聊不得触发 discard');
  await settle();
  assert.equal(dsh.calls.length, 2, '闲聊不再派 dsh');
  assert.equal(reports.length, 2);
  assert.deepEqual(voice.texts, [], 'Pure Live 全程不调外部 TTS');
});

test('B-L3 live_direct 长期事实仍派 memory_silent', async () => {
  const dsh = fakeDsh();
  const lane = fakeLane(() => audioAnswer([NATIVE_PCM], '知道了。'));
  const host = new LiveOrchestrator({ inner: dsh.agent, log: () => {} });
  host.attachAudioLane(lane);

  const text = '我叫小明';
  assert.equal(looksMemorable(text), true);
  assert.equal(isActionRequest(text), false);
  const events = await collect(host.toEngine().respond(
    turnOf(text),
    new AbortController().signal,
  ));

  assert.deepEqual(audioOf(events), [NATIVE_PCM]);
  await settle();
  await settle();
  assert.equal(dsh.calls.length, 1, '普通 live_direct 长期事实应有一笔静默记忆派单');
  assert.equal(must(dsh.calls[0], 'live_direct 静默记忆派单').text, text);
});

test('B-L3 守卫轮空 ack 不泄漏零音频未核实原句', async () => {
  const dsh = fakeDsh();
  const leakedText = '已经帮你改好了';
  const lane = fakeLane(
    () => audioAnswer([], leakedText),
    { ackAnswer: audioAnswer([], '') },
  );
  const host = new LiveOrchestrator({ inner: dsh.agent, log: () => {} });
  host.attachAudioLane(lane);

  const events = await collect(host.toEngine().respond(
    turnOf('帮我把这个订单改一下'),
    new AbortController().signal,
  ));

  assert.equal(doneOf(events).fullText, '');
  assert.equal(doneOf(events).speech, '');
  assert.equal(
    events.some((event) => event.type === 'text' && event.delta.includes(leakedText)),
    false,
    '未核实原句不得作为文本增量外泄',
  );
  await settle();
  await settle();
  assert.equal(dsh.calls.length, 1, '零音频守卫轮必须只派发 1 笔后台任务');
  assert.equal(
    lane.snapshots.some((snap) => snap.includes(leakedText)),
    false,
    '未核实原句不得写入会话上下文快照',
  );
});

// ---------------------------------------------------------------- B-L4

test('B-L4 委派工具描述覆盖订单写操作并禁止只口头答应', () => {
  const description = DELEGATE_TOOL.description;
  for (const term of ['订单', '取消', '改签', '物流'] as const) {
    assert.ok(description.includes(term), `工具描述必须覆盖：${term}`);
  }
  assert.match(description, /(修改|更改|变更|改地址|改收货地址)/u);
  for (const term of ['退货', '退款', '换货'] as const) {
    assert.ok(description.includes(term), `工具描述必须单独明确包含：${term}`);
  }
  assert.match(description, /(退款|退换|退货)/u);
  assert.match(description, /(账户|账号)/u);

  const noVerbalPromise =
    /(?:不要|不得|严禁|禁止|不许|不能)[^。；\n]{0,40}(?:答应|应承|应下)/u.test(description)
    || /(?:答应|应承|应下)[^。；\n]{0,40}(?:不要|不得|严禁|禁止|不许|不能)/u.test(description)
    || /(?:未|没有|没)调用[^。；\n]{0,30}(?:本工具|工具)[^。；\n]{0,30}(?:不要|不得|严禁|禁止|口头)/u.test(description);
  assert.ok(noVerbalPromise, '必须明确禁止未调用工具就口头答应帮忙办');
});

test('B-L4 omni 短人设守住禁用词，并补足订单/账户不口头答应不转交的边界', () => {
  for (const forbidden of [
    'delegate_to_assistant',
    '调用工具',
    '要不要调',
    '查询实时信息',
    '应一声',
    '不超过',
    '20 个字',
  ] as const) {
    assert.equal(
      OMNI_SHORT_INSTRUCTIONS.includes(forbidden),
      false,
      `短人设不得出现工具层信号：${forbidden}`,
    );
  }

  assert.ok(OMNI_SHORT_INSTRUCTIONS.includes('订单'), '必须点明订单');
  assert.match(OMNI_SHORT_INSTRUCTIONS, /(账户|账号)/u);
  assert.match(OMNI_SHORT_INSTRUCTIONS, /(转交|交给后台|交给能查的人)/u);
  assert.match(
    OMNI_SHORT_INSTRUCTIONS,
    /(?:不要|别|绝不|不能)[^。；\n]{0,24}(?:答应|应承|应下)/u,
    '不得只口头答应却不转交',
  );
});

test('B-L4 delegate 回执提示说明后台已接手，且不要重复发起工具调用', () => {
  const prompt = buildLiveAckPrompt('delegate', '修改订单地址');
  assert.ok(prompt.includes('修改订单地址'));
  assert.match(prompt, /后台/u);
  assert.match(prompt, /后台[^。；\n]{0,8}(接手|处理|办)/u);
  assert.match(prompt, /回执/u);
  assert.match(
    prompt,
    /(?:不要|别|无需|禁止)[^。；\n]{0,30}(?:重复|再次)[^。；\n]{0,20}(?:调用|发起)[^。；\n]{0,10}工具/u,
    '本句是播报回执，不得反向示范再发起工具调用',
  );
});
