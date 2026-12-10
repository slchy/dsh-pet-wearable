import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { VoiceAgent } from '../src/agent.ts';
import { InMemoryAnnouncementOutbox } from '../src/announcement-outbox.ts';
import { BackgroundTaskBus, DEFAULT_NATIVE_SPEECH_FALLBACK_MS } from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import * as controlTags from '../src/control-tags.ts';
import { cleanForSpeech, containsLegacyAsyncMarker, stripLegacyAsyncMarker } from '../src/emotion.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { findAwaitingSpeechCandidates } from '../src/ledger-spontaneous-bridge.ts';
import { OMNI_SHORT_INSTRUCTIONS } from '../src/persona.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { CascadeLedgerBridge, wrapCascadeWithLedger } from '../src/pipelines/cascade-ledger-bridge.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type { AgentProvider, AgentReplyView, BackgroundTaskReport } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { AskResult, HostSettledEvent } from '../src/session/types.ts';
import { parseTaskResultEnvelope } from '../src/task-envelope.ts';
import { SubagentContinuationAdapter } from '../src/subagent-continuation.ts';
import { createFakeSdkHarness } from './helpers/fake-sdk.ts';

const SESSION = 'slice-a-session';
const MARKERS = ['[ASYNC]', '【ASYNC】', '［ASYNC］'];
const EMPTY_BODIES = ['', ' \n\t ', '[开心]', '[原意: 查天气]', '[原意: 查天气]\n[ASYNC]', ...MARKERS];
const ENVELOPE = '【TASK_RESULT】\ntaskId=task-a\nattemptId=attempt-a\nchildId=child-a\nbody=已核实的结论。';
const TARGETS = [{ targetId: 'job-a', kind: 'job' as const }];

for (const marker of MARKERS) {
  for (const [input, expected] of [
    [marker, ''],
    [`${marker}好的`, '好的'],
    [`第一句${marker}第二句`, '第一句第二句'],
    [`好的，我去查一下。${marker}`, '好的，我去查一下。'],
    [`第一行\n${marker}`, '第一行'],
    [` ${marker} `, ''],
  ]) {
    test(`I-A7 T-A1 清洗任意位置 ${JSON.stringify(input)}`, () => {
      assert.equal(cleanForSpeech(input!), expected);
      assert.deepEqual(stripLegacyAsyncMarker(input!), { text: input!.replace(marker, ''), stripped: true });
    });
  }
}

for (const input of ['[async]', '【async】', '[ \nAsYnC\t］', '［ ASYNC 】', '[ASYNC]【async】［ASYNC］']) {
  test(`A-S5.1a T-A1 混用括号、空白、大小写与多个标记 ${JSON.stringify(input)}`, () => {
    assert.deepEqual(stripLegacyAsyncMarker(input), { text: '', stripped: true });
    assert.equal(cleanForSpeech(input), '');
  });
}

for (const [input, speech] of [
  ['ASYNC', 'ASYNC'],
  ['异步 ASYNC 任务', '异步 ASYNC 任务'],
  ['[ASYNCHRONOUS]', 'ASYNCHRONOUS]'],
  ['【TASK_RESULT】', 'TASK_RESULT】'],
  ['【TASK_RESULT】\ntaskId=t1\nbody=结果', 'TASK_RESULT】\ntaskId=t1\nbody=结果'],
  [ENVELOPE, ENVELOPE.slice(1)],
  ['[原意: 查天气]', '原意: 查天气]'],
  ['[开心]', ''],
  ['普通 **正文**', '普通正文'],
]) {
  test(`I-A7/I-A14 T-A2 不误伤 ${JSON.stringify(input)}`, () => {
    assert.deepEqual(stripLegacyAsyncMarker(input!), { text: input, stripped: false });
    assert.equal(containsLegacyAsyncMarker(input!), false);
    assert.equal(cleanForSpeech(input!), speech);
  });
}

test('I-A15 T-A1 同一输入连续十次检测均命中', () => {
  for (let call = 0; call < 10; call += 1) {
    assert.equal(containsLegacyAsyncMarker('[ASYNC]'), true, `第 ${call + 1} 次`);
    assert.equal(containsLegacyAsyncMarker('ASYNC'), false);
  }
});

function makeVoice(t: TestContext, text: string, metadata: Partial<AskResult> = {}) {
  const logs: string[] = [];
  const session = new DshSession({ workDir: '.', log: (line) => logs.push(line) });
  const ask = t.mock.method(session, 'ask', async (): Promise<AskResult> => ({
    text, sessionId: SESSION, usage: null, durationMs: 1, resumed: true, ...metadata,
  }));
  const outbox = new InMemoryAnnouncementOutbox();
  const agent = new VoiceAgent(session, (line) => logs.push(line), outbox);
  t.after(() => { agent.dispose(); session.stop(); });
  return { agent, session, ask, logs, outbox };
}

function assertWarnings(logs: readonly string[], where: string, count: number): void {
  const warnings = logs.filter((line) => line.includes('legacy_async_marker_stripped'));
  assert.equal(warnings.length, count);
  for (const warning of warnings) {
    assert.match(warning, new RegExp(`⚠ legacy_async_marker_stripped where=${where}(?:\\s|$)`));
  }
}

function enableFakeTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
}

function asyncReply(
  speech: string,
  targets: NonNullable<AgentReplyView['asyncDispatches']>,
  consumedInTurn: boolean,
): AgentReplyView {
  const first = targets[0];
  assert.ok(first);
  return {
    text: speech,
    speech,
    asyncDispatched: true,
    asyncTargetId: first.targetId,
    asyncKind: first.kind,
    ...(first.kind === 'continuable_subagent' ? { asyncChildId: first.childId ?? first.targetId } : {}),
    asyncDispatches: targets,
    ...(consumedInTurn ? { asyncConsumedInTurn: true as const } : {}),
  } as AgentReplyView;
}

