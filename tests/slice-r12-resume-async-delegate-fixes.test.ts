import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type { LiveSessionEvent } from '../src/pipelines/live-session-store.ts';
import { computeSpeechResidue } from '../src/speech-residue.ts';
import type { AgentAudioAnswer } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import type { AskResult, JsonRpcNotice } from '../src/session/types.ts';
import { TurnRouter } from '../src/session/turn-router.ts';

const TURN = { ticket: { no: asTurnNo(7), gen: asTurnGen(2), baseCommitSeq: asCommitSeq(13) } };

function askResult(text: string, extra: Partial<AskResult> = {}): AskResult {
  return {
    text,
    sessionId: 'r12-session',
    usage: null,
    durationMs: 1,
    resumed: true,
    toolReceipts: [],
    ...extra,
  };
}

function makeVoice(t: TestContext, ...results: AskResult[]) {
  const session = new DshSession({ workDir: '.' });
  const pending = [...results];
  const ask = t.mock.method(session, 'ask', async (..._args: Parameters<DshSession['ask']>) => {
    const result = pending.shift();
    assert.ok(result, '本轮调用次数超过夹具提供的结果');
    return result;
  });
  const agent = new VoiceAgent(session);
  t.after(() => {
    agent.dispose();
    session.stop();
  });
  return { agent, ask };
}

test('S12.1 bare async with canonical prefix retries and preserves metadata', async (t) => {
  const canonical = '[原意: 帮我查一下战舰坠毁几年后恢复了航线]';
  const { agent, ask } = makeVoice(
    t,
    askResult(`${canonical}\n\n[ASYNC]`),
    askResult(`${canonical}\n[开心][ASYNC]`, {
      asyncTargetId: 'research-job',
      asyncChildId: 'child-r12',
      asyncParentSessionId: 'r12-session',
      asyncKind: 'job',
      asyncDispatches: [{ targetId: 'research-job', childId: 'child-r12', kind: 'job' }],
    }),
  );

  const reply = await agent.reply('帮我查一下战舰坠毁几年后恢复了航线', undefined, undefined, TURN);
  assert.equal(ask.mock.callCount(), 2);
  const retryPrompt = ask.mock.calls[1]?.arguments[0];
  assert.equal(typeof retryPrompt, 'string');
  assert.match(retryPrompt as string, /\[ASYNC\]/u);
  assert.match(retryPrompt as string, /(?:工具|subagent)/u);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.speech, '');
  assert.equal(reply.text, '');
  assert.equal(reply.emotion, 'happy');
  assert.equal(reply.asyncTargetId, 'research-job');
  assert.equal(reply.asyncChildId, 'child-r12');
  assert.equal(reply.asyncParentSessionId, 'r12-session');
  assert.equal(reply.asyncKind, 'job');
  assert.deepEqual(reply.asyncDispatches, [{ targetId: 'research-job', childId: 'child-r12', kind: 'job' }]);
});

test('S12.1 bare async correction that remains bare fails closed silently', async (t) => {
  const { agent, ask } = makeVoice(
    t,
    askResult('[原意: 查一下战舰坠毁几年后]\n[ASYNC]'),
    askResult('[原意: 查一下战舰坠毁几年后]\n[ASYNC]'),
  );
  const reply = await agent.reply('查一下战舰坠毁几年后', undefined, undefined, TURN);
  assert.equal(ask.mock.callCount(), 2);
  const retryPrompt = ask.mock.calls[1]?.arguments[0];
  assert.equal(typeof retryPrompt, 'string');
  assert.match(retryPrompt as string, /\[ASYNC\]/u);
  assert.deepEqual({
    text: reply.text,
    speech: reply.speech,
    asyncDispatched: reply.asyncDispatched,
    emotion: reply.emotion,
  }, { text: '', speech: '', asyncDispatched: true, emotion: 'calm' });
});

