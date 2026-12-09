/**
 * 生产装配必须把播报结算回调一路接到 `VoiceConnection` 创建的 `DialogRuntime`。
 *
 * 测试使用真实 live 装配与后台守卫轮，验证 dropped 会离开 pending，失败会保留
 * pending 等待重试，正常 spoken / interrupted 结局重复结算时保持幂等。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnnounceItem } from '../src/app/dialog.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import type { EngineEvent, FastVoiceEngine, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import type { PipelinePlan } from '../src/pipeline-mode.ts';
import type { LiveSessionState } from '../src/pipelines/live-session-store.ts';
import {
  cannedStt,
  silentTts,
  type AgentAudioAnswer,
  type BackgroundTaskReport,
  type TtsProvider,
} from '../src/providers.ts';
import {
  assembleStreamingAgent,
  voiceServerAnnounceOptions,
} from '../src/runtime/pipeline-assembly.ts';
import type { Connection, DownlinkSink } from '../src/transport.ts';
import {
  VoiceConnection,
  type VoiceService,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';
import { mustLink } from './capabilities.ts';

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

class VirtualClock {
  private currentTime = 0;
  private readonly timers: Array<{
    readonly dueAt: number;
    readonly callback: () => void;
    cancelled: boolean;
  }> = [];

  now(): number {
    return this.currentTime;
  }

  after(delayMs: number, callback: () => void): () => void {
    const timer = {
      dueAt: this.currentTime + Math.max(1, delayMs),
      callback,
      cancelled: false,
    };
    this.timers.push(timer);
    return () => { timer.cancelled = true; };
  }

  every(intervalMs: number, callback: () => void): () => void {
    let cancelled = false;
    let cancelNext: (() => void) | undefined;
    const schedule = (): void => {
      cancelNext = this.after(intervalMs, () => {
        if (cancelled) return;
        callback();
        schedule();
      });
    };
    schedule();
    return () => {
      cancelled = true;
      cancelNext?.();
    };
  }

  localHour(): number {
    return 12;
  }

  get pendingCount(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }

  advanceBy(durationMs: number): void {
    const targetTime = this.currentTime + durationMs;
    while (true) {
      this.timers.sort((left, right) => left.dueAt - right.dueAt);
      const next = this.timers.find((timer) => !timer.cancelled && timer.dueAt <= targetTime);
      if (next === undefined) break;
      this.timers.splice(this.timers.indexOf(next), 1);
      this.currentTime = next.dueAt;
      next.callback();
    }
    this.currentTime = targetTime;
  }
}

const TTS: TtsProvider = {
  name: 'fake-tts',
  sampleRate: 24_000,
  async *synthesize() {
    yield Buffer.from([1, 2]);
  },
};

type Assembled = ReturnType<typeof assembleStreamingAgent>;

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

/** 最小真实车道：claim 只吐 delegate，后台开口吐一块短音频。 */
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

