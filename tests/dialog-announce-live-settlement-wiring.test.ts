/**
 * 生产装配：`DialogRuntime` 的播报结算口必须接到 `LiveOrchestrator`。
 *
 * `DialogRuntime` 现在已经有四个候选出口：
 * - `onAnnounceDropped` / `onAnnounceSettled(item, 'dropped')`：条目还没开始就被
 *   `clearAnnounce()` 清掉；
 * - `onAnnounceFailed` / `onAnnounceError`：`speakAnnounce` 抛错，失败不是结算（条目
 *   还要退避重试）；
 *
 * 但生产装配 `assembleStreamingAgent()` 只返回了 `speakAnnounce` / `cancelAnnounce` /
 * `shouldSkipAnnounce` / `onFallbackAnnounceSpoken`。这条链上少掉 dropped 出口的直接后果：
 * 双击清空播报后，`LiveSessionState` 里对应任务永远停在 `delivered: 'pending'`，
 * 快照继续写「尚未播报给哥」，还会被当成未播结论反复注入。
 *
 * 本文件不 mock `live-session-store`，也不另写一份装配：
 * 1. 用真正的 `assembleStreamingAgent()`（live 计划）造出编排器；
 * 2. 用真实 `LiveOrchestrator` 引擎跑一轮守卫轮，让后台任务完成并进入
 *    `delivered: 'pending'`；
 * 3. 把装配层导出的 dropped / failed 口交给真实 `DialogRuntime`，由
 *    `clearAnnounce()` / `speakAnnounce` 失败触发；
 * 4. 直接读编排器里那份 `LiveSessionState` 断言投递态。
 *
 * 当前实现应稳定 RED：
 * - 装配结果没有 `onAnnounceDropped` / `onAnnounceSettled` / `onAnnounceFailed` /
 *   `onAnnounceError`，`clearAnnounce()` 之后任务仍是 pending；
 * - 失败口缺失，`speakAnnounce` 抛错时上层看不到，任务也不会按既有失败语义保留重试。
 *
 * 第三个用例是对照：正常 `spoken` / `interrupted` 仍由 `speakBackgroundReport`
 * 结算一次，重复喂同一结局不推进序号、不改投递态。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnnounceItem, DialogOptions } from '../src/app/dialog.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { DeviceCall, DeviceCapabilities } from '../src/devices/primitives.ts';
import { resolveDeviceLink } from '../src/devices/index.ts';
import type { EngineEvent, FastVoiceEngine, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import type { PipelinePlan } from '../src/pipeline-mode.ts';
import type { LiveSessionState } from '../src/pipelines/live-session-store.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  cannedStt,
  silentTts,
  type AgentAudioAnswer,
  type AgentProvider,
  type BackgroundTaskReport,
  type TtsProvider,
} from '../src/providers.ts';
import { assembleStreamingAgent } from '../src/runtime/pipeline-assembly.ts';
import type { Connection, DownlinkSink } from '../src/transport.ts';
import {
  VoiceConnection,
  type VoiceService,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';

const PLAN: PipelinePlan = {
  mode: 'live',
  useOmniPlayback: true,
  useOmniProbeOnly: false,
  useCascadeFastLane: false,
  cascadeKey: '',
  explicit: true,
  notes: [],
};

const LIVE_ENV: Record<string, string | undefined> = {
  LIVE_API_KEY: 'test-key',
  LIVE_URL: 'wss://example.invalid/realtime',
  LIVE_DIALECT: 'dashscope',
  LIVE_MODEL: 'test-model',
};

const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

const DOWNLINK: DownlinkSink = {
  sendAudio: () => {},
  sendControl: () => {},
};

const TTS: TtsProvider = {
  name: 'fake-tts',
  sampleRate: 24_000,
  async *synthesize() {
    yield Buffer.from([1, 2]);
  },
};

type Assembled = ReturnType<typeof assembleStreamingAgent>;
type AnnounceOutcome = 'spoken' | 'interrupted' | 'dropped';

/**
 * 生产装配应当传下去的四类播报出口。
 *
 * 名字取 `DialogOptions` 的候选契约；装配也可能把它们挂在 `agent`（编排器代理）上，
 * 所以 {@link resolveWiring} 两处都找。
 */
