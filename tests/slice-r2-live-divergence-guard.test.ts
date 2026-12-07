import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { EVENTS } from '../src/events.ts';
import { DELEGATE_TOOL } from '../src/omni/protocol.ts';
import { LIVE_BACKEND_TASK_DIRECTIVE, buildAsrConfirmPrompt } from '../src/persona.ts';
import * as liveOrchModule from '../src/pipelines/live-orchestrator.ts';
import type { LiveTurnFacts } from '../src/pipelines/live-orchestrator.ts';
import type { LiveSessionEvent } from '../src/pipelines/live-session-store.ts';
import type { AgentAudioAnswer, AgentProvider, AgentReplyView, AnnounceMeta } from '../src/providers.ts';
import { isActionRequest, needsBackendVerification } from '../src/turn-router.ts';
import type { AsrCommitCandidate } from '../src/voice/asr-commit-history.ts';

const { LiveOrchestrator, decideLiveTurn } = liveOrchModule;
const SAMPLE_RATE = 24_000;
const CONFIRM_PCM = Buffer.from([7, 7, 7, 7]);
const ACK_PCM = Buffer.from([1, 2, 3, 4]);
const FABRICATED_PCM = Buffer.alloc(SAMPLE_RATE * 2, 9);
const ACK_TEXT = '好，我查查。';
const BACKEND_RESULT = '核对结果已经查到了。';

const FINAL = '我最近在看弥漫拆迁。';
const PARTIAL = '我最近在看黎曼猜想。';
const FIRST_SENTENCE = '今天先聊聊这个。';
const SECOND_SENTENCE = '另外多米尼克在老版和新版动画里的声优是谁？';
const MERGED = FIRST_SENTENCE + SECOND_SENTENCE;
const SW_6 = '帮我按顺序核对阿索卡的 5 项冷门考据：最初借鉴的角色和原型电影、'
  + '在哪儿帮谁翻译过伍基语、摩尔在曼达洛的真正目标、帮雷克斯取芯片用了几台机器人、'
  + '以及费洛尼在第 7 季客串配音了哪台机器人。';
const DIRECT_FACTS: LiveTurnFacts = {
  text: FINAL,
  hasImage: false,
  cancelActive: false,
  photoHandOff: true,
  laneCanAnswer: true,
  willServe: true,
  canTryText: false,
};

function candidate(seq: number, finalSentence: string, preCommitPartial: string): AsrCommitCandidate {
  return { commitSeq: asCommitSeq(seq), stableAtMs: seq * 100, finalSentence, preCommitPartial, editRatio: 0.5 };
}

const DIRECT_CANDIDATE = candidate(5, FINAL, PARTIAL);
const MERGED_CANDIDATES = [
  candidate(5, FIRST_SENTENCE, '今天先聊聊折戟。'),
  candidate(6, SECOND_SENTENCE, '另外多米尼克的动画声优叫什么？'),
] as const;

function turnOf(text: string, asrCandidates?: readonly AsrCommitCandidate[]): TurnInput {
  return { no: asTurnNo(1), baseCommitSeq: asCommitSeq(4), startedAtMs: 0, hasImage: false, text, asrCandidates };
}

function audioAnswer(chunks: readonly Buffer[], transcript: string): AgentAudioAnswer {
  return {
    sampleRate: SAMPLE_RATE,
    transcript: () => transcript,
    delegateReason: () => null,
    chunks: (async function* () { yield* chunks; })(),
  };
}

function fakeLane(opts: {
  readonly queuedResult?: () => AgentAudioAnswer;
  readonly answer?: () => AgentAudioAnswer;
} = {}) {
  const speaks: Array<{ prompt: string; kind?: 'ack' | 'announce'; query?: string }> = [];
  const lane = {
    speaks,
    claims: 0,
    discards: 0,
    willServe: () => true,
    canSpeakBackground: () => true,
    claim() {
      lane.claims += 1;
      return opts.answer?.() ?? audioAnswer([FABRICATED_PCM], '这是未经核实的直答。');
    },
    discard() {
      lane.discards += 1;
    },
    enqueueSpeech(prompt, meta) {
      speaks.push({ prompt, kind: meta?.kind, query: meta?.query });
      return opts.queuedResult?.() ?? audioAnswer([ACK_PCM], ACK_TEXT);
    },
  } satisfies LiveAudioLane & { speaks: typeof speaks; claims: number; discards: number };
  return lane;
}

