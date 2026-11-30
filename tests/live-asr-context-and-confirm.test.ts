/**
 * 冻结精转上下文（S8/S9）与同 `commitSeq` 分歧下游（S7）的永久契约。
 *
 * 两条边界：
 * - 精转只读派发时刻冻结的 `asrContext`：已确认热词 + 当前任务相关的已核实实体，
 *   任务排队期间新增的前台对话不得改写它；`dsh` 的完整注记仍独立携带历史对话。
 * - 同 `commitSeq` 显著分歧不再静默采信 partial：Omni 直答先问用户确认，
 *   委派 `dsh` 时把预提交候选与定稿一起写进注记，主查询仍是定稿。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asCommitSeq, asTurnGen, asTurnNo, nextTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import {
  LiveOrchestrator,
  decideLiveTurn,
  type LiveOrchestratorOptions,
  type LiveTurnFacts,
} from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  projectVerifiedAsrTerms,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import { buildAsrConfirmPrompt } from '../src/persona.ts';
import type {
  AgentAudioAnswer,
  AgentProvider,
  AgentReplyView,
  DelegateReason,
  InjectKind,
} from '../src/providers.ts';
import type { AsrRefiner } from '../src/runtime/asr-refine.ts';
import type { AsrCommitCandidate } from '../src/voice/asr-commit-history.ts';

const PCM = Buffer.from([1, 2, 3, 4]);
const CONFIRM_PCM = Buffer.from([7, 7, 7]);
const SPECULATIVE_PCM = Buffer.from([9, 9]);

const PRE_COMMIT_PARTIAL = '我说的是黎曼猜想。';
const FINAL_SENTENCE = '我说的是弥漫拆迁。';
const PRE_COMMIT_HEADER = '【流式预提交候选】';
const DISABLED_REVIEW_HEADER = '【听岔复核提示】';

interface ReplyCall {
  readonly text: string;
  readonly note?: string;
}

interface BlockedReply {
  readonly text: string;
  readonly note?: string;
  readonly resolve: (view: AgentReplyView) => void;
}

function must<T>(value: T | undefined, what: string): T {
  assert.ok(value !== undefined, what);
  return value;
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function flush(times = 4): Promise<void> {
  for (let index = 0; index < times; index += 1) await settle();
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (check()) return;
    await settle();
  }
  assert.fail(`等待超时：${what}`);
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

function audioOf(events: readonly EngineEvent[]): Buffer[] {
  return events
    .filter((event): event is Extract<EngineEvent, { type: 'audio' }> => event.type === 'audio')
    .map((event) => event.pcm);
}

function doneOf(events: readonly EngineEvent[]): Extract<EngineEvent, { type: 'done' }> {
  const last = events[events.length - 1];
  assert.ok(last !== undefined && last.type === 'done', '最后一条必须是 done');
  return last;
}

function audioAnswer(
  chunks: Buffer[],
  transcript: string,
  delegate?: { readonly reason: DelegateReason; readonly text: string | null },
): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => transcript,
    ...(delegate === undefined
      ? {}
      : {
        delegateReason: () => delegate.reason,
        delegateText: () => delegate.text,
      }),
    chunks: (async function* iterate() {
      for (const chunk of chunks) yield chunk;
    })(),
  };
}

interface LaneOpts {
  /** 每次 `claim()` 新造一份，避免上次读完后第二次认领变成零字节。 */
  readonly answer?: () => AgentAudioAnswer | null;
  readonly queuedResult?: () => AgentAudioAnswer | null;
}