function nativeProvider(
  reply: AgentReplyView,
  settledBeforeReply: readonly HostSettledEvent[] = [],
): { readonly provider: AgentProvider; settle(event: HostSettledEvent): void } {
  let onSettled: ((event: HostSettledEvent) => void) | null = null;
  const provider: AgentProvider = {
    name: 'slice-a-native-provider',
    sessionId: SESSION,
    setNativeSettledHandler(callback) { onSettled = callback; },
    async reply() {
      for (const event of settledBeforeReply) onSettled?.(event);
      return reply;
    },
  };
  return { provider, settle(event) { onSettled?.(event); } };
}

function settledChild(detail: string, targetId = 'child-a'): HostSettledEvent {
  return { targetId, kind: 'continuable_subagent', status: 'completed', detail };
}

function assertSilentTerminal(
  ledger: InMemoryBackgroundTaskLedgerV2,
  targetId: string,
): void {
  const tasks = ledger.list();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.silent, true);
  assert.equal(tasks[0]?.attempts[0]?.state, 'completed');
  assert.equal(tasks[0]?.attempts[0]?.binding?.asyncTargetId, targetId);
  assert.deepEqual(ledger.outbox.listAll(), []);
}

for (const metadata of [
  { asyncTargetId: 'job-a', asyncKind: 'job' as const },
  { asyncChildId: 'child-a' },
  { asyncDispatches: TARGETS },
]) {
  for (const text of ['', '[开心]', '第一条结论。']) {
    test(`I-A2/I-A3 宿主目标推导 asyncDispatched ${JSON.stringify({ metadata, text })}`, async (t) => {
      const { agent, ask } = makeVoice(t, text, metadata);
      const reply = await agent.reply('核实资料');
      assert.equal(reply.asyncDispatched, true);
      assert.equal(reply.speech, text === '第一条结论。' ? text : '');
      for (const [key, value] of Object.entries(metadata)) assert.deepEqual(Reflect.get(reply, key), value);
      assert.equal(ask.mock.callCount(), 1);
    });
  }
}

test('A-S2.1 同步正文省略 asyncDispatched 键', async (t) => {
  const { agent, logs, ask } = makeVoice(t, '普通答复。');
  const reply = await agent.reply('在吗');
  assert.equal(Object.hasOwn(reply, 'asyncDispatched'), false);
  assert.equal(reply.speech, '普通答复。');
  assert.equal(ask.mock.callCount(), 1);
  assertWarnings(logs, 'agent.reply', 0);
});

for (const metadata of [
  { asyncDispatches: [] },
  { asyncTargetId: '  ', asyncKind: 'job' as const },
  { asyncDispatches: [{ targetId: '', kind: 'job' }] },
  { asyncDispatches: [{ targetId: 'job-a', kind: 'unsupported' }] },
]) {
  test(`A-S2.1 空列表或非法目标不构成移交 ${JSON.stringify(metadata)}`, async (t) => {
    const { agent, ask } = makeVoice(t, '', metadata as Partial<AskResult>);
    await assert.rejects(agent.reply('核实资料'), { message: '清洗后没有可朗读的内容' });
    assert.equal(ask.mock.callCount(), 1);
  });
}

for (const marker of MARKERS) {
  test(`I-A4 无目标残留标记显式失败且只问一次 ${marker}`, async (t) => {
    const { agent, ask, logs } = makeVoice(t, marker);
    await assert.rejects(agent.reply('核实资料'), { message: '清洗后没有可朗读的内容' });
    assert.equal(ask.mock.callCount(), 1);
    assertWarnings(logs, 'agent.reply', 1);
  });
}

for (const marker of ['', ...MARKERS]) {
  test(`T-A3 agent.reply 保留正文并按命中次数告警 ${marker}`, async (t) => {
    const { agent, logs } = makeVoice(t, `已核实${marker}结果。`);
    const reply = await agent.reply('结果呢');
    assert.equal(reply.speech, '已核实结果。');
    assert.equal(Object.hasOwn(reply, 'asyncDispatched'), false);
    assertWarnings(logs, 'agent.reply', marker === '' ? 0 : 1);
  });

  test(`T-A3 agent.announce 清洗且离线公告也使用清洗结果 ${marker}`, (t) => {
    const { agent, session, logs, outbox } = makeVoice(t, '');
    const spoken: string[] = [];
    agent.setAnnouncer((speech) => spoken.push(speech));
    session.onAnnounce!(`[开心]已核实${marker}结果。`);
    assert.deepEqual(spoken, ['已核实结果。']);
    assertWarnings(logs, 'agent.announce', marker === '' ? 0 : 1);
    logs.length = 0;
    agent.setAnnouncer(null);
    session.onAnnounce!(`离线${marker}结果。`);
    assert.deepEqual(outbox.listPending().map((item) => item.payload.speech), ['离线结果。']);
    assertWarnings(logs, 'agent.announce', marker === '' ? 0 : 1);
  });
}

for (const text of ['', '已通知子代理。', ...MARKERS]) {
  test(`I-A5 T-A10 续作接受仅凭配对成功回执 ${JSON.stringify(text)}`, async () => {
    const input = {
      taskId: 'task-a', oldAttemptId: 'old-a', newAttemptId: 'new-a',
      childId: 'child-a', parentSessionId: SESSION, query: '继续核实', reason: 'user_retry' as const,
    };
    for (const delivered of [true, false]) {
      const adapter = new SubagentContinuationAdapter({
        resumeForContinuation: async () => ({ sessionId: SESSION, resumed: true, leaseId: 'lease-a' }),
        askContinuation: async () => ({
          text, sessionId: SESSION, resumed: true,
          toolReceipts: delivered ? [{ name: 'send_message', callId: 'send-a', targetId: 'child-a', resultObserved: true }] : [],
        }),
      });
      assert.equal((await adapter.continue(input)).outcome, delivered ? 'accepted' : 'rejected');
    }
  });
}