interface AnnounceWiring {
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  readonly onAnnounceSettled?: (item: AnnounceItem, outcome: AnnounceOutcome) => void;
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
}

interface WiringResolved {
  readonly source: 'pipeline' | 'agent';
  readonly dropped?: (item: AnnounceItem) => void;
  readonly settled?: (item: AnnounceItem, outcome: AnnounceOutcome) => void;
  readonly failed?: (item: AnnounceItem, error: Error) => void;
  readonly error?: (item: AnnounceItem, error: Error) => void;
}

/** 去装配结果和 agent 两处找候选口；缺任何一个都由调用方给出明确失败。 */
function resolveWiring(pipeline: Assembled): WiringResolved {
  for (const [source, holder] of [
    ['pipeline', pipeline],
    ['agent', pipeline.agent],
  ] as const) {
    const wiring = holder as unknown as AnnounceWiring;
    if (
      typeof wiring.onAnnounceDropped === 'function'
      || typeof wiring.onAnnounceSettled === 'function'
      || typeof wiring.onAnnounceFailed === 'function'
      || typeof wiring.onAnnounceError === 'function'
    ) {
      return {
        source,
        ...(typeof wiring.onAnnounceDropped === 'function'
          ? { dropped: wiring.onAnnounceDropped.bind(wiring) }
          : {}),
        ...(typeof wiring.onAnnounceSettled === 'function'
          ? { settled: wiring.onAnnounceSettled.bind(wiring) }
          : {}),
        ...(typeof wiring.onAnnounceFailed === 'function'
          ? { failed: wiring.onAnnounceFailed.bind(wiring) }
          : {}),
        ...(typeof wiring.onAnnounceError === 'function'
          ? { error: wiring.onAnnounceError.bind(wiring) }
          : {}),
      };
    }
  }
  return { source: 'pipeline' };
}

/**
 * 优先专用 dropped 口，否则退回通用 `onAnnounceSettled(item, 'dropped')`。
 *
 * 两个都没有时返回空操作，而不是在这里断言：调用方仍会真的走一遍
 * `DialogRuntime.clearAnnounce()`，失败应当落在「LiveSessionState 还是 pending」
 * 这个行为上，而不是只证明装配结果少了一个字段。
 */
function dropWriter(wiring: WiringResolved): (item: AnnounceItem) => void {
  if (wiring.dropped !== undefined) return wiring.dropped;
  if (wiring.settled !== undefined) {
    return (item) => { wiring.settled!(item, 'dropped'); };
  }
  return () => {};
}

/** 优先 onAnnounceFailed，否则 onAnnounceError。 */
function failureWriter(wiring: WiringResolved): (item: AnnounceItem, error: Error) => void {
  if (wiring.failed !== undefined) return wiring.failed;
  if (wiring.error !== undefined) return wiring.error;
  assert.fail(
    '生产装配没有导出 onAnnounceFailed / onAnnounceError；'
    + 'speakAnnounce 失败在装配层不可观测',
  );
}

interface LaneProbe extends LiveAudioLane {
  readonly snapshots: string[];
  readonly speeches: Array<{ readonly prompt: string; readonly taskId: string | undefined }>;
}

function emptyAnswer(transcript: string): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => transcript,
    chunks: (async function* iterate() {
      // 没有音频：只用来走完一帧、拿回控制权。
    })(),
  };
}

function delegateAnswer(): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => '',
    delegateReason: () => 'task',
    delegateText: () => '明天北京天气',
    delegateCallId: () => 'call-bg-1',
    userItemId: () => 'user-bg-1',
    assistantItemIds: () => ['assistant-bg-1'],
    chunks: (async function* iterate() {
      // 守卫轮：首块音频之前就应该被 delegate 截住。
    })(),
  };
}