function fakeLane(opts: LaneOpts = {}): LiveAudioLane & {
  readonly feeds: Array<{ pcm: Buffer; voiced: boolean | undefined }>;
  readonly injects: Array<{ user: string; said: string; kind: InjectKind | undefined }>;
  readonly speaks: Array<{ prompt: string; kind?: 'ack' | 'announce'; taskId?: string; query?: string }>;
  discards: number;
  interrupts: number;
  claims: number;
} {
  const feeds: Array<{ pcm: Buffer; voiced: boolean | undefined }> = [];
  const injects: Array<{ user: string; said: string; kind: InjectKind | undefined }> = [];
  const speaks: Array<{ prompt: string; kind?: 'ack' | 'announce'; taskId?: string; query?: string }> = [];
  const lane = {
    feeds,
    injects,
    speaks,
    discards: 0,
    interrupts: 0,
    claims: 0,
    willServe(): boolean {
      return true;
    },
    claim(): AgentAudioAnswer | null {
      lane.claims += 1;
      if (opts.answer === undefined) return audioAnswer([PCM], '嗯，在的。');
      return opts.answer();
    },
    discard(): void {
      lane.discards += 1;
    },
    interrupt(): void {
      lane.interrupts += 1;
    },
    feed(pcm: Buffer, voiced?: boolean): void {
      feeds.push({ pcm, voiced });
    },
    injectAnswer(user: string, said: string, kind?: InjectKind): void {
      injects.push({ user, said, kind });
    },
    canSpeakBackground(): boolean {
      return true;
    },
    speakFromText(
      promptText: string,
      meta?: { readonly taskId?: string; readonly query?: string },
    ): AgentAudioAnswer | null {
      speaks.push({ prompt: promptText, taskId: meta?.taskId, query: meta?.query });
      if (opts.queuedResult === undefined) return audioAnswer([PCM], '说完了');
      return opts.queuedResult();
    },
    enqueueSpeech(
      promptText: string,
      meta?: { readonly kind?: 'ack' | 'announce'; readonly taskId?: string; readonly query?: string },
    ): AgentAudioAnswer | null {
      speaks.push({ prompt: promptText, kind: meta?.kind, taskId: meta?.taskId, query: meta?.query });
      if (opts.queuedResult === undefined) return audioAnswer([PCM], '说完了');
      return opts.queuedResult();
    },
    cancelBackgroundSpeech(): void {},
  };
  return lane;
}

function fakeDsh(): { agent: AgentProvider; calls: ReplyCall[] } {
  const calls: ReplyCall[] = [];
  const agent: AgentProvider = {
    name: 'dsh',
    sessionId: 'sess-asr-confirm',
    setAnnouncer() {},
    cancelTurn() {},
    reply(text, _image, note) {
      calls.push({ text, ...(note === undefined ? {} : { note }) });
      return Promise.resolve({ text: '查到了', speech: '查到了' });
    },
  };
  return { agent, calls };
}

function orch(
  inner: AgentProvider,
  lane: LiveAudioLane | null,
  extra: Partial<LiveOrchestratorOptions> = {},
): LiveOrchestrator {
  const host = new LiveOrchestrator({ inner, log: () => {}, now: () => 0, ...extra });
  if (lane !== null) host.attachAudioLane(lane);
  return host;
}

function apply(state: LiveSessionState, event: LiveSessionEvent): LiveSessionState {
  return reduceLiveSession(state, event).state;
}

/** 已核实终态 + 未纠错前台误听混在同一个会话里。 */
function verifiedAsrState(): LiveSessionState {
  let state = initialLiveSessionState();
  state = apply(state, {
    type: 'turn.recorded',
    turnNo: 1,
    rawAsr: '你去查一下，你慢慢猜先。',
    lane: 'live',
    assistantSpoken: '好，我查查。',
    endedAtMs: 10,
  });
  state = apply(state, {
    type: 'turn.recorded',
    turnNo: 2,
    rawAsr: '我说的是你买菜钱。',
    lane: 'live',
    assistantSpoken: '知道了。',
    endedAtMs: 20,
  });
  state = apply(state, {
    type: 'turn.delegated',
    turnNo: 3,
    rawAsr: '帮我查一下那个什么猜想',
    query: '帮我查一下那个什么猜想',
    taskId: 'bg-riemann',
    toolCallId: 'call-riemann',
  });
  state = apply(state, {
    type: 'turn.recorded',
    turnNo: 3,
    rawAsr: '帮我查一下那个什么猜想',
    lane: 'live',
    assistantSpoken: '好，我查查。',
    endedAtMs: 30,
  });
  state = apply(state, {
    type: 'task.completed',
    report: {
      taskId: 'bg-riemann',
      source: 'tool_call',
      query: '帮我查一下那个什么猜想',
      summary: '这是数学里最著名的未解难题之一。',
    },
    turnNo: 3,
    canonicalUser: '帮我查一下黎曼猜想',
  });
  state = apply(state, {
    type: 'turn.delegated',
    turnNo: 4,
    rawAsr: '格罗滕迪克是谁',
    query: '格罗滕迪克是谁',
    taskId: 'bg-grothendieck',
  });
  state = apply(state, {
    type: 'task.completed',
    report: {
      taskId: 'bg-grothendieck',
      source: 'tool_call',
      query: '格罗滕迪克是谁',
      summary: '格罗滕迪克是二十世纪最重要的代数几何学家之一。',
    },
    turnNo: 4,
    canonicalUser: '查一下格罗滕迪克的生平',
  });
  return state;
}