test('A-S3.0/A-S4.3 成功 send_message 的空正文经真实 ask 路径放行', async (t) => {
  const h = createFakeSdkHarness(t, { prefix: 'slice-a-sdk-', parentSessionId: SESSION });
  h.plans.set('继续核实', {
    turn: 1, text: '', emit(sdk, sessionId) {
      sdk.event(sessionId, 'tool/call', { turn: 1, name: 'send_message', callId: 'send-a', targetId: 'child-a' });
      sdk.event(sessionId, 'tool/result', { turn: 1, callId: 'send-a', accepted: true, isError: false });
    },
  });
  const result = await h.session.ask('继续核实');
  assert.equal(result.text, '');
  assert.equal(result.toolReceipts?.[0]?.resultObserved, true);
  assert.equal(result.asyncDispatches?.[0]?.targetId, 'child-a');
});

for (const text of EMPTY_BODIES) {
  for (const ending of ['stop', 'error', 'status_error'] as const) {
    test(`I-A6 T-A4/T-A5 回调零写入、未消耗普通收编只由回退开口 ${ending} ${JSON.stringify(text)}`, async (t) => {
      const clock = new VirtualClock();
      const ledger = new InMemoryBackgroundTaskLedgerV2();
      const reports: BackgroundTaskReport[] = [];
      const spoken: string[] = [];
      const bus = new BackgroundTaskBus({
        ledger, clock, runner: { execute: async () => assert.fail('回调不能启动工人') },
        onReport: (report) => { reports.push(report); spoken.push(report.summary); },
      });
      t.after(() => bus.dispose());
      // 普通收编不携带本轮消耗事实，保持非静默。
      const handle = bus.adoptDispatched({ query: '查资料', source: 'tool_call', silent: false }, {
        asyncTargetId: 'child-a', asyncChildId: 'child-a', asyncParentSessionId: SESSION,
        asyncKind: 'continuable_subagent',
      });
      bus.settleNativeExecution({ targetId: 'child-a', kind: 'continuable_subagent', status: 'completed', detail: '保留的原生回退结果。' });
      const before = structuredClone(ledger.list());
      const ledgerSeq = ledger.ledgerSeq;
      const pendingTimers = clock.pending;
      assert.ok(pendingTimers > 0);
      assert.equal(findAwaitingSpeechCandidates(ledger)[0]?.taskId, handle.taskId);
      const router = new TurnRouter();
      router.consumeStatus('running', SESSION, SESSION);
      router.noteTurnStart(1, 1);
      router.acceptAssistantText({ turn: 1 }, text);
      const effects = router.noteTurnEnd(1, {
        reason: ending === 'error' ? { kind: 'error', message: 'slice-a-error' } : { kind: 'stop' },
      }, true);
      effects.push(...router.consumeStatusOutcome('idle', SESSION, SESSION,
        ending === 'status_error' ? { error: { message: 'slice-a-error' } } : undefined).effects);
      const announced = effects.filter((effect) => effect.type === 'announce');
      for (const effect of announced) {
        if (effect.type === 'announce') bus.ingestExternalAnnouncement(effect.text, undefined, undefined, 'child-a', { childId: 'child-a', targetId: 'child-a' });
      }
      assert.deepEqual(announced, []);
      const noops = effects.filter((effect) => effect.type === 'log' && effect.line.includes('callback_turn_empty_noop'));
      assert.equal(noops.length, ending === 'stop' ? 1 : 0);
      for (const noop of noops) {
        if (noop.type === 'log') assert.ok(noop.line.includes(`callback_turn_empty_noop session=${SESSION}`));
      }
      assert.equal(ledger.ledgerSeq, ledgerSeq);
      assert.deepEqual(ledger.list(), before);
      assert.deepEqual(ledger.outbox.listAll(), []);
      assert.equal(reports.length, 0);
      assert.equal(clock.pending, pendingTimers);
      await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 1);
      assert.deepEqual(reports.map((report) => report.summary), ['保留的原生回退结果。']);
      assert.deepEqual(spoken, ['保留的原生回退结果。']);

      const consumedClock = new VirtualClock();
      const consumedLedger = new InMemoryBackgroundTaskLedgerV2();
      const consumedReports: BackgroundTaskReport[] = [];
      const consumedBus = new BackgroundTaskBus({
        ledger: consumedLedger, clock: consumedClock,
        runner: { execute: async () => assert.fail('回调不能启动工人') },
        onReport: (report) => consumedReports.push(report),
      });
      t.after(() => consumedBus.dispose());
      const alreadySpoken = ['本轮正文已播出的结论。'];
      // 同形终局对照：前台正文已播，收编必须静默。
      const consumedHandle = consumedBus.adoptDispatched({
        query: '查资料', source: 'tool_call', silent: true,
      }, {
        asyncTargetId: 'child-a', asyncChildId: 'child-a', asyncParentSessionId: SESSION,
        asyncKind: 'continuable_subagent',
      });
      consumedBus.settleNativeExecution(settledChild('本轮正文已播出的结论。'));
      assert.equal(consumedLedger.get(consumedHandle.taskId)?.silent, true);
      assert.equal(consumedLedger.list()[0]?.attempts[0]?.state, 'completed');
      assert.deepEqual(consumedLedger.outbox.listAll(), []);
      await consumedClock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 1);
      assert.deepEqual(consumedReports, []);
      assert.deepEqual(alreadySpoken, ['本轮正文已播出的结论。']);
      assert.equal(consumedClock.pending, 0);
      assert.deepEqual(consumedLedger.outbox.listAll(), []);
    });
  }
}

const CHILD_TARGETS = [{ targetId: 'child-a', kind: 'continuable_subagent' as const, childId: 'child-a' }];