for (const [label, text, emotion] of [
  ['emotion before canonical', '[开心][原意: 查一下战舰坠毁几年后]\n[ASYNC]', 'happy'],
  ['canonical before emotion', '[原意: 查一下战舰坠毁几年后][平静][ASYNC]', 'calm'],
] as const) {
  test(`S12.1 ${label} bare async retries before speech`, async (t) => {
    const { agent, ask } = makeVoice(
      t,
      askResult(text),
      askResult(text, { asyncTargetId: 'observed-job', asyncKind: 'job' }),
    );
    const reply = await agent.reply('查一下战舰坠毁几年后', undefined, undefined, TURN);
    assert.equal(ask.mock.callCount(), 2);
    const retryPrompt = ask.mock.calls[1]?.arguments[0];
    assert.equal(typeof retryPrompt, 'string');
    assert.match(retryPrompt as string, /\[ASYNC\]/u);
    assert.equal(reply.asyncDispatched, true);
    assert.equal(reply.speech, '');
    assert.equal(reply.emotion, emotion);
    assert.equal(reply.asyncTargetId, 'observed-job');
    assert.equal(reply.asyncKind, 'job');
  });

  for (const [evidenceLabel, evidence] of [
    ['observed target', {
      asyncTargetId: 'observed-job',
      asyncChildId: 'child-r12',
      asyncParentSessionId: 'r12-session',
      asyncKind: 'job',
      asyncDispatches: [{ targetId: 'observed-job', childId: 'child-r12', kind: 'job' }],
    }],
    ['tool receipt', { toolReceipts: [{ name: 'subagent', resultObserved: true }] }],
  ] as const) {
    test(`S12.1 ${label} with ${evidenceLabel} settles as async`, async (t) => {
      const { agent, ask } = makeVoice(t, askResult(text, evidence));
      const reply = await agent.reply('查一下战舰坠毁几年后', undefined, undefined, TURN);
      assert.equal(ask.mock.callCount(), 1);
      assert.equal(reply.asyncDispatched, true);
      assert.equal(reply.text, '');
      assert.equal(reply.speech, '');
      assert.equal(reply.emotion, emotion);
      for (const [key, value] of Object.entries(evidence)) {
        assert.deepEqual(reply[key as keyof AskResult], value, key);
      }
    });
  }
}

test('S12.1 tool receipt proves bare async dispatch without retry', async (t) => {
  const { agent, ask } = makeVoice(t, askResult('[原意: 查一下]\n[ASYNC]', {
    toolReceipts: [{ name: 'subagent', resultObserved: true }],
  }));
  const reply = await agent.reply('查一下', undefined, undefined, TURN);
  assert.equal(ask.mock.callCount(), 1);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.speech, '');
  assert.deepEqual(reply.toolReceipts, [{ name: 'subagent', resultObserved: true }]);
});

test('S12.1 canonical prefix remains on an ordinary answer', async (t) => {
  const canonical = '[原意: 北京今天会不会下雨]';
  const { agent, ask } = makeVoice(t, askResult(`[开心]${canonical}\n正常事实回答`));
  const reply = await agent.reply('北京今天会不会下雨', undefined, undefined, TURN);
  assert.equal(ask.mock.callCount(), 1);
  assert.equal(reply.emotion, 'happy');
  assert.ok(reply.speech.startsWith(`${canonical}\n`));
  assert.ok(reply.speech.endsWith('正常事实回答'));
});

const MAIN_SESSION = 'r12-router-session';

function routerHarness(t: TestContext) {
  const session = new DshSession({ workDir: '.' });
  const internal = session as unknown as {
    openSessionId: string | null;
    handleLine(note: JsonRpcNotice): void;
    router: TurnRouter;
  };
  internal.openSessionId = MAIN_SESSION;
  t.after(() => session.stop());
  const send = (seq: number, type: string, data: Record<string, unknown>) => {
    internal.handleLine({ method: 'session.event', params: {
      sessionId: MAIN_SESSION, event: { seq, type, data },
    } });
  };
  return { session, internal, send };
}

test('S12.1 spontaneous async suffix cannot overwrite substantive text', (t) => {
  const h = routerHarness(t);
  h.internal.handleLine({ method: 'session.status', params: { sessionId: MAIN_SESSION, status: 'running' } });
  h.send(1, 'turn/start', { turn: 1 });
  h.send(2, 'assistant/message', {
    turn: 1,
    message: { content: [{ type: 'text', text: '第一项核对结果已经确认。' }] },
  });
  h.send(3, 'assistant/message', {
    turn: 1,
    message: { content: [{ type: 'text', text: '[原意: 核对第一项]\n[ASYNC]' }] },
  });
  assert.equal(h.internal.router.view().assistantText, '第一项核对结果已经确认。');
});

test('S12.1 guarded foreground async suffix cannot overwrite after host notice', (t) => {
  const router = new TurnRouter();
  void router.armForeground(TURN.ticket, '查询任务');
  router.noteTurnStart(7);
  router.acceptAssistantText({ turn: 7 }, '第一项核对结果已经确认。');
  router.observeAnnouncementSource({
    type: 'user/message',
    data: { turn: 7, source: { kind: 'agent-message', senderSessionId: 'child-r12' } },
  }, MAIN_SESSION, MAIN_SESSION);
  router.acceptAssistantText({ turn: 7 }, '[原意: 查询任务]\n[ASYNC]');
  assert.equal(router.view().assistantText, '第一项核对结果已经确认。');
});