/** 最小真实车道：claim 只吐 delegate；后台开口吐一块短音频。 */
function makeLane(): LaneProbe {
  const snapshots: string[] = [];
  const speeches: Array<{ readonly prompt: string; readonly taskId: string | undefined }> = [];
  const lane: LaneProbe = {
    snapshots,
    speeches,
    willServe: () => true,
    claim: () => delegateAnswer(),
    canAnswerText: () => true,
    answerFromText: () => null,
    discard: () => {},
    interrupt: () => {},
    feed: () => {},
    injectAnswer: () => {},
    canSpeakBackground: () => true,
    speakFromText: (prompt, meta) => {
      speeches.push({ prompt, taskId: meta?.taskId });
      return emptyAnswer('说完了');
    },
    enqueueSpeech: (prompt, meta) => {
      speeches.push({ prompt, taskId: meta?.taskId });
      return emptyAnswer(meta?.kind === 'ack' ? '好，我查查。' : '说完了');
    },
    cancelBackgroundSpeech: () => {},
    updateDynamicContext: (snapshot: string) => { snapshots.push(snapshot); },
    sendFunctionCallOutput: () => {},
    deleteItems: () => {},
  };
  return lane;
}

function assembleLive(): { readonly pipeline: Assembled; readonly lane: LaneProbe } {
  const lane = makeLane();
  const pipeline = assembleStreamingAgent({
    plan: PLAN,
    env: LIVE_ENV,
    dshAgent: {
      name: 'fake-dsh',
      reply: async () => ({ text: '查到了', speech: '查到了' }),
    },
    tts: TTS,
    activity: { last: Date.now(), inflight: 0 },
    memory: () => '',
    taskStatus: () => '',
    audit: () => {},
    speculate: false,
    log: () => {},
  });
  return { pipeline, lane };
}

function turnOf(text: string, no = 1): TurnInput {
  return {
    text,
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
  };
}

async function collect(source: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

async function until(check: () => boolean, label: string, tries = 400): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  assert.fail(`等不到 ${label}`);
}

/** 让真实编排器跑一轮守卫轮，后台 dsh 完成后拿到 pending 汇报。 */
async function makePendingReport(
  pipeline: Assembled,
  lane: LaneProbe,
  text = '帮我查一下明天北京天气',
): Promise<{ readonly taskId: string; readonly item: AnnounceItem; readonly report: BackgroundTaskReport }> {
  const reports: BackgroundTaskReport[] = [];
  pipeline.agent.setTaskReporter?.((report) => { reports.push(report); });
  pipeline.agent.attachAudioLane?.(lane);
  const engine: FastVoiceEngine | undefined = pipeline.engine;
  assert.ok(engine !== undefined, 'live 装配必须给出真实引擎');
  await collect(engine.respond(turnOf(text), new AbortController().signal));
  await until(() => reports.length > 0, '后台任务完成并交给 taskReporter');
  const report = reports[0];
  assert.ok(report !== undefined, 'taskReporter 应该收到后台结论');
  return {
    taskId: report.taskId,
    report,
    item: {
      speech: report.verbatim ?? report.summary,
      taskId: report.taskId,
      query: report.query,
      ...(report.emotion === undefined ? {} : { emotion: report.emotion }),
    },
  };
}

/** 编排器里那份唯一数据面；`state` 是 `LiveSessionStore` 的公开形状。 */
function liveState(pipeline: Assembled): LiveSessionState {
  const state = (pipeline.agent as unknown as { readonly state?: LiveSessionState }).state;
  assert.ok(state !== undefined, '编排器必须持有 LiveSessionState');
  return state;
}

/** 生产装配返回的出队前去重口（`LiveOrchestrator.shouldSkipBackgroundReport`）。 */
function shouldSkip(pipeline: Assembled, item: AnnounceItem): boolean {
  const skip = pipeline.shouldSkipAnnounce;
  assert.ok(skip !== undefined, '生产装配必须导出 shouldSkipAnnounce');
  return skip(item);
}

