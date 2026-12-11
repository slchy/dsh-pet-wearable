import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { PersistedAnnouncement } from '../src/announcement-outbox.ts';
import { ANNOUNCE_QUIET_MS, AnnounceScheduler, type AnnounceItem } from '../src/app/announce-scheduler.ts';
import { DialogRuntime, type DialogOptions } from '../src/app/dialog.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import type { EngineEvent, FastVoiceEngine } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { EVENTS } from '../src/events.ts';
import { buildLiveReportPrompt } from '../src/persona.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { decideLiveTurn, LiveOrchestrator, type LiveTurnFacts } from '../src/pipelines/live-orchestrator.ts';
import {
  initialLiveSessionState,
  projectOmniSnapshot,
  reduceLiveSession,
  type LiveSessionState,
  type LiveTaskDelivery,
  type PartialDeliveryNote,
} from '../src/pipelines/live-session-store.ts';
import { cannedStt, type AgentAudioAnswer, type BackgroundTaskReport, type TtsProvider } from '../src/providers.ts';
import { assemblePipelinePlan, assembleStreamingAgent, voiceServerAnnounceOptions } from '../src/runtime/pipeline-assembly.ts';
import { clipTranscriptByPlayback } from '../src/speech-residue.ts';
import type { AttemptRef } from '../src/task-identity.ts';
import type { ToolControlHandlers } from '../src/tool-control.ts';
import type { Connection } from '../src/transport.ts';
import { classifyStopRequest, isCancelRequest, isPauseRequest, isProgressInquiry, isResumeRequest, type StopIntent } from '../src/turn-router.ts';
import { VoiceConnection, type VoiceService } from '../src/voice-session.ts';
import { mustLink } from './capabilities.ts';

const RESUME_PHRASES = [
  '继续', '接着', '恢复', '继续说', '接着说', '继续播', '接着播', '继续讲', '接着讲',
  '往下说', '说下去', '继续播报', '接着播报', '恢复播报', '继续说完', '接着说完',
  '接着刚才', '继续刚才', '接着刚才说', '接着刚才播', '接着刚才讲',
  '接着刚才继续说', '接着刚才继续播', '接着刚才继续讲', '继续刚才的', '接着刚才的',
  '接着往下说', '继续往下说', '继续说下去', '接着说下去', '把剩下的说完', '剩下的继续说',
  '可以继续说', '可以继续播', '可以继续讲', '可以继续', '现在继续说', '现在继续',
  '好了，继续说吧。', '先继续吧', '哎，接着说',
];

function assertStopIntent(text: string, expected: StopIntent): void {
  assert.deepEqual(
    [classifyStopRequest(text), isCancelRequest(text), isPauseRequest(text), isResumeRequest(text)],
    [expected, expected === 'cancel', expected === 'pause', expected === 'resume'],
    JSON.stringify(text),
  );
}

test('T1 整句续播短语、口语前后缀与 16 码点上限', () => {
  const mismatches = [...RESUME_PHRASES, '继续'.repeat(8)].filter((text) =>
    classifyStopRequest(text) !== 'resume' || !isResumeRequest(text)
    || isCancelRequest(text) || isPauseRequest(text));
  assert.deepEqual(mismatches, [], '每条纯续播句均须且只须判为 resume');
});

test('T1 混合整句按取消、暂停、续播的顺序取唯一意图', () => {
  for (const [text, expected] of [
    ['算了，继续', 'cancel'], ['停一下，继续', 'pause'], ['继续，别查了', 'cancel'],
    ['暂停一下，接着说', 'pause'], ['接着说，等一下，取消', 'cancel'], ['恢复播报，停一停', 'pause'],
  ] as const) assertStopIntent(text, expected);
});

test('T1 三个意图在 363 条组合内两两互斥', () => {
  const phrases = [
    '停', '停一下', '暂停一下', '等会儿', '取消任务', '停了', '算了', '别查了',
    '继续说', '接着刚才讲', '恢复播报',
  ];
  for (const first of phrases) {
    for (const second of phrases) {
      for (const text of [first + second, `先${first}，${second}吧。`, `哎，${first} ${second}。`]) {
        const cancel = isCancelRequest(text);
        const pause = isPauseRequest(text);
        const resume = isResumeRequest(text);
        assert.deepEqual([cancel && pause, cancel && resume, pause && resume], [false, false, false], text);
      }
    }
  }
});

test('守护 T1 普通句不触发停控，既有取消、暂停和进度查询维持原判', () => {
  for (const text of [
    '继续帮我查一下北京天气', '我继续在公司加班', '为什么不继续说了？', '恢复出厂设置',
    '好了', '行了', '', '继续'.repeat(9), '停一下想想', '为什么没有取消任务？',
  ]) assertStopIntent(text, null);
  for (const text of ['停', '停一下', '等一下，先停一下', '哎，暂停一下吧。']) {
    assertStopIntent(text, 'pause');
  }
  for (const text of ['停了', '停下', '停止', '算了，先停一下', '不用查了，取消任务。']) {
    assertStopIntent(text, 'cancel');
  }
  assert.equal(isProgressInquiry('继续说'), false);
  assert.equal(isProgressInquiry('查好没？'), true);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16', capture: {}, presence: false, power: false, summon: false,
  listenStart: false, played: false, ignorePhrases: [],
};
const TTS: TtsProvider = {
  name: 's5-tts', sampleRate: 24_000,
  async *synthesize() { assert.fail('Pure Live 不应走外部 TTS'); },
};
const EMPTY_AGENT = { name: 's5-agent', reply: async () => ({ text: '', speech: '' }) };

function makeDialog(t: TestContext, clock: VirtualClock, overrides: Partial<DialogOptions> = {}) {
  const dialog = new DialogRuntime({
    clock, caps: CAPS, agent: EMPTY_AGENT, tts: TTS,
    downlink: { sendAudio: () => {}, sendControl: () => {} },
    imageQuestion: '', photoDir: '', photoTimeoutMs: 1_000, confirmTimeoutMs: 1_000,
    playbackTailMs: 0, allowTtsFallback: false,
    env: { call: () => true, assemble: () => {}, end: () => {} },
    log: () => {},
    ...overrides,
  });
  t.after(() => dialog.dispose());
  return dialog;
}

for (const input of [
  { type: 'sentence', text: '停一下' },
  { type: 'utterance', text: '暂停' },
  { type: 'partial', text: '停一下' },
  { type: 'utterance', text: '一加一等于几' },
] as const) {
  const pauses = input.type === 'sentence' || input.text === '暂停';
  test(`T2 播报在途时 ${input.type}「${input.text}」选择${pauses ? '显式暂停' : '常规打断'}`, async (t) => {
    const clock = new VirtualClock();
    const playback = deferred<'spoken'>();
    t.after(() => playback.resolve('spoken'));
    const started: string[] = [];
    const hold = t.mock.method(AnnounceScheduler.prototype, 'setHold');
    const pauseAnnounce = t.mock.fn(() => playback.resolve('spoken'));
    const cancelAnnounce = t.mock.fn(() => playback.resolve('spoken'));
    const dialog = makeDialog(t, clock, {
      pauseAnnounce, cancelAnnounce,
      speakAnnounce: async ({ speech }) => {
        started.push(speech);
        return started.length === 1 ? playback.promise : 'spoken';
      },
    });
    dialog.enqueueAnnounce('正在播的报告');
    dialog.enqueueAnnounce('下一份报告');
    await clock.drain();
    assert.deepEqual(started, ['正在播的报告']);
    dialog.dispatch(input);
    await clock.runUntil(ANNOUNCE_QUIET_MS);
    assert.deepEqual({
      pause: pauseAnnounce.mock.callCount(),
      cancel: cancelAnnounce.mock.callCount(),
      hold: hold.mock.calls.map(({ arguments: args }) => args[0]),
      started,
    }, pauses
      ? { pause: 1, cancel: 0, hold: [true], started: ['正在播的报告'] }
      : { pause: 0, cancel: 1, hold: [], started: ['正在播的报告', '下一份报告'] });
  });
}

test('T2 续播只有定稿解除 hold 并立即请求 flush，仍等满静音窗', async (t) => {
  const clock = new VirtualClock();
  const hold = t.mock.method(AnnounceScheduler.prototype, 'setHold');
  const flush = t.mock.method(AnnounceScheduler.prototype, 'flush');
  const played: string[] = [];
  const dialog = makeDialog(t, clock, {
    speakAnnounce: async ({ speech }) => { played.push(speech); return 'spoken'; },
  });
  dialog.dispatch({ type: 'sentence', text: '停一下' });
  dialog.enqueueAnnounce('暂停时排入的报告');
  dialog.dispatch({ type: 'partial', text: '好了，继续说吧。' });
  dialog.dispatch({ type: 'sentence', text: '好了，继续说吧。' });
  await clock.runUntil(ANNOUNCE_QUIET_MS);
  assert.deepEqual(hold.mock.calls.map(({ arguments: args }) => args[0]), [true]);
  assert.deepEqual(played, []);

  const before = flush.mock.callCount();
  dialog.dispatch({ type: 'utterance', text: '好了，继续说吧。' });
  assert.ok(flush.mock.callCount() > before, '解除 hold 同步触发 flush');
  await clock.runUntil(2 * ANNOUNCE_QUIET_MS - 1);
  assert.deepEqual(played, []);
  await clock.runUntil(2 * ANNOUNCE_QUIET_MS);
  assert.deepEqual(played, ['暂停时排入的报告']);
  assert.deepEqual(hold.mock.calls.at(-1)?.arguments, [false, 'resume']);
});

test('守护 T2 未注入暂停端口时仍用取消端口停止在途播报', async (t) => {
  const clock = new VirtualClock();
  const playback = deferred<'spoken'>();
  const speakAnnounce = t.mock.fn(() => playback.promise);
  const cancelAnnounce = t.mock.fn(() => playback.resolve('spoken'));
  const dialog = makeDialog(t, clock, { speakAnnounce, cancelAnnounce });
  t.after(() => playback.resolve('spoken'));
  dialog.enqueueAnnounce('在途报告');
  await clock.drain();
  assert.equal(speakAnnounce.mock.callCount(), 1);
  dialog.dispatch({ type: 'sentence', text: '停一下' });
  await clock.drain();
  assert.equal(cancelAnnounce.mock.callCount(), 1);
  assert.equal(dialog.idle, true);
});

test('守护 T2 开轮前的迟到暂停成句与旁听反馈都不得打断播报', async (t) => {
  const seq = asCommitSeq(7);
  const clock = new VirtualClock();
  const pauseAnnounce = t.mock.fn();
  const cancelAnnounce = t.mock.fn();
  const playback = deferred<'spoken'>();
  const speakAnnounce = t.mock.fn(() => playback.promise);
  const hold = t.mock.method(AnnounceScheduler.prototype, 'setHold');
  const dialog = makeDialog(t, clock, {
    pauseAnnounce, cancelAnnounce, speakAnnounce, ticketContext: { baseCommitSeq: () => seq },
  });
  t.after(() => playback.resolve('spoken'));
  dialog.enqueueAnnounce('正在播的报告');
  await clock.drain();
  assert.equal(speakAnnounce.mock.callCount(), 1);
  assert.ok(dialog.core.fsm.beginTurn());
  assert.deepEqual(dialog.dispatch({ type: 'sentence', text: '停一下', commitSeq: seq }), [
    { type: 'drop', why: 'pre-turn' },
  ]);
  assert.deepEqual(dialog.dispatch({ type: 'utterance', text: '嗯。' }), [
    { type: 'drop', why: 'backchannel' },
  ]);
  assert.deepEqual([pauseAnnounce.mock.callCount(), cancelAnnounce.mock.callCount(), hold.mock.callCount()], [0, 0, 0]);
});

function assembleLive(t: TestContext) {
  const env = { VOICE_PIPELINE: 'live', LIVE_API_KEY: 'test-key' };
  const pipeline = assembleStreamingAgent({
    plan: assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true }),
    env, dshAgent: EMPTY_AGENT, tts: TTS, activity: { last: 0, inflight: 0 },
    memory: () => '', taskStatus: () => '', audit: () => {}, speculate: false,
    refineAsr: null, log: () => {},
  });
  t.after(() => pipeline.dispose());
  assert.equal(pipeline.mode, 'live');
  return pipeline;
}