test('projectVerifiedAsrTerms 只投影核实说法与专名，绝不带未纠错误听或对话模板', () => {
  const state = verifiedAsrState();
  const projected = projectVerifiedAsrTerms(state, '黎曼猜想');
  assert.ok(projected.length > 0, '已核实实体应被投影出来');
  assert.ok(projected.includes('黎曼猜想'), `已核实的 canonicalUser 缺失：${projected}`);

  for (const leaked of [
    '你去查一下',
    '你慢慢猜先',
    '我说的是你买菜钱',
    '买菜钱',
  ]) {
    assert.equal(projected.includes(leaked), false, `未纠错的历史误听不得进入精转上下文：${leaked}`);
  }
  assert.equal(projected.includes('【最近前台对话'), false, '精转上下文不是对话注记');
  assert.equal(projected.includes('用户：'), false, '精转上下文不得带前台对话行前缀');
  assert.equal(projected.includes('米馍：'), false, '精转上下文不得带前台对话行前缀');

  const named = projectVerifiedAsrTerms(state, '格罗滕迪克');
  assert.ok(named.includes('格罗滕迪克'), `已核实专名缺失：${named}`);

  const empty = projectVerifiedAsrTerms(initialLiveSessionState(), '黎曼猜想');
  assert.equal(empty.includes('黎曼猜想'), false, '空会话没有可投影的已核实事实');
});

interface S8Dsh {
  readonly agent: AgentProvider;
  readonly calls: ReplyCall[];
  readonly blockers: BlockedReply[];
}

function s8Dsh(): S8Dsh {
  const calls: ReplyCall[] = [];
  const blockers: BlockedReply[] = [];
  const agent: AgentProvider = {
    name: 'dsh',
    sessionId: 'sess-s8',
    setAnnouncer() {},
    cancelTurn() {},
    reply(text, _image, note) {
      calls.push({ text, ...(note === undefined ? {} : { note }) });
      if (text.includes('那个什么猜想')) {
        return Promise.resolve({
          text: '[原意: 帮我查一下黎曼猜想]\n这是数学里最著名的未解难题之一。',
          speech: '这是数学里最著名的未解难题之一。',
        });
      }
      if (text.includes('天气')) {
        return new Promise<AgentReplyView>((resolve) => {
          blockers.push({ text, ...(note === undefined ? {} : { note }), resolve });
        });
      }
      return Promise.resolve({ text: '查到了', speech: '查到了' });
    },
  };
  return { agent, calls, blockers };
}

interface S8Result {
  readonly context: string;
  readonly note: string;
}

/**
 * 任务 1 阻塞工人、任务 2 带着整句 PCM 排队；可选在排队期间新增一轮误听。
 * 任务 2 真正开跑时返回精转器拿到的 `context` 与交给 dsh 的完整 `note`。
 */