test('T-A12 仓根 Cascade 本轮已消耗目标静默收编，不发生双播', async (t) => {
  enableFakeTimers(t);
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const speech = '北京今天晴';
  const reply = asyncReply(speech, CHILD_TARGETS, true);
  const { provider } = nativeProvider(reply, [settledChild(speech)]);
  const bridge = new CascadeLedgerBridge({ ledger, inner: provider, log: () => {} });
  const cascade = wrapCascadeWithLedger(provider, bridge);
  t.after(() => bridge.dispose());
  const openings: string[] = [];
  const reports: string[] = [];
  cascade.setAnnouncer?.((text) => { reports.push(text); openings.push(text); });

  const actual = await cascade.reply('查一下北京天气');
  openings.push(actual.speech);
  assert.equal(actual.asyncDispatched, true);
  assert.equal(actual.asyncTargetId, 'child-a');
  assert.equal((actual as { asyncConsumedInTurn?: true }).asyncConsumedInTurn, true);
  await flush();
  assert.deepEqual(openings, [speech]);
  assert.deepEqual(reports, []);
  assertSilentTerminal(ledger, 'child-a');

  t.mock.timers.tick(DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 1);
  await flush();
  assert.deepEqual(openings, [speech]);
  assert.deepEqual(reports, []);
  assertSilentTerminal(ledger, 'child-a');
});

test('T-A12 仓根 Cascade 空 speech 不标已消耗，仍走原生回退', async (t) => {
  enableFakeTimers(t);
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const fallback = '空正文目标的原生终局。';
  const reply = asyncReply('', CHILD_TARGETS, false);
  const { provider } = nativeProvider(reply, [settledChild(fallback)]);
  const bridge = new CascadeLedgerBridge({ ledger, inner: provider, log: () => {} });
  const cascade = wrapCascadeWithLedger(provider, bridge);
  t.after(() => bridge.dispose());
  const openings: string[] = [];
  const reports: string[] = [];
  cascade.setAnnouncer?.((text) => { reports.push(text); openings.push(text); });

  const actual = await cascade.reply('查一下北京天气');
  assert.equal(actual.asyncDispatched, true);
  assert.equal(actual.asyncTargetId, 'child-a');
  assert.equal(actual.speech, '');
  assert.equal((actual as { asyncConsumedInTurn?: true }).asyncConsumedInTurn, undefined);
  assert.equal(Object.hasOwn(actual, 'asyncConsumedInTurn'), false);
  await flush();
  assert.deepEqual(openings, []);
  assert.deepEqual(reports, []);

  t.mock.timers.tick(DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 1);
  await flush();
  assert.deepEqual(openings, [fallback]);
  assert.deepEqual(reports, [fallback]);
  assert.equal(ledger.list()[0]?.silent, false);
});

test('T-A12 Live 本轮已消耗目标静默收编，不发生双播', async (t) => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const speech = '北京今天晴';
  const reply = asyncReply(speech, CHILD_TARGETS, true);
  const { provider } = nativeProvider(reply, [settledChild(speech)]);
  const live = new LiveOrchestrator({ inner: provider, ledger, clock, now: () => clock.now(), log: () => {} });
  t.after(() => live.dispose());
  const prompts: string[] = [];
  const reports: BackgroundTaskReport[] = [];
  live.setTaskReporter((report) => reports.push(report));
  const lane: LiveAudioLane = {
    willServe: () => false, claim: () => null, discard: () => {},
    enqueueSpeech(prompt) {
      prompts.push(prompt);
      return { chunks: (async function* () { yield Buffer.from([1, 2]); })(), sampleRate: 24_000, transcript: () => speech };
    },
  };
  live.attachAudioLane(lane);
  const events: Array<{ readonly type: string; readonly speech?: string }> = [];
  for await (const event of live.toEngine().respond({
    no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false, text: '查一下北京天气',
  }, new AbortController().signal)) events.push(event);

  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-a');
  assert.equal((reply as { asyncConsumedInTurn?: true }).asyncConsumedInTurn, true);
  assert.equal(events.filter((event) => event.type === 'audio').length, 1);
  assert.equal(events.some((event) => event.type === 'done' && event.speech === speech), true);
  assert.equal(prompts.length, 1);
  assert.deepEqual(reports, []);
  assertSilentTerminal(ledger, 'child-a');

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 1);
  assert.equal(events.filter((event) => event.type === 'audio').length, 1);
  assert.equal(prompts.length, 1);
  assert.deepEqual(reports, []);
  assertSilentTerminal(ledger, 'child-a');
});

test('T-A12 Live 空 speech 不标已消耗，仍走原生回退', async (t) => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const fallback = '空正文目标的原生终局。';
  const reply = asyncReply('', CHILD_TARGETS, false);
  const { provider } = nativeProvider(reply, [settledChild(fallback)]);
  const live = new LiveOrchestrator({ inner: provider, ledger, clock, now: () => clock.now(), log: () => {} });
  t.after(() => live.dispose());
  const prompts: string[] = [];
  const reports: BackgroundTaskReport[] = [];
  live.setTaskReporter((report) => reports.push(report));
  const lane: LiveAudioLane = {
    willServe: () => false, claim: () => null, discard: () => {},
    enqueueSpeech(prompt) {
      prompts.push(prompt);
      return { chunks: (async function* () { yield Buffer.from([1, 2]); })(), sampleRate: 24_000, transcript: () => '我来查。' };
    },
  };
  live.attachAudioLane(lane);
  const events: Array<{ readonly type: string; readonly speech?: string }> = [];
  for await (const event of live.toEngine().respond({
    no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false, text: '查一下北京天气',
  }, new AbortController().signal)) events.push(event);

  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-a');
  assert.equal(reply.speech, '');
  assert.equal((reply as { asyncConsumedInTurn?: true }).asyncConsumedInTurn, undefined);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
  assert.equal(events.filter((event) => event.type === 'audio').length, 1);
  assert.equal(prompts.length, 1);
  assert.deepEqual(reports, []);

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 1);
  assert.deepEqual((reports as BackgroundTaskReport[]).map((report) => report.summary), [fallback]);
});

