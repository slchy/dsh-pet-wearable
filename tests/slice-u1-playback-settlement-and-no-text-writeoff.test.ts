import assert from 'node:assert/strict';
import { test } from 'node:test';

import { VirtualClock } from '../src/pet/sim/clock.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, FastVoiceEngine, PlaybackSettlement, TurnInput } from '../src/engine-contract.ts';
import { outcomeOf, TRUNCATED_EPSILON_MS } from '../src/engine-contract.ts';
import {
  InMemoryAnnouncementOutbox,
  isPlaybackDeliveryComplete,
  settlePlaybackToDeliveryOutcome,
  SpeechAlreadyClaimedError,
  type AnnouncementStatus,
  type DeliveryAttemptOutcome,
  type PlaybackDeliveryContext,
} from '../src/announcement-outbox.ts';
import {
  initialKernelState,
  reduceKernel,
  type Effect,
  type KernelEvent,
  type TurnTicket,
} from '../src/kernel.ts';
import { applyEffects, type KernelPorts, type KernelSettlement } from '../src/kernel-runtime.ts';
import { CascadeVoiceEngine } from '../src/engines/cascade-voice-engine.ts';
import { streamLiveAnswer, type LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  listUnspokenReports,
  reduceLiveSession,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import {
  InMemoryBackgroundTaskLedgerV2,
  isAttemptSpeechPending,
} from '../src/background-task-ledger-v2.ts';
import type { AgentAudioAnswer, AgentProvider, TtsProvider, TurnOutcomeReconciliation } from '../src/providers.ts';
import type { AttemptRef } from '../src/task-identity.ts';

const CAPS = {
  audioIn: 'pcm16' as const,
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

const DOWNLINK = { sendAudio: () => {}, sendControl: () => {} };
const PCM = Buffer.alloc(4_800, 1);
const REF_A: AttemptRef = { taskId: 'task-a', attemptId: 'attempt-a' };
const REF_B: AttemptRef = { taskId: 'task-b', attemptId: 'attempt-b' };

function ticket(no: number, gen: number): TurnTicket {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

function turnInput(text = '你好'): TurnInput {
  return {
    text,
    no: asTurnNo(1),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 1_000,
    hasImage: false,
    ticket: ticket(1, 0),
  };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

function audioBytes(events: readonly EngineEvent[]): number {
  return events.reduce((bytes, event) => event.type === 'audio' ? bytes + event.pcm.byteLength : bytes, 0);
}

function doneEvent(events: readonly EngineEvent[]): Extract<EngineEvent, { type: 'done' }> {
  const done = events.at(-1);
  assert.ok(done?.type === 'done');
  return done;
}

function assertEngineCompletion(events: readonly EngineEvent[], bytes: number, complete: boolean): void {
  assert.equal(audioBytes(events), bytes);
  assert.equal(doneEvent(events).audioComplete === true, complete);
}

function playback(
  overrides: Partial<PlaybackSettlement> = {},
): PlaybackSettlement {
  return {
    ticket: { no: asTurnNo(1), gen: asTurnGen(0) },
    inject: 'none',
    heardMs: 10_000,
    totalAudioMs: 10_000,
    truncated: false,
    generationComplete: true,
    endedAtMs: 11_000,
    ...overrides,
  };
}

function sessionWithCompletedTask(summary: string, hasAttempt: boolean): LiveSessionState {
  const taskId = 'task-report';
  const identity = hasAttempt ? { taskId, attemptId: 'attempt-report' } : { taskId };
  let state = initialLiveSessionState();
  state = reduceLiveSession(state, {
    type: 'turn.delegated',
    turnNo: 1,
    rawAsr: '查询报告',
    query: '查询报告',
    ...identity,
    toolCallId: 'call-report',
  }).state;
  return reduceLiveSession(state, {
    type: 'task.completed',
    report: {
      ...identity,
      source: 'tool_call',
      query: '查询报告',
      summary,
    },
    turnNo: 1,
  }).state;
}

function makeDialog(clock: VirtualClock, engine: FastVoiceEngine, agent?: AgentProvider): DialogRuntime {
  return new DialogRuntime({
    clock,
    caps: CAPS,
    agent: agent ?? {
      name: 'u1-test-agent',
      reply: async () => ({ text: '', speech: '' }),
    },
    tts: { name: 'u1-test-tts', sampleRate: 24_000, async *synthesize() { yield PCM; } },
    engine,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    env: { call: () => true, assemble: () => {}, end: () => {} },
    log: () => {},
  });
}

function liveAnswer(
  chunks: readonly Buffer[],
  transcript: string,
  wasCancelled: () => boolean = () => false,
): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    chunks: (async function* () { yield* chunks; })(),
    transcript: () => transcript,
    wasCancelled,
  };
}

function liveLane(answer: AgentAudioAnswer | null): LiveAudioLane {
  return {
    willServe: () => true,
    claim: () => answer,
    discard: () => {},
  };
}

const first = ticket(1, 0);
const second = ticket(2, 0);

function playingTurn(current = first) {
  return reduceKernel(initialKernelState(), [
    { type: 'turnStarted', ticket: current, atMs: 1_000 },
    { type: 'audioStarted', ticket: current },
    { type: 'audioSent', mediaMs: 1_000, atMs: 1_100 },
  ]).state;
}

function settlementOf(effects: readonly Effect[]): Extract<Effect, { type: 'settleTurn' }> {
  const settlements = effects.filter((effect) => effect.type === 'settleTurn');
  assert.equal(settlements.length, 1);
  return settlements[0]!;
}

const bargeIn = { type: 'bargeIn', why: '用户插话', atMs: 2_100 } satisfies KernelEvent;
const audioComplete = { type: 'audioComplete', ticket: first } satisfies KernelEvent;

test('S1 audioComplete updates only current playback without changing dialog phase', () => {
  const playing = playingTurn();
  const completed = reduceKernel(playing, [audioComplete]);
  assert.deepEqual(completed.state, {
    ...playing,
    playback: { ...playing.playback, generationComplete: true },
  });
  assert.deepEqual(completed.effects, []);
});

test('S1 audioComplete preserves the closed phase', () => {
  const closed = reduceKernel(playingTurn(), [{ type: 'closed' }]).state;
  const completed = reduceKernel(closed, [audioComplete]);
  assert.equal(completed.state.dialog.phase, 'closed');
  assert.equal(completed.state.playback.generationComplete, true);
  assert.deepEqual(completed.effects, []);
});

test('S1 stale tickets and empty playback ignore audioComplete', () => {
  const initial = initialKernelState();
  const playing = playingTurn(second);
  for (const state of [initial, playing]) {
    const result = reduceKernel(state, [audioComplete]);
    assert.deepEqual(result.state, state);
    assert.deepEqual(result.effects, []);
  }
});

test('S1 playback initializes and resets generationComplete for each turn', () => {
  const initial = initialKernelState();
  assert.equal(initial.playback.generationComplete, false);
  assert.equal(playingTurn().playback.generationComplete, false);

  const playing = playingTurn();
  const complete = { ...playing, playback: { ...playing.playback, generationComplete: true } };
  const nextTurn = { type: 'turnStarted', ticket: second, atMs: 2_100 } satisfies KernelEvent;
  const turnEnded = { type: 'turnEnded', ticket: first, atMs: 2_100 } satisfies KernelEvent;
  for (const event of [nextTurn, bargeIn, turnEnded]) {
    const result = reduceKernel(complete, [event]);
    assert.equal(result.state.playback.generationComplete, false, event.type);
    assert.deepEqual(result.state.playback.ticket, event === nextTurn ? second : null, event.type);
  }
});

for (const completeBeforeBargeIn of [false, true]) {
  test(`S1 bargeIn and late turnEnded preserve generationComplete=${completeBeforeBargeIn}`, () => {
    const playing = playingTurn();
    const state = completeBeforeBargeIn ? reduceKernel(playing, [audioComplete]).state : playing;
    const interrupted = reduceKernel(state, [bargeIn]);
    const settlement = settlementOf(interrupted.effects);
    assert.deepEqual(settlement.outcome, {
      stale: true, heardMs: 1_000, totalAudioMs: 1_000, truncated: false,
    });
    assert.equal(settlement.generationComplete, completeBeforeBargeIn);
    assert.equal(interrupted.state.ledger.lastSettled?.generationComplete, completeBeforeBargeIn);

    const repeated = reduceKernel(interrupted.state, [
      { type: 'turnEnded', ticket: first, atMs: 2_200 },
    ]);
    assert.deepEqual(repeated.effects, [settlement]);
    assert.deepEqual(repeated.state.ledger, interrupted.state.ledger);
  });
}

test('S1 late turnEnded cannot inherit completion from playback owned by another ticket', () => {
  const playing = playingTurn(second);
  const completed = { ...playing, playback: { ...playing.playback, generationComplete: true } };
  const late = reduceKernel(completed, [{ type: 'turnEnded', ticket: first, atMs: 2_100 }]);
  assert.deepEqual(late.state.playback, completed.playback);
  const settlement = settlementOf(late.effects);
  assert.deepEqual(settlement.ticket, first);
  assert.equal(settlement.generationComplete, false);
  assert.equal(settlement.outcome.totalAudioMs, 0);
  assert.equal(late.state.ledger.lastSettled?.generationComplete, false);
});

test('S2 applyEffects forwards generationComplete to the settlement port', () => {
  const seen: KernelSettlement[] = [];
  const ports: KernelPorts = {
    stopDeviceAudio: () => {},
    invalidateTurn: () => {},
    abortEngine: () => {},
    settleTurn: (settlement) => seen.push(settlement),
  };
  const effect: Effect = {
    type: 'settleTurn',
    ticket: ticket(7, 2),
    outcome: { stale: false, truncated: true, heardMs: 17, totalAudioMs: 80 },
    reflect: false,
    inject: 'none',
    lane: 'live',
    endedAtMs: 9_000,
    generationComplete: true,
  };
  applyEffects([effect], ports);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.generationComplete, true);
});

test('S2 DialogRuntime reconciles the seven playback fields once per ticket', () => {
  const reconciled: TurnOutcomeReconciliation[] = [];
  const agent: AgentProvider = {
    name: 'reconcile-spy',
    reply: async () => ({ text: '', speech: '' }),
    reconcileTurnOutcome: (settlement) => reconciled.push(settlement),
  };
  const runtime = makeDialog(new VirtualClock(), {
    mode: 'live',
    isHealthy: () => true,
    abortSpeculation: () => {},
    respond: async function* () {},
  }, agent);
  try {
    const kernel = runtime.core.runtime;
    kernel.dispatchAndApply({ type: 'beginTurn', atMs: 1_000 });
    const current = kernel.state.dialog.ticket!;
    kernel.dispatchAndApply({ type: 'audioStarted', ticket: current });
    kernel.dispatchAndApply({ type: 'audioSent', mediaMs: 800, atMs: 1_100 });
    kernel.dispatchAndApply({ type: 'audioComplete', ticket: current });
    kernel.dispatchAndApply({ type: 'bargeIn', why: '插话', atMs: 1_200 });
    kernel.dispatchAndApply({ type: 'turnEnded', ticket: current, atMs: 1_600 });

    assert.deepEqual(reconciled, [{
      ticket: { no: current.no, gen: current.gen },
      inject: 'none',
      heardMs: 100,
      totalAudioMs: 800,
      truncated: true,
      generationComplete: true,
      endedAtMs: 1_200,
    }]);
  } finally {
    runtime.dispose();
  }
});

function testEngine(respond: FastVoiceEngine['respond']): FastVoiceEngine {
  return { mode: 'live', isHealthy: () => true, abortSpeculation: () => {}, respond };
}

for (const complete of [undefined, false, true] as const) {
  test(`S3 TurnRunner settles an active turn with done.audioComplete=${complete}`, async () => {
    const engine = testEngine(async function* () {
      yield { type: 'audio', pcm: PCM, sampleRate: 24_000 };
      yield { type: 'done', fullText: '答复', ...(complete === undefined ? {} : { audioComplete: complete }) };
    });
    const clock = new VirtualClock(1_000);
    const dialog = makeDialog(clock, engine);
    const completions: TurnTicket[] = [];
    dialog.core.runtime.subscribe((_prev, _next, event) => {
      if (event.type === 'audioComplete') completions.push(event.ticket);
    });

    try {
      const turn = dialog.runner.run('你好');
      await clock.runUntil(2_000);
      assert.ok(await turn);
      const settled = dialog.core.runtime.state.ledger.lastSettled;
      assert.ok(settled);
      assert.equal(settled.outcome.totalAudioMs, 100);
      assert.equal(settled.generationComplete, complete === true);
      assert.deepEqual(completions, complete === true ? [settled.ticket] : []);
    } finally {
      dialog.dispose();
    }
  });
}

for (const interrupt of ['bargeIn', 'abort'] as const) {
  test(`S3 TurnRunner ignores late done.audioComplete after ${interrupt}`, async () => {
    let stop!: () => void;
    let abortedAtLateDone = false;
    const engine = testEngine(async function* (_turn, signal) {
      yield { type: 'audio', pcm: PCM, sampleRate: 24_000 };
      stop();
      abortedAtLateDone = signal.aborted;
      // A provider response already in transit can arrive after cancellation.
      yield { type: 'done', fullText: '迟到答复', audioComplete: true };
    });
    const clock = new VirtualClock(1_000);
    const dialog = makeDialog(clock, engine);
    const completions: TurnTicket[] = [];
    const playbackAtInterrupt: number[] = [];
    dialog.core.runtime.subscribe((_prev, _next, event) => {
      if (event.type === 'audioComplete') completions.push(event.ticket);
    });
    stop = () => {
      playbackAtInterrupt.push(dialog.core.runtime.state.playback.sentMediaMs);
      if (interrupt === 'bargeIn') {
        dialog.dispatch({ type: 'partial', text: '停一下' });
      } else {
        dialog.runner.invalidateTurn(dialog.core.fsm.ticket());
      }
    };

    try {
      const turn = dialog.runner.run('你好');
      await clock.runUntil(2_000);
      assert.ok(await turn);
      assert.deepEqual(playbackAtInterrupt, [100]);
      assert.equal(abortedAtLateDone, true);
      assert.equal(dialog.core.runtime.state.ledger.lastSettled?.generationComplete, false);
      assert.deepEqual(completions, []);
    } finally {
      dialog.dispose();
    }
  });
}

const audioCases = [
  { name: 'complete', pcm: PCM, cancelled: false, complete: true },
  { name: 'cancelled by lane', pcm: PCM, cancelled: true, complete: false },
  { name: 'zero bytes', pcm: Buffer.alloc(0), cancelled: false, complete: false },
] as const;

for (const scenario of audioCases) {
  test(`S3 streamLiveAnswer with ${scenario.name} audio`, async () => {
    const answer = liveAnswer([scenario.pcm], '回答正文。', () => scenario.cancelled);
    const events = await collect(streamLiveAnswer(answer, new AbortController().signal));
    assertEngineCompletion(events, scenario.pcm.length, scenario.complete);
  });
}

test('S3 streamLiveAnswer cannot certify audio after the signal aborts midstream', async () => {
  const controller = new AbortController();
  const source = streamLiveAnswer(liveAnswer([PCM], '回答正文。'), controller.signal);
  const events: EngineEvent[] = [];
  for await (const event of source) {
    events.push(event);
    if (event.type === 'audio') controller.abort();
  }
  assert.equal(audioBytes(events), PCM.length);
  assert.ok(controller.signal.aborted);
  assert.equal(events.some((event) => event.type === 'done' && event.audioComplete === true), false);
});

const cascadeSpeech = '合成回答正文。';
const cascadeResponders = {
  CascadeVoiceEngine: (tts: TtsProvider) => new CascadeVoiceEngine({
    isReady: () => true,
    ask: async (_turn, emit) => {
      emit(cascadeSpeech);
      return { text: cascadeSpeech, speech: cascadeSpeech };
    },
    tts,
  }),
  CascadeAgent: (tts: TtsProvider) => new CascadeAgent({
    inner: { name: 'cascade-inner', reply: async () => ({ text: cascadeSpeech, speech: cascadeSpeech }) },
    apiKey: '',
    speculate: false,
    prefetch: false,
  }).toEngine(tts),
};

for (const [engineName, createEngine] of Object.entries(cascadeResponders)) {
  for (const outcome of ['complete', 'partial failure', 'zero bytes'] as const) {
    test(`S3 ${engineName} with ${outcome} TTS`, async () => {
      const pcm = outcome === 'zero bytes' ? Buffer.alloc(0) : PCM;
      const requested: string[] = [];
      const tts: TtsProvider = {
        name: 'test-tts',
        sampleRate: 24_000,
        async *synthesize(text) {
          requested.push(text);
          yield pcm;
          if (outcome === 'partial failure') throw new Error('TTS failed after first chunk');
        },
      };
      const events = await collect(createEngine(tts).respond(turnInput(), new AbortController().signal));
      assert.deepEqual(requested, [cascadeSpeech]);
      assertEngineCompletion(events, pcm.length, outcome === 'complete');
    });
  }
}

for (const scenario of audioCases) {
  test(`S3 LiveOrchestrator fallbackDsh via speakViaOmni with ${scenario.name} audio`, async () => {
    const replyText = '后台已经核对了结果。';
    const backendCalls: string[] = [];
    const speechCalls: Array<string | undefined> = [];
    const orchestrator = new LiveOrchestrator({
      inner: {
        name: 'fallback-agent',
        reply: async (text) => {
          backendCalls.push(text);
          return { text: replyText, speech: replyText, path: 'dsh' };
        },
      },
    });
    const lane: LiveAudioLane = {
      willServe: () => false,
      claim: () => null,
      discard: () => {},
      enqueueSpeech: (_prompt, meta) => {
        speechCalls.push(meta?.kind);
        return liveAnswer([scenario.pcm], replyText, () => scenario.cancelled);
      },
    };
    orchestrator.attachAudioLane(lane);
    try {
      const events = await collect(orchestrator.toEngine().respond(turnInput(), new AbortController().signal));
      assert.equal(backendCalls.length, 1);
      assert.deepEqual(speechCalls, ['announce']);
      assert.ok(events.some((event) => event.type === 'meta' && event.path === 'dsh'));
      assert.equal(doneEvent(events).speech, replyText);
      assertEngineCompletion(events, scenario.pcm.length, scenario.complete);
    } finally {
      orchestrator.dispose();
    }
  });
}

const remainingText = '这部分正文还需要继续播报。';
const shortText = '开头';
const interruptedGeneration = { generationComplete: false, heardMs: 1_000, totalAudioMs: 1_000 };

interface DeliveryCase {
  readonly name: string;
  readonly facts: Partial<PlaybackSettlement>;
  readonly context: PlaybackDeliveryContext;
  readonly complete: boolean;
  readonly outcome: DeliveryAttemptOutcome | null;
  readonly status: AnnouncementStatus;
  readonly earlyInterrupts?: number;
}

const deliveryCases: readonly DeliveryCase[] = [
  {
    name: 'zero audio', facts: { totalAudioMs: 0, heardMs: 0 },
    context: { remainingText, explicitPause: true },
    complete: false, outcome: null, status: 'pending',
  },
  {
    name: '10 of 160 ms despite the dialogue tolerance',
    facts: { heardMs: 10, totalAudioMs: 160 }, context: { remainingText },
    complete: false, outcome: { kind: 'interrupted', progress: 'early', remainingText },
    status: 'pending', earlyInterrupts: 1,
  },
  {
    name: 'incomplete stream with all sent audio heard and no text',
    facts: interruptedGeneration, context: { remainingText },
    complete: false, outcome: { kind: 'interrupted', progress: 'early', remainingText },
    status: 'pending', earlyInterrupts: 1,
  },
  {
    name: 'incomplete stream with short spoken text',
    facts: interruptedGeneration, context: { spokenText: shortText, remainingText, explicitPause: false },
    complete: false, outcome: { kind: 'interrupted', progress: 'early', spokenText: shortText, remainingText },
    status: 'pending', earlyInterrupts: 1,
  },
  {
    name: 'incomplete stream with substantial spoken text',
    facts: interruptedGeneration, context: { spokenText: '前五段已经播报。', remainingText: '最后一点。' },
    complete: false,
    outcome: { kind: 'interrupted', progress: 'substantial', spokenText: '前五段已经播报。', remainingText: '最后一点。' },
    status: 'partially_delivered',
  },
  {
    name: 'explicit pause of an incomplete stream',
    facts: interruptedGeneration, context: { spokenText: shortText, remainingText, explicitPause: true },
    complete: false,
    outcome: { kind: 'interrupted', progress: 'early', spokenText: shortText, remainingText, explicitPause: true },
    status: 'partially_delivered',
  },
  {
    name: '3,000 of 10,000 ms',
    facts: { heardMs: 3_000, truncated: true }, context: { remainingText },
    complete: false, outcome: { kind: 'interrupted', progress: 'early', remainingText },
    status: 'pending', earlyInterrupts: 1,
  },
  {
    name: '6,000 of 10,000 ms',
    facts: { heardMs: 6_000, truncated: true }, context: { remainingText, spokenText: shortText },
    complete: false, outcome: { kind: 'interrupted', progress: 'substantial', remainingText, spokenText: shortText },
    status: 'partially_delivered',
  },
  {
    name: '9,500 of 10,000 ms',
    facts: { heardMs: 9_500, truncated: true }, context: { remainingText },
    complete: false, outcome: { kind: 'interrupted', progress: 'substantial', remainingText },
    status: 'partially_delivered',
  },
  {
    name: 'all audio heard but marked truncated',
    facts: { truncated: true }, context: { remainingText },
    complete: false, outcome: { kind: 'interrupted', progress: 'substantial', remainingText },
    status: 'partially_delivered',
  },
  {
    name: 'all generated audio heard',
    facts: {}, context: { spokenText: '完整内容', remainingText: '' },
    complete: true, outcome: { kind: 'spoken', spokenText: '完整内容' }, status: 'delivered',
  },
];

for (const row of deliveryCases) {
  test(`S4 delivery completion with ${row.name}`, () => {
    assert.equal(isPlaybackDeliveryComplete(playback(row.facts)), row.complete);
  });

  test(`S5 Outbox settlement with ${row.name}`, () => {
    const settlement = playback(row.facts);
    const outcome = settlePlaybackToDeliveryOutcome(settlement, row.context);
    assert.deepEqual(outcome, row.outcome);
    const outbox = new InMemoryAnnouncementOutbox();
    const announcement = outbox.enqueue({ sourceRefs: [REF_A], payload: { speech: remainingText }, atMs: 1_000 });
    if (outcome !== null) {
      outbox.recordAttempt(announcement.announceId, outcome, settlement.endedAtMs);
    }
    const stored = outbox.get(announcement.announceId);
    assert.equal(stored?.status, row.status);
    assert.equal(stored?.earlyInterruptCount, row.earlyInterrupts ?? 0);
    assert.deepEqual(stored?.attempts.map((attempt) => attempt.outcome), outcome === null ? [] : [row.outcome]);
  });
}

for (const value of [0, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
  for (const field of ['heardMs', 'totalAudioMs'] as const) {
    test(`S4/S5 reject ${field}=${value} independently of the other duration`, () => {
      const settlement = playback({ [field]: value });
      assert.equal(isPlaybackDeliveryComplete(settlement), false);
      assert.equal(settlePlaybackToDeliveryOutcome(settlement, { remainingText }), null);
    });
  }
}

const recitations = [
  ['逐字相同', '明天北京的航班没有取消', '明天北京的航班没有取消'],
  ['航班取消', '明天北京的航班没有取消', '明天北京的航班已经取消'],
  ['气温数字', '明天上海最高气温是二十六度', '明天上海最高气温是十六度'],
  ['订单身份', '甲订单已成功办理退款', '乙订单已成功办理退款'],
  ['转账结果', '你这笔转账没有成功', '你这笔转账已经成功'],
] as const;

for (const [name, summary, assistantSpoken] of recitations) {
  for (const hasAttempt of [true, false]) {
    test(`S6 turn.recorded keeps the task pending when matching ${name} (attemptRef=${hasAttempt})`, () => {
      const before = sessionWithCompletedTask(summary, hasAttempt);
      const task = before.tasks['task-report'];
      assert.equal(task?.state, 'completed');
      assert.equal(task?.delivered, 'pending');
      const recorded = reduceLiveSession(before, {
        type: 'turn.recorded',
        turnNo: 2,
        rawAsr: '刚才的结果是什么？',
        lane: 'live',
        assistantSpoken,
        endedAtMs: 2_000,
        audioConfirmed: true,
      });
      assert.equal(recorded.state.turns.at(-1)?.assistantSpoken, assistantSpoken);
      assert.deepEqual(recorded.effects.filter(({ type }) => String(type) === 'mark_source_covered'), []);
      assert.equal(recorded.state.tasks['task-report']?.delivered, 'pending');
      assert.deepEqual(listUnspokenReports(recorded.state).map((item) => item.taskId), ['task-report']);
    });
  }
}

test('S7 a completed audible Omni recitation leaves all three Outbox announcements unchanged', async () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => 2_000 });
  const outbox = ledger.outbox;
  const reports = [
    { ref: REF_A, speech: '图书预约已确认，周五可以领取。' },
    { ref: REF_B, speech: '档案核对已经完成。纸质副本仍保存在资料室。' },
  ];
  for (const { ref, speech } of reports) {
    ledger.create({ ...ref, source: 'tool_call', query: speech, silent: false, atMs: 1_000 });
    ledger.start(ref.taskId, ref.attemptId, 1_001);
  }
  const [pendingReport, partialReport] = reports;
  assert.ok(pendingReport && partialReport);
  const pending = ledger.recordResult(REF_A.taskId, REF_A.attemptId, {
    attemptId: REF_A.attemptId, status: 'completed', summary: pendingReport.speech,
  }, { atMs: 1_002 });
  const partial = ledger.recordResult(REF_B.taskId, REF_B.attemptId, {
    attemptId: REF_B.attemptId, status: 'completed', summary: partialReport.speech,
  }, { atMs: 1_003 });
  assert.ok(pending.outcome === 'recorded' && pending.announcement);
  assert.ok(partial.outcome === 'recorded' && partial.announcement);
  const tail = '纸质副本仍保存在资料室。';
  const unfinished = outbox.recordAttempt(partial.announcement.announceId, {
    kind: 'interrupted', progress: 'substantial', spokenText: '档案核对已经完成。', remainingText: tail,
  }, 1_100);
  const unkeyed = outbox.enqueue({ payload: { speech: '书房的窗户现已关好。' }, atMs: 1_101 });
  const entries = [pending.announcement, unfinished, unkeyed];
  assert.deepEqual(entries.map(({ status, sourceRefs }) => ({ status, sourceRefs })), [
    { status: 'pending', sourceRefs: [REF_A] },
    { status: 'partially_delivered', sourceRefs: [REF_B] },
    { status: 'pending', sourceRefs: [] },
  ]);
  assert.equal(unfinished.remainingText, tail);

  const recited = entries.map(({ payload }) => payload.speech).join('');
  const orchestrator = new LiveOrchestrator({
    ledger,
    now: () => 2_000,
    inner: { name: 'unused-backend', reply: async () => assert.fail('Omni should answer directly') },
  });
  try {
    orchestrator.attachAudioLane(liveLane(liveAnswer([PCM], recited)));
    assert.equal(orchestrator.seedRecoveredTasks(), 2);
    const events = await collect(orchestrator.toEngine().respond(turnInput(), new AbortController().signal));
    assert.equal(audioBytes(events), PCM.length);
    assert.equal(doneEvent(events).speech, recited);
    assert.deepEqual(entries.map(({ announceId }) => outbox.get(announceId)), entries);
  } finally {
    orchestrator.dispose();
    ledger.close();
  }
});