test('T2 Live 装配的暂停与前台结算回调分别调用编排器端口', (t) => {
  const pause = t.mock.method(LiveOrchestrator.prototype, 'pauseBackgroundSpeech');
  const resume = t.mock.method(LiveOrchestrator.prototype, 'resumeAfterInquiry');
  const pipeline = assembleLive(t);
  pipeline.pauseAnnounce?.();
  pipeline.onForegroundTurnSettled?.({ text: '一加一等于几' });
  assert.deepEqual([pause.mock.callCount(), resume.mock.callCount()], [1, 1]);
});

test('T2 服务配置配对转发暂停并独立转发前台结算', () => {
  const speakAnnounce = async () => 'spoken' as const;
  const pauseAnnounce = () => {};
  const onForegroundTurnSettled = () => {};
  assert.deepEqual(
    [
      voiceServerAnnounceOptions({ speakAnnounce, pauseAnnounce, onForegroundTurnSettled }),
      voiceServerAnnounceOptions({ pauseAnnounce, onForegroundTurnSettled }),
    ],
    [{ speakAnnounce, pauseAnnounce, onForegroundTurnSettled }, { onForegroundTurnSettled }],
  );
});

test('守护 T2 服务配置省略未提供的键及孤立的暂停回调', () => {
  const speakAnnounce = async () => 'spoken' as const;
  const cancelAnnounce = () => {};
  const shouldSkipAnnounce = () => false;
  assert.deepEqual(voiceServerAnnounceOptions({ pauseAnnounce: () => {} }), {});
  assert.deepEqual(voiceServerAnnounceOptions({
    speakAnnounce, cancelAnnounce, shouldSkipAnnounce, pauseAnnounce: undefined,
    onForegroundTurnSettled: undefined,
  }), { speakAnnounce, cancelAnnounce, shouldSkipAnnounce });
  assert.deepEqual(voiceServerAnnounceOptions(undefined), {});
});

test('T2 VoiceConnection 把暂停与前台结算端口接到对话运行时', async (t) => {
  const clock = new VirtualClock();
  const playback = deferred<'spoken'>();
  const speakAnnounce = t.mock.fn(() => playback.promise);
  const pauseAnnounce = t.mock.fn(() => playback.resolve('spoken'));
  const cancelAnnounce = t.mock.fn(() => playback.resolve('spoken'));
  const onForegroundTurnSettled = t.mock.fn((_info: { readonly text: string }) => {});
  let handlers: ToolControlHandlers | null = null;
  const service: VoiceService = {
    activeSlot: { current: null },
    control: {
      port: 0, close: () => {},
      setHandlers: (next: ToolControlHandlers | null) => { handlers = next; },
    } as VoiceService['control'],
  };
  const wire = {
    remote: 'test-device', isClosed: false, bind: () => {}, end: () => {},
    sendAudio: () => {}, sendControl: () => {}, sendCall: () => {},
  } as unknown as Connection;
  const outbox = new InMemoryBackgroundTaskLedgerV2().outbox;
  outbox.enqueue({ payload: { speech: '重连后仍在队列中的报告' } });
  const connection = new VoiceConnection(wire, {
    clock, outbox, speakAnnounce, pauseAnnounce, cancelAnnounce, onForegroundTurnSettled,
    port: 0, host: '127.0.0.1', ffmpegPath: 'ffmpeg',
    agent: EMPTY_AGENT, stt: cannedStt(), tts: TTS,
    gate: { thresholdDbfs: -40, holdMs: 100, prerollMs: 50 },
    playbackTailMs: 0, archiveDir: '', archiveMaxMb: 1, archiveKeep: 1, photoDir: '',
    controlPort: 0, photoTimeoutMs: 1_000, imageQuestion: '', pipelineMode: 'live', log: () => {},
  }, mustLink({ proto: 2, deviceId: 's5-test-device', capabilities: CAPS }), service);
  t.after(() => { connection.evict(); playback.resolve('spoken'); });
  service.activeSlot.current = connection;
  connection.start();
  await clock.drain();
  assert.equal(speakAnnounce.mock.callCount(), 1);
  const control = handlers as ToolControlHandlers | null;
  assert.ok(control?.say);
  control.say('暂停');
  await clock.drain();
  const interruption = [pauseAnnounce.mock.callCount(), cancelAnnounce.mock.callCount()];
  control.say('一加一等于几');
  await clock.drain();
  assert.deepEqual({
    interruption,
    settled: onForegroundTurnSettled.mock.calls.map(({ arguments: args }) => args[0]),
  }, { interruption: [1, 0], settled: [{ text: '一加一等于几' }] });
});

const QUERY = '仓储汇总';
const FIRST = '北京海拔105米。';
const TAIL = '仓库盘点完成。备份文件已安全转存到归档目录。';
const REPORT = FIRST + TAIL;
const INQUIRY = '1加1等于几';
const ANSWER = '一加一等于二。';
const PCM = Buffer.from([1, 2]);