const SW6_FULL = '五项按序结论：\n一，阿索卡最初借鉴的是狼女珊，工具直接支撑。\n二，原型电影是1997年的《幽灵公主》，工具直接支撑。\n三，翻译那项：工具只给「在瓦斯卡星帮丘巴卡翻译伍基语」，没有「五机语」，该条无依据、判为没查到。\n四，摩尔在曼达洛的真正目标是设局引阿纳金出来，抢在达斯·西迪厄斯之前除掉他，工具直接支撑。\n五，恢复雷克斯自由意志用了几台机器人：第七季战舰里三台宇航技工机器人，工具直接支撑。';
const SW6_TRANSCRIPT = '阿索卡原型是狼女珊，电影参考了1997年的《幽灵公主》。翻译那项没查到五机语，实际是在瓦斯卡星帮丘巴卡译伍基语。摩尔在曼达洛的目标是引阿纳金出来抢在西迪厄斯前除掉他。恢复雷克斯自由意志用了三台宇航技工机器人。';
const SW7_FULL = '按顺序五项考据：\n一、最初借鉴的角色与原型电影：借鉴狼女珊，原型是一九九七年动画《幽灵公主》。\n二、瓦斯卡星被猎杀时，她现场给丘巴卡做伍基语翻译。\n三、摩尔设局真正目的是引来阿纳金，抢在西迪厄斯之前除掉他。';
const SW7_TRANSCRIPT = '阿索卡借鉴了《幽灵公主》里的珊，在瓦斯卡星给丘巴卡翻译过伍基语。摩尔想引阿纳金去杀西迪厄斯。';
const DR2_FULL = '已按顺序核对完毕，mcpjiojio_dr2_brief 返回如下六条事实：\n凶手先通关最终死亡室，再从八角室取出全套工具。\n官方网络广播于七月十六日开播，比游戏发售早十天。\n主角日向创的声优是高山南，她在第 1 期广播就来做客。';
const DR2_TRANSCRIPT = '哥，凶手先通关最终死亡室，再从八角室取全套工具。官方广播七月十六日开播，比发售早十天。主角日向创声优是高山南，她第1期就来做客。';

test('S12.2 sw-6 residue resumes at item three and retains later items', () => {
  const result = computeSpeechResidue({
    fullText: SW6_FULL,
    transcript: SW6_TRANSCRIPT,
    spokenBytes: 355_200,
    spokenMs: 7_400,
    totalMs: 18_250,
  });
  assert.ok(result.coveredSentenceCount >= 3);
  assert.ok(!result.remainingText.includes('狼女珊'));
  assert.ok(!result.remainingText.includes('幽灵公主'));
  assert.ok(result.remainingText.startsWith('三，翻译那项'));
  assert.equal(result.remainingText, SW6_FULL.slice(SW6_FULL.indexOf('三，翻译那项')).replace(/\n/gu, ''));
});

test('S12.2 sw-7 residue resumes at item two without repeating item one', () => {
  const result = computeSpeechResidue({
    fullText: SW7_FULL,
    transcript: SW7_TRANSCRIPT,
    spokenBytes: 288_000,
    spokenMs: 6_000,
    totalMs: 16_000,
  });
  assert.ok(result.coveredSentenceCount >= 2);
  assert.ok(result.remainingText.startsWith('二、瓦斯卡星'));
  assert.ok(!result.remainingText.includes('狼女珊'));
  assert.ok(!result.remainingText.includes('幽灵公主'));
  assert.equal(result.remainingText, SW7_FULL.slice(SW7_FULL.indexOf('二、瓦斯卡星')).replace(/\n/gu, ''));
});

test('S12.2 dr2-6 residue resumes at the official broadcast item', () => {
  const result = computeSpeechResidue({
    fullText: DR2_FULL,
    transcript: DR2_TRANSCRIPT,
    spokenBytes: 336_000,
    spokenMs: 7_000,
    totalMs: 22_000,
  });
  assert.ok(result.coveredSentenceCount >= 2);
  assert.ok(result.remainingText.startsWith('官方网络广播'));
  assert.ok(!result.remainingText.includes('最终死亡室'));
  assert.equal(result.remainingText, DR2_FULL.slice(DR2_FULL.indexOf('官方网络广播')).replace(/\n/gu, ''));
});

for (const [label, fullText] of [
  ['inline value', '北京海拔：105米。\n上海海拔：4米。'],
  ['attribution colon', '阿索卡配音是艾西莉：\n第二条事实已核实。'],
  ['numbered fact', '第一点，北京海拔105米。\n上海海拔4米。'],
] as const) {
  test(`S12.2 residue guard preserves uncovered ${label} sentence`, () => {
    const result = computeSpeechResidue({
      fullText,
      transcript: fullText.slice(fullText.indexOf('\n') + 1),
      spokenBytes: 48_000,
      spokenMs: 1_000,
    });
    assert.equal(result.coveredSentenceCount, 0);
    assert.equal(result.remainingText, fullText);
  });
}