test('T-A13 K6 混合轮不置 asyncConsumedInTurn，两个目标都普通收编且已消耗目标仍回退播出', async (t) => {
  enableFakeTimers(t);
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const targets = [
    { targetId: 'child-done', kind: 'continuable_subagent' as const, childId: 'child-done' },
    { targetId: 'job-open', kind: 'job' as const },
  ];
  const consumedSpeech = '本轮正文已说过的目标结论。';
  const laterSpeech = '另一目标之后返回的结论。';
  const reply = asyncReply(consumedSpeech, targets, false);
  const { provider, settle } = nativeProvider(reply, [settledChild(consumedSpeech, 'child-done')]);
  const bridge = new CascadeLedgerBridge({ ledger, inner: provider, log: () => {} });
  const cascade = wrapCascadeWithLedger(provider, bridge);
  t.after(() => bridge.dispose());
  const fallbacks: string[] = [];
  cascade.setAnnouncer?.((text) => fallbacks.push(text));

  const actual = await cascade.reply('核实两个目标');
  assert.equal(actual.asyncDispatched, true);
  assert.equal(actual.asyncTargetId, 'child-done');
  assert.equal((actual as { asyncConsumedInTurn?: true }).asyncConsumedInTurn, undefined);
  await flush();
  assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.binding?.asyncTargetId).sort(), ['child-done', 'job-open']);
  assert.equal(ledger.list().every((task) => task.silent === false), true);

  settle({ targetId: 'job-open', kind: 'job', status: 'completed', detail: laterSpeech });
  t.mock.timers.tick(DEFAULT_NATIVE_SPEECH_FALLBACK_MS + 1);
  await flush();
  assert.deepEqual(fallbacks, [consumedSpeech, laterSpeech]);
  assert.equal(fallbacks.filter((text) => text === consumedSpeech).length, 1);
  assert.equal(fallbacks.filter((text) => text === laterSpeech).length, 1);
  assert.equal(ledger.list().every((task) => task.silent === false), true);
});

for (const scope of ['spontaneous', 'notice', 'envelope'] as const) {
  for (const tail of EMPTY_BODIES) {
    test(`I-A11 T-A6 尾步保护 ${scope} ${JSON.stringify(tail)}`, () => {
      const router = new TurnRouter();
      if (scope === 'spontaneous') router.consumeStatus('running', SESSION, SESSION);
      else void router.armForeground({ no: asTurnNo(1), gen: asTurnGen(1) }, '核实资料');
      router.noteTurnStart(1, 1);
      const body = scope === 'envelope' ? ENVELOPE : '已核实的完整结论。';
      router.acceptAssistantText({ turn: 1 }, body);
      if (scope === 'notice') {
        router.observeAnnouncementSource({ type: 'user/message', data: {
          turn: 1, source: { kind: 'agent-message', senderSessionId: 'child-a' },
        } }, SESSION, SESSION, 1);
      }
      router.acceptAssistantText({ turn: 1 }, tail);
      assert.equal(router.readAssistantText(), body);
    });
  }
}

for (const tail of MARKERS) {
  test(`I-A12 T-A7 普通前台保持尾步覆盖 ${tail}`, () => {
    const router = new TurnRouter();
    void router.armForeground({ no: asTurnNo(1), gen: asTurnGen(1) }, '核实资料');
    router.noteTurnStart(1, 1);
    router.acceptAssistantText({ turn: 1 }, '先前正文。');
    router.acceptAssistantText({ turn: 1 }, tail);
    assert.equal(router.readAssistantText(), tail);
    assert.deepEqual(router.readAsyncDispatches(), []);
  });

  test(`T-A7 普通前台尾步覆盖后由 reply 显式失败 ${tail}`, async (t) => {
    const router = new TurnRouter();
    void router.armForeground({ no: asTurnNo(1), gen: asTurnGen(1) }, '核实资料');
    router.noteTurnStart(1, 1);
    router.acceptAssistantText({ turn: 1 }, '先前正文。');
    router.acceptAssistantText({ turn: 1 }, tail);
    const { agent, ask } = makeVoice(t, router.readAssistantText(), { asyncDispatches: router.readAsyncDispatches() });
    await assert.rejects(agent.reply('核实资料'), { message: '清洗后没有可朗读的内容' });
    assert.equal(ask.mock.callCount(), 1);
  });
}

for (const prefix of ['', '[开心]', '[原意: 查天气]']) {
  test(`I-A13 T-A8 合法信封仍可播且保留归属 ${JSON.stringify(prefix)}`, (t) => {
    const { agent, session } = makeVoice(t, '');
    const spoken: Array<{ speech: string; taskId?: string; attemptId?: string; childId?: string }> = [];
    agent.setAnnouncer((speech, _emotion, meta) => spoken.push({ speech, taskId: meta?.taskId, attemptId: meta?.attemptId, childId: meta?.childId }));
    const router = new TurnRouter();
    router.consumeStatus('running', SESSION, SESSION);
    router.noteTurnStart(1, 1);
    if (prefix !== '') router.acceptAssistantText({ turn: 1 }, prefix);
    router.acceptAssistantText({ turn: 1 }, ENVELOPE);
    const preserved = router.readAssistantText();
    const envelope = parseTaskResultEnvelope(preserved);
    assert.equal(envelope?.taskId, 'task-a');
    assert.equal(envelope?.attemptId, 'attempt-a');
    assert.equal(envelope?.childId, 'child-a');
    assert.ok(envelope?.body.includes('已核实的结论。'));
    router.acceptAssistantText({ turn: 1 }, '');
    assert.equal(router.readAssistantText(), preserved);
    router.noteTurnEnd(1, { reason: { kind: 'stop' } }, true);
    for (const effect of router.consumeStatus('idle', SESSION, SESSION)) {
      if (effect.type === 'announce') session.onAnnounce!(effect.text);
    }
    assert.deepEqual(spoken, [{ speech: prefix.startsWith('[原意') ? `${prefix}\n已核实的结论。` : '已核实的结论。', taskId: 'task-a', attemptId: 'attempt-a', childId: 'child-a' }]);
  });
}