function makeDialog(
  clock: VirtualClock,
  hooks: {
    readonly speakAnnounce?: DialogOptions['speakAnnounce'];
    readonly onAnnounceDropped?: DialogOptions['onAnnounceDropped'];
    readonly onAnnounceFailed?: DialogOptions['onAnnounceFailed'];
    readonly onAnnounceError?: DialogOptions['onAnnounceError'];
  },
): DialogRuntime {
  const agent: AgentProvider = {
    name: 'fake-dialog-agent',
    // 第一个用例要靠它把前台占在 thinking；第三个用例只跑 failure 重试，不会真开轮。
    reply: () => new Promise(() => {}),
  };
  return new DialogRuntime({
    clock,
    caps: CAPS,
    agent,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    allowTtsFallback: false,
    ...(hooks.speakAnnounce === undefined ? {} : { speakAnnounce: hooks.speakAnnounce }),
    ...(hooks.onAnnounceDropped === undefined ? {} : { onAnnounceDropped: hooks.onAnnounceDropped }),
    ...(hooks.onAnnounceFailed === undefined ? {} : { onAnnounceFailed: hooks.onAnnounceFailed }),
    ...(hooks.onAnnounceError === undefined ? {} : { onAnnounceError: hooks.onAnnounceError }),
    env: {
      call: (_call: DeviceCall) => true,
      assemble: () => {},
      end: () => {},
    },
    log: () => {},
  });
}

function fakeConnection(): Connection {
  return {
    remote: 'announce-wiring:1',
    isClosed: false,
    bind: () => {},
    sendAudio: () => {},
    sendControl: () => {},
    sendCall: () => {},
    sendWelcome: () => {},
    end: () => {},
  } as unknown as Connection;
}

function fakeService(): VoiceService {
  return {
    control: {
      port: 0,
      setHandlers: () => {},
      close: () => {},
    } as unknown as VoiceService['control'],
    activeSlot: { current: null },
  };
}

/**
 * 按生产入口的形状把装配结果交给 `VoiceConnection`。
 *
 * `VoiceConnection` 是 `DialogRuntime` 的唯一生产构造点；新增的播报出口只有
 * 沿 `AssembledStreamingPipeline` → `VoiceSessionOptions` → `DialogOptions`
 * 一路带下去，清空才可能真的结算到编排器。
 */
function connectionOptions(
  pipeline: Assembled,
  wiring: WiringResolved,
  hooks: {
    readonly speakAnnounce?: VoiceSessionOptions['speakAnnounce'];
    readonly onAnnounceDropped?: (item: AnnounceItem) => void;
    readonly onAnnounceSettled?: (item: AnnounceItem, outcome: AnnounceOutcome) => void;
    readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
    readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
  },
): VoiceSessionOptions & AnnounceWiring {
  const speakAnnounce = hooks.speakAnnounce ?? pipeline.speakAnnounce;
  return {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent: pipeline.agent,
    stt: cannedStt(),
    tts: silentTts(24_000),
    gate: { thresholdDbfs: -40, holdMs: 100, prerollMs: 50 },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 1_000,
    imageQuestion: '',
    pipelineMode: 'live',
    ...(pipeline.engine === undefined ? {} : { engine: pipeline.engine }),
    ...(speakAnnounce === undefined ? {} : { speakAnnounce }),
    ...(pipeline.shouldSkipAnnounce === undefined
      ? {}
      : { shouldSkipAnnounce: pipeline.shouldSkipAnnounce }),
    ...(pipeline.cancelAnnounce === undefined
      ? {}
      : { cancelAnnounce: pipeline.cancelAnnounce }),
    ...(pipeline.onFallbackAnnounceSpoken === undefined
      ? {}
      : { onFallbackAnnounceSpoken: pipeline.onFallbackAnnounceSpoken }),
    ...(hooks.onAnnounceDropped === undefined
      ? {}
      : { onAnnounceDropped: hooks.onAnnounceDropped }),
    ...(hooks.onAnnounceSettled === undefined
      ? {}
      : { onAnnounceSettled: hooks.onAnnounceSettled }),
    ...(hooks.onAnnounceFailed === undefined
      ? {}
      : { onAnnounceFailed: hooks.onAnnounceFailed }),
    ...(hooks.onAnnounceError === undefined
      ? {}
      : { onAnnounceError: hooks.onAnnounceError }),
  };
}