test('S12.2 residue guard rejects quoted entity with unrelated single bigram', () => {
  const fullText = '《幽灵公主》是一九九七年上映的动画，导演是宫崎骏，主角叫阿席达卡。\n第二条事实已核实。';
  const result = computeSpeechResidue({
    fullText,
    transcript: '刚才提了《幽灵公主》的导演，还没来得及说完。',
    spokenBytes: 144_000,
    spokenMs: 3_000,
    totalMs: 4_500,
  });
  assert.equal(result.coveredSentenceCount, 0);
  assert.equal(result.remainingText, fullText);
});

test('S12.2 residue guard preserves unheard predicate after quoted entity and rejects far-away borrowing', () => {
  const withPredicate = '《幽灵公主》是一九九七年上映的动画，导演是宫崎骏。\n第二条事实已核实。';
  const r1 = computeSpeechResidue({
    fullText: withPredicate,
    transcript: '《幽灵公主》，导演是宫崎骏。',
    spokenBytes: 144_000,
    spokenMs: 3_000,
    totalMs: 3_000,
  });
  assert.equal(r1.coveredSentenceCount, 0);
  assert.equal(r1.remainingText, withPredicate);

  const singleClause = '《幽灵公主》导演名字是宫崎骏。\n接下来聊其他电影名字和配乐。';
  const r2 = computeSpeechResidue({
    fullText: singleClause,
    transcript: '《幽灵公主》导演还没说完，接下来聊其他电影名字和配乐。',
    spokenBytes: 240_000,
    spokenMs: 5_000,
    totalMs: 5_000,
  });
  assert.equal(r2.coveredSentenceCount, 0);
  assert.equal(r2.remainingText, singleClause);
});

test('S12.2 residue guard keeps non-ordinal long colon fact and supports ordinal-only stripping', () => {
  const airport = '北京首都机场今天气温：二十度。\n上海今天气温二十度。';
  const r1 = computeSpeechResidue({
    fullText: airport,
    transcript: '上海今天气温二十度。',
    spokenBytes: 120_000,
    spokenMs: 2_500,
    totalMs: 2_500,
  });
  assert.equal(r1.coveredSentenceCount, 0);
  assert.equal(r1.remainingText, airport);

  const ordinalOnly = '第一，温度高达50度。\n第二，风速每秒十米。';
  const r2 = computeSpeechResidue({
    fullText: ordinalOnly,
    transcript: '温度有五十度。',
    spokenBytes: 120_000,
    spokenMs: 2_500,
    totalMs: 2_500,
  });
  assert.equal(r2.coveredSentenceCount, 1);
  assert.equal(r2.remainingText, '第二，风速每秒十米。');
});

test('S12.2 clause-tail remainder maps exact offset even when colon heading repeats clause text', () => {
  const fullText = '一，老版由小林清志配音，新版由手冢秀彰配音，工具直接支撑。\n第二项事实还没开始播。';
  const result = computeSpeechResidue({
    fullText,
    transcript: '老版由小林清志配音。',
    spokenBytes: 120_000,
    spokenMs: 2_500,
    totalMs: 2_500,
  });
  assert.equal(result.coveredSentenceCount, 0);
  assert.equal(result.remainingText, '新版由手冢秀彰配音，工具直接支撑。第二项事实还没开始播。');

  const repeatedLead = '核对，现场遭遇暴雨，道路积水：现场遭遇暴雨，道路积水，工具直接支撑。\n后续恢复通车。';
  const r2 = computeSpeechResidue({
    fullText: repeatedLead,
    transcript: '现场遭遇暴雨。',
    spokenBytes: 96_000,
    spokenMs: 2_000,
    totalMs: 2_000,
  });
  assert.equal(r2.coveredSentenceCount, 0);
  assert.equal(r2.remainingText, '道路积水，工具直接支撑。后续恢复通车。');
});

test('S12.2 interrupted announcement without totalMs uses paraphrase progress', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => 100_000 });
  const orch = new LiveOrchestrator({
    ledger,
    inner: { name: 'r12-background', async reply() { return { text: 'ok', speech: 'ok' }; } },
    now: () => 100_000,
  });
  t.after(() => orch.dispose());
  const verbose = '一、角色原型：阿索卡原型是狼女珊。二、原型电影：电影是幽灵公主。三，翻译那项：专门工具返回的原话是在瓦斯卡星帮丘巴卡翻译伍基语，返回内容没有提到五机语，因此这一说法不能当作已经查实的结论，保留原始证据里的语言名称，后续汇报也沿用这一表述。四，摩尔在曼达洛的真正目标是设局引阿纳金出来，抢在达斯·西迪厄斯之前除掉他，相关资料只支持这一目标，不能把他想杀谁与邀请谁出场的顺序颠倒，查询结果按角色和行动逐项对应，保留上下文与角色之间的关系后再汇报。';
  const paraphrase = '哥，四项结论是。阿索卡原型是狼女珊。电影是幽灵公主。瓦斯卡星翻译的是伍基语，没查到五机语。摩尔想引阿纳金出来，在西迪厄斯之前除掉他。';
  const expectedRemaining = verbose.slice(verbose.indexOf('三，翻译那项'));
  assert.equal(computeSpeechResidue({
    fullText: verbose,
    transcript: paraphrase,
    spokenBytes: 336_000,
    spokenMs: 7_000,
  }).remainingText, expectedRemaining);
  const ack: AgentAudioAnswer = {
    chunks: (async function* () {})(),
    sampleRate: 24_000,
    transcript: () => paraphrase,
  };
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => true,
    enqueueSpeech: () => ack,
  };
  orch.attachAudioLane(lane);
  await orch.speakBackgroundReport({ speech: verbose, query: '考据' }, async () => ({
    spokenBytes: 336_000,
    spokenMs: 7_000,
    interrupted: true,
    transcript: paraphrase,
  }));
  const saved = ledger.outbox.listAll()[0];
  assert.ok(saved);
  assert.equal(saved.status, 'partially_delivered');
  const firstAttempt = saved.attempts[0]?.outcome;
  assert.equal(firstAttempt?.kind, 'interrupted');
  assert.equal(firstAttempt?.progress, 'substantial');
  assert.equal(saved.remainingText, expectedRemaining);
});