async function runS8Scenario(lateDialog: boolean): Promise<S8Result> {
  const dsh = s8Dsh();
  const contexts: string[] = [];
  const refineAsr: AsrRefiner = async (req) => {
    contexts.push(req.context ?? '');
    return null;
  };
  const lane = fakeLane({ answer: () => audioAnswer([PCM], '我看看。') });
  const host = orch(dsh.agent, lane, { refineAsr, refineHotwords: '黎曼猜想 DeepSeek' });
  const engine = host.toEngine();
  const signal = new AbortController().signal;
  let no = asTurnNo(0);
  const nextNo = (): ReturnType<typeof nextTurnNo> => (no = nextTurnNo(no));

  // 已核实：流式初转是误听，canonicalUser 才是核实说法。
  await collect(engine.respond(turnOf('帮我查一下那个什么猜想', { no: nextNo() }), signal));
  await flush();
  // 未纠错的前台历史误听。
  await collect(engine.respond(turnOf('你去查一下，你慢慢猜先。', { no: nextNo() }), signal));
  await flush();
  await collect(engine.respond(turnOf('我说的是你买菜钱。', { no: nextNo() }), signal));
  await flush();

  // 任务 1：没有整句 PCM，只负责占住工人。
  await collect(engine.respond(turnOf('帮我查一下天气', { no: nextNo() }), signal));
  await waitFor(() => dsh.blockers.length === 1, '任务 1 开跑');

  // 任务 2：带整句 PCM，因工人忙而排队。
  await collect(engine.respond(turnOf('帮我查一下黎曼猜想', {
    no: nextNo(),
    utterancePcm: PCM,
  }), signal));
  await flush();
  assert.equal(contexts.length, 0, '任务 2 在排队期间不得提前精转');

  if (lateDialog) {
    await collect(engine.respond(turnOf(FINAL_SENTENCE, { no: nextNo() }), signal));
    await flush();
    assert.equal(contexts.length, 0, '排队期间的新对话不得触发任务 2 精转');
  }

  const blocker = must(dsh.blockers[0], '任务 1 应被阻塞');
  blocker.resolve({ text: '明天晴', speech: '明天晴' });
  await waitFor(
    () => contexts.length === 1 && dsh.calls.some((call) => call.text === '帮我查一下黎曼猜想'),
    '任务 2 精转并进入 dsh',
  );

  const task2 = must(
    dsh.calls.find((call) => call.text === '帮我查一下黎曼猜想'),
    '任务 2 应交给 dsh',
  );
  const context = must(contexts[0], '任务 2 应向精转器传 context');
  await flush();
  host.dispose();
  return { context, note: task2.note ?? '' };
}

test('派发时刻冻结 asrContext：排队期间新增误听不改写精转，dsh 注记仍独立带历史', async () => {
  const withLateDialog = await runS8Scenario(true);
  const withoutLateDialog = await runS8Scenario(false);

  assert.equal(
    withLateDialog.context,
    withoutLateDialog.context,
    '排队期间新增的前台对话不得改写派发时冻结的 asrContext',
  );
  for (const verified of ['DeepSeek', '黎曼猜想']) {
    assert.ok(
      withLateDialog.context.includes(verified),
      `冻结上下文缺少已确认热词或已核实实体 ${verified}：${withLateDialog.context}`,
    );
  }
  for (const leaked of [
    '你慢慢猜先',
    '弥漫拆迁',
    '买菜钱',
    '【最近前台对话',
    '用户：',
    '米馍：',
  ]) {
    assert.equal(
      withLateDialog.context.includes(leaked),
      false,
      `精转上下文不得泄漏未纠错内容或对话模板：${leaked}`,
    );
  }

  assert.ok(
    withLateDialog.note.includes('【最近前台对话'),
    `dsh 注记缺少前台对话模板：${withLateDialog.note}`,
  );
  assert.ok(
    withLateDialog.note.includes('用户：你去查一下，你慢慢猜先。'),
    'dsh 注记应独立保留历史误听原话',
  );
  assert.ok(withLateDialog.note.includes('米馍：'), 'dsh 注记应保留助手行');
});

test('buildAsrConfirmPrompt 用中文口语列出双候选并要求不得调用工具', () => {
  const prompt = buildAsrConfirmPrompt(FINAL_SENTENCE, PRE_COMMIT_PARTIAL);

  assert.ok(prompt.trim().length > 0, '确认提示不能是空串');
  assert.match(prompt, /弥漫拆迁/u, '确认提示必须包含定稿候选');
  assert.match(prompt, /黎曼猜想/u, '确认提示必须包含预提交候选');
  assert.match(
    prompt,
    /(不要|禁止|不得|切勿|严禁|不许|不准)[^。\n]{0,12}(调用|使用|调)[^。\n]{0,6}工具/u,
    '确认提示必须禁止调用工具',
  );
  assert.match(prompt, /(确认|核对|问一下|问问|问哥|哪一个|哪一版|还是|听岔)/u, '应是让 Omni 向用户确认的口语提示');
});