function audioAnswer(transcript: string): AgentAudioAnswer {
  return {
    chunks: (async function* () { yield PCM; })(),
    sampleRate: 24_000,
    transcript: () => transcript,
  };
}

function makeLive(t: TestContext, clock = new VirtualClock(10_000)) {
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const innerReply = t.mock.fn(async (_text: string, _image?: unknown, _note?: string) =>
    ({ text: '后台核实完毕。', speech: '后台核实完毕。' }));
  const decisions: Array<{ decision: unknown; awaitingBackend: unknown }> = [];
  const orch = new LiveOrchestrator({
    ledger, now: () => clock.now(), inner: { name: 's5-backend', reply: innerReply },
    audit: (name, data) => {
      if (name === EVENTS.agentLane) {
        decisions.push({ decision: data.decision, awaitingBackend: data.awaiting_backend });
      }
    },
  });
  t.after(() => orch.dispose());
  const io = { foreground: ANSWER, background: REPORT, sealed: true, cancelPlayback: () => {} };
  const claim = t.mock.fn(() => audioAnswer(io.foreground));
  const answerFromText = t.mock.fn((_text: string) => audioAnswer(io.foreground));
  const discard = t.mock.fn();
  const enqueueSpeech = t.mock.fn<NonNullable<LiveAudioLane['enqueueSpeech']>>((_prompt, meta) =>
    audioAnswer(meta?.kind === 'ack' ? '好，不查了。' : io.background));
  const cancelBackgroundSpeech = t.mock.fn(() => io.cancelPlayback());
  const snapshots: string[] = [];
  const lane: LiveAudioLane = {
    willServe: () => io.sealed, claim, answerFromText, discard, enqueueSpeech, cancelBackgroundSpeech,
    canSpeakBackground: () => true,
    updateDynamicContext: (snapshot) => { snapshots.push(snapshot); },
  };
  orch.attachAudioLane(lane);
  const reports: BackgroundTaskReport[] = [];
  orch.setTaskReporter((report) => { reports.push(report); });
  const engine = orch.toEngine();
  let turnNo = 0;
  async function respond(text: string): Promise<EngineEvent[]> {
    const events: EngineEvent[] = [];
    for await (const event of engine.respond({
      text, no: asTurnNo(++turnNo), baseCommitSeq: asCommitSeq(0), startedAtMs: clock.now(), hasImage: false,
    }, new AbortController().signal)) events.push(event);
    await clock.drain();
    return events;
  }
  return {
    orch, engine, clock, ledger, outbox: ledger.outbox, io, respond, reports, decisions, snapshots,
    claim, answerFromText, discard, enqueueSpeech, cancelBackgroundSpeech, innerReply,
  };
}

type LiveRig = ReturnType<typeof makeLive>;

function taskReport(
  rig: LiveRig,
  name = 'archive',
  options: { readonly atMs?: number; readonly needsConfirm?: string; readonly query?: string } = {},
) {
  const ref = { taskId: `task-${name}`, attemptId: `attempt-${name}` };
  const atMs = options.atMs ?? rig.clock.now();
  const query = options.query ?? QUERY;
  rig.ledger.create({ ...ref, query, source: 'tool_call', silent: false, atMs: atMs - 2 });
  rig.ledger.start(ref.taskId, ref.attemptId, atMs - 1);
  const result = rig.ledger.recordResult(ref.taskId, ref.attemptId, {
    attemptId: ref.attemptId, status: 'completed', summary: REPORT, query,
    ...(options.needsConfirm === undefined ? {} : { needsConfirm: options.needsConfirm }),
  }, { atMs, maxEarlyRetries: 2 });
  assert.ok(result.outcome === 'recorded' && result.announcement);
  return { ref, announcement: result.announcement };
}

function itemFor(announcement: PersistedAnnouncement): AnnounceItem {
  const [ref] = announcement.sourceRefs;
  return {
    announceId: announcement.announceId, sourceRefs: announcement.sourceRefs,
    speech: announcement.payload.speech, query: announcement.payload.query,
    ...ref,
  };
}

function stored(rig: LiveRig, announcement: PersistedAnnouncement): PersistedAnnouncement {
  const saved = rig.outbox.get(announcement.announceId);
  assert.ok(saved, `Outbox 应保留 ${announcement.announceId} 的投递记录`);
  return saved;
}

function partialLine(snapshot: string, announceId: string): string | undefined {
  return snapshot.split('\n').find((line) => /部分播报/u.test(line) && line.includes(` ${announceId} |`));
}

function taskLine(rig: LiveRig, ref: AttemptRef): string {
  const line = rig.snapshots.at(-1)?.split('\n').find((entry) => entry.startsWith(`- 任务 ${ref.taskId} |`));
  assert.ok(line, `Omni 单槽应投影任务 ${ref.taskId}`);
  return line;
}

/** 编排器持有的唯一数据面；投递态是比快照中文措辞更稳的判据。 */
function deliveredState(rig: LiveRig, taskId: string): LiveTaskDelivery | undefined {
  const state = Reflect.get(rig.orch, 'state') as LiveSessionState | undefined;
  assert.ok(state, '编排器必须持有 LiveSessionState');
  return state.tasks[taskId]?.delivered;
}

function seedPartial(rig: LiveRig, announcement: PersistedAnnouncement, remainingText = TAIL, atMs = rig.clock.now()) {
  return rig.outbox.recordAttempt(announcement.announceId, {
    kind: 'interrupted', progress: 'substantial', remainingText,
  }, atMs);
}

function interruptedPlayback(spokenMs: number, transcript: string, totalMs = 7_000) {
  return { spokenBytes: 48 * spokenMs, interrupted: true, transcript, spokenMs, totalMs };
}

function heardPrefix(spokenMs: number, transcript = REPORT, totalMs = 7_000): string {
  return clipTranscriptByPlayback({ transcript, spokenMs, totalMs });
}

async function pauseReport(rig: LiveRig, announcement: PersistedAnnouncement, spokenMs = 2_300) {
  const calls = rig.cancelBackgroundSpeech.mock.callCount();
  const outcome = await rig.orch.speakBackgroundReport(itemFor(announcement), async (answer) => {
    rig.orch.pauseBackgroundSpeech();
    return interruptedPlayback(spokenMs, answer.transcript());
  });
  assert.equal(outcome, 'spoken', '显式暂停的条目应退出普通重试队列');
  assert.equal(rig.cancelBackgroundSpeech.mock.callCount(), calls + 1);
  return stored(rig, announcement);
}

const NORMAL_TURN: LiveTurnFacts = {
  text: INQUIRY, hasImage: false, cancelActive: false, photoHandOff: true,
  laneCanAnswer: true, willServe: true, canTryText: true,
};
const LOWER_ROUTES = [
  [{ hasImage: true }, 'photo_delegate'],
  [{ text: '现在几点了' }, 'clock_override'],
  [{ text: '查好没？', hasActiveReportable: true }, 'progress_inquiry'],
  [{ text: '明天天气怎么样' }, 'live_with_bg_guard'],
  [{ hasAsrDivergence: true }, 'confirm_asr'],
  [{}, 'live_direct'],
  [{ laneCanAnswer: false, willServe: false, canTryText: false }, 'fallback_dsh'],
] as const;

test('T3 取消优先于暂停，续播优先于其余路径', () => {
  assert.deepEqual(LOWER_ROUTES.map(([facts]) => [
    decideLiveTurn({ ...NORMAL_TURN, ...facts, resumePartial: true }),
    decideLiveTurn({ ...NORMAL_TURN, ...facts, resumePartial: true, pauseRequest: true }),
    decideLiveTurn({ ...NORMAL_TURN, ...facts, resumePartial: true, pauseRequest: true, cancelActive: true }),
  ]), LOWER_ROUTES.map(() => ['resume_partial', 'pause_hold', 'cancel_bg']));
});

test('守护 T3 无续播标志时各 Live 路由维持原判', () => {
  assert.deepEqual(
    LOWER_ROUTES.map(([facts]) => decideLiveTurn({ ...NORMAL_TURN, ...facts })),
    LOWER_ROUTES.map(([, decision]) => decision),
  );
});