const REPLIES: Array<{ label: string; reply: AgentReplyView; target?: string; kind?: 'ack' | 'announce' }> = [
  { label: '目标和正文', reply: { text: '完整结论。', speech: '完整结论。', asyncDispatched: true, asyncDispatches: TARGETS }, target: 'job-a', kind: 'announce' },
  { label: '目标和空正文', reply: { text: '', speech: '', asyncDispatched: true, asyncDispatches: TARGETS }, target: 'job-a', kind: 'ack' },
  { label: '结构化目标和正文省略标志', reply: { text: '完整结论。', speech: '完整结论。', asyncDispatches: TARGETS }, target: 'job-a', kind: 'announce' },
  { label: '兼容目标和正文', reply: { text: '完整结论。', speech: '完整结论。', asyncTargetId: 'job-a', asyncKind: 'job' }, target: 'job-a', kind: 'announce' },
  { label: '同步正文', reply: { text: '同步结论。', speech: '同步结论。' }, kind: 'announce' },
];

for (const { label, reply, target, kind } of REPLIES) {
  test(`I-A1/I-A2/I-A3 Live 与 Cascade 同形回复一致收编 ${label}`, async (t) => {
    const liveLedger = new InMemoryBackgroundTaskLedgerV2();
    const cascadeLedger = new InMemoryBackgroundTaskLedgerV2();
    const inner: AgentProvider = { name: 'slice-a-provider', sessionId: SESSION, reply: async () => reply };
    const live = new LiveOrchestrator({ inner, ledger: liveLedger, log: () => {} });
    const bridge = new CascadeLedgerBridge({ inner, ledger: cascadeLedger, log: () => {} });
    t.after(() => { live.dispose(); bridge.dispose(); });
    const prompts: Array<{ prompt: string; kind?: string }> = [];
    const lane: LiveAudioLane = {
      willServe: () => false, claim: () => null, discard: () => {},
      enqueueSpeech(prompt, meta) {
        prompts.push({ prompt, kind: meta?.kind });
        return { chunks: (async function* () { yield Buffer.from([1, 2]); })(), sampleRate: 24_000, transcript: () => reply.speech || '我来查。' };
      },
    };
    live.attachAudioLane(lane);
    const turn = bridge.beginTurn();
    bridge.settleAsync(turn, Promise.resolve(reply), '核实资料');
    const events = [];
    for await (const event of live.toEngine().respond({
      no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false, text: '核实资料',
    }, new AbortController().signal)) events.push(event);
    await flush();
    const expected = target === undefined ? [] : [target];
    for (const ledger of [liveLedger, cascadeLedger]) {
      assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.binding?.asyncTargetId), expected);
      assert.deepEqual(ledger.list().map((task) => task.attempts[0]?.state), expected.map(() => 'running'));
      assert.deepEqual(ledger.outbox.listAll(), []);
    }
    assert.deepEqual(prompts.map((prompt) => prompt.kind), [kind]);
    if (reply.speech !== '') {
      assert.ok(prompts[0]?.prompt.includes(reply.speech));
      assert.ok(events.some((event) => event.type === 'done' && event.speech === reply.speech));
    }
  });
}

test('I-A1 无目标前台失败在两条流水线均不落账', async (t) => {
  const liveLedger = new InMemoryBackgroundTaskLedgerV2();
  const cascadeLedger = new InMemoryBackgroundTaskLedgerV2();
  const inner: AgentProvider = { name: 'slice-a-failing', reply: async () => { throw new Error('清洗后没有可朗读的内容'); } };
  const live = new LiveOrchestrator({ inner, ledger: liveLedger, log: () => {} });
  const bridge = new CascadeLedgerBridge({ inner, ledger: cascadeLedger, log: () => {} });
  t.after(() => { live.dispose(); bridge.dispose(); });
  bridge.settleAsync(bridge.beginTurn(), inner.reply('核实资料'), '核实资料');
  await assert.rejects(async () => {
    for await (const _event of live.toEngine().respond({ no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false, text: '核实资料' }, new AbortController().signal)) { /* 消费完整引擎轮。 */ }
  }, { message: '清洗后没有可朗读的内容' });
  await flush();
  assert.deepEqual(liveLedger.list(), []);
  assert.deepEqual(cascadeLedger.list(), []);
});

test('A-S2.4 Cascade 显式重试的有目标正文保持运行态', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const first = ledger.create({ query: '核实资料', source: 'tool_call', silent: false });
  ledger.start(first.taskId, first.attemptId);
  ledger.recordResult(first.taskId, first.attemptId, { attemptId: first.attemptId, status: 'failed', summary: '第一次失败。' }, { enqueue: false });
  const bridge = new CascadeLedgerBridge({ ledger, inner: {
    name: 'slice-a-retry', reply: async () => ({ text: '已有部分结论。', speech: '已有部分结论。', asyncDispatches: TARGETS }),
  } });
  t.after(() => bridge.dispose());
  const result = await bridge.retry(first.taskId, 'user_retry');
  assert.equal(result.outcome, 'dispatched');
  const task = ledger.get(first.taskId)!;
  assert.equal(task.attempts.length, 2);
  assert.equal(task.attempts[1]?.state, 'running');
  assert.equal(task.attempts[1]?.binding?.asyncTargetId, 'job-a');
  assert.equal(task.attempts[1]?.result, undefined);
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('A-S2.4 Cascade 重试标志为真但无目标时保持 unknown 防御', async (t) => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const first = ledger.create({ query: '核实资料', source: 'tool_call', silent: false });
  ledger.start(first.taskId, first.attemptId);
  ledger.recordResult(first.taskId, first.attemptId, { attemptId: first.attemptId, status: 'failed', summary: '第一次失败。' }, { enqueue: false });
  const bridge = new CascadeLedgerBridge({ ledger, inner: {
    name: 'slice-a-missing-target', reply: async () => ({ text: '', speech: '', asyncDispatched: true }),
  } });
  t.after(() => bridge.dispose());
  const result = await bridge.retry(first.taskId, 'user_retry');
  assert.equal(result.outcome, 'unknown');
  const task = ledger.get(first.taskId)!;
  assert.equal(task.attempts.length, 2);
  assert.equal(task.attempts[1]?.state, 'unknown');
  assert.equal(task.attempts[1]?.binding, undefined);
  assert.deepEqual(ledger.outbox.listAll(), []);
});