test('decideLiveTurn 只在原本直答时分流 confirm_asr，不误拦其它路由', () => {
  const direct: LiveTurnFacts = {
    text: '今天心情不错',
    hasImage: false,
    cancelActive: false,
    photoHandOff: false,
    laneCanAnswer: true,
    willServe: true,
    canTryText: false,
  };
  assert.equal(decideLiveTurn(direct), 'live_direct');
  assert.equal(decideLiveTurn({ ...direct, hasAsrDivergence: true }), 'confirm_asr');

  const cases: ReadonlyArray<{ facts: LiveTurnFacts; expected: string }> = [
    {
      facts: {
        ...direct,
        text: '帮我查一下今天的天气',
      },
      expected: 'live_with_bg_guard',
    },
    {
      facts: {
        ...direct,
        text: '这是什么',
        hasImage: true,
        photoHandOff: true,
      },
      expected: 'photo_delegate',
    },
    {
      facts: {
        ...direct,
        text: '现在几点了',
        laneCanAnswer: true,
      },
      expected: 'clock_override',
    },
    {
      facts: {
        ...direct,
        text: '别查了',
        cancelActive: true,
      },
      expected: 'cancel_bg',
    },
    {
      facts: {
        ...direct,
        text: '帮我查一下今天的天气',
        willServe: false,
        canTryText: false,
      },
      expected: 'fallback_dsh',
    },
  ];
  for (const item of cases) {
    assert.equal(decideLiveTurn(item.facts), item.expected);
    assert.equal(
      decideLiveTurn({ ...item.facts, hasAsrDivergence: true }),
      item.expected,
      `${item.expected} 不得被 ASR 分歧误拦`,
    );
  }
});

function divergenceCandidate(): AsrCommitCandidate {
  return {
    commitSeq: asCommitSeq(5),
    preCommitPartial: PRE_COMMIT_PARTIAL,
    stableAtMs: 60132,
    finalSentence: FINAL_SENTENCE,
    editRatio: 0.5,
  };
}

/**
 * 原本由 Omni 直答的闲聊/陈述句，若存在同 `commitSeq` 显著分歧，必须丢弃推测
 * 音频并先向用户口语确认，既不直放推测音频也不静默替换成未经验证的 partial。
 */
test('Omni 直答遇同 commitSeq 分歧：丢弃推测音频，改用确认提示问用户', async () => {
  const directFinal = '我最近在看弥漫拆迁。';
  const directPreCommit = '我最近在看黎曼猜想。';
  const directCandidate: AsrCommitCandidate = {
    commitSeq: asCommitSeq(5),
    preCommitPartial: directPreCommit,
    stableAtMs: 60132,
    finalSentence: directFinal,
    editRatio: 0.5,
  };
  const dsh = fakeDsh();
  const lane = fakeLane({
    answer: () => audioAnswer([SPECULATIVE_PCM], '黎曼猜想是数学难题。'),
    queuedResult: () => audioAnswer([CONFIRM_PCM], '是黎曼猜想还是弥漫拆迁？'),
  });
  const host = orch(dsh.agent, lane);
  const events = await collect(host.toEngine().respond(turnOf(directFinal, {
    no: 1,
    ticket: { no: asTurnNo(1), gen: asTurnGen(1) },
    asrCandidates: [directCandidate],
  }), new AbortController().signal));

  assert.ok(lane.discards >= 1, '推测直答音频必须被丢弃');
  assert.equal(lane.speaks.length, 1, '应通过 Omni 自己的嗓子发起确认');
  assert.equal(
    must(lane.speaks[0], '确认提示').prompt,
    buildAsrConfirmPrompt(directFinal, directPreCommit),
    '确认提示必须由定稿与同 commitSeq 的预提交候选构造',
  );
  assert.deepEqual(audioOf(events), [CONFIRM_PCM], '只放确认提示的音频');
  assert.equal(
    audioOf(events).some((pcm) => pcm.equals(SPECULATIVE_PCM)),
    false,
    '绝不把未验证 partial 的推测音频直接放出去',
  );
  assert.equal(dsh.calls.length, 0, '有可用车道时不得静默改走 dsh');
  assert.equal(doneOf(events).speech, '是黎曼猜想还是弥漫拆迁？');
  host.dispose();
});