for (const status of ['partially_delivered', 'pending'] as const) {
  test(`T3 有 ${status} 公告时续播静默丢弃 Omni 推测且不入对话或记忆`, async (t) => {
    const rig = makeLive(t);
    await rig.respond(INQUIRY);
    const announcement = rig.outbox.enqueue({ payload: { speech: REPORT, query: QUERY } });
    if (status === 'partially_delivered') seedPartial(rig, announcement);
    rig.orch.seedRecoveredTasks();
    assert.equal(stored(rig, announcement).status, status);
    // 分别给封段认领和文本直答制造真实的出声机会。
    rig.io.sealed = status === 'partially_delivered';
    const calls = () => ({
      claim: rig.claim.mock.callCount(), answerFromText: rig.answerFromText.mock.callCount(),
      discard: rig.discard.mock.callCount(), speech: rig.enqueueSpeech.mock.callCount(),
      backend: rig.innerReply.mock.callCount(),
    });
    const before = calls();
    const events = await rig.respond('继续说');
    const after = calls();
    const backgroundTasks = rig.ledger.list().map(({ source }) => source);
    await rig.respond('明天天气怎么样');
    const backendNote = rig.innerReply.mock.calls.find(({ arguments: args }) => args[0] === '明天天气怎么样')
      ?.arguments[2];
    assert.ok(backendNote && backendNote.includes(INQUIRY), '后续委派应携带此前已答轮次，供核对续播句是否污染上下文');
    assert.deepEqual({
      events, calls: after,
      backgroundTasks, rememberedResume: backendNote.includes('用户：继续说'),
    }, {
      events: [{ type: 'done', fullText: '' }], calls: { ...before, discard: before.discard + 1 },
      backgroundTasks: [], rememberedResume: false,
    });
  });
}

test('守护 T3 没有可续播公告时「继续」照常走 Live 直答', async (t) => {
  const rig = makeLive(t);
  const events = await rig.respond('继续');
  assert.deepEqual(rig.outbox.listAll(), []);
  assert.deepEqual(rig.decisions, [{ decision: 'live_direct', awaitingBackend: false }]);
  assert.deepEqual(events.filter((event) => event.type === 'audio' || event.type === 'done'), [
    { type: 'audio', pcm: PCM, sampleRate: 24_000 },
    { type: 'done', fullText: ANSWER, speech: ANSWER },
  ]);
  assert.equal(rig.claim.mock.callCount(), 1);
  assert.equal(rig.discard.mock.callCount(), 0);
});

test('守护 T3 已播完的确认报告只保留后台追问守卫', async (t) => {
  const rig = makeLive(t);
  const { announcement } = taskReport(rig, 'confirm', { needsConfirm: '是否归档？' });
  rig.outbox.recordAttempt(announcement.announceId, { kind: 'spoken' });
  rig.orch.seedRecoveredTasks();
  assert.deepEqual(rig.outbox.listPending(), []);
  assert.deepEqual(rig.outbox.listPartialNotes(), []);
  const events = await rig.respond('继续');
  assert.deepEqual(rig.decisions[0], { decision: 'live_with_bg_guard', awaitingBackend: true });
  assert.equal(rig.claim.mock.callCount(), 1);
  assert.equal(rig.innerReply.mock.calls[0]?.arguments[0], '继续');
  assert.ok(events.some((event) => event.type === 'meta' && event.nonBlocking === true));
});

test('守护 T4 无在途播报的暂停轮静默结束，不改 Outbox 或执行账本', async (t) => {
  const rig = makeLive(t);
  const { announcement } = taskReport(rig);
  rig.orch.seedRecoveredTasks();
  const before = rig.ledger.ledgerSeq;
  assert.deepEqual(await rig.respond('停一下'), [{ type: 'done', fullText: '' }]);
  assert.deepEqual(stored(rig, announcement), announcement);
  assert.equal(rig.ledger.ledgerSeq, before);
  assert.deepEqual(rig.reports, []);
});

test('T4 显式暂停后用户续播，原公告复位并只重新入队一次', async (t) => {
  const rig = makeLive(t);
  const { ref, announcement } = taskReport(rig);
  rig.outbox.recordAttempt(announcement.announceId, { kind: 'interrupted', progress: 'early' });
  rig.orch.seedRecoveredTasks();
  const partial = await pauseReport(rig, announcement);
  assert.equal(partial.status, 'partially_delivered');
  assert.equal(partial.earlyInterruptCount, 1);
  assert.deepEqual(partial.attempts.at(-1)?.outcome, {
    kind: 'interrupted', progress: 'early', explicitPause: true,
    spokenText: heardPrefix(2_300), remainingText: REPORT,
  });
  assert.equal(partial.remainingText, REPORT);
  assert.equal(rig.outbox.listPartialNotes()[0]?.announceId, announcement.announceId);
  assert.ok(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId)?.includes(REPORT));
  const pausedLine = taskLine(rig, ref);
  assert.ok(pausedLine.includes(ref.taskId), pausedLine);
  assert.ok(pausedLine.includes(QUERY), pausedLine);
  assert.equal(deliveredState(rig, ref.taskId), 'interrupted');
  const resumableBefore = [rig.orch.hasResumablePartial(), rig.orch.hasResumablePartial('auto')];

  const events = await rig.respond('继续说');
  const resumed = stored(rig, announcement);
  assert.deepEqual({
    resumableBefore, events, status: resumed.status, remainingText: resumed.remainingText,
    retries: resumed.earlyInterruptCount, attempts: resumed.attempts.map(({ outcome }) => outcome),
  }, {
    resumableBefore: [true, true], events: [{ type: 'done', fullText: '' }],
    status: 'pending', remainingText: REPORT, retries: 0,
    attempts: [...partial.attempts.map(({ outcome }) => outcome), { kind: 'resumed', reason: 'user_resume' }],
  });
  assert.equal(deliveredState(rig, ref.taskId), 'pending');
  assert.deepEqual(rig.outbox.listPartialNotes(), []);
  assert.equal(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId), undefined);
  assert.deepEqual(rig.reports.map(({ announceId, sourceRefs, summary }) => ({ announceId, sourceRefs, summary })), [{
    announceId: announcement.announceId, sourceRefs: [ref], summary: REPORT,
  }]);
  assert.equal(rig.orch.resumePartialAnnouncement('user_resume'), null);
  assert.equal(rig.orch.resumePartialAnnouncement(), null);
  assert.deepEqual(stored(rig, announcement), resumed);
  assert.equal(rig.reports.length, 1);
});

for (const freshPending of [false, true]) {
  test(`T4 显式续播${freshPending ? '在新报告排队时选最新降级部分播报' : '优先选未降级部分播报'}`, (t) => {
    const rig = makeLive(t);
    const old = taskReport(rig, 'old', { atMs: 1_000, query: '旧报告' });
    seedPartial(rig, old.announcement, '旧份尚未播完。', 1_010);
    const latest = taskReport(rig, 'latest', { atMs: 2_000, query: '较新报告' });
    seedPartial(rig, latest.announcement, TAIL, 2_010);
    const fresh = freshPending ? taskReport(rig, 'new', { atMs: 3_000, query: '排队中的报告' }) : undefined;
    rig.orch.seedRecoveredTasks();
    const snapshot = rig.snapshots.at(-1) ?? '';
    assert.match(partialLine(snapshot, old.announcement.announceId) ?? '', /已降级/u);
    const latestLine = partialLine(snapshot, latest.announcement.announceId);
    assert.ok(latestLine);
    assert.equal(latestLine.includes('已降级'), freshPending);
    const canResume = [rig.orch.hasResumablePartial('explicit'), rig.orch.hasResumablePartial('auto')];
    const resumed = rig.orch.resumePartialAnnouncement('user_resume');
    assert.deepEqual([canResume, resumed?.announceId, resumed?.status], [
      [true, !freshPending], latest.announcement.announceId, 'pending',
    ]);
    assert.equal(stored(rig, old.announcement).status, 'partially_delivered');
    if (fresh !== undefined) assert.deepEqual(stored(rig, fresh.announcement), fresh.announcement);
    assert.deepEqual(rig.reports.map(({ announceId, summary }) => [announceId, summary]), [
      [latest.announcement.announceId, TAIL],
    ]);
  });
}

test('T5 续播提示要求用「接着刚才说」开头并只念剩余内容', () => {
  const prompt = buildLiveReportPrompt({ query: QUERY, summary: TAIL, resumeLeadIn: true });
  assert.match(prompt, /(?:接着刚才说[^。！？\n]{0,24}(?:开头|开场|起头)|(?:开头|开场|起头|先说)[^。！？\n]{0,24}接着刚才说)/u);
  assert.match(prompt, /(?:只|仅)[^。！？\n]{0,32}(?:剩余|剩下|余下)|(?:不要|别|不得|勿)[^。！？\n]{0,24}重复/u);
  assert.ok(prompt.includes(TAIL));
  assert.ok(!prompt.includes(FIRST));
});