function routerSpontaneous(t: TestContext, messages: readonly string[]) {
  const session = new DshSession({ workDir: '.' });
  const agent = new VoiceAgent(session, () => {}, null);
  const announcements: Array<{ speech: string; meta: unknown }> = [];
  agent.setAnnouncer((speech, _emotion, meta) => announcements.push({ speech, meta }));
  const internal = session as unknown as { openSessionId: string | null; handleLine(note: JsonRpcNotice): void };
  internal.openSessionId = MAIN_SESSION;
  const emit = (seq: number, type: string, data: Record<string, unknown>) => internal.handleLine({
    method: 'session.event', params: { sessionId: MAIN_SESSION, event: { seq, type, data } },
  });
  internal.handleLine({ method: 'session.status', params: { sessionId: MAIN_SESSION, status: 'running' } });
  emit(1, 'turn/start', { turn: 1 });
  messages.forEach((text, index) => emit(index + 2, 'assistant/message', {
    turn: 1, message: { content: [{ type: 'text', text }] },
  }));
  emit(messages.length + 2, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  internal.handleLine({ method: 'session.status', params: { sessionId: MAIN_SESSION, status: 'idle' } });
  t.after(() => { agent.dispose(); session.stop(); });
  return announcements;
}

for (const remark of ['核对结论与上轮一致，无需重复派发。', '结论与上一轮一致，无需重复。']) {
  test(`S12.3 meta remark is ignored after step one (${remark})`, (t) => {
    const first = '五项核对结果：角色原型是狼女珊，电影是1997年的《幽灵公主》。第二项是在瓦斯卡星给丘巴卡翻译伍基语。';
    const announcements = routerSpontaneous(t, [first, remark]);
    assert.equal(announcements.length, 1);
    assert.equal(announcements[0]?.speech, first);
  });
}

test('S12.3 shorter high-overlap recap does not double a strict envelope', (t) => {
  const firstBody = SW6_FULL;
  const secondBody = '阿索卡最初借鉴狼女珊，原型电影是1997年的《幽灵公主》。';
  const strict = ['【TASK_RESULT】', 'taskId=r12-task', 'attemptId=r12-attempt', 'childId=r12-child', `body=${firstBody}`].join('\n');
  const h = routerHarness(t);
  h.internal.handleLine({ method: 'session.status', params: { sessionId: MAIN_SESSION, status: 'running' } });
  h.send(1, 'turn/start', { turn: 1 });
  h.internal.router.acceptAssistantText({ turn: 1 }, strict);
  h.internal.router.acceptAssistantText({ turn: 1 }, secondBody);
  assert.equal(h.internal.router.view().assistantText, strict);
  const announcements = routerSpontaneous(t, [strict, secondBody]);
  assert.equal(announcements.length, 1);
  assert.equal((announcements[0]?.meta as { taskId?: string } | undefined)?.taskId, 'r12-task');
  assert.equal((announcements[0]?.meta as { attemptId?: string } | undefined)?.attemptId, 'r12-attempt');
  assert.equal((announcements[0]?.meta as { childId?: string } | undefined)?.childId, 'r12-child');
  assert.equal(announcements[0]?.speech.includes(secondBody), false);
  for (const line of firstBody.split('\n')) {
    assert.ok(announcements[0]?.speech.includes(line));
  }
});

test('S12.3 sw-7 shorter second recap does not repeat the first result', (t) => {
  const first = '按顺序五项考据：\n一、最初借鉴的角色与原型电影：借鉴狼女珊，原型是一九九七年动画《幽灵公主》。\n二、瓦斯卡星被猎杀时，她现场给丘巴卡做伍基语翻译。\n三、摩尔设局真正目的是引来阿纳金，抢在西迪厄斯之前除掉他。';
  const second = '一、最初借鉴狼女珊，原型是一九九七年动画《幽灵公主》。\n二、瓦斯卡星被猎杀时，现场给丘巴卡翻译伍基语。';
  const announcements = routerSpontaneous(t, [first, second]);
  assert.equal(announcements.length, 1);
  assert.equal(announcements[0]?.speech.includes(second), false);
  assert.ok(announcements[0]?.speech.includes('二、瓦斯卡星'));
});

test('S12.3 distinct records with the same phrasing template both remain', (t) => {
  const a = '博尔德克老版声优是仁内建之，新版换成了小原雅人。';
  const b = '鲁伯特老版声优是铃置洋孝，新版换成了野岛健儿。';
  const announcements = routerSpontaneous(t, [a, b]);
  assert.equal(announcements.length, 1);
  assert.ok(announcements[0]?.speech.includes(a));
  assert.ok(announcements[0]?.speech.includes(b));
});

test('S12.3 distinct records with a long shared template both remain', (t) => {
  const a = '在银河英雄传说旧版动画与新版动画里，博尔德克的配音演员分别是仁内建之和另外一位小原雅人。';
  const b = '在银河英雄传说旧版动画与新版动画里，鲁伯特的配音演员分别是铃置洋孝和另外一位野岛健儿。';
  const announcements = routerSpontaneous(t, [a, b]);
  assert.equal(announcements.length, 1);
  assert.ok(announcements[0]?.speech.includes('仁内建之'));
  assert.ok(announcements[0]?.speech.includes('铃置洋孝'));
  assert.ok(announcements[0]?.speech.includes('野岛健儿'));
});

test('S12.3 deduplicated recap preserves complementary header supplied by step two', (t) => {
  const first = SW6_FULL;
  const second = '[开心][原意: 核对阿索卡五项考据]\n阿索卡最初借鉴狼女珊，原型电影是1997年的《幽灵公主》。';
  const h = routerHarness(t);
  h.internal.handleLine({ method: 'session.status', params: { sessionId: MAIN_SESSION, status: 'running' } });
  h.send(1, 'turn/start', { turn: 1 });
  h.internal.router.acceptAssistantText({ turn: 1 }, first);
  h.internal.router.acceptAssistantText({ turn: 1 }, second);
  const combined = h.internal.router.view().assistantText;
  assert.ok(combined.startsWith('[开心][原意: 核对阿索卡五项考据]\n'));
  assert.ok(combined.includes('五项按序结论：'));
  assert.equal(combined.includes('阿索卡最初借鉴狼女珊'), false);
});

test('S12.3 a shorter recap with a changed number remains substantive', (t) => {
  const a = '第一项记录为47岁，原型电影是1997年上映。第二项结果已经确认。';
  const b = '第一项记录为48岁，原型电影是1998年上映。';
  const announcements = routerSpontaneous(t, [a, b]);
  assert.equal(announcements.length, 1);
  assert.ok(announcements[0]?.speech.includes('47岁'));
  assert.ok(announcements[0]?.speech.includes('48岁'));
  assert.ok(announcements[0]?.speech.includes('1998'));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function answerForChunks(chunks: AsyncIterable<Buffer>, transcript: string, reason: 'task' | null = 'task'): AgentAudioAnswer {
  return {
    chunks,
    sampleRate: 24_000,
    transcript: () => transcript,
    delegateReason: () => reason,
    delegateText: () => '请核对后台资料',
    delegateCallId: () => 'r12-call',
  };
}

function liveTurn(text = '查一下这个事实'): TurnInput {
  return {
    text,
    no: asTurnNo(12),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 1,
    hasImage: false,
  };
}

function makeLiveForDelegate(
  t: TestContext,
  answer: AgentAudioAnswer,
  hooks: {
    readonly outputs?: Array<{ callId: string; output: string }>;
    readonly acknowledgements?: string[];
  } = {},
) {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => 100 });
  const orch = new LiveOrchestrator({
    ledger,
    inner: { name: 'r12-delegate', async reply() { return { text: '后台完成', speech: '后台完成' }; } },
    now: () => 100,
  });
  const appliedEvents: LiveSessionEvent[] = [];
  const stateHost = orch as unknown as { apply(event: LiveSessionEvent): void };
  const apply = stateHost.apply.bind(orch);
  t.mock.method(stateHost, 'apply', (event: LiveSessionEvent) => {
    appliedEvents.push(event);
    apply(event);
  });
  const dispatchCount = { count: 0 };
  const dispatchHost = orch as unknown as {
    dispatchTracked: (...args: unknown[]) => unknown;
  };
  const dispatchTracked = dispatchHost.dispatchTracked.bind(orch);
  dispatchHost.dispatchTracked = (...args) => {
    dispatchCount.count += 1;
    return dispatchTracked(...args);
  };
  const lane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canAnswerText: () => true,
    canSpeakBackground: () => true,
    answerFromText: () => answer,
    enqueueSpeech: (promptText: string) => {
      hooks.acknowledgements?.push(promptText);
      return answerForChunks((async function* () { yield Buffer.from([9, 10]); })(), 'ack');
    },
    sendFunctionCallOutput: (callId: string, output: string) => hooks.outputs?.push({ callId, output }),
  };
  orch.attachAudioLane(lane);
  t.after(() => orch.dispose());
  return { orch, ledger, dispatchCount, appliedEvents };
}