test('S8 ordinary dialogue keeps the 300 ms truncation tolerance', () => {
  assert.equal(TRUNCATED_EPSILON_MS, 300);
  const ordinary = outcomeOf({
    stale: false,
    firstAudioAtMs: 0,
    nowMs: 10,
    totalAudioMs: 160,
  });
  assert.equal(ordinary.heardMs, 10);
  assert.equal(ordinary.truncated, false);

  const short = reduceKernel(initialKernelState(), [
    { type: 'turnStarted', ticket: first, atMs: 1_000 },
    { type: 'audioStarted', ticket: first },
    { type: 'audioSent', mediaMs: 160, atMs: 1_100 },
    { type: 'bargeIn', why: '用户插话', atMs: 1_110 },
  ]);
  const settlement = settlementOf(short.effects);
  assert.equal(settlement.inject, 'spoken');
  assert.equal(settlement.outcome.truncated, false);
});

test('S8 structured markSourceCovered settles a combined announcement only after both sources', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const combined = outbox.enqueue({
    sourceRefs: [REF_A, REF_B],
    payload: { speech: '结构化合并公告' },
    atMs: 1,
  });
  const firstCoverage = outbox.markSourceCovered(REF_A, 'verified task identity', 2);
  assert.equal(firstCoverage.length, 1);
  assert.deepEqual(outbox.get(combined.announceId)?.coveredRefs, [REF_A]);
  assert.equal(outbox.get(combined.announceId)?.status, 'pending');
  assert.deepEqual(outbox.markSourceCovered(REF_A, 'duplicate source', 3), []);
  outbox.markSourceCovered(REF_B, 'verified task identity', 3);
  assert.equal(outbox.get(combined.announceId)?.status, 'delivered');
  assert.deepEqual(outbox.get(combined.announceId)?.coveredRefs, [REF_A, REF_B]);
  assert.deepEqual(outbox.get(combined.announceId)?.attempts.map((attempt) => attempt.outcome.kind), ['covered_foreground']);
});