test('守护 T5 普通播报缺省和关闭导语时保持同一提示', () => {
  const input = { query: QUERY, summary: REPORT, verbatim: true, needsConfirm: '是否归档？' };
  const prompt = buildLiveReportPrompt(input);
  assert.equal(buildLiveReportPrompt({ ...input, resumeLeadIn: false }), prompt);
  assert.doesNotMatch(prompt, /接着刚才说/u);
  assert.ok(prompt.includes(`哥要办的事：${QUERY}\n结果：${REPORT}\n还要问哥一句：是否归档？`));
});

for (const [label, spokenMs, persistedResume] of [
  ['有声暂停恢复后带双上下文续播', 2_300, true],
  ['零字节暂停恢复后直接播完整原文', 0, true],
  ['零字节显式暂停经用户续播直接播完整原文', 0, false],
] as const) {
  test(`T5 ${label}，播完核销`, async (t) => {
    const rig = makeLive(t);
    const { ref, announcement } = taskReport(rig);
    rig.orch.seedRecoveredTasks();
    const paused = await pauseReport(rig, announcement, spokenMs);
    const remaining = REPORT;
    assert.equal(paused.status, 'partially_delivered');
    assert.equal(paused.remainingText, remaining);
    const attempt = paused.attempts.at(-1)?.outcome;
    assert.ok(attempt?.kind === 'interrupted');
    assert.equal(attempt.explicitPause, true);
    assert.equal(attempt.progress, spokenMs === 0 ? 'none' : 'early');
    assert.equal(attempt.spokenText, heardPrefix(spokenMs));
    assert.equal(deliveredState(rig, ref.taskId), 'interrupted');

    if (persistedResume) {
      // 恢复已续播的持久状态时，导语仍须根据历史实播证据决定。
      rig.outbox.recordAttempt(announcement.announceId, { kind: 'resumed', reason: 'user_resume' });
      rig.orch.seedRecoveredTasks();
    } else {
      assert.deepEqual(await rig.respond('继续说'), [{ type: 'done', fullText: '' }]);
      assert.deepEqual(rig.reports.map(({ announceId, sourceRefs, summary }) => ({ announceId, sourceRefs, summary })), [{
        announceId: announcement.announceId, sourceRefs: [ref], summary: REPORT,
      }]);
    }
    assert.deepEqual(stored(rig, announcement).attempts.at(-1)?.outcome, { kind: 'resumed', reason: 'user_resume' });
    assert.equal(deliveredState(rig, ref.taskId), 'pending');
    rig.io.background = remaining;
    assert.equal(await rig.orch.speakBackgroundReport(itemFor(announcement), async (answer) => ({
      spokenBytes: 240_000, interrupted: false, transcript: answer.transcript(),
    })), 'spoken');

    const prompt = rig.enqueueSpeech.mock.calls.at(-1)?.arguments[0];
    assert.ok(prompt);
    assert.equal(rig.enqueueSpeech.mock.callCount(), 2);
    if (spokenMs > 0) {
      assert.ok(prompt.includes('接着刚才说'));
      assert.ok(prompt.includes(`哥要办的事：${QUERY}`));
      // 续播提示词的「已听到」按整句回退：估算前缀 `北京海拔105米。仓` 退回首句 FIRST（账本里的 spokenText 仍是估算前缀）。
      assert.ok(prompt.includes(`已经听过（禁止重说）：${FIRST}\n`));
      assert.ok(prompt.includes(`完整待汇报内容：${REPORT}`));
    } else {
      assert.equal(prompt.includes('接着刚才说'), false);
      assert.equal(prompt.includes('已经听过'), false);
      assert.ok(prompt.includes(`结果：${REPORT}`));
    }
    const saved = stored(rig, announcement);
    assert.equal(saved.status, 'delivered');
    assert.equal(saved.remainingText, undefined);
    assert.deepEqual(saved.attempts.at(-1)?.outcome, { kind: 'spoken', spokenText: remaining });
    assert.deepEqual(rig.outbox.listPartialNotes(), []);
    assert.equal(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId), undefined);
    assert.equal(deliveredState(rig, ref.taskId), 'spoken');
    assert.equal(prompt.includes('接着刚才说'), spokenMs > 0);
  });
}

test('T6 旁白追问正常答完后自动重新入队，静音窗到点仅续播一次', async (t) => {
  const rig = makeLive(t);
  const { ref, announcement } = taskReport(rig);
  rig.orch.seedRecoveredTasks();
  const playback = deferred<void>();
  rig.io.cancelPlayback = () => playback.resolve(undefined);
  const started: Array<{ id: string | undefined; speech: string; at: number }> = [];
  const settled: Array<{ text: string; phase: string }> = [];
  const foregroundEnds: Array<Record<string, unknown> | undefined> = [];
  const failures: Error[] = [];
  const dialog = makeDialog(t, rig.clock, {
    agent: rig.orch, engine: rig.engine,
    cancelAnnounce: () => rig.orch.cancelBackgroundSpeech(),
    pauseAnnounce: () => rig.orch.pauseBackgroundSpeech(),
    shouldSkipAnnounce: (item) => rig.orch.shouldSkipBackgroundReport(item),
    onForegroundTurnSettled: ({ text }) => {
      settled.push({ text, phase: dialog.core.phase });
      rig.orch.resumeAfterInquiry();
    },
    onEvent: (name, data) => { if (name === EVENTS.turnEnd) foregroundEnds.push(data); },
    onAnnounceFailed: (_item, error) => { failures.push(error); },
    speakAnnounce: (item) => rig.orch.speakBackgroundReport(item, async (answer) => {
      started.push({ id: item.announceId, speech: item.speech, at: rig.clock.now() });
      if (started.length === 1) {
        await playback.promise;
        return interruptedPlayback(2_500, answer.transcript(), 4_800);
      }
      return { spokenBytes: 240_000, interrupted: false, transcript: answer.transcript() };
    }),
  });
  t.after(() => playback.resolve(undefined));
  rig.orch.setTaskReporter((report) => {
    rig.reports.push(report);
    dialog.enqueueAnnounce({
      speech: report.verbatim ?? report.summary, announceId: report.announceId, sourceRefs: report.sourceRefs,
      taskId: report.taskId, attemptId: report.attemptId, query: report.query,
    });
  });

  dialog.enqueueAnnounce(itemFor(announcement));
  await rig.clock.drain();
  const start = rig.clock.now();
  assert.deepEqual(started, [{ id: announcement.announceId, speech: REPORT, at: start }]);
  // 成句先打断旁白，随后定稿开前台轮。
  dialog.dispatch({ type: 'sentence', text: INQUIRY });
  await rig.clock.drain();
  const cut = stored(rig, announcement);
  assert.equal(cut.status, 'partially_delivered');
  assert.equal(cut.remainingText, REPORT);
  const interrupted = cut.attempts.at(-1)?.outcome;
  assert.ok(interrupted?.kind === 'interrupted');
  assert.equal(interrupted.spokenText, heardPrefix(2_500, REPORT, 4_800));
  assert.equal(cut.attempts.at(-1)?.outcome.kind, 'interrupted');
  assert.equal(deliveredState(rig, ref.taskId), 'interrupted');
  assert.deepEqual(settled, []);
  assert.deepEqual(rig.reports, []);

  rig.io.background = REPORT;
  dialog.dispatch({ type: 'utterance', text: INQUIRY });
  await rig.clock.runUntil(start + ANNOUNCE_QUIET_MS - 1);
  assert.equal(dialog.core.phase, 'listening');
  assert.deepEqual(foregroundEnds.map((end) => [end?.interrupted, end?.said]), [[false, ANSWER]]);
  assert.equal(started.length, 1, '静音窗结束前不得开口');
  assert.deepEqual(failures, []);
  const resumed = stored(rig, announcement);
  assert.deepEqual({
    settled, status: resumed.status, remainingText: resumed.remainingText,
    outcome: resumed.attempts.at(-1)?.outcome,
    reports: rig.reports.map(({ announceId, sourceRefs, summary }) => ({ announceId, sourceRefs, summary })),
  }, {
    settled: [{ text: INQUIRY, phase: 'listening' }], status: 'pending', remainingText: REPORT,
    outcome: { kind: 'resumed', reason: 'inquiry_resume' },
    reports: [{ announceId: announcement.announceId, sourceRefs: [ref], summary: REPORT }],
  });
  assert.equal(deliveredState(rig, ref.taskId), 'pending');
  await rig.clock.runUntil(start + 2 * ANNOUNCE_QUIET_MS);
  assert.deepEqual(started.slice(1), [{ id: announcement.announceId, speech: REPORT, at: start + ANNOUNCE_QUIET_MS }]);
  const prompt = rig.enqueueSpeech.mock.calls.at(-1)?.arguments[0] ?? '';
  assert.ok(prompt.includes('接着刚才说'));
  assert.ok(prompt.includes(`哥要办的事：${QUERY}`));
  assert.ok(prompt.includes(`已经听过（禁止重说）：${FIRST}\n`));
  assert.ok(prompt.includes(`完整待汇报内容：${REPORT}`));
  assert.deepEqual(failures, []);
  assert.deepEqual(stored(rig, announcement).attempts.map(({ outcome }) => outcome.kind), [
    'interrupted', 'resumed', 'spoken',
  ]);
  assert.equal(stored(rig, announcement).status, 'delivered');
  assert.equal(stored(rig, announcement).remainingText, undefined);
  assert.deepEqual(rig.outbox.listPartialNotes(), []);
  assert.equal(deliveredState(rig, ref.taskId), 'spoken');
});