async function advanceToAudio(iterator: AsyncIterator<EngineEvent>): Promise<void> {
  for (;;) {
    const next = await iterator.next();
    assert.equal(next.done, false);
    if (next.value.type === 'audio') return;
  }
}

async function readUntilChunkIsBlocked(
  iterator: AsyncIterator<EngineEvent>,
  chunkRequested: Promise<void>,
): Promise<{ readonly pendingNext: Promise<IteratorResult<EngineEvent>> }> {
  for (;;) {
    const next = iterator.next();
    const result = await Promise.race([
      next.then((value) => ({ type: 'event' as const, value })),
      chunkRequested.then(() => ({ type: 'blocked' as const })),
    ]);
    if (result.type === 'blocked') return { pendingNext: next };
    assert.equal(result.value.done, false);
  }
}

async function drainRemaining(iterator: AsyncIterator<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done === true) return events;
    events.push(next.value);
  }
}

test('S12.4 delegate dispatch is observable after audio chunk one while chunk two is blocked', async (t) => {
  const gate = deferred<Buffer>();
  const secondChunkRequested = deferred<void>();
  const chunks = (async function* () {
    yield Buffer.from([1, 2]);
    secondChunkRequested.resolve(undefined);
    yield await gate.promise;
  })();
  const { orch, ledger, dispatchCount, appliedEvents } = makeLiveForDelegate(t, answerForChunks(chunks, '我先说一句'));
  const iterator = orch.toEngine().respond(liveTurn(), new AbortController().signal)[Symbol.asyncIterator]();
  await advanceToAudio(iterator);
  const blockedSecondChunk = await readUntilChunkIsBlocked(iterator, secondChunkRequested.promise);
  const enqueuedWhileBlocked = ledger.list().length;
  const dispatchesWhileBlocked = dispatchCount.count;
  gate.resolve(Buffer.from([3, 4]));
  await blockedSecondChunk.pendingNext;
  await drainRemaining(iterator);
  assert.equal(enqueuedWhileBlocked, 1);
  assert.equal(dispatchesWhileBlocked, 1);
  assert.equal(appliedEvents.filter((event) => event.type === 'turn.delegated').length, 1);
});