interface ReplyCall {
  readonly text: string;
  readonly note?: string;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function liveFixture(t: TestContext, lane: LiveAudioLane | null) {
  const calls: ReplyCall[] = [];
  const decisions: unknown[] = [];
  const started = deferred<ReplyCall>();
  const reply = deferred<AgentReplyView>();
  const announced = deferred<{ speech: string; meta?: AnnounceMeta }>();
  const release = () => reply.resolve({ text: BACKEND_RESULT, speech: BACKEND_RESULT });
  const dsh: AgentProvider = {
    name: 'dsh',
    sessionId: 'slice-r2',
    reply(text, _image, note) {
      const call = { text, note };
      calls.push(call);
      started.resolve(call);
      return reply.promise;
    },
  };
  const host = new LiveOrchestrator({
    inner: dsh,
    now: () => 0,
    audit(name, data) {
      if (name === EVENTS.agentLane) decisions.push(data.decision);
    },
  });
  if (lane !== null) host.attachAudioLane(lane);
  host.setAnnouncer((speech, _emotion, meta) => announced.resolve({ speech, meta }));
  t.after(() => {
    host.dispose();
    release();
  });
  const engine = host.toEngine();
  const respond = (turn: TurnInput) => collect(engine.respond(turn, new AbortController().signal));
  return { host, calls, decisions, respond, started: started.promise, announced: announced.promise, release };
}

async function collect(source: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function audioOf(events: readonly EngineEvent[]): Buffer[] {
  return events.flatMap((event) => event.type === 'audio' ? [event.pcm] : []);
}

async function withinDeadline<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({ message })), 1_000);
    });
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function assertCandidateNote(note: string, candidates: readonly AsrCommitCandidate[]): void {
  assert.match(note, /【流式预提交候选】/u);
  for (const { commitSeq, finalSentence, preCommitPartial } of candidates) {
    const line = note.split('\n').find((part) => part.includes(`commit#${commitSeq}：`));
    assert.ok(line !== undefined, `注记缺少 commit#${commitSeq}`);
    assert.ok(line.includes(`预提交「${preCommitPartial}」`), `commit#${commitSeq} 缺少预提交候选`);
    assert.ok(line.includes(`定稿「${finalSentence}」`), `commit#${commitSeq} 缺少定稿候选`);
  }
}

for (const [label, transcript] of [['空文本', ''], ['带文本', '哥，是让我核对一下吗？']] as const) {
  test(`S2.1 零字节确认（${label}）先完成前台，再接收后台播报`, async (t) => {
    const lane = fakeLane({ queuedResult: () => audioAnswer([], transcript) });
    const live = liveFixture(t, lane);
    const reducerInput = live.host as unknown as { apply(event: LiveSessionEvent): void };
    const apply = t.mock.method(reducerInput, 'apply');

    const events = await withinDeadline(
      live.respond(turnOf(FINAL, [DIRECT_CANDIDATE])),
      'dsh.reply 尚未释放，零字节确认也必须立即结束前台',
    );
    assert.deepEqual(live.decisions, ['confirm_asr']);
    assert.equal(lane.speaks[0]?.prompt, buildAsrConfirmPrompt(FINAL, PARTIAL));
    assert.deepEqual(audioOf(events), []);
    assert.equal(
      events.some((event) => event.type === 'text'),
      false,
      '零字节确认不应在前台事件流泄漏澄清文本',
    );
    assert.deepEqual(events.at(-1), { type: 'done', fullText: '', speech: '' });

    const call = await withinDeadline(live.started, '零字节确认必须派发 dsh 后台任务');
    assert.equal(call.text, FINAL);
    const note = call.note ?? '';
    assertCandidateNote(note, [DIRECT_CANDIDATE]);
    assert.ok(note.includes(LIVE_BACKEND_TASK_DIRECTIVE));
    assert.match(note, /【执行纪律】/u);
    const guarded = apply.mock.calls.map(({ arguments: [event] }) => event)
      .find((event) => event.type === 'turn.early_guarded');
    assert.ok(guarded, '后台任务必须记入 turn.early_guarded');
    assert.equal(guarded.rawAsr, FINAL);
    assert.equal(guarded.query, FINAL);

    live.release();
    const announcement = await withinDeadline(live.announced, 'dsh 完成后必须交给播报回调');
    assert.equal(announcement.speech, BACKEND_RESULT);
    assert.equal(announcement.meta?.taskId, guarded.taskId);
    assert.deepEqual(live.calls, [call]);
  });
}