test('守护 T6 自动续播跳过被新公告降级的旧部分投递', (t) => {
  const rig = makeLive(t);
  const { announcement } = taskReport(rig, 'old', { atMs: 1_000 });
  const partial = seedPartial(rig, announcement, TAIL, 1_010);
  const { announcement: pending } = taskReport(rig, 'new', { atMs: 2_000, query: '新报告' });
  rig.orch.seedRecoveredTasks();
  assert.match(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId) ?? '', /已降级/u);
  assert.equal(rig.orch.hasResumablePartial('auto'), false);
  assert.equal(rig.orch.resumeAfterInquiry(), null);
  assert.deepEqual([stored(rig, announcement), stored(rig, pending)], [partial, pending]);
  assert.deepEqual(rig.reports, []);
});

test('T6 自动续播端口接纳未降级注记且重复调用不重复入队', (t) => {
  const rig = makeLive(t);
  const { ref, announcement } = taskReport(rig);
  const partial = seedPartial(rig, announcement);
  rig.orch.seedRecoveredTasks();
  const resumed = rig.orch.resumeAfterInquiry();
  assert.deepEqual({
    id: resumed?.announceId, status: resumed?.status, remainingText: resumed?.remainingText,
    attempts: resumed?.attempts.map(({ outcome }) => outcome),
  }, {
    id: announcement.announceId, status: 'pending', remainingText: TAIL,
    attempts: [...partial.attempts.map(({ outcome }) => outcome), { kind: 'resumed', reason: 'inquiry_resume' }],
  });
  assert.equal(rig.orch.resumeAfterInquiry(), null);
  assert.deepEqual(stored(rig, announcement), resumed);
  assert.deepEqual(rig.reports.map(({ announceId, sourceRefs, summary }) => ({ announceId, sourceRefs, summary })), [{
    announceId: announcement.announceId, sourceRefs: [ref], summary: TAIL,
  }]);
});

for (const [gate, text] of [
  ['正常', INQUIRY],
  ['暂停句', '停一下'],
  ['取消句', '算了'],
  ['续播句', '继续说'],
  ['hold', INQUIRY],
  ['interrupted', INQUIRY],
  ['queued', INQUIRY],
  ['disposed', INQUIRY],
  ['failed', INQUIRY],
] as const) {
  test(`T6 前台轮结算回调门控：${gate}`, async (t) => {
    const clock = new VirtualClock();
    const ended: Array<boolean | undefined> = [];
    const failures: boolean[] = [];
    const phases: string[] = [];
    const settled = t.mock.fn((_info: { readonly text: string }) => {});
    const parked = deferred<void>();
    t.after(() => parked.resolve(undefined));
    const nextText = '再说一个例子';
    const engine: FastVoiceEngine = {
      mode: 'live',
      isHealthy: () => true,
      abortSpeculation: () => {},
      async *respond(turn) {
        if (turn.text === nextText) await parked.promise;
        if (gate === 'failed') throw new Error('引擎无法完成前台轮');
        if (gate === 'interrupted') {
          yield { type: 'audio', pcm: PCM, sampleRate: 24_000 };
          await parked.promise;
        }
        yield { type: 'done', fullText: '' };
      },
    };
    const hold = t.mock.method(AnnounceScheduler.prototype, 'setHold');
    const dialog = makeDialog(t, clock, {
      engine, onForegroundTurnSettled: settled,
      onEvent: (name, data) => {
        if (name !== EVENTS.turnEnd) return;
        ended.push(typeof data?.interrupted === 'boolean' ? data.interrupted : undefined);
        failures.push(data?.failed === true);
        if (ended.length !== 1) return;
        if (gate === 'hold') dialog.dispatch({ type: 'sentence', text: '停一下' });
        if (gate === 'queued') dialog.dispatch({ type: 'utterance', text: nextText });
        if (gate === 'disposed') dialog.dispose();
      },
      env: {
        call: () => true, assemble: () => {}, end: () => {},
        onDialogState: (phase) => { phases.push(phase); },
      },
    });
    dialog.dispatch({ type: 'utterance', text });
    if (gate === 'interrupted') {
      await clock.drain();
      assert.equal(dialog.core.phase, 'speaking');
      dialog.dispatch({ type: 'partial', text: '换个问题' });
      parked.resolve(undefined);
    }
    await clock.runUntil(ANNOUNCE_QUIET_MS);
    assert.deepEqual(ended, [gate === 'failed' ? undefined : gate === 'interrupted']);
    assert.deepEqual(failures, [gate === 'failed']);
    if (gate === 'disposed') assert.equal(dialog.idle, true);
    else assert.ok(phases.includes('listening'));
    if (gate === 'hold') assert.deepEqual(hold.mock.calls.map(({ arguments: args }) => args[0]), [true]);
    if (gate === 'queued') {
      assert.equal(dialog.core.phase, 'thinking', '下一轮已经排到并进入前台');
      parked.resolve(undefined);
      await clock.drain();
      assert.deepEqual(ended, [false, false]);
    }
    assert.deepEqual(settled.mock.calls.map(({ arguments: args }) => args[0]),
      gate === '正常' ? [{ text }] : gate === 'queued' ? [{ text: nextText }] : []);
  });
}

const REF: AttemptRef = { taskId: 'snapshot-task', attemptId: 'current-attempt' };
const NOTE: PartialDeliveryNote = {
  announceId: 'partial-id', query: QUERY, sourceRefs: [REF], remainingText: TAIL,
};

function projection(delivered: LiveTaskDelivery): LiveSessionState {
  return reduceLiveSession(initialLiveSessionState(), {
    type: 'task.seeded', ...REF, source: delivered === 'silent' ? 'memory_silent' : 'tool_call',
    query: QUERY, summary: REPORT, state: 'completed', executed: true, delivered,
  }).state;
}

test('T7 未降级的部分播报快照保留尾句，并约束未追问时勿代念', () => {
  const { state } = reduceLiveSession(projection('interrupted'), {
    type: 'outbox.partial_notes_synced', notes: [NOTE],
  });
  const line = partialLine(projectOmniSnapshot(state), NOTE.announceId);
  assert.ok(line);
  assert.ok(line.startsWith(`- 部分播报 ${NOTE.announceId} | 查询：${QUERY} |`));
  assert.ok(line.endsWith(`剩余内容：${TAIL}`));
  assert.match(line, /(?:未|没有|没|不|除非|仅|只)[^|。]{0,16}(?:追问|问起|问到)/u);
  assert.match(line, /(?:勿|不要|别|不必|不得|不应)[^|。]{0,16}(?:念|读|播|复述|重复|补充)/u);
  assert.match(line, /自动续播/u);
});

test('守护 T7 降级快照保持 S3 格式并按 48 码点裁剪', () => {
  const remainingText = '𠮷'.repeat(47) + '甲乙丙';
  const { state } = reduceLiveSession(initialLiveSessionState(), {
    type: 'outbox.partial_notes_synced', notes: [{ ...NOTE, remainingText, degraded: true }],
  });
  const line = partialLine(projectOmniSnapshot(state), NOTE.announceId);
  assert.equal(line, `- 旧部分播报（已降级，仅被追问时补充） ${NOTE.announceId} | 查询：${QUERY} | 剩余内容：${'𠮷'.repeat(47)}…`);
  assert.equal(Array.from(line?.split('剩余内容：')[1] ?? '').length, 48);
});