test('S12.4 barging in after eager dispatch keeps the task', async (t) => {
  const gate = deferred<Buffer>();
  const secondChunkRequested = deferred<void>();
  const chunks = (async function* () {
    yield Buffer.from([1, 2]);
    secondChunkRequested.resolve(undefined);
    yield await gate.promise;
  })();
  const { orch, ledger, dispatchCount, appliedEvents } = makeLiveForDelegate(t, answerForChunks(chunks, '我先说一句'));
  const controller = new AbortController();
  const iterator = orch.toEngine().respond(liveTurn(), controller.signal)[Symbol.asyncIterator]();
  await advanceToAudio(iterator);
  const blockedSecondChunk = await readUntilChunkIsBlocked(iterator, secondChunkRequested.promise);
  controller.abort();
  const enqueuedAtBargeIn = ledger.list().length;
  gate.resolve(Buffer.from([3, 4]));
  await blockedSecondChunk.pendingNext;
  await drainRemaining(iterator);
  assert.equal(enqueuedAtBargeIn, 1);
  assert.equal(ledger.list().length, 1);
  assert.equal(dispatchCount.count, 1);
  assert.equal(appliedEvents.filter((event) => event.type === 'turn.delegated').length, 1);
});

test('S12.4 normal completion dispatches once and emits one delegate event', async (t) => {
  const answer = answerForChunks((async function* () {
    yield Buffer.from([1, 2]);
    yield Buffer.from([3, 4]);
  })(), '完整答复');
  const acknowledgements: string[] = [];
  const { orch, ledger, dispatchCount, appliedEvents } = makeLiveForDelegate(t, answer, { acknowledgements });
  const events: EngineEvent[] = [];
  for await (const event of orch.toEngine().respond(liveTurn(), new AbortController().signal)) events.push(event);
  assert.equal(ledger.list().length, 1);
  assert.equal(dispatchCount.count, 1);
  assert.equal(events.filter((event) => event.type === 'delegate').length, 1);
  assert.equal(events.filter((event) => event.type === 'meta' && event.delegate !== undefined).length, 1);
  assert.equal(appliedEvents.filter((event) => event.type === 'turn.delegated').length, 1);
  assert.deepEqual(acknowledgements, []);
});