async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

// ---------------------------------------------------------------- dropped 接线

test(
  '生产装配：clearAnnounce 清掉的 pending 任务经 dropped 口落到 LiveSessionState，之后不复活',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const { pipeline, lane } = assembleLive();
    try {
      const { taskId, item } = await makePendingReport(pipeline, lane);
      assert.equal(
        liveState(pipeline).tasks[taskId]?.delivered,
        'pending',
        '后台任务完成后应先进入 pending，才能验证 clearAnnounce 的结算',
      );
      assert.equal(
        shouldSkip(pipeline, item),
        false,
        'pending 任务不应被当成已播报',
      );

      const wiring = resolveWiring(pipeline);
      const writeDropped = dropWriter(wiring);
      const dropped: string[] = [];
      const attempts: string[] = [];
      const runtime = makeDialog(clock, {
        speakAnnounce: async (announce) => {
          attempts.push(announce.taskId ?? announce.speech);
          return 'spoken';
        },
        onAnnounceDropped: (announce) => {
          dropped.push(announce.taskId ?? announce.speech);
          writeDropped(announce);
        },
      });

      try {
        // 把前台占在 thinking：播报只能排队，不会在 clear 之前被取出。
        assert.ok(runtime.core.fsm.beginTurn(), '初始 listening 应能开一轮');
        runtime.enqueueAnnounce(item);
        await clock.drain();
        assert.equal(runtime.core.phase, 'thinking', '前台应在 thinking，播报只能排队');
        assert.deepEqual(attempts, [], '排队期间不得提前调用 speakAnnounce');

        runtime.clearAnnounce();

        assert.deepEqual(
          dropped,
          [taskId],
          `clearAnnounce 必须让生产 dropped 口恰好结算 ${taskId} 一次，实际 ${JSON.stringify(dropped)}`,
        );
        const after = liveState(pipeline);
        assert.equal(
          after.tasks[taskId]?.delivered,
          'dropped',
          `LiveSessionState 里 ${taskId} 必须不再是 pending，实际 ${String(after.tasks[taskId]?.delivered)}`,
        );
        assert.match(
          after.lastSnapshot,
          /未再播报/,
          `清空后快照应写「未再播报」，实际 ${JSON.stringify(after.lastSnapshot)}`,
        );
        assert.doesNotMatch(
          after.lastSnapshot,
          /尚未播报给哥/,
          '清空后快照不能继续称这条任务尚未播报',
        );
        assert.equal(
          shouldSkip(pipeline, item),
          true,
          '结算 dropped 之后编排器必须跳过这条，不再排进下一轮播报',
        );

        await advance(clock, 5_000);
        assert.deepEqual(dropped, [taskId], 'dropped 只能结算一次');
        assert.deepEqual(attempts, [], 'clearAnnounce 之后不允许把条目重新交给 speakAnnounce');
        assert.equal(liveState(pipeline).tasks[taskId]?.delivered, 'dropped');
      } finally {
        runtime.dispose();
      }
    } finally {
      pipeline.dispose();
    }
  },
);

// ---------------------------------------------------------------- VoiceConnection 转发