test('委派 dsh 遇同 commitSeq 分歧：主查询保持定稿，注记附双候选且不用旧复核字面量', async () => {
  const text = '帮我查一下，我说的是弥漫拆迁。';
  const dsh = fakeDsh();
  const lane = fakeLane({
    answer: () => audioAnswer([PCM], '我查查。', {
      reason: 'delegate',
      text: '查一下弥漫拆迁的来历',
    }),
  });
  const host = orch(dsh.agent, lane);
  await collect(host.toEngine().respond(turnOf(text, {
    no: 1,
    asrCandidates: [divergenceCandidate()],
  }), new AbortController().signal));
  await flush();

  assert.equal(dsh.calls.length, 1);
  const call = must(dsh.calls[0], 'dsh 委派');
  assert.equal(call.text, text, 'tool_call 的主查询必须是定稿，不能被 partial 替换');
  const note = call.note ?? '';
  assert.ok(note.includes(PRE_COMMIT_HEADER), `注记缺少流式预提交候选段：${note}`);
  assert.ok(note.includes(PRE_COMMIT_PARTIAL), '注记必须列出同 commitSeq 的预提交候选');
  assert.ok(note.includes(FINAL_SENTENCE), '注记必须列出同 commitSeq 的定稿');
  assert.equal(note.includes(DISABLED_REVIEW_HEADER), false, '不得使用已禁用的听岔复核字面量');
  host.dispose();
});

test('fallback_dsh 遇同 commitSeq 分歧：同样带双候选，主查询保持定稿', async () => {
  const dsh = fakeDsh();
  const host = orch(dsh.agent, null);
  await collect(host.toEngine().respond(turnOf(FINAL_SENTENCE, {
    no: 2,
    asrCandidates: [divergenceCandidate()],
  }), new AbortController().signal));
  await flush();

  assert.equal(dsh.calls.length, 1);
  const call = must(dsh.calls[0], 'dsh 兜底');
  assert.equal(call.text, FINAL_SENTENCE);
  const note = call.note ?? '';
  assert.ok(note.includes(PRE_COMMIT_HEADER), `兜底注记缺少流式预提交候选段：${note}`);
  assert.ok(note.includes(PRE_COMMIT_PARTIAL));
  assert.ok(note.includes(FINAL_SENTENCE));
  assert.equal(note.includes(DISABLED_REVIEW_HEADER), false);
  host.dispose();
});

test('无分歧候选时直答正常放音，委派注记不出现预提交候选段', async () => {
  const dsh = fakeDsh();
  const lane = fakeLane({ answer: () => audioAnswer([PCM], '是啊。') });
  const host = orch(dsh.agent, lane);
  const engine = host.toEngine();
  const signal = new AbortController().signal;

  const first = await collect(engine.respond(turnOf('今天心情不错', { no: 1 }), signal));
  assert.deepEqual(audioOf(first), [PCM]);
  assert.equal(lane.claims, 1);
  assert.equal(lane.discards, 0);
  assert.equal(lane.speaks.length, 0, '无分歧时不得排确认提示');
  assert.equal(dsh.calls.length, 0);

  const second = await collect(engine.respond(turnOf('今天心情也不错', {
    no: 2,
    asrCandidates: [],
  }), signal));
  assert.deepEqual(audioOf(second), [PCM]);
  assert.equal(lane.claims, 2);
  assert.equal(lane.discards, 0);
  assert.equal(lane.speaks.length, 0, '空候选列表等同于无分歧');
  assert.equal(dsh.calls.length, 0);

  const delegateLane = fakeLane({
    answer: () => audioAnswer([PCM], '我查查。', {
      reason: 'delegate',
      text: '查一下明天的天气',
    }),
  });
  const delegatedHost = orch(dsh.agent, delegateLane);
  await collect(delegatedHost.toEngine().respond(
    turnOf('帮我查一下明天的天气', { no: 3 }),
    signal,
  ));
  await flush();
  assert.equal(dsh.calls.length, 1);
  const note = must(dsh.calls[0], '无分歧委派').note ?? '';
  assert.equal(note.includes(PRE_COMMIT_HEADER), false, '无分歧时不得带预提交候选段');
  assert.equal(note.includes(DISABLED_REVIEW_HEADER), false);

  host.dispose();
  delegatedHost.dispose();
});
