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
function routerSpontaneous(
  t: TestContext,
  messages: readonly string[],
  report?: { readonly items: readonly string[]; readonly canonical_user: string },
  trailingMessages: readonly string[] = [],
) {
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
  let nextSeq = 2;
  for (const text of messages) {
    emit(nextSeq++, 'assistant/message', {
      turn: 1, message: { content: [{ type: 'text', text }] },
    });
  }
  if (report !== undefined) {
    const callId = 'r12-voice-report';
    const meta = {
      kind: 'voice_report',
      ok: true,
      items: [...report.items],
      canonical_user: report.canonical_user,
    };
    emit(nextSeq++, 'tool/call', {
      turn: 1,
      callId,
      name: 'voice_report',
      arguments: { items: [...report.items], canonical_user: report.canonical_user },
    });
    emit(nextSeq++, 'tool/result', {
      turn: 1,
      callId,
      isError: false,
      meta,
      message: {
        toolCallId: callId,
        content: [{ type: 'text', text: JSON.stringify(meta) }],
      },
    });
  }
  for (const text of trailingMessages) {
    emit(nextSeq++, 'assistant/message', {
      turn: 1, message: { content: [{ type: 'text', text }] },
    });
  }
  emit(nextSeq, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  internal.handleLine({ method: 'session.status', params: { sessionId: MAIN_SESSION, status: 'idle' } });
  t.after(() => { agent.dispose(); session.stop(); });
  return announcements;
}

test('S12.3 voice_report 覆盖轮前元话术并阻止轮后元话术和压缩复述污染播报', (t) => {
  const canonicalUser = '核对阿索卡五项考据';
  const items = [
    '一，阿索卡最初借鉴的是狼女珊。',
    '二，原型电影是1997年的《幽灵公主》。',
    '三，瓦斯卡星的翻译资料没有支持「五机语」。',
    '四，摩尔设局是为了先于西迪厄斯除掉阿纳金。',
    '五，雷克斯恢复自由意志用了三台宇航技工机器人。',
  ];
  const metaRemark = '核对结论与上轮一致，无需重复派发';
  const compressedRecap = '阿索卡借鉴狼女珊，电影是1997年的《幽灵公主》。';
  const announcements = routerSpontaneous(
    t,
    [metaRemark],
    { items, canonical_user: canonicalUser },
    [metaRemark, compressedRecap],
  );

  assert.equal(announcements.length, 1);
  assert.equal(announcements[0]?.speech, `[原意: ${canonicalUser}]\n${items.join('\n')}`);
  assert.equal(announcements[0]?.speech.includes(metaRemark), false);
  assert.equal(announcements[0]?.speech.includes(compressedRecap), false);
  for (const item of items) assert.equal(announcements[0]?.speech.split(item).length - 1, 1, item);
});

test('S12.3 exact substring recap preserves strict task-envelope identity', (t) => {
  const firstBody = SW6_FULL;
  const secondBody = '一，阿索卡最初借鉴的是狼女珊，工具直接支撑。';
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
  const speech = announcements[0]?.speech ?? '';
  assert.equal(speech.split('阿索卡最初借鉴的是狼女珊').length - 1, 1);
  for (const line of firstBody.split('\n')) {
    assert.ok(speech.includes(line));
  }
});

test('S12.3 pure-text fallback deduplicates exact and substring recaps', (t) => {
  const first = '按顺序五项考据：\n一、最初借鉴的角色与原型电影：借鉴狼女珊，原型是一九九七年动画《幽灵公主》。\n二、瓦斯卡星被猎杀时，她现场给丘巴卡做伍基语翻译。\n三、摩尔设局真正目的是引来阿纳金，抢在西迪厄斯之前除掉他。';
  const exactRecord = '二、瓦斯卡星被猎杀时，她现场给丘巴卡做伍基语翻译。';
  const cases = [first, exactRecord] as const;

  for (const repeated of cases) {
    const announcements = routerSpontaneous(t, [first, repeated]);
    assert.equal(announcements.length, 1);
    const speech = announcements[0]?.speech ?? '';
    assert.equal(speech.split('二、瓦斯卡星').length - 1, 1);
    assert.ok(speech.includes('三、摩尔设局真正目的是引来阿纳金'));
  }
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
  const second = '[开心][原意: 核对阿索卡五项考据]\n一，阿索卡最初借鉴的是狼女珊，工具直接支撑。';
  const h = routerHarness(t);
  h.internal.handleLine({ method: 'session.status', params: { sessionId: MAIN_SESSION, status: 'running' } });
  h.send(1, 'turn/start', { turn: 1 });
  h.internal.router.acceptAssistantText({ turn: 1 }, first);
  h.internal.router.acceptAssistantText({ turn: 1 }, second);
  const combined = h.internal.router.view().assistantText;
  assert.ok(combined.startsWith('[开心][原意: 核对阿索卡五项考据]\n'));
  assert.ok(combined.includes('五项按序结论：'));
  assert.equal(combined.split('阿索卡最初借鉴的是狼女珊').length - 1, 1);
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

test('S12.2 omitted totalMs grades substantial progress from Omni transcript length rather than verbose source', async (t) => {
  const verboseSource = '甲'.repeat(240) + '。';
  const shortTranscript = '阿索卡借鉴了幽灵公主里的珊。';
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => 100 });
  const orch = new LiveOrchestrator({
    ledger,
    inner: { name: 'r12-progress', async reply() { return { text: 'ok', speech: 'ok' }; } },
    now: () => 100,
  });
  t.after(() => orch.dispose());
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => true,
    enqueueSpeech: () => ({
      chunks: (async function* () { yield Buffer.from([1, 2]); })(),
      sampleRate: 24_000,
      transcript: () => shortTranscript,
    }),
  };
  orch.attachAudioLane(lane);
  const { announceId } = orch.outbox.enqueue({ payload: { speech: verboseSource, query: '考据' } });
  const outcome = await orch.speakBackgroundReport(
    { announceId, speech: verboseSource, query: '考据' },
    async (answer) => ({
      spokenBytes: 120_000,
      spokenMs: 2_500,
      interrupted: true,
      transcript: answer.transcript(),
    }),
  );
  assert.equal(outcome, 'spoken');
  const saved = orch.outbox.get(announceId);
  assert.equal(saved?.status, 'partially_delivered');
  const attempt = saved?.attempts.at(-1)?.outcome;
  assert.ok(attempt?.kind === 'interrupted');
  assert.equal(attempt.progress, 'substantial');
});