test(
  'VoiceConnection：把装配层的 dropped 口带进 DialogRuntime，clearAnnounce 后任务离开 pending',
  { timeout: 10_000 },
  async () => {
    const { pipeline, lane } = assembleLive();
    try {
      const { taskId, item } = await makePendingReport(pipeline, lane);
      const wiring = resolveWiring(pipeline);
      const writeDropped = dropWriter(wiring);
      const dropped: string[] = [];
      const recordDropped = (announce: AnnounceItem): void => {
        dropped.push(announce.taskId ?? announce.speech);
        writeDropped(announce);
      };
      const connection = new VoiceConnection(
        fakeConnection(),
        connectionOptions(pipeline, wiring, {
          onAnnounceDropped: recordDropped,
          onAnnounceSettled: (announce, outcome) => {
            if (outcome === 'dropped') recordDropped(announce);
          },
        }),
        resolveDeviceLink({ proto: 2, deviceId: 'announce-wiring', capabilities: CAPS }),
        fakeService(),
      );
      // `dialog` 是 private；测试只拿生产链实际建出来的那一个实例，不另建一份。
      const dialog = (connection as unknown as { readonly dialog: DialogRuntime }).dialog;

      try {
        assert.ok(dialog.core.fsm.beginTurn(), '初始 listening 应能开一轮');
        dialog.enqueueAnnounce(item);
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        assert.equal(dialog.core.phase, 'thinking', '播报应排队等待前台空窗');

        dialog.clearAnnounce();

        assert.deepEqual(
          dropped,
          [taskId],
          `VoiceConnection 必须把 dropped 口送到 DialogRuntime；实际 ${JSON.stringify(dropped)}`,
        );
        assert.equal(
          liveState(pipeline).tasks[taskId]?.delivered,
          'dropped',
          `经生产连接清空后 ${taskId} 必须结算 dropped，实际 ${String(liveState(pipeline).tasks[taskId]?.delivered)}`,
        );
        assert.equal(shouldSkip(pipeline, item), true);
      } finally {
        dialog.dispose();
      }
    } finally {
      pipeline.dispose();
    }
  },
);

test(
  'VoiceConnection：把装配层的 failed/error 口带进 DialogRuntime，失败可观测且不结算',
  { timeout: 10_000 },
  async () => {
    const { pipeline, lane } = assembleLive();
    try {
      const { taskId, item } = await makePendingReport(pipeline, lane);
      const wiring = resolveWiring(pipeline);
      const writeFailure = failureWriter(wiring);
      const failures: string[] = [];
      const recordFailure = (announce: AnnounceItem, error: Error): void => {
        failures.push(`${announce.taskId ?? announce.speech}:${error.message}`);
        writeFailure(announce, error);
      };
      const connection = new VoiceConnection(
        fakeConnection(),
        connectionOptions(pipeline, wiring, {
          // 用一口会抛错的 speakAnnounce 触发 `DialogRuntime` 的失败出口；它必须沿
          // `VoiceConnection` 的 DialogOptions 转发，而不是停在装配结果里。
          speakAnnounce: async () => {
            throw new Error('连接层失败探针');
          },
          ...(wiring.failed === undefined ? {} : { onAnnounceFailed: recordFailure }),
          ...(wiring.failed === undefined && wiring.error !== undefined
            ? { onAnnounceError: recordFailure }
            : {}),
        }),
        resolveDeviceLink({ proto: 2, deviceId: 'announce-wiring-failure', capabilities: CAPS }),
        fakeService(),
      );
      const dialog = (connection as unknown as { readonly dialog: DialogRuntime }).dialog;

      try {
        dialog.enqueueAnnounce(item);
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        await new Promise<void>((resolve) => { setImmediate(resolve); });

        assert.deepEqual(
          failures,
          [`${taskId}:连接层失败探针`],
          `VoiceConnection 必须转发 failed/error 口，实际 ${JSON.stringify(failures)}`,
        );
        assert.equal(
          liveState(pipeline).tasks[taskId]?.delivered,
          'pending',
          '失败不是结算：任务必须保持 pending',
        );
      } finally {
        dialog.dispose();
      }
    } finally {
      pipeline.dispose();
    }
  },
);

// ---------------------------------------------------------------- failed / error 接线