test('I-A19 T-A14 仓根 TurnRouter 合并情绪头并从播报出口保留开心', (t) => {
  const { agent, session } = makeVoice(t, '');
  const spoken: Array<{ speech: string; emotion?: string }> = [];
  agent.setAnnouncer((speech, emotion) => spoken.push({
    speech, ...(emotion === undefined ? {} : { emotion }),
  }));
  const router = new TurnRouter();
  router.consumeStatus('running', SESSION, SESSION);
  router.noteTurnStart(1, 1);
  router.acceptAssistantText({ turn: 1 }, '[开心]');
  router.acceptAssistantText({ turn: 1 }, '天气晴');
  router.noteTurnEnd(1, { reason: { kind: 'stop' } }, true);
  for (const effect of router.consumeStatus('idle', SESSION, SESSION)) {
    if (effect.type === 'announce') session.onAnnounce!(effect.text);
  }
  assert.deepEqual(spoken, [{ speech: '天气晴', emotion: 'happy' }]);
});

test('T-A15 清洗后空正文加合法宿主目标与合法 TASK_RESULT 信封静默移交', async (t) => {
  const envelope = '【TASK_RESULT】\ntaskId=task-a\nattemptId=attempt-a\nchildId=child-a\nbody=[开心]';
  const { agent, ask } = makeVoice(t, envelope, { asyncTargetId: 'job-a', asyncKind: 'job' });
  const reply = await agent.reply('移交空正文');
  assert.equal(reply.speech, '');
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'job-a');
  assert.equal(reply.asyncKind, 'job');
  assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
  assert.equal(ask.mock.callCount(), 1);
});

test('I-A21 A-S2.9 三处使用统一合法目标判据且覆盖输入矩阵', async () => {
  const files = [
    '../src/agent.ts',
    '../src/pipelines/live-orchestrator.ts',
    '../src/pipelines/cascade-ledger-bridge.ts',
  ];
  const sources = files.map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'));
  for (let index = 0; index < files.length; index += 1) {
    assert.match(sources[index]!, /\bisLegalHostAsyncTarget\b/u, `${files[index]} 未引用统一目标判据`);
  }
  assert.doesNotMatch(sources[1]!, /reply\.asyncDispatched\s*===\s*true\s*\|\|/u);

  const sessionTypes = await import('../src/session/types.ts');
  const predicate = Reflect.get(sessionTypes, 'isLegalHostAsyncTarget');
  assert.equal(typeof predicate, 'function', 'session/types.ts 未导出 isLegalHostAsyncTarget');
  const isLegal = predicate as (target: { readonly targetId: string; readonly kind: string }) => boolean;
  for (const [target, expected] of [
    [{ targetId: ' \t', kind: 'job' }, false],
    [{ targetId: 'job-a', kind: 'unsupported' }, false],
    [{ targetId: 'job-a', kind: 'job' }, true],
    [{ targetId: 'child-a', kind: 'continuable_subagent' }, true],
  ] as const) {
    assert.equal(isLegal(target), expected, JSON.stringify(target));
  }
});

test('I-A9 Omni 短人设不含内部标记', () => {
  assert.doesNotMatch(OMNI_SHORT_INSTRUCTIONS, /ASYNC|TASK_RESULT|原意/u);
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(?:ts|mjs|yml)$/u.test(entry.name) ? [path] : [];
  });
}

test('I-A10 A-S1 删除文本协议导出与生产字面量', () => {
  assert.equal('ASYNC_HANDOFF_TAG' in controlTags, false);
  assert.equal('isAsyncDispatchTag' in controlTags, false);
  const violations = [...sourceFiles(fileURLToPath(new URL('../src', import.meta.url))),
    ...sourceFiles(fileURLToPath(new URL('../mcp', import.meta.url)))]
    .filter((file) => !file.endsWith('emotion.ts'))
    .filter((file) => /ASYNC[\]】]|\b(?:ASYNC_HANDOFF_TAG|isAsyncDispatchTag)\b/u.test(readFileSync(file, 'utf8')))
    .map((file) => relative(process.cwd(), file));
  assert.deepEqual(violations, []);
});

test('I-A10 A-S5.4 清洗接口调用仅落在清洗模块与规定日志入口文件', () => {
  const allowed = new Set(['emotion.ts', 'agent.ts', 'background-task-bus.ts']);
  const root = new URL('../src/', import.meta.url);
  const directory = fileURLToPath(root);
  for (const file of sourceFiles(directory)) {
    const source = readFileSync(file, 'utf8');
    if (!/\b(?:stripLegacyAsyncMarker|containsLegacyAsyncMarker)\b/u.test(source)) continue;
    const name = relative(directory, file).replaceAll('\\', '/');
    assert.ok(allowed.has(name), `越界调用或引用 ${name}`);
  }
});