test('S2.1 守护：有确认 PCM 时只播确认，dsh 零调用', async (t) => {
  const transcript = '哥，说的是黎曼猜想还是弥漫拆迁？';
  const lane = fakeLane({ queuedResult: () => audioAnswer([CONFIRM_PCM], transcript) });
  const live = liveFixture(t, lane);
  const events = await withinDeadline(live.respond(turnOf(FINAL, [DIRECT_CANDIDATE])), '确认轮应结束');

  assert.deepEqual(live.decisions, ['confirm_asr']);
  assert.ok(lane.discards > 0, '推测直答应被丢弃');
  assert.deepEqual(lane.speaks, [{ prompt: buildAsrConfirmPrompt(FINAL, PARTIAL), kind: 'ack', query: FINAL }]);
  assert.deepEqual(audioOf(events), [CONFIRM_PCM]);
  assert.deepEqual(events.at(-1), { type: 'done', fullText: transcript, speech: transcript });
  assert.deepEqual(live.calls, []);
});

const unavailableLane: LiveAudioLane = {
  ...fakeLane(),
  willServe: () => false,
  canSpeakBackground: () => false,
  answerFromText: () => null,
};
for (const [label, lane, decision] of [
  ['无车道', null, 'fallback_dsh'],
  ['确认车道无法发声', unavailableLane, 'confirm_asr'],
] as const) {
  test(`S2.1 守护：${label}时仍同步兜底并保留双候选`, async (t) => {
    const live = liveFixture(t, lane);
    const pending = live.respond(turnOf(FINAL, [DIRECT_CANDIDATE]));
    const call = await withinDeadline(live.started, '兜底应调用 dsh');
    assert.equal(call.text, FINAL);
    assertCandidateNote(call.note ?? '', [DIRECT_CANDIDATE]);
    live.release();

    const events = await withinDeadline(pending, 'dsh 释放后兜底轮应结束');
    assert.deepEqual(live.decisions, [decision]);
    assert.ok(events.some((event) => event.type === 'meta' && event.path === 'dsh' && !event.nonBlocking));
    assert.deepEqual(events.at(-1), { type: 'done', fullText: BACKEND_RESULT, speech: BACKEND_RESULT });
    assert.deepEqual(live.calls, [call]);
  });
}

test('S2.2 shouldConfirmAsrDivergence 只确认覆盖本轮的单句单候选', () => {
  const shouldConfirm: unknown = Reflect.get(liveOrchModule, 'shouldConfirmAsrDivergence');
  assert.ok(typeof shouldConfirm === 'function', '应导出 shouldConfirmAsrDivergence');
  const cases: ReadonlyArray<{
    label: string;
    text: string;
    candidates: readonly AsrCommitCandidate[] | undefined;
    expected: boolean;
  }> = [
    { label: '单候选覆盖整句', text: FINAL, candidates: [DIRECT_CANDIDATE], expected: true },
    { label: '没有候选', text: FINAL, candidates: undefined, expected: false },
    { label: '空候选列表', text: FINAL, candidates: [], expected: false },
    {
      label: '同一单句有两个候选', text: FINAL,
      candidates: [DIRECT_CANDIDATE, candidate(6, FINAL, '我最近在看一般猜想。')], expected: false,
    },
    {
      label: '单候选覆盖两句，仍不能确认', text: MERGED,
      candidates: [candidate(5, MERGED, FIRST_SENTENCE + '另外多米尼克的声优叫什么？')], expected: false,
    },
    { label: '候选只覆盖合并轮第一句', text: MERGED, candidates: [MERGED_CANDIDATES[0]], expected: false },
    {
      label: '单句里候选只覆盖四成', text: '周末一起去逛博物馆吧。',
      candidates: [candidate(5, '周末一起。', '周末一起吃。')], expected: false,
    },
    {
      label: '去掉标点空格后覆盖率刚好六成', text: '周末，一起 去逛博物馆吧！',
      candidates: [candidate(5, '周末一起去逛。', '周末一起去吃。')], expected: true,
    },
    {
      label: '短应声不构成第二个实质句', text: `好！${FINAL}`,
      candidates: [DIRECT_CANDIDATE], expected: true,
    },
  ];
  for (const { label, text, candidates, expected } of cases) {
    assert.equal(shouldConfirm(text, candidates), expected, label);
  }
});

test('S2.2 守护：decideLiveTurn 仍确认普通单句分歧', () => {
  assert.equal(decideLiveTurn(DIRECT_FACTS), 'live_direct');
  assert.equal(decideLiveTurn({ ...DIRECT_FACTS, hasAsrDivergence: true }), 'confirm_asr');
});

test('S2.2 decideLiveTurn 守卫合并分歧', () => {
  const multi = { ...DIRECT_FACTS, hasMultiSentenceDivergence: true };
  assert.equal(decideLiveTurn(multi), 'live_with_bg_guard');
  assert.equal(decideLiveTurn({ ...multi, willServe: false, canTryText: true }), 'live_with_bg_guard');
});