test('S12.4 zero-audio delegate still uses the acknowledgement path once', async (t) => {
  let ackCount = 0;
  const answer = answerForChunks((async function* () {})(), '');
  const { orch, ledger, dispatchCount } = makeLiveForDelegate(t, answer);
  const lane = (orch as unknown as { audioLane: { enqueueSpeech: () => AgentAudioAnswer } }).audioLane;
  lane.enqueueSpeech = () => {
    ackCount += 1;
    return answerForChunks((async function* () { yield Buffer.from([1, 2]); })(), '我去查');
  };
  for await (const _event of orch.toEngine().respond(liveTurn(), new AbortController().signal)) {}
  assert.equal(ledger.list().length, 1);
  assert.equal(dispatchCount.count, 1);
  assert.equal(ackCount, 1);
});

test('S12.4 eager busy rejection sends busy output without turn delegation', async (t) => {
  const outputs: Array<{ callId: string; output: string }> = [];
  const gate = deferred<Buffer>();
  const secondChunkRequested = deferred<void>();
  const answer = answerForChunks((async function* () {
    yield Buffer.from([1, 2]);
    secondChunkRequested.resolve(undefined);
    yield await gate.promise;
  })(), '应声');
  const { orch, ledger, dispatchCount, appliedEvents } = makeLiveForDelegate(t, answer, { outputs });
  (orch as unknown as {
    dispatchTracked: () => { accepted: false; taskId: string; state: () => 'cancelled' };
  }).dispatchTracked = () => {
    dispatchCount.count += 1;
    return { accepted: false, taskId: 'busy-task', state: () => 'cancelled' };
  };
  const iterator = orch.toEngine().respond(liveTurn(), new AbortController().signal)[Symbol.asyncIterator]();
  const blockedSecondChunk = await readUntilChunkIsBlocked(iterator, secondChunkRequested.promise);
  const busyWasReturnedEagerly = dispatchCount.count === 1 && outputs.length === 1
    && /busy|忙/u.test(outputs[0]?.output ?? '');
  gate.resolve(Buffer.from([3, 4]));
  const pendingEvent = await blockedSecondChunk.pendingNext;
  const events: EngineEvent[] = pendingEvent.done === true ? [] : [pendingEvent.value];
  events.push(...await drainRemaining(iterator));
  assert.equal(busyWasReturnedEagerly, true);
  assert.equal(dispatchCount.count, 1);
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]?.callId, 'r12-call');
  assert.equal(ledger.list().length, 0);
  assert.equal(appliedEvents.filter((event) => event.type === 'turn.delegated').length, 0);
  assert.equal(events.some((event) => event.type === 'meta' && event.delegate !== undefined), false);
});

test('S12.5 profile prefix remains strictly below 3200 characters', () => {
  const profile = readFileSync('mcp/profile.cordis.yml', 'utf8');
  const prefixBlock = profile.match(/personaPrefix:\s*\|-\r?\n([\s\S]*?)(?=\r?\n    personaSuffix:)/u);
  assert.ok(prefixBlock);
  const prefix = prefixBlock[1]!.split(/\r?\n/u).map((line) => line.replace(/^      /u, '')).join('\n');
  assert.ok([...prefix].length < 3200);
});

test('S12.5 profile suffix requires MCP-first queries and clean callback summaries', () => {
  const profile = readFileSync('mcp/profile.cordis.yml', 'utf8');
  const suffixBlock = profile.match(/personaSuffix:\s*\|-\r?\n([\s\S]*?)(?=\r?\n- insert:)/u);
  assert.ok(suffixBlock);
  const suffix = suffixBlock[1]!.split(/\r?\n/u).map((line) => line.replace(/^      /u, '')).join('\n');
  assert.match(suffix, /subagent/iu);
  assert.match(suffix, /mcp__/u);
  assert.match(suffix, /(?:优先|先用|先调用).{0,40}(?:专用|专门|mcp__)/isu);
  assert.match(suffix, /web_search/iu);
  assert.match(suffix, /web_fetch/iu);
  assert.match(suffix, /(?:不|不得|禁止|无需).{0,20}(?:循环|反复|重复|再次).{0,40}(?:web_search|web_fetch)/isu);
  assert.match(suffix, /(?:subagent|mcp__).{0,100}(?:结果|返回).{0,30}(?:直接|报告|汇报)/isu);
  assert.match(suffix, /(?:不|不要|无需|禁止).{0,24}(?:重复|复述|重报).{0,24}(?:每条|每行|清单|结论|结果|列表)/isu);
  assert.match(suffix, /(?:不|不要|不得|禁止)[^，。；\n]{0,20}(?:工具直接支撑|(?:工具|来源)[^，。；\n]{0,10}(?:脚注|注记|归因))/u);
});