test('I-A10 A-S5.4 仓根调用点限定在 reply、onAnnounce 与 speakable', () => {
  for (const [file, allowed] of [
    ['agent.ts', ['reply', 'onAnnounce']],
    ['background-task-bus.ts', ['speakable']],
  ] as const) {
    const source = ts.createSourceFile(file, readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && /^(?:stripLegacyAsyncMarker|containsLegacyAsyncMarker)$/u.test(node.expression.text)) {
        let owner = '';
        for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
          if (ts.isMethodDeclaration(parent) && ts.isIdentifier(parent.name)) { owner = parent.name.text; break; }
          if (ts.isFunctionDeclaration(parent) && parent.name !== undefined) { owner = parent.name.text; break; }
          if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && ts.isPropertyAccessExpression(parent.left) && parent.left.name.text === 'onAnnounce') {
            owner = 'onAnnounce'; break;
          }
        }
        assert.ok((allowed as readonly string[]).includes(owner), `${file} 的 ${owner} 越过清洗调用边界`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
});

for (const scenario of [
  {
    name: '单个 continuable_subagent 同轮终局且有正文',
    kind: 'continuable_subagent', targets: ['child-a'], settled: ['child-a'],
    text: '已核实的结论。', speech: '已核实的结论。', consumed: true,
  },
  {
    name: '单个 job 同轮终局且有正文',
    kind: 'job', targets: ['job-a'], settled: ['job-a'],
    text: '已核实的结论。', speech: '已核实的结论。', consumed: true,
  },
  {
    name: '目标本轮未终局且有正文时省略消耗字段',
    kind: 'continuable_subagent', targets: ['child-a'], settled: [],
    text: '已收到查询。', speech: '已收到查询。', consumed: false,
  },
  {
    name: 'A-S2.2 目标同轮终局但清洗后正文为空时静默移交并省略消耗字段',
    kind: 'continuable_subagent', targets: ['child-a'], settled: ['child-a'],
    text: '[开心]', speech: '', consumed: false,
  },
  {
    name: 'K6 两个目标仅一个同轮终局时省略消耗字段',
    kind: 'continuable_subagent', targets: ['child-a', 'child-b'], settled: ['child-a'],
    text: '已核实第一项。', speech: '已核实第一项。', consumed: false,
  },
] as const) {
  test(`A-S2.8 仓根宿主帧 → AskResult → VoiceAgent.reply ${scenario.name}`, async (t) => {
    const { kind, targets, settled, text, speech, consumed } = scenario;
    const turn = 1;
    const { session } = createFakeSdkHarness(t, {
      prefix: 'slice-a-consumed-sdk-',
      parentSessionId: SESSION,
      // fake SDK 默认以 completed 结束。这里发送审计帧序列的 stop。
      onRpc(sdk, rpc) {
        if (rpc.method !== 'session/prompt') return false;
        const { sessionId } = rpc.params;
        assert.equal(sessionId, SESSION);
        sdk.send({ id: rpc.id, result: {} });
        sdk.start(sessionId, turn);

        for (const targetId of targets) {
          const callId = `call-${targetId}`;
          sdk.event(sessionId, 'tool/call', {
            turn,
            callId,
            name: kind === 'job' ? 'bash' : 'subagent_fork',
            arguments: kind === 'job'
              ? JSON.stringify({ command: 'echo fixture', run_in_background: true })
              : {},
          });
          if (kind === 'continuable_subagent') {
            sdk.event(sessionId, 'subagent/catalog', { turn, childId: targetId });
          } else {
            sdk.event(sessionId, 'job/registered', {
              jobId: targetId, owner: sessionId, kind: 'background',
              label: 'fixture job', startedAt: 1, toolCall: { callId },
            });
          }
          sdk.event(sessionId, 'tool/result', {
            turn,
            message: {
              role: 'tool', toolCallId: callId,
              content: [{ type: 'text', text: '已派发。' }],
              source: { kind: 'tool', callId },
            },
          });
        }

        for (const targetId of settled) {
          if (kind === 'continuable_subagent') {
            sdk.send({
              method: 'subagent.finished',
              params: {
                parentSessionId: sessionId, childSessionId: targetId,
                status: 'completed', lastAssistantMessage: '子代理已完成核实。',
              },
            });
            sdk.event(sessionId, 'user/message', {
              turn,
              source: { kind: 'subagent-settled', senderSessionId: targetId },
            });
          } else {
            sdk.event(sessionId, 'job/settled', {
              jobId: targetId, owner: sessionId, kind: 'background', label: 'fixture job',
              startedAt: 1, finishedAt: 2, status: 'completed', cause: 'producer',
              producerReported: true,
            });
          }
        }

        sdk.event(sessionId, 'assistant/message', {
          turn, message: { content: [{ type: 'text', text }] },
        });
        sdk.event(sessionId, 'turn/end', { turn, reason: { kind: 'stop' } });
        sdk.status(sessionId, 'idle');
        return true;
      },
    });

    const ask = t.mock.method(session, 'ask');
    const agent = new VoiceAgent(session, () => {}, null);
    t.after(() => agent.dispose());
    const nativeSettled: string[] = [];
    agent.setNativeSettledHandler(({ targetId }) => { nativeSettled.push(targetId); });

    const reply = await agent.reply('核实资料');
    assert.equal(ask.mock.callCount(), 1);
    const askResult = await ask.mock.calls[0]?.result;
    assert.ok(askResult);
    const expectedTargets = targets.map((targetId) => ({ targetId, kind }));
    assert.deepEqual(askResult.asyncDispatches?.map(({ targetId, kind }) => ({ targetId, kind })), expectedTargets);
    assert.deepEqual(reply.asyncDispatches?.map(({ targetId, kind }) => ({ targetId, kind })), expectedTargets);
    assert.deepEqual(nativeSettled, settled);
    assert.equal(askResult.text, text);
    assert.equal(reply.asyncDispatched, true);
    assert.equal(reply.speech, speech);
    if (speech === '') assert.equal(reply.text, '');

    if (consumed) {
      // v3.3 正式签名落地前，用反射检查运行时字段。
      assert.deepEqual({
        ask: Reflect.get(askResult, 'asyncConsumedInTurn'),
        reply: Reflect.get(reply, 'asyncConsumedInTurn'),
      }, { ask: true, reply: true });
    } else {
      assert.equal(Object.hasOwn(askResult, 'asyncConsumedInTurn'), false);
      assert.equal(Object.hasOwn(reply, 'asyncConsumedInTurn'), false);
    }
  });
}

