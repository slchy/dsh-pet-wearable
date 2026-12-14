import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { BackgroundTaskBus } from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import {
  ANNOUNCE_QUIET_MS,
  AnnounceScheduler,
  decideAnnounceFinish,
  decideAnnounceFlush,
  type AnnounceFsm,
  type AnnounceSchedulerOptions,
} from '../src/app/announce-scheduler.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { EngineEvent } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { decideLiveTurn, LiveOrchestrator, type LiveTurnFacts } from '../src/pipelines/live-orchestrator.ts';
import type { AgentReplyView } from '../src/providers.ts';
import { classifyStopRequest, isCancelRequest, isPauseRequest } from '../src/turn-router.ts';

const pauses = [
  '停一下', '停一停', '先停一下', '停一下吧', '停一下。', '停一下停一下', '哎，先停一下',
  '暂停', '暂停一下', '先暂停一下', '等一下', '等等', '等会儿', '等一下，先停一下', '等一下，先停一下。',
  '停', '先停', '停吧', '停停', '停停停',
];

// 82fbabb 的取消词表，移除规格豁免的三个暂停词。
const cancelPhrases = [
  '把刚才的任务取消掉', '把这个任务取消掉', '把那个任务取消掉', '把当前任务取消掉',
  '把刚才的任务取消', '把这个任务取消', '把那个任务取消', '把当前任务取消',
  '取消刚才的任务', '把任务取消掉', '取消这个任务', '取消那个任务', '取消当前任务',
  '把任务取消', '把任务停掉', '把任务停了', '不要执行了', '不用执行了',
  '取消任务', '任务取消', '停止任务', '终止任务', '中止任务', '中断任务', '撤销任务', '撤回任务',
  '停止执行', '别执行了', '不执行了', '不要查了', '不用查了', '不要弄了', '不用弄了',
  '不要做了', '不用做了', '不要管了', '不用管了', '不用跑了', '不用搜了',
  '取消掉', '不要了', '不用了', '别查了', '不查了', '别看了', '不看了', '别弄了', '不弄了',
  '别做了', '不做了', '别管了', '不管了', '别跑了', '不跑了', '别搜了', '不搜了',
  '算了', '取消', '停止', '终止', '中止', '中断', '撤销', '停下', '停掉', '停了',
];

const cancellations = [
  '算了', '算了。', '别查了', '不用了', '取消', '取消任务', '取消任务。', '取消任务取消任务。',
  '不用查了，取消任务。', '好了，不用查了，取消任务吧。', '哎，先帮我取消任务', '帮我取消这个任务',
  '把任务取消掉吧', '把刚才的任务取消了吧', '取消了吧', '停止', '别管了', '算了算了', '停下停下', '先别查了',
  '算了，别查了，先不看了。', '先不看了', '别看了', '算了不看了吧',
  '取消任务，取消任务，取消任务，取消任务。',
  ...cancelPhrases.flatMap((phrase) => [phrase, `先${phrase}`, `${phrase}吧`, `先${phrase}吧`]),
];
const mixedStops = ['停一下，别查了', '先停一下，取消任务', '算了，停一下'];
const normalSpeech = [
  '算了算了他算得对', '你算什么？', '不用了但我还想知道结果', '那台机器算什么配置',
  '好了', '好了好了', '行了', '帮我', '取消了吗？', '任务取消了没', '为什么没有取消任务？',
  '怎么取消任务', '', '。。。',
  '停一下想想', '现在停下来想想', '等一下帮我查个东西', '为什么停一下就取消了',
  '停'.repeat(17), '取消任务'.repeat(4) + '吧',
];
const longestMatches = ['停了', '停掉', '停下', '停止', '先停了', '停掉吧', '停下了', '停止吧', '停了停了'];

function assertCancellation(said: string): void {
  assert.equal(isCancelRequest(said), true, said);
  assert.equal(isPauseRequest(said), false, said);
}

test('T1: 暂停词及其组合只判暂停', () => {
  for (const said of pauses) {
    assert.equal(isPauseRequest(said), true, said);
    assert.equal(isCancelRequest(said), false, said);
    assert.equal(classifyStopRequest(said), 'pause', said);
  }
  for (const said of [...mixedStops, ...longestMatches]) {
    assert.equal(classifyStopRequest(said), 'cancel', said);
  }
});