test('S8 C1.1 keeps Phase A pending until speech is explicitly claimed', () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ processEpoch: 'u1-phase-a', now: () => 10 });
  ledger.create({
    taskId: 'phase-a-task',
    attemptId: 'phase-a-attempt',
    query: '检查 Phase A',
    source: 'tool_call',
    silent: false,
    atMs: 1,
  });
  ledger.start('phase-a-task', 'phase-a-attempt', 2);
  ledger.bindHandoff('phase-a-task', 'phase-a-attempt', {
    kind: 'job',
    asyncTargetId: 'target-phase-a',
    delegated: true,
  }, 3);
  assert.equal(ledger.recordResult('phase-a-task', 'phase-a-attempt', {
    attemptId: 'phase-a-attempt',
    status: 'completed',
    summary: 'Phase A 结果',
  }, { enqueue: false, atMs: 5 }).outcome, 'recorded');
  const task = ledger.get('phase-a-task')!;
  const attempt = task.attempts.find((entry) => entry.attemptId === 'phase-a-attempt')!;
  assert.equal(isAttemptSpeechPending(task, attempt, ledger.processEpoch), true);
  assert.deepEqual(ledger.outbox.listPending(), []);

  const beforeClaim = ledger.ledgerSeq;
  assert.equal(ledger.claimAttemptSpeech('phase-a-task', 'phase-a-attempt', 6), true);
  assert.equal(ledger.claimAttemptSpeech('phase-a-task', 'phase-a-attempt', 7), false);
  assert.equal(ledger.ledgerSeq, beforeClaim + 1);
  const claimedTask = ledger.get('phase-a-task')!;
  const claimedAttempt = claimedTask.attempts.find((entry) => entry.attemptId === 'phase-a-attempt')!;
  assert.equal(isAttemptSpeechPending(claimedTask, claimedAttempt, ledger.processEpoch), false);
  assert.throws(() => ledger.outbox.enqueue({
    sourceRefs: [{ taskId: 'phase-a-task', attemptId: 'phase-a-attempt' }],
    payload: { speech: '不得重复认领' },
    requireUnclaimed: true,
    atMs: 7,
  }), SpeechAlreadyClaimedError);
  assert.equal(ledger.ledgerSeq, beforeClaim + 1);
  assert.deepEqual(ledger.outbox.listAll(), []);
  ledger.close();
});