async function assertGuardedTurn(t: TestContext, turn: TurnInput, fabricatedChunks: readonly Buffer[]) {
  const lane = fakeLane({ answer: () => audioAnswer(fabricatedChunks, '这里是一段编造的考据。') });
  const live = liveFixture(t, lane);
  const events = await withinDeadline(live.respond(turn), '守卫轮必须在 dsh 释放前结束前台');
  const audio = audioOf(events);

  assert.ok(!audio.some((pcm) => pcm.equals(FABRICATED_PCM)), '首块编造 PCM 也不得外放');
  assert.deepEqual(live.decisions, ['live_with_bg_guard', 'guard_intercept']);
  assert.equal(lane.claims, 1, 'Omni 已认领了准备直出的回复');
  assert.ok(lane.discards > 0, '未核实的 Omni 回复应被丢弃');
  assert.deepEqual(audio, [ACK_PCM], '前台只播短应声');
  assert.deepEqual(events.at(-1), { type: 'done', fullText: ACK_TEXT, speech: ACK_TEXT });
  const call = await withinDeadline(live.started, '拦截后必须派后台任务');
  assert.equal(call.text, turn.text, '后台主查询必须保留定稿全文');
  assert.deepEqual(live.calls, [call]);
  return call;
}

for (const candidates of [[MERGED_CANDIDATES[0]], MERGED_CANDIDATES]) {
  test(`S2.2 合并轮的全文和 ${candidates.length} 条候选都进入后台`, async (t) => {
    assert.equal(decideLiveTurn({ ...DIRECT_FACTS, text: MERGED }), 'live_direct');
    const call = await assertGuardedTurn(t, turnOf(MERGED, candidates), [FABRICATED_PCM]);
    assertCandidateNote(call.note ?? '', candidates);
  });
}

test('S2.3 isActionRequest 识别核对指令', () => {
  const requests = [
    '帮我核对一下战舰坠毁几年后维德才去拾起她的主光剑。',
    SW_6,
    '帮我按顺序核对鲁宾斯基的 5 项冷门考据：老版和新版动画声优、费沙陷落的精确月日及之后的归属、'
      + '被捕的月日和事件代号、多敏尼克被拘留时长、以及他自尽的精确月日和火势天数。',
    '帮我按顺序核对桌面版正义之怒的五项资料：阿瑞露何时试图越狱以及为何败露、'
      + '电子游戏合并了哪两名反派及桌面版是否赐神话、第 4 卷两位合著者、'
      + '第 5 卷作者及哪位领主掳走传令官、以及第 6 卷终战核心强敌。',
    '顺便查查私生子鲁伯特的声优',
    '逐项核对这几条信息',
  ];
  assert.deepEqual(requests.filter((text) => !isActionRequest(text)), [], '以下核对指令必须命中');
});

test('S2.3 isActionRequest 守护叙述、过去时陈述、闲聊与进度询问', () => {
  for (const text of [
    '电影里主角核对了一下名单那段真紧张',
    '我昨天已经核对了一下账单了',
    '你看过星球大战没？',
    '查好没？',
  ]) assert.equal(isActionRequest(text), false, text);
});

test('S2.3 needsBackendVerification 识别资料清单', () => {
  const requests = [
    '按顺序核对这五项冷门考据',
    '帮我核对这 5 项冷门档案',
    '逐条查证这几项资料',
  ];
  assert.deepEqual(requests.filter((text) => !needsBackendVerification(text)), [], '以下清单必须交后台核实');
});

test('S2.3 needsBackendVerification 守护普通闲聊、常识和进度询问', () => {
  for (const text of [
    '你好呀', '讲个笑话', '你看过星球大战没？', '水在标准大气压下多少度沸腾？',
    '他还写过哪些作品？', '今天写代码好累', '查好没？', '还没好吗？',
  ]) assert.equal(needsBackendVerification(text), false, text);
});

test('S2.3 sw-6 拦住 45 秒未委派考据的首块 PCM 并异步转交 dsh', async (t) => {
  const fabricatedChunks = Array.from({ length: 45 }, () => FABRICATED_PCM);
  await assertGuardedTurn(t, turnOf(SW_6), fabricatedChunks);
});

test('S2.3 委派工具描述明确覆盖多项考据或核对清单', () => {
  const multiItem = /[逐分][个项条]|按顺序|分别|多[个项条]|[几数两三四五六七八九十0-9]+\s*[项条]|清单|列表/u;
  const verification = /考[据证]|核[对实查验]|查[证验]|调研|研究/u;
  assert.ok(
    DELEGATE_TOOL.description.split(/[。！？；.!?;\n]/u)
      .some((clause) => multiItem.test(clause) && verification.test(clause)),
    'delegate 描述应把多项资料考据或核对清单列入委派范围',
  );
});