test('T2: 基线取消短语及口语变体全部保持取消', () => {
  for (const said of cancellations) assertCancellation(said);
});

test('T3: 可完整切分的混合句里取消优先', () => {
  for (const said of mixedStops) assertCancellation(said);
});

test('T4: 正常说话与超过 16 字的输入不触发停控', () => {
  for (const said of normalSpeech) {
    assert.equal(isCancelRequest(said), false, said);
    assert.equal(isPauseRequest(said), false, said);
    assert.equal(classifyStopRequest(said), null, said);
  }
});

test('T4b: 较长的取消词优先于单字「停」', () => {
  for (const said of longestMatches) assertCancellation(said);
});

test('T5: 指定判例与 500 条固定种子组合的暂停和取消互斥', () => {
  const phrases = ['停', '停下', '停了', '停掉', '停止', '停一下', '停一停', '暂停一下', '等会儿', '别查了', '取消任务'];
  const prefixes = ['', '先', '哎，', '好了，'];
  const endings = ['', '吧', '了', '。'];
  let state = 0x5a17;
  function choose<T>(items: readonly T[]): T {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return items[Math.floor(state / 0x1_0000_0000 * items.length)]!;
  }
  const combinations = Array.from({ length: 500 }, () =>
    Array.from({ length: choose([1, 2, 3, 4]) }, () =>
      choose(prefixes) + choose(phrases) + choose(endings)).join(choose(['', '，', ' '])));
  for (const said of [...pauses, ...cancellations, ...mixedStops, ...normalSpeech, ...longestMatches, ...combinations]) {
    assert.equal(isPauseRequest(said) && isCancelRequest(said), false, said);
  }
});