test('T7 announce.resumed 只恢复当前 attempt 的 interrupted 投递', () => {
  const state = projection('interrupted');
  const event = { type: 'announce.resumed', ...REF, announceId: NOTE.announceId, sourceRefs: [REF] } as const;
  const resumed = reduceLiveSession(state, event);
  assert.deepEqual([
    resumed.state.tasks[REF.taskId]?.state,
    resumed.state.tasks[REF.taskId]?.attemptId,
    resumed.state.tasks[REF.taskId]?.delivered,
  ], ['completed', REF.attemptId, 'pending']);
  assert.deepEqual(reduceLiveSession(resumed.state, event), { state: resumed.state, effects: [] });
});

test('守护 T7 过期 attempt 和已结清投递不因迟到续播或结算事件改写', () => {
  const interrupted = projection('interrupted');
  const resumed = { type: 'announce.resumed', ...REF } as const;
  const dropped = { type: 'announce.settled', ...REF, outcome: 'dropped' } as const;
  assert.deepEqual(reduceLiveSession(interrupted, {
    ...resumed, attemptId: 'old-attempt',
  }), { state: interrupted, effects: [] });
  assert.deepEqual(reduceLiveSession(interrupted, dropped), { state: interrupted, effects: [] });
  for (const delivery of ['spoken', 'dropped', 'silent'] as const) {
    const state = projection(delivery);
    assert.deepEqual(reduceLiveSession(state, resumed), { state, effects: [] });
    for (const outcome of ['spoken', 'interrupted', 'dropped'] as const) {
      assert.deepEqual(reduceLiveSession(state, { ...dropped, outcome }), { state, effects: [] });
    }
  }
});

test('T7 代播结算让 interrupted 直达 spoken，保留执行终态', () => {
  const state = projection('interrupted');
  const { state: next } = reduceLiveSession(state, {
    type: 'announce.settled', ...REF, sourceRefs: [REF], announceId: NOTE.announceId, outcome: 'spoken',
  });
  assert.deepEqual([
    next.tasks[REF.taskId]?.state, next.tasks[REF.taskId]?.attemptId, next.tasks[REF.taskId]?.delivered,
  ], ['completed', REF.attemptId, 'spoken']);
});

for (const withRefs of [true, false]) {
  test(`T7 前台覆盖剩余文本按${withRefs ? '来源尝试' : '独立公告 ID'}发出核销意图`, () => {
    const note = { ...NOTE, sourceRefs: withRefs ? [REF] : [] };
    const { state } = reduceLiveSession(withRefs ? projection('interrupted') : initialLiveSessionState(), {
      type: 'outbox.partial_notes_synced', notes: [note],
    });
    const recorded = {
      type: 'turn.recorded', turnNo: 1, lane: 'live', rawAsr: '刚才剩下两点是什么？', endedAtMs: 100,
    } as const;
    for (const assistantSpoken of [FIRST, ANSWER, '']) {
      const { effects } = reduceLiveSession(state, { ...recorded, assistantSpoken });
      assert.ok(!effects.some(({ type }) => type === 'mark_source_covered'));
    }
    const { state: next, effects } = reduceLiveSession(state, { ...recorded, assistantSpoken: TAIL });
    const coverage = effects.filter((effect) => effect.type === 'mark_source_covered');
    assert.deepEqual(coverage.map(({ refs, coveredAnnounceIds, reason }) => ({
      refs, announceIds: coveredAnnounceIds ?? [], reason,
    })), [{ refs: note.sourceRefs, announceIds: withRefs ? [] : [note.announceId], reason: 'foreground_covered' }]);
    if (withRefs) assert.equal(next.tasks[REF.taskId]?.delivered, 'interrupted', '先核销 Outbox，再结算投影');
  });

  test(`T7 前台覆盖${withRefs ? '带来源' : '无来源'}公告原文直接核销，随后不能双播`, async (t) => {
    const rig = makeLive(t);
    const task = withRefs ? taskReport(rig) : undefined;
    const announcement = task?.announcement ?? rig.outbox.enqueue({ payload: { speech: REPORT, query: QUERY } });
    rig.orch.seedRecoveredTasks();
    const partial = await pauseReport(rig, announcement);
    assert.equal(partial.status, 'partially_delivered');
    assert.equal(partial.remainingText, REPORT);
    assert.equal(partial.sourceRefs.length, withRefs ? 1 : 0);
    assert.ok(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId));
    if (task !== undefined) assert.equal(deliveredState(rig, task.ref.taskId), 'interrupted');

    rig.io.foreground = FIRST;
    await rig.respond('刚才听到了哪一句？');
    assert.deepEqual(stored(rig, announcement), partial, '只复述已经听过的首句不能核销剩余内容');
    rig.io.foreground = REPORT;
    const events = await rig.respond('刚才那份报告完整内容是什么？');
    assert.deepEqual(events.filter(({ type }) => type === 'done'), [
      { type: 'done', fullText: REPORT, speech: REPORT },
    ]);

    const saved = stored(rig, announcement);
    assert.equal(saved.status, 'delivered');
    assert.equal(saved.remainingText, undefined);
    assert.deepEqual(saved.attempts.at(-1)?.outcome, { kind: 'covered_foreground', reason: 'foreground_covered' });
    assert.deepEqual(saved.coveredRefs, partial.sourceRefs);
    assert.deepEqual(rig.outbox.listPartialNotes(), []);
    assert.equal(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId), undefined);
    if (task !== undefined) assert.equal(deliveredState(rig, task.ref.taskId), 'spoken');
    assert.equal(rig.orch.resumeAfterInquiry(), null);
    assert.equal(rig.orch.resumePartialAnnouncement('user_resume'), null);
    assert.equal(rig.orch.shouldSkipBackgroundReport(itemFor(announcement)), true);
    const calls = rig.enqueueSpeech.mock.callCount();
    const play = t.mock.fn(async () => ({
      spokenBytes: 240_000, interrupted: false, transcript: TAIL,
    }));
    await rig.orch.speakBackgroundReport(itemFor(announcement), play);
    assert.equal(play.mock.callCount(), 0);
    assert.equal(rig.enqueueSpeech.mock.callCount(), calls);
    assert.deepEqual(rig.reports, []);
    assert.deepEqual(stored(rig, announcement), saved);
  });
}

for (const [channel, request] of [['voice', '算了'], ['voice', '取消'], ['text', '取消']] as const) {
  test(`T8 ${channel}「${request}」在仅有部分投递时逐条作废公告`, async (t) => {
    const rig = makeLive(t);
    const first = taskReport(rig, 'first', { atMs: 1_000, query: '第一份报告' }).announcement;
    const second = taskReport(rig, 'second', { atMs: 2_000, query: '第二份报告' }).announcement;
    const announcements = [first, second];
    seedPartial(rig, first, TAIL, 1_500);
    seedPartial(rig, second, TAIL, 2_500);
    rig.orch.seedRecoveredTasks();
    assert.deepEqual(rig.ledger.list().map((task) => task.attempts.at(-1)?.state), ['completed', 'completed']);
    assert.deepEqual(rig.outbox.listPending(), []);
    assert.equal(rig.outbox.listPartialNotes().length, 2);
    for (const announcement of announcements) {
      assert.ok(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId));
    }

    const response = channel === 'voice'
      ? (await rig.respond(request)).find((event) => event.type === 'done')
      : await rig.orch.reply(request);
    assert.deepEqual(announcements.map((announcement) => {
      const saved = stored(rig, announcement);
      return [saved.status, saved.remainingText, saved.attempts.at(-1)?.outcome];
    }), announcements.map(() => ['dismissed', undefined, { kind: 'dismissed', reason: 'user_cancel' }]));
    assert.equal(response?.speech, '好，不查了。');
    assert.equal(rig.innerReply.mock.callCount(), 0);
    assert.equal(rig.claim.mock.callCount(), 0);
    assert.deepEqual(rig.outbox.listPartialNotes(), []);
    for (const announcement of announcements) {
      assert.equal(partialLine(rig.snapshots.at(-1) ?? '', announcement.announceId), undefined);
      assert.equal(rig.orch.shouldSkipBackgroundReport(itemFor(announcement)), true);
    }
    assert.equal(rig.orch.hasResumablePartial('explicit'), false);
    assert.equal(rig.orch.resumeAfterInquiry(), null);
    assert.equal(rig.orch.resumePartialAnnouncement(), null);
    assert.deepEqual(rig.reports, []);
  });
}