function assembleLive(): { readonly assembled: Assembled; readonly lane: LaneProbe } {
  const lane = makeLane();
  const assembled = assembleStreamingAgent({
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
  return { assembled, lane };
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
  assembled: Assembled,
  lane: LaneProbe,
  text = '帮我查一下明天北京天气',
): Promise<{ readonly taskId: string; readonly item: AnnounceItem; readonly report: BackgroundTaskReport }> {
  const reports: BackgroundTaskReport[] = [];
  assembled.agent.setTaskReporter?.((report) => { reports.push(report); });
  assembled.agent.attachAudioLane?.(lane);
  const engine: FastVoiceEngine | undefined = assembled.engine;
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
function liveState(assembled: Assembled): LiveSessionState {
  const state = Reflect.get(assembled.agent, 'state') as LiveSessionState | undefined;
  assert.ok(state !== undefined, '编排器必须持有 LiveSessionState');
  return state;
}

/** 生产装配返回的出队前去重口。 */
function shouldSkip(assembled: Assembled, item: AnnounceItem): boolean {
  const skip = assembled.shouldSkipAnnounce;
  assert.ok(skip !== undefined, '生产装配必须导出 shouldSkipAnnounce');
  return skip(item);
}

function connectionOptions(assembled: Assembled): VoiceSessionOptions {
  return {
    port: 0,
    host: 'localhost',
    ffmpegPath: 'ffmpeg',
    agent: assembled.agent,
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
    ...(assembled.engine === undefined ? {} : { engine: assembled.engine }),
    ...voiceServerAnnounceOptions(assembled),
  };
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

function voiceConnection(assembled: Assembled, options = connectionOptions(assembled)): VoiceConnection {
  return new VoiceConnection(
    fakeConnection(),
    options,
    mustLink({ proto: 2, deviceId: 'announce-wiring', capabilities: CAPS }),
    fakeService(),
  );
}

function dialogOf(connection: VoiceConnection): DialogRuntime {
  const dialog = Reflect.get(connection, 'dialog');
  assert.ok(dialog instanceof DialogRuntime, 'VoiceConnection 必须创建真实 DialogRuntime');
  return dialog;
}

test(
  '生产装配：clearAnnounce 经 VoiceConnection 的 dropped 口结算 pending 且不再播报',
  { timeout: 10_000 },
  async () => {
    const { assembled, lane } = assembleLive();
    try {
      const { taskId, item } = await makePendingReport(assembled, lane);
      assert.equal(liveState(assembled).tasks[taskId]?.delivered, 'pending');
      assert.match(liveState(assembled).lastSnapshot, /尚未播报给哥/);

      const announceOptions = voiceServerAnnounceOptions(assembled);
      const productionSpeak = announceOptions.speakAnnounce;
      assert.ok(productionSpeak, '生产装配必须提供 speakAnnounce');
      let attempts = 0;
      const options: VoiceSessionOptions = {
        ...connectionOptions(assembled),
        speakAnnounce: (announce, playAudio) => {
          attempts += 1;
          return productionSpeak(announce, playAudio);
        },
      };
      const connection = voiceConnection(assembled, options);
      const dialog = dialogOf(connection);
      try {
        assert.ok(dialog.core.fsm.beginTurn(), '初始 listening 应能开一轮');
        dialog.enqueueAnnounce(item);
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        assert.equal(dialog.core.phase, 'thinking', '前台应在 thinking，播报只能排队');
        assert.equal(attempts, 0, '排队期间不得提前调用 speakAnnounce');

        dialog.clearAnnounce();

        const after = liveState(assembled);
        assert.equal(after.tasks[taskId]?.delivered, 'dropped');
        assert.match(after.lastSnapshot, /未再播报/);
        assert.doesNotMatch(after.lastSnapshot, /尚未播报给哥/);
        assert.equal(shouldSkip(assembled, item), true, 'dropped 任务不应再次进入播报');

        dialog.enqueueAnnounce(item);
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        assert.equal(attempts, 0, '已 dropped 条目不能再次调用 speakAnnounce');
        assert.equal(liveState(assembled).tasks[taskId]?.delivered, 'dropped');
      } finally {
        dialog.dispose();
      }
    } finally {
      assembled.dispose();
    }
  },
);

test(
  '生产装配：speakAnnounce 失败经 VoiceConnection 的 failed 口可观测且保留 pending',
  { timeout: 10_000 },
  async () => {
    const { assembled, lane } = assembleLive();
    try {
      const { taskId, item } = await makePendingReport(assembled, lane);
      const announceOptions = voiceServerAnnounceOptions(assembled);
      const productionSpeak = announceOptions.speakAnnounce;
      const productionFailed = announceOptions.onAnnounceFailed;
      assert.ok(productionSpeak, '生产装配必须提供 speakAnnounce');
      assert.ok(productionFailed, '生产装配必须提供 onAnnounceFailed');

      const clock = new VirtualClock();
      const failures: string[] = [];
      let attempts = 0;
      const options: VoiceSessionOptions = {
        ...connectionOptions(assembled),
        clock,
        speakAnnounce: async (announce) => {
          attempts += 1;
          if (attempts === 1) throw new Error('连接层失败探针');
          return productionSpeak(announce, async () => ({
            spokenBytes: 48_000,
            spokenMs: 1_000,
            totalMs: 1_500,
            interrupted: false,
            transcript: announce.speech,
          }));
        },
        onAnnounceFailed: (announce, error) => {
          failures.push(`${announce.taskId ?? announce.speech}:${error.message}`);
          productionFailed(announce, error);
        },
      };
      const connection = voiceConnection(assembled, options);
      const dialog = dialogOf(connection);
      try {
        dialog.enqueueAnnounce(item);
        await until(() => failures.length > 0, 'VoiceConnection 转发 failed 回调');

        assert.deepEqual(failures, [`${taskId}:连接层失败探针`]);
        assert.equal(attempts, 1, '失败应进入退避等待，不能立即紧密重试');
        const afterFailure = liveState(assembled);
        assert.equal(afterFailure.tasks[taskId]?.delivered, 'pending', '失败不是结算');
        assert.match(afterFailure.lastSnapshot, /尚未播报给哥/);
        assert.equal(shouldSkip(assembled, item), false, '失败任务仍应允许退避后重试');

        await until(() => clock.pendingCount > 0, '失败退避定时器');
        clock.advanceBy(801);
        await until(
          () => attempts === 2 && liveState(assembled).tasks[taskId]?.delivered === 'spoken',
          '第二次 speakAnnounce 成功并结算',
        );
        assert.equal(attempts, 2, '退避到期后 speakAnnounce 应只重试一次');
        assert.equal(liveState(assembled).tasks[taskId]?.delivered, 'spoken');
      } finally {
        dialog.dispose();
      }
    } finally {
      assembled.dispose();
    }
  },
);

async function assertNormalSettlement(outcome: 'spoken' | 'interrupted'): Promise<void> {
  const { assembled, lane } = assembleLive();
  try {
    const { taskId, item } = await makePendingReport(assembled, lane);
    const beforeSeq = liveState(assembled).seq;
    const announceOptions = voiceServerAnnounceOptions(assembled);
    const speakAnnounce = announceOptions.speakAnnounce;
    const noteFallbackAnnounceSpoken = announceOptions.onFallbackAnnounceSpoken;
    assert.ok(speakAnnounce, '生产装配必须提供 speakAnnounce');
    assert.ok(noteFallbackAnnounceSpoken, '生产装配必须提供 fallback spoken 回调');

    const options: VoiceSessionOptions = {
      ...connectionOptions(assembled),
      speakAnnounce: (announce) => speakAnnounce(announce, async () => ({
        spokenBytes: 48_000,
        spokenMs: 1_000,
        totalMs: 1_500,
        interrupted: outcome === 'interrupted',
        transcript: announce.speech,
      })),
    };
    const connection = voiceConnection(assembled, options);
    const dialog = dialogOf(connection);
    try {
      dialog.enqueueAnnounce(item);
      await until(
        () => liveState(assembled).tasks[taskId]?.delivered === outcome,
        `${outcome} 经 VoiceConnection 结算`,
      );
      const settled = liveState(assembled);
      assert.ok(settled.seq > beforeSeq, '第一次正常结算应推进 LiveSessionState');

      const seqAfter = settled.seq;
      noteFallbackAnnounceSpoken(item, outcome === 'interrupted');
      const duplicate = liveState(assembled);
      assert.equal(duplicate.tasks[taskId]?.delivered, outcome, '重复结局不能改写投递态');
      assert.equal(duplicate.seq, seqAfter, '同一结局重复结算不得再推进序号');
    } finally {
      dialog.dispose();
    }
  } finally {
    assembled.dispose();
  }
}

test(
  '对照：正常 spoken / interrupted 仅结算一次，重复结局保持幂等',
  { timeout: 20_000 },
  async () => {
    await assertNormalSettlement('spoken');
    await assertNormalSettlement('interrupted');
  },
);