test('T6: 暂停优先于图片、钟点与守卫，取消仍优先于暂停', () => {
  const facts: LiveTurnFacts = {
    text: '先停一下',
    pauseRequest: true,
    cancelActive: false,
    hasImage: false,
    photoHandOff: false,
    laneCanAnswer: true,
    willServe: true,
    canTryText: true,
  };
  assert.deepEqual([
    decideLiveTurn(facts),
    decideLiveTurn({ ...facts, cancelActive: true }),
    decideLiveTurn({ ...facts, hasImage: true, photoHandOff: true }),
    decideLiveTurn({ ...facts, text: '现在几点了' }),
    decideLiveTurn({ ...facts, text: '明天天气怎么样' }),
  ], ['pause_hold', 'cancel_bg', 'pause_hold', 'pause_hold', 'pause_hold']);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function makeLive(t: TestContext) {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const outbox = ledger.outbox;
  const parkedWork = deferred<AgentReplyView>();
  const textReply = { text: '听到了', speech: '听到了' };
  const inner = {
    name: 'dsh',
    reply: t.mock.fn(async (text: string) => text === '静默写入' ? parkedWork.promise : textReply),
    hasActiveBackgroundWork: () => true,
    cancelTurn: t.mock.fn(),
  };
  const logs: string[] = [];
  const host = new LiveOrchestrator({ inner, ledger, now: () => clock.now(), log: (line) => { logs.push(line); } });
  t.after(() => {
    host.dispose();
    parkedWork.resolve({ text: '', speech: '' });
  });
  const discard = t.mock.fn();
  const claim = t.mock.fn(() => null);
  const ackText = '好，不查了';
  const pcm = Buffer.from([1, 2]);
  const enqueueSpeech = t.mock.fn<NonNullable<LiveAudioLane['enqueueSpeech']>>(() => ({
    sampleRate: 24_000,
    chunks: (async function* () { yield pcm; })(),
    transcript: () => ackText,
  }));
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim,
    discard,
    enqueueSpeech,
  };
  host.attachAudioLane(lane);
  const bus = (host as unknown as { bus: BackgroundTaskBus }).bus;
  const cancelAll = t.mock.method(bus, 'cancelAll');
  const dismissPending = t.mock.method(outbox, 'dismissPending');
  const requestCancel = t.mock.method(ledger, 'requestCancel');
  const confirmCancelled = t.mock.method(ledger, 'confirmCancelled');

  // 占住单工工人，直到断言结束都能观察到真正处于 queued 的要播报任务。
  bus.dispatch({ source: 'memory_silent', query: '静默写入', silent: true });
  await clock.drain();
  assert.deepEqual(inner.reply.mock.calls.map(({ arguments: args }) => args[0]), ['静默写入']);
  inner.reply.mock.resetCalls();
  const handedOff = bus.adoptDispatched({ source: 'tool_call', query: '移交的查询' }, {
    asyncKind: 'job', asyncTargetId: 'host-job',
  });
  const queued = bus.dispatch({ source: 'tool_call', query: '排队的查询' });
  const tasks = (bus as unknown as {
    tasks: ReadonlyMap<string, { taskId: string; phase: { kind: string } }>;
  }).tasks;
  const taskPhases = () => [queued, handedOff].map(({ taskId }) =>
    [...tasks.values()].find((task) => task.taskId === taskId)?.phase.kind);
  assert.deepEqual(taskPhases(), ['queued', 'handed_off']);
  assert.equal(bus.hasActiveReportable(), true);

  const report = outbox.enqueue({ payload: { speech: '待播结论' } });
  const previousAttempt = outbox.recordAttempt(report.announceId, { kind: 'interrupted', progress: 'early' });
  assert.equal(previousAttempt.status, 'pending');
  assert.equal(previousAttempt.attempts.length, 1);
  assert.equal(outbox.listPending().length, 1);
  const reportState = () => outbox.get(report.announceId);
  const calls = () => ({
    cancelAll: cancelAll.mock.callCount(),
    dismissPending: dismissPending.mock.callCount(),
    cancelTurn: inner.cancelTurn.mock.callCount(),
    requestCancel: requestCancel.mock.callCount(),
    confirmCancelled: confirmCancelled.mock.callCount(),
    discard: discard.mock.callCount(),
    speakAck: enqueueSpeech.mock.callCount(),
    reply: inner.reply.mock.callCount(),
    claim: claim.mock.callCount(),
  });
  async function respond(text: string): Promise<EngineEvent[]> {
    const events: EngineEvent[] = [];
    for await (const event of host.toEngine().respond({
      text, no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: clock.now(), hasImage: false,
    }, new AbortController().signal)) events.push(event);
    await clock.drain();
    return events;
  }
  return { host, clock, ledger, taskPhases, queued, handedOff, reportState, previousAttempt, calls, inner, respond, logs, enqueueSpeech, ackText, pcm };
}

const noEffects = {
  cancelAll: 0, dismissPending: 0, cancelTurn: 0, requestCancel: 0, confirmCancelled: 0,
  discard: 0, speakAck: 0, reply: 0, claim: 0,
};

test('T7: 语音暂停静默结束，保留后台任务和待播结论', async (t) => {
  const rig = await makeLive(t);
  const ledgerSeq = rig.ledger.ledgerSeq;
  const events = await rig.respond('先停一下');
  assert.deepEqual(rig.calls(), { ...noEffects, discard: 1 });
  assert.deepEqual(rig.taskPhases(), ['queued', 'handed_off']);
  assert.equal(rig.ledger.ledgerSeq, ledgerSeq);
  assert.deepEqual(rig.reportState(), rig.previousAttempt);
  assert.deepEqual(events, [{ type: 'done', fullText: '' }]);
  assert.equal(rig.queued.state(), 'queued');
  assert.equal(rig.handedOff.state(), 'running');
  assert.equal(rig.reportState()?.status, 'pending');
});

test('T8: 文本暂停原样交给宿主一次，保留后台任务和待播结论', async (t) => {
  const rig = await makeLive(t);
  const ledgerSeq = rig.ledger.ledgerSeq;
  const reply = await rig.host.reply('先停一下');
  await rig.clock.drain();
  assert.deepEqual(rig.calls(), { ...noEffects, reply: 1 });
  assert.equal(rig.inner.reply.mock.calls[0]?.arguments[0], '先停一下');
  assert.deepEqual(reply, { text: '听到了', speech: '听到了' });
  assert.deepEqual(rig.taskPhases(), ['queued', 'handed_off']);
  assert.equal(rig.ledger.ledgerSeq, ledgerSeq);
  assert.deepEqual(rig.reportState(), rig.previousAttempt);
});

test('T9: 语音取消仍取消两条任务、作废待播并只说一次取消回执', async (t) => {
  const rig = await makeLive(t);
  const events = await rig.respond('别查了');
  assert.deepEqual(rig.calls(), {
    cancelAll: 1, dismissPending: 1, cancelTurn: 1, requestCancel: 2, confirmCancelled: 2,
    discard: 1, speakAck: 1, reply: 0, claim: 0,
  });
  assert.deepEqual([rig.queued.state(), rig.handedOff.state()], ['cancelled', 'cancelled']);
  const report = rig.reportState();
  assert.equal(report?.status, 'dismissed');
  assert.deepEqual(report.attempts.at(-1)?.outcome, { kind: 'dismissed', reason: 'user_cancel' });
  const [ack] = rig.enqueueSpeech.mock.calls;
  assert.ok(ack);
  assert.match(ack.arguments[0], /后台任务已经停掉了/u);
  assert.equal(ack.arguments[1]?.kind, 'ack');
  assert.deepEqual(events.filter((event) => event.type === 'audio'), [
    { type: 'audio', pcm: rig.pcm, sampleRate: 24_000 },
  ]);
  assert.deepEqual(events.filter((event) => event.type === 'done'), [
    { type: 'done', fullText: rig.ackText, speech: rig.ackText, audioComplete: true },
  ]);
});

test('T10: hold 的 flush 和 finish 决策保留空队列与互斥优先级，撤掉重试', () => {
  const input = {
    disposed: false, phase: 'queued', queueLength: 1, hold: true, wearGate: 'allow',
    graceRemainingMs: 0, foregroundListening: true, quietRemainingMs: 0, backoffRemainingMs: 0,
  } as const;
  const deferredHold = { action: 'defer_hold', nextPhase: 'deferred', cancelRetry: true };
  assert.deepEqual([
    decideAnnounceFlush(input),
    decideAnnounceFlush({ ...input, wearGate: 'not_wearing' }),
    decideAnnounceFlush({ ...input, queueLength: 0 }),
    decideAnnounceFlush({ ...input, disposed: true }),
    decideAnnounceFlush({ ...input, phase: 'opening_mic' }),
    decideAnnounceFlush({ ...input, phase: 'speaking' }),
    decideAnnounceFinish({ disposed: false, pending: true, notWearing: false, hold: true, yielded: false, foregroundBusy: false }),
  ], [
    deferredHold,
    deferredHold,
    { action: 'empty', nextPhase: 'empty' },
    { action: 'noop', nextPhase: 'queued' },
    { action: 'noop', nextPhase: 'opening_mic' },
    { action: 'noop', nextPhase: 'speaking' },
    { nextPhase: 'deferred', scheduleRetry: false, cancelRetry: true },
  ]);
});

function makeScheduler(
  t: TestContext,
  options: Partial<Omit<AnnounceSchedulerOptions, 'clock'>> & { clock?: VirtualClock } = {},
) {
  const clock = options.clock ?? new VirtualClock();
  const attempts: string[] = [];
  const signals: Array<[boolean, boolean]> = [];
  const scheduler = new AnnounceScheduler({
    presence: false,
    foregroundPhase: () => 'listening',
    allowTtsFallback: false,
    speakCanned: async () => { assert.fail('后台播报不能走外部 TTS'); },
    emitAnnounceText: () => { assert.fail('后台播报不能回落成文字'); },
    log: () => {},
    ...options,
    clock,
    onAnnounce: (pending, spoken) => { signals.push([pending, spoken]); },
    speakAnnounce: async (item) => {
      attempts.push(item.speech);
      return options.speakAnnounce?.(item) ?? 'spoken';
    },
  });
  t.after(() => scheduler.dispose());
  return { scheduler, clock, attempts, signals };
}

test('T11: 早段打断回队首，hold 撤掉原重试并保留后入队条目', async (t) => {
  let first = true;
  const { scheduler, clock, attempts } = makeScheduler(t, {
    speakAnnounce: async () => {
      if (!first) return 'spoken';
      first = false;
      return 'defer';
    },
  });
  scheduler.enqueue('被打断的结论');
  await clock.drain();
  assert.deepEqual(attempts.splice(0), ['被打断的结论']);
  assert.equal(scheduler.pendingCount, 1);
  assert.equal(clock.pending, 1, '早段打断已排重试');
  scheduler.setHold(true, 'pause');
  assert.equal(scheduler.isHeld(), true);
  assert.equal(scheduler.phase, 'deferred');
  assert.equal(clock.pending, 0, '置 hold 同步撤掉已排定时器');

  for (let interval = 0; interval < 10; interval += 1) {
    if (interval === 1) scheduler.enqueue('新完成的结论');
    await clock.runUntil(clock.now() + ANNOUNCE_QUIET_MS);
    assert.deepEqual(attempts, []);
    assert.equal(scheduler.isHeld(), true);
    assert.equal(scheduler.phase, 'deferred');
    assert.equal(clock.pending, 0);
  }
  assert.equal(scheduler.pendingCount, 2);

  scheduler.noteUserSpeech(true);
  scheduler.setHold(false, 'next_utterance');
  await clock.runUntil(clock.now() + ANNOUNCE_QUIET_MS - 1);
  assert.deepEqual(attempts, []);
  await clock.runUntil(clock.now() + 1);
  assert.deepEqual(attempts, ['被打断的结论', '新完成的结论']);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(clock.pending, 0);

  const firstInBatch = deferred<'spoken'>();
  const batch = makeScheduler(t, {
    speakAnnounce: async ({ speech }) => speech === '批内第一条' ? firstInBatch.promise : 'spoken',
  });
  t.after(() => firstInBatch.resolve('spoken'));
  batch.scheduler.enqueue('批内第一条');
  batch.scheduler.enqueue('批内第二条');
  assert.deepEqual(batch.attempts, ['批内第一条']);
  batch.scheduler.setHold(true, 'pause');
  firstInBatch.resolve('spoken');
  await batch.clock.runUntil(ANNOUNCE_QUIET_MS);
  assert.deepEqual(batch.attempts, ['批内第一条']);
  assert.equal(batch.scheduler.phase, 'deferred');
  assert.equal(batch.scheduler.pendingCount, 1);
  assert.equal(batch.clock.pending, 0);
  batch.scheduler.setHold(false, 'next_utterance');
  await batch.clock.drain();
  assert.deepEqual(batch.attempts, ['批内第一条', '批内第二条']);
});

test('T12: hold 置位和解除仅改内存标志，不写 Outbox 或账本，不发结算', async (t) => {
  const clock = new VirtualClock();
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const outbox = ledger.outbox;
  const report = outbox.enqueue({ payload: { speech: '已入 Outbox 的汇报' } });
  const writes = [
    t.mock.method(outbox, 'enqueue'), t.mock.method(outbox, 'recordAttempt'),
    t.mock.method(outbox, 'markSourceCovered'), t.mock.method(outbox, 'dismissPending'),
  ];
  const committed = t.mock.fn();
  t.after(ledger.subscribe(committed));
  const settle = t.mock.fn();
  const log = t.mock.fn();
  const { scheduler, attempts, signals } = makeScheduler(t, {
    clock,
    onAnnounceOutcome: (_item, outcome) => outbox.recordAttempt(report.announceId, outcome),
    onAnnounceSettled: settle,
    log,
  });
  const flush = t.mock.method(scheduler, 'flush');
  const seq = ledger.ledgerSeq;
  scheduler.setHold(true, 'pause');
  assert.equal(scheduler.isHeld(), true);
  assert.deepEqual(signals, []);
  scheduler.enqueue({ speech: report.payload.speech, announceId: report.announceId, taskId: 'report-task' });
  await clock.runUntil(2 * ANNOUNCE_QUIET_MS);
  assert.deepEqual(attempts, []);
  assert.equal(scheduler.pendingCount, 1);

  const beforeRelease = signals.slice();
  const beforeFlush = flush.mock.callCount();
  const beforeRepeatedHold = log.mock.callCount();
  scheduler.setHold(true, 'pause');
  assert.equal(flush.mock.callCount(), beforeFlush);
  assert.equal(log.mock.callCount(), beforeRepeatedHold);
  scheduler.noteUserSpeech(true);
  scheduler.setHold(false, 'next_utterance');
  const beforeRepeatedRelease = log.mock.callCount();
  scheduler.setHold(false, 'next_utterance');
  assert.equal(log.mock.callCount(), beforeRepeatedRelease);
  await clock.drain();
  assert.equal(scheduler.isHeld(), false);
  assert.equal(flush.mock.callCount(), beforeFlush + 1);
  assert.deepEqual(attempts, []);
  assert.deepEqual(signals, beforeRelease);
  assert.deepEqual(writes.map(({ mock }) => mock.callCount()), [0, 0, 0, 0]);
  assert.equal(committed.mock.callCount(), 0);
  assert.equal(settle.mock.callCount(), 0);
  assert.equal(ledger.ledgerSeq, seq);
  assert.deepEqual(outbox.get(report.announceId), report);
});

test('T13: DialogRuntime 由成句提前暂停，只有普通定稿触发解除和补播', async (t) => {
  const clock = new VirtualClock();
  const first = deferred<'defer'>();
  const foreground = deferred<AgentReplyView>();
  const commitSeq = asCommitSeq(5);
  const attempts: string[] = [];
  const runtime = new DialogRuntime({
    clock,
    caps: {
      audioIn: 'pcm16', capture: {}, presence: false, power: false, summon: false,
      listenStart: false, played: false, ignorePhrases: [],
    },
    agent: {
      name: 'dsh',
      reply: async (text) => text === '你好' ? foreground.promise : { text: '', speech: '' },
    },
    ticketContext: { baseCommitSeq: () => commitSeq, now: () => clock.now() },
    tts: { name: 'tts', sampleRate: 24_000, async *synthesize() {} },
    downlink: { sendAudio: () => {}, sendControl: () => {} },
    imageQuestion: '', photoDir: '', photoTimeoutMs: 1_000, confirmTimeoutMs: 1_000, playbackTailMs: 0,
    allowTtsFallback: false,
    speakAnnounce: async ({ speech }) => {
      attempts.push(speech);
      return attempts.length === 1 ? first.promise : 'spoken';
    },
    cancelAnnounce: () => { if (attempts.length === 1) first.resolve('defer'); },
    env: { call: () => true, assemble: () => {}, end: () => {} },
    log: () => {},
  });
  t.after(() => {
    runtime.dispose();
    first.resolve('defer');
    foreground.resolve({ text: '', speech: '' });
  });
  const { announcer } = runtime as unknown as { announcer: AnnounceScheduler };
  const flush = t.mock.method(announcer, 'flush');

  runtime.dispatch({ type: 'utterance', text: '你好' });
  await clock.drain();
  assert.deepEqual(runtime.dispatch({ type: 'sentence', text: '停一下', commitSeq }), [
    { type: 'drop', why: 'pre-turn' },
  ]);
  assert.equal(announcer.isHeld(), false, '开轮前录入的迟到成句不置 hold');
  foreground.resolve({ text: '', speech: '' });
  await clock.drain();
  runtime.dispatch({ type: 'partial', text: '停一下' });
  assert.equal(announcer.isHeld(), false);
  await clock.runUntil(ANNOUNCE_QUIET_MS);
  runtime.enqueueAnnounce('插话前的结论');
  await clock.drain();
  assert.deepEqual(attempts, ['插话前的结论']);
  assert.equal(announcer.busy, true);

  runtime.dispatch({ type: 'sentence', text: '先停一下' });
  const heldAtSentence = announcer.isHeld();
  await clock.runUntil(clock.now() + 2 * ANNOUNCE_QUIET_MS);
  assert.deepEqual(attempts, ['插话前的结论'], '暂停定稿前已挡住续播');
  assert.equal(heldAtSentence, true, '成句即置 hold');

  runtime.dispatch({ type: 'utterance', text: '先停一下' });
  assert.equal(announcer.isHeld(), true);
  await clock.drain();
  runtime.dispatch({ type: 'utterance', text: '嗯' });
  assert.equal(announcer.isHeld(), true);
  runtime.dispatch({ type: 'partial', text: '好了，继续说吧。' });
  runtime.dispatch({ type: 'sentence', text: '好了，继续说吧。' });
  await clock.runUntil(clock.now() + 2 * ANNOUNCE_QUIET_MS);
  assert.deepEqual(attempts, ['插话前的结论']);
  assert.equal(announcer.isHeld(), true);

  let before = flush.mock.callCount();
  runtime.dispatch({ type: 'utterance', text: '好了，继续说吧。' });
  assert.equal(announcer.isHeld(), false);
  assert.equal(flush.mock.callCount(), before + 1, '解除 hold 同步请求一次 flush');
  await clock.runUntil(clock.now() + ANNOUNCE_QUIET_MS);
  assert.deepEqual(attempts, ['插话前的结论', '插话前的结论']);

  runtime.dispatch({ type: 'sentence', text: '停一下' });
  assert.equal(announcer.isHeld(), true);
  runtime.enqueueAnnounce('第二条结论');
  before = flush.mock.callCount();
  runtime.dispatch({ type: 'utterance', text: '停一下，我想问个别的' });
  assert.equal(announcer.isHeld(), false);
  assert.equal(flush.mock.callCount(), before + 1);
  await clock.runUntil(clock.now() + ANNOUNCE_QUIET_MS);
  assert.deepEqual(attempts, ['插话前的结论', '插话前的结论', '第二条结论']);

  runtime.dispatch({ type: 'utterance', text: '停一下' });
  assert.equal(announcer.isHeld(), true, '直接收到暂停定稿也会置 hold');
});

function generations(scheduler: AnnounceScheduler): [number, number] {
  const { fsm } = scheduler as unknown as { fsm: AnnounceFsm };
  return [fsm.generation, fsm.clearGeneration];
}

test('T15: clear 同步复位 hold，只推进一次代次并按原结算路径释放播报', async (t) => {
  const dropped: string[] = [];
  const onAnnounceDropped: AnnounceSchedulerOptions['onAnnounceDropped'] = ({ speech }) => { dropped.push(speech); };
  const idle = makeScheduler(t, { onAnnounceDropped });
  const idleFlush = t.mock.method(idle.scheduler, 'flush');
  assert.equal(idle.scheduler.isHeld(), false, '新调度器初始未暂停');
  idle.scheduler.noteUserSpeech(true);
  idle.scheduler.enqueue({ speech: '排队结论', taskId: 'queued' });
  assert.ok(idle.signals.some(([pending]) => pending), '清空前已发待播通知');
  idle.scheduler.setHold(true, 'pause');
  assert.equal(idle.scheduler.isHeld(), true);
  assert.equal(idle.scheduler.busy, false);
  const [gen, clearGen] = generations(idle.scheduler);
  const signalCount = idle.signals.length;
  const flushCount = idleFlush.mock.callCount();
  idle.scheduler.clear();
  assert.equal(idle.scheduler.isHeld(), false);
  assert.deepEqual(generations(idle.scheduler), [gen + 1, clearGen + 1]);
  assert.deepEqual(idle.signals.slice(signalCount), [[false, false]]);
  assert.equal(idle.scheduler.phase, 'empty');
  assert.equal(idle.scheduler.pendingCount, 0);
  assert.equal(idle.clock.pending, 0);
  await idle.clock.drain();
  assert.equal(idleFlush.mock.callCount(), flushCount);
  assert.deepEqual(idle.signals.slice(signalCount), [[false, false]]);
  assert.deepEqual(dropped, ['排队结论']);
  idle.scheduler.enqueue('清空后新结论');
  await idle.clock.runUntil(ANNOUNCE_QUIET_MS);
  assert.deepEqual(idle.attempts, ['清空后新结论']);

  const late = deferred<'defer'>();
  const busy = makeScheduler(t, { speakAnnounce: () => late.promise, onAnnounceDropped });
  t.after(() => late.resolve('defer'));
  const busyFlush = t.mock.method(busy.scheduler, 'flush');
  busy.scheduler.enqueue({ speech: '在途结论', taskId: 'active' });
  assert.equal(busy.scheduler.phase, 'speaking');
  busy.scheduler.setHold(true, 'pause');
  assert.equal(busy.scheduler.isHeld(), true);
  const [busyGen, busyClearGen] = generations(busy.scheduler);
  const busySignals = busy.signals.length;
  const busyFlushes = busyFlush.mock.callCount();
  busy.scheduler.clear();
  assert.equal(busy.scheduler.isHeld(), false);
  assert.deepEqual(generations(busy.scheduler), [busyGen + 1, busyClearGen + 1]);
  assert.equal(busy.signals.length, busySignals);
  await busy.clock.drain();
  assert.equal(busy.signals.length, busySignals);
  assert.equal(busyFlush.mock.callCount(), busyFlushes);
  assert.deepEqual(dropped, ['排队结论']);
  late.resolve('defer');
  await busy.clock.runUntil(ANNOUNCE_QUIET_MS);
  assert.deepEqual(busy.signals.slice(busySignals), [[false, false]]);
  assert.equal(busyFlush.mock.callCount(), busyFlushes);
  assert.deepEqual(dropped, ['排队结论', '在途结论']);
  assert.deepEqual(busy.attempts, ['在途结论']);
  assert.equal(busy.scheduler.phase, 'empty');
  assert.equal(busy.scheduler.pendingCount, 0);
  assert.equal(busy.clock.pending, 0);

  const disposed = makeScheduler(t, { onAnnounceDropped });
  const disposedFlush = t.mock.method(disposed.scheduler, 'flush');
  disposed.scheduler.setHold(true, 'pause');
  assert.equal(disposed.scheduler.isHeld(), true);
  disposed.scheduler.dispose();
  assert.equal(disposed.scheduler.isHeld(), true, 'dispose 不改 hold');
  const before = generations(disposed.scheduler);
  disposed.scheduler.clear();
  await disposed.clock.drain();
  assert.equal(disposed.scheduler.isHeld(), true);
  assert.deepEqual(generations(disposed.scheduler), before);
  assert.equal(disposed.scheduler.phase, 'empty');
  assert.equal(disposed.scheduler.pendingCount, 0);
  assert.equal(disposed.clock.pending, 0);
  assert.deepEqual(disposed.signals, []);
  assert.deepEqual(disposed.attempts, []);
  assert.equal(disposedFlush.mock.callCount(), 0);
  assert.deepEqual(dropped, ['排队结论', '在途结论']);
});

test('T16: 开麦期间置 hold，保留待播结论直到解除并满足安静窗', async (t) => {
  const micOpen = deferred<boolean>();
  const { scheduler, clock, attempts } = makeScheduler(t, {
    isFloorAvailable: () => true,
    announceMic: {
      listenStart: true,
      micOpenTimeoutMs: 1_500,
      listenMs: 1_000,
      call: () => {},
      awaitMicOpen: () => micOpen.promise,
    },
  });
  t.after(() => micOpen.resolve(true));
  const speech = '等待开麦的结论';
  scheduler.enqueue(speech);
  assert.equal(scheduler.phase, 'opening_mic');
  scheduler.setHold(true, 'pause');
  micOpen.resolve(true);
  await clock.drain();
  assert.deepEqual(attempts, []);
  assert.notEqual(scheduler.phase, 'speaking');
  assert.equal(scheduler.pendingCount, 1);
  assert.equal(scheduler.isHeld(), true);

  scheduler.noteUserSpeech(true);
  scheduler.setHold(false, 'next_utterance');
  await clock.runUntil(clock.now() + ANNOUNCE_QUIET_MS - 1);
  assert.deepEqual(attempts, []);
  await clock.runUntil(clock.now() + 1);
  assert.deepEqual(attempts, [speech]);
});

test('T17: 播报挂起期间置 hold，fallback 保留条目并等解除后重试', async (t) => {
  const fallback = deferred<'fallback'>();
  const speakAnnounce = t.mock.fn<NonNullable<AnnounceSchedulerOptions['speakAnnounce']>>(async () => 'spoken');
  speakAnnounce.mock.mockImplementationOnce(() => fallback.promise);
  const emitAnnounceText = t.mock.fn();
  const speakCanned = t.mock.fn(async () => {});
  const onAnnounceOutcome = t.mock.fn();
  const { scheduler, clock } = makeScheduler(t, {
    allowTtsFallback: false,
    speakAnnounce,
    emitAnnounceText,
    speakCanned,
    onAnnounceOutcome,
  });
  t.after(() => fallback.resolve('fallback'));
  const item = { speech: '等待播报的结论', announceId: 'announce-fallback', taskId: 'task-fallback' };
  scheduler.enqueue(item);
  assert.equal(scheduler.phase, 'speaking');
  assert.deepEqual(speakAnnounce.mock.calls.map(({ arguments: args }) => args[0]), [item]);
  scheduler.setHold(true, 'pause');
  fallback.resolve('fallback');
  await clock.drain();
  assert.equal(emitAnnounceText.mock.callCount(), 0);
  assert.equal(speakCanned.mock.callCount(), 0);
  assert.equal(onAnnounceOutcome.mock.callCount(), 0);
  assert.equal(scheduler.pendingCount, 1);
  assert.equal(scheduler.isHeld(), true);
  assert.equal(clock.pending, 0);

  scheduler.setHold(false, 'next_utterance');
  await clock.drain();
  assert.deepEqual(speakAnnounce.mock.calls.map(({ arguments: args }) => args[0]), [item, item]);
});