test(
  '生产装配：speakAnnounce 失败经 failed/error 口可观测，失败不冒充 dropped/spoken',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const { pipeline, lane } = assembleLive();
    try {
      const { taskId, item } = await makePendingReport(pipeline, lane);
      const wiring = resolveWiring(pipeline);
      const writeFailure = failureWriter(wiring);
      const failures: Array<{ readonly taskId: string | undefined; readonly message: string }> = [];
      const runtime = makeDialog(clock, {
        speakAnnounce: async () => {
          throw new Error('临时合成失败');
        },
        ...(wiring.failed === undefined
          ? {}
          : {
            onAnnounceFailed: (announce: AnnounceItem, error: Error) => {
              failures.push({ taskId: announce.taskId, message: error.message });
              writeFailure(announce, error);
            },
          }),
        ...(wiring.failed === undefined && wiring.error !== undefined
          ? {
            onAnnounceError: (announce: AnnounceItem, error: Error) => {
              failures.push({ taskId: announce.taskId, message: error.message });
              writeFailure(announce, error);
            },
          }
          : {}),
      });

      try {
        runtime.enqueueAnnounce(item);
        await clock.drain();
        await Promise.resolve();

        assert.ok(
          failures.length >= 1,
          '生产装配的 failed/error 口必须收到 speakAnnounce 的异常，实际一次都没有',
        );
        assert.equal(failures[0]?.taskId, taskId, '失败回调要带原条目（含 taskId）');
        assert.match(failures[0]?.message ?? '', /临时合成失败/);

        const afterFailure = liveState(pipeline);
        assert.equal(
          afterFailure.tasks[taskId]?.delivered,
          'pending',
          `失败不是结算：${taskId} 应保持 pending 以便退避重试，实际 ${String(afterFailure.tasks[taskId]?.delivered)}`,
        );
        assert.match(
          afterFailure.lastSnapshot,
          /尚未播报给哥/,
          '失败之后不能把任务写成已播/未再播报',
        );

        await advance(clock, 1_000);
        assert.equal(
          liveState(pipeline).tasks[taskId]?.delivered,
          'pending',
          '退避重试期间仍不是结算，任务必须继续 pending',
        );
      } finally {
        runtime.dispose();
      }
    } finally {
      pipeline.dispose();
    }
  },
);

// ---------------------------------------------------------------- 正常结算对照

async function assertNormalSettlement(outcome: 'spoken' | 'interrupted'): Promise<void> {
  const { pipeline, lane } = assembleLive();
  try {
    const { taskId, item } = await makePendingReport(pipeline, lane);
    const beforeSeq = liveState(pipeline).seq;
    const spoken = await pipeline.speakAnnounce?.(item, async () => ({
      spokenBytes: 48_000,
      spokenMs: 1_000,
      totalMs: 1_500,
      interrupted: outcome === 'interrupted',
      transcript: item.speech,
    }));
    assert.equal(spoken, 'spoken', '车道正常开口时 speakBackgroundReport 应返回 spoken');
    const settled = liveState(pipeline);
    assert.equal(
      settled.tasks[taskId]?.delivered,
      outcome,
      `正常播报应结算为 ${outcome}，实际 ${String(settled.tasks[taskId]?.delivered)}`,
    );
    assert.ok(settled.seq > beforeSeq, '第一次正常结算应推进 LiveSessionState');

    const seqAfter = settled.seq;
    const noteFallback = (pipeline.agent as unknown as {
      noteFallbackAnnounceSpoken?: (item: AnnounceItem, interrupted: boolean) => void;
    }).noteFallbackAnnounceSpoken;
    assert.equal(typeof noteFallback, 'function', '生产编排器应暴露 noteFallbackAnnounceSpoken');
    noteFallback?.call(pipeline.agent, item, outcome === 'interrupted');

    const duplicate = liveState(pipeline);
    assert.equal(
      duplicate.tasks[taskId]?.delivered,
      outcome,
      '重复喂同一个结局不能改写投递态',
    );
    assert.equal(duplicate.seq, seqAfter, '同一结局重复结算不得再推进序号');

    const generic = resolveWiring(pipeline).settled;
    if (generic !== undefined) {
      generic(item, outcome);
      const afterGeneric = liveState(pipeline);
      assert.equal(afterGeneric.tasks[taskId]?.delivered, outcome);
      assert.equal(afterGeneric.seq, seqAfter, '通用 settled 口对同一结局也必须幂等');
    }
  } finally {
    pipeline.dispose();
  }
}

test(
  '对照：正常 spoken/interrupted 只结算一次，重复同一结局不改投递态',
  { timeout: 20_000 },
  async () => {
    await assertNormalSettlement('spoken');
    await assertNormalSettlement('interrupted');
  },
);