test('T9 暂停句的 partial 抢先普通打断后，sentence 补升格为显式暂停且续播带导语', async (t) => {
  const rig = makeLive(t);
  const { ref, announcement } = taskReport(rig);
  rig.orch.seedRecoveredTasks();
  const playback = deferred<void>();
  rig.io.cancelPlayback = () => playback.resolve(undefined);
  const dialog = makeDialog(t, rig.clock, {
    agent: rig.orch, engine: rig.engine,
    cancelAnnounce: () => rig.orch.cancelBackgroundSpeech(),
    pauseAnnounce: () => rig.orch.pauseBackgroundSpeech(),
    shouldSkipAnnounce: (item) => rig.orch.shouldSkipBackgroundReport(item),
    speakAnnounce: (item) => rig.orch.speakBackgroundReport(item, async (answer) => {
      if (rig.enqueueSpeech.mock.callCount() === 1) {
        await playback.promise;
        return interruptedPlayback(2_300, answer.transcript(), 7_000);
      }
      return { spokenBytes: 240_000, interrupted: false, transcript: answer.transcript() };
    }),
  });
  t.after(() => playback.resolve(undefined));
  rig.orch.setTaskReporter((report) => {
    rig.reports.push(report);
    dialog.enqueueAnnounce({
      speech: report.verbatim ?? report.summary, announceId: report.announceId, sourceRefs: report.sourceRefs,
      taskId: report.taskId, attemptId: report.attemptId, query: report.query,
    });
  });

  dialog.enqueueAnnounce(itemFor(announcement));
  await rig.clock.drain();
  // 同一句暂停指令的 partial 先到达并完成早段普通打断。
  dialog.dispatch({ type: 'partial', text: '停' });
  await rig.clock.drain();
  assert.equal(stored(rig, announcement).status, 'pending');
  assert.equal(stored(rig, announcement).remainingText, REPORT);

  // 随后同一句的 sentence 确认为显式暂停，必须补升格为 partially_delivered。
  await rig.clock.runUntil(rig.clock.now() + 200);
  dialog.dispatch({ type: 'sentence', text: '停一下' });
  await rig.clock.drain();
  const promoted = stored(rig, announcement);
  assert.equal(promoted.status, 'partially_delivered');
  assert.equal(promoted.remainingText, REPORT);
  const lastOutcome = promoted.attempts.at(-1)?.outcome;
  assert.ok(lastOutcome?.kind === 'interrupted');
  assert.equal(lastOutcome.explicitPause, true);
  assert.equal(lastOutcome.spokenText, heardPrefix(2_300));

  // 用户随后说「继续说」，静音窗到期后按双上下文续播并核销。
  rig.io.background = REPORT;
  dialog.dispatch({ type: 'utterance', text: '继续说' });
  await rig.clock.runUntil(rig.clock.now() + ANNOUNCE_QUIET_MS);
  const prompt = rig.enqueueSpeech.mock.calls.at(-1)?.arguments[0] ?? '';
  assert.ok(prompt.includes('接着刚才说'));
  assert.ok(prompt.includes(`已经听过（禁止重说）：${FIRST}\n`));
  assert.ok(prompt.includes(`完整待汇报内容：${REPORT}`));
  assert.equal(stored(rig, announcement).status, 'delivered');
  assert.equal(deliveredState(rig, ref.taskId), 'spoken');
});

test('T9 显式暂停尚未 settle 时紧接「继续说」，落盘后自动接手续播不滞留', async (t) => {
  const rig = makeLive(t);
  const { ref, announcement } = taskReport(rig);
  rig.orch.seedRecoveredTasks();
  const finishPause = deferred<void>();
  t.after(() => finishPause.resolve(undefined));

  const speakPromise = rig.orch.speakBackgroundReport(itemFor(announcement), async (answer) => {
    rig.orch.pauseBackgroundSpeech();
    await finishPause.promise;
    return interruptedPlayback(2_300, answer.transcript(), 7_000);
  });
  await rig.clock.drain();
  assert.equal(stored(rig, announcement).status, 'pending', '暂停尚未落盘前仍为 pending');

  const events = await rig.respond('继续说');
  assert.deepEqual(events, [{ type: 'done', fullText: '' }]);
  assert.deepEqual(rig.reports, [], '落盘前尚未重新入队');

  finishPause.resolve(undefined);
  assert.equal(await speakPromise, 'spoken');
  const resumed = stored(rig, announcement);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.remainingText, REPORT);
  assert.deepEqual(resumed.attempts.at(-1)?.outcome, { kind: 'resumed', reason: 'user_resume' });
  assert.deepEqual(rig.reports.map(({ announceId, sourceRefs, summary }) => ({ announceId, sourceRefs, summary })), [{
    announceId: announcement.announceId, sourceRefs: [ref], summary: REPORT,
  }]);
});

test('T9 无来源公告续播回 pending 后在静音窗内被前台念完，直接核销防双播', async (t) => {
  const rig = makeLive(t);
  const announcement = rig.outbox.enqueue({ payload: { speech: REPORT, query: QUERY } });
  await pauseReport(rig, announcement);
  assert.equal(rig.orch.resumePartialAnnouncement('user_resume')?.status, 'pending');
  assert.deepEqual(rig.outbox.listPartialNotes(), []);

  rig.io.foreground = REPORT;
  await rig.respond('刚才那份报告完整内容是什么？');
  const saved = stored(rig, announcement);
  assert.equal(saved.status, 'delivered');
  assert.deepEqual(saved.attempts.at(-1)?.outcome, { kind: 'covered_foreground', reason: 'foreground_covered' });
  assert.equal(rig.orch.shouldSkipBackgroundReport(itemFor(announcement)), true);
});

test('T9 DSH 兜底轮念完剩余内容同样核销部分播报，且续播提示不重复已含的 needsConfirm', () => {
  const { state } = reduceLiveSession(projection('interrupted'), {
    type: 'outbox.partial_notes_synced', notes: [NOTE],
  });
  const { effects } = reduceLiveSession(state, {
    type: 'turn.recorded', turnNo: 2, lane: 'dsh', rawAsr: '剩下的呢', assistantSpoken: TAIL, endedAtMs: 200,
  });
  assert.deepEqual(
    effects.filter((effect) => effect.type === 'mark_source_covered').map(({ refs, reason }) => ({ refs, reason })),
    [{ refs: [REF], reason: 'foreground_covered' }],
  );

  const confirm = '备份文件已安全转存到归档目录。';
  const promptWithDup = buildLiveReportPrompt({
    query: QUERY, summary: TAIL, needsConfirm: confirm, resumeLeadIn: true,
  });
  assert.equal(promptWithDup.includes(`还要问哥一句：${confirm}`), false);
  const promptWithDistinct = buildLiveReportPrompt({
    query: QUERY, summary: TAIL, needsConfirm: '需要立刻清理旧文件吗？', resumeLeadIn: true,
  });
  assert.equal(promptWithDistinct.includes('还要问哥一句：需要立刻清理旧文件吗？'), true);
});

test('T9 VoiceConnection 无 speakAnnounce 时仍独立透传 pauseAnnounce', async (t) => {
  const clock = new VirtualClock();
  const pauseAnnounce = t.mock.fn();
  const cancelAnnounce = t.mock.fn();
  let handlers: ToolControlHandlers | null = null;
  const service: VoiceService = {
    activeSlot: { current: null },
    control: {
      port: 0, close: () => {},
      setHandlers: (next: ToolControlHandlers | null) => { handlers = next; },
    } as VoiceService['control'],
  };
  const wire = {
    remote: 'test-device', isClosed: false, bind: () => {}, end: () => {},
    sendAudio: () => {}, sendControl: () => {}, sendCall: () => {},
  } as unknown as Connection;
  const connection = new VoiceConnection(wire, {
    clock, pauseAnnounce, cancelAnnounce,
    port: 0, host: '127.0.0.1', ffmpegPath: 'ffmpeg',
    agent: EMPTY_AGENT, stt: cannedStt(), tts: TTS,
    gate: { thresholdDbfs: -40, holdMs: 100, prerollMs: 50 },
    playbackTailMs: 0, archiveDir: '', archiveMaxMb: 1, archiveKeep: 1, photoDir: '',
    controlPort: 0, photoTimeoutMs: 1_000, imageQuestion: '', pipelineMode: 'live', log: () => {},
  }, mustLink({ proto: 2, deviceId: 's5-pause-only', capabilities: CAPS }), service);
  t.after(() => { connection.evict(); });
  service.activeSlot.current = connection;
  connection.start();
  await clock.drain();
  const control = handlers as ToolControlHandlers | null;
  assert.ok(control?.say);
  control.say('暂停');
  await clock.drain();
  assert.deepEqual([pauseAnnounce.mock.callCount(), cancelAnnounce.mock.callCount()], [1, 0]);
});