test('S8 background playback can be explicitly paused, resumed and dismissed', async () => {
  const orchestrator = new LiveOrchestrator({
    inner: { name: 'unused-backend', reply: async () => assert.fail('background playback needs no new answer') },
    now: () => 2_000,
  });
  const speech = '这是后台核实后需要播报的完整正文。';
  const item = orchestrator.outbox.enqueue({ payload: { speech }, atMs: 1_000 });
  const interruptedPlayback = { spokenBytes: 0, interrupted: true, transcript: '' };
  let finishPlayback!: () => void;
  const playback = new Promise<typeof interruptedPlayback>((resolve) => {
    finishPlayback = () => resolve(interruptedPlayback);
  });
  const lane: LiveAudioLane = {
    ...liveLane(null),
    canSpeakBackground: () => true,
    speakFromText: () => liveAnswer([PCM], speech),
    cancelBackgroundSpeech: finishPlayback,
  };
  orchestrator.attachAudioLane(lane);

  try {
    const started = orchestrator.speakBackgroundReport(
      { announceId: item.announceId, speech },
      () => playback,
    );
    orchestrator.pauseBackgroundSpeech();
    assert.equal(await started, 'spoken');
    const paused = orchestrator.outbox.get(item.announceId);
    assert.equal(paused?.status, 'partially_delivered');
    assert.equal(paused?.remainingText, speech);
    assert.deepEqual(paused?.attempts.at(-1)?.outcome, {
      kind: 'interrupted', progress: 'none', spokenText: '', remainingText: speech, explicitPause: true,
    });

    const resumed = orchestrator.resumePartialAnnouncement();
    assert.equal(resumed?.announceId, item.announceId);
    assert.equal(resumed?.status, 'pending');
    assert.equal(resumed?.attempts.at(-1)?.outcome.kind, 'resumed');
    assert.equal(orchestrator.cancelBackgroundTasks(), true);

    const cancelled = orchestrator.outbox.get(item.announceId);
    assert.equal(cancelled?.status, 'dismissed');
    assert.deepEqual(cancelled?.attempts.map(({ outcome }) => outcome.kind), ['interrupted', 'resumed', 'dismissed']);
  } finally {
    orchestrator.dispose();
  }
});
