/**
 * 佩戴门控 + 建连首帧 `presence` 静候窗 + 断连保留待播（Outbox pending）的契约测试。
 *
 * 这一批钉住切片规格 `agents/specs/disable-auto-mic-and-wear-gate.md` 的 S3–S9
 * （当前实现应为 RED），以及 S10 的三条正向守护（当前实现应为 GREEN）。
 *
 * 纪律：
 * - 时间**全部**走 `VirtualClock`，没有真实 `sleep`；
 * - `DialogRuntime` 用生产那一份，只替换播报口 / 开麦口；
 * - `VoiceConnection` 端到端用例把它内部那个 `SystemClock` 实例的四条时钟方法
 *   接到 `VirtualClock` 上，因此连接层、对话层、`MicController` 看到的是同一份
 *   虚拟时间，不需要等真实毫秒；
 * - 断连不搬运队列：未出声条目留在统一 `AnnouncementOutbox` 为 `pending`，
 *   下一条连接的 `start()` 从 `listPending()` 直接补播。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DialogRuntime,
  PRESENCE_GRACE_MS,
  type AnnounceItem,
} from '../src/app/dialog.ts';
import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
} from '../src/announcement-outbox.ts';
import { mustLink } from './capabilities.ts';
import type { DeviceLink } from '../src/devices/index.ts';
import type { DeviceCall, DeviceCapabilities } from '../src/devices/primitives.ts';
import { UpstreamFrameType } from '../src/frame.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  cannedStt,
  silentTts,
  type AgentAnnouncer,
  type AgentProvider,
  type BackgroundTaskReport,
  type TtsProvider,
} from '../src/providers.ts';
import type { Connection, ConnectionHandlers, DownlinkSink } from '../src/transport.ts';
import {
  VoiceConnection,
  type VoiceService,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';

// ---------------------------------------------------------------- 通用桩件

const DOWNLINK: DownlinkSink = { sendAudio: () => {}, sendControl: () => {} };

const AGENT: AgentProvider = {
  name: 'fake-agent',
  reply: async () => ({ text: '好', speech: '好' }),
};

const TTS: TtsProvider = {
  name: 'fake-tts',
  sampleRate: 24_000,
  async *synthesize() {
    yield Buffer.from([1, 2]);
  },
};

function caps(
  overrides: { readonly presence?: boolean; readonly listenStart?: boolean } = {},
): DeviceCapabilities {
  return {
    audioIn: 'pcm16',
    capture: {},
    presence: overrides.presence ?? false,
    power: false,
    summon: false,
    listenStart: overrides.listenStart ?? false,
    played: false,
    ignorePhrases: [],
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => { throw new Error('deferred 尚未挂上'); };
  const promise = new Promise<T>((done) => { resolve = done; });
  return {
    promise,
    resolve: (value) => { resolve(value); },
  };
}

/** 虚拟时间推进：只触发到点的定时器，不产生真实等待。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

// ---------------------------------------------------------------- DialogRuntime

interface RuntimeOptions {
  readonly presence: boolean;
  readonly listenStart?: boolean;
  readonly wearing: boolean | null;
  /** `false` = 不提供 announceMic（正向守护用） */
  readonly mic?: boolean;
  readonly awaitMicOpen?: (timeoutMs: number) => Promise<boolean>;
  readonly speakAnnounce?: (item: AnnounceItem) => Promise<'spoken' | 'defer' | 'fallback'>;
  readonly shouldSkipAnnounce?: (item: AnnounceItem) => boolean;
}

interface RuntimeHarness {
  readonly runtime: DialogRuntime;
  readonly calls: DeviceCall[];
  readonly spoken: AnnounceItem[];
  readonly drops: AnnounceItem[];
  listenStarts(): number;
  setWearing(value: boolean | null): void;
}

/** 生产 `DialogRuntime`，只替换本测试关心的开麦 / 播报口。 */
function makeRuntime(clock: VirtualClock, options: RuntimeOptions): RuntimeHarness {
  let wearing = options.wearing;
  const calls: DeviceCall[] = [];
  const spoken: AnnounceItem[] = [];
  const drops: AnnounceItem[] = [];
  async function defaultSpeakAnnounce(item: AnnounceItem): Promise<'spoken'> {
    spoken.push(item);
    return 'spoken';
  }
  const speakAnnounce: (item: AnnounceItem) => Promise<'spoken' | 'defer' | 'fallback'> =
    options.speakAnnounce ?? defaultSpeakAnnounce;

  const runtime = new DialogRuntime({
    clock,
    caps: caps({
      presence: options.presence,
      listenStart: options.listenStart ?? false,
    }),
    isWearing: () => wearing,
    agent: AGENT,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    env: {
      call: (call: DeviceCall) => {
        calls.push(call);
        return true;
      },
      assemble: () => {},
      end: () => {},
      ...(options.mic === false
        ? {}
        : {
          announceMic: {
            listenStart: options.listenStart ?? false,
            micOpenTimeoutMs: 1_500,
            listenMs: 3_000,
            call: (call: DeviceCall) => { calls.push(call); },
            awaitMicOpen: options.awaitMicOpen ?? (async () => true),
          },
        }),
    },
    speakAnnounce,
    ...(options.shouldSkipAnnounce === undefined
      ? {}
      : { shouldSkipAnnounce: options.shouldSkipAnnounce }),
    onAnnounceDropped: (item: AnnounceItem) => { drops.push(item); },
    log: () => {},
  });

  return {
    runtime,
    calls,
    spoken,
    drops,
    listenStarts: () => calls.filter((call) => call.op === 'listen.start').length,
    setWearing: (value) => { wearing = value; },
  };
}

// ---------------------------------------------------------------- VoiceConnection

interface FakeConnection {
  readonly conn: Connection;
  /** v2 `Call` 帧（已解析的 JSON） */
  readonly calls: Array<Record<string, unknown>>;
  /** 把一帧交给已经 bind 的业务回调 */
  frame(type: number, payload: Buffer): void;
  /** 模拟对端断开；重复调用只触发一次 `onClose` */
  close(): void;
}

function fakeConnection(remote: string): FakeConnection {
  let handlers: ConnectionHandlers | null = null;
  let closed = false;
  const calls: Array<Record<string, unknown>> = [];
  const conn = {
    remote,
    isClosed: false,
    bind: (next: ConnectionHandlers) => { handlers = next; },
    sendAudio: () => {},
    sendControl: () => {},
    sendCall: (json: string) => {
      calls.push(JSON.parse(json) as Record<string, unknown>);
    },
    sendWelcome: () => {},
    end: () => {},
  } as unknown as Connection;
  return {
    conn,
    calls,
    frame: (type: number, payload: Buffer) => { handlers?.onFrame(type, payload); },
    close: () => {
      if (closed) {
        return;
      }
      closed = true;
      handlers?.onClose('test close');
    },
  };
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

interface FakeAgent {
  readonly agent: AgentProvider;
  /** 生产 `agent.setAnnouncer` 那条播报入口 */
  announce(speech: string, emotion?: string): void;
  /** 生产 `agent.setTaskReporter` 那条后台任务入口（带 taskId） */
  report(report: BackgroundTaskReport): void;
}

function fakeAgent(): FakeAgent {
  let announcer: AgentAnnouncer | null = null;
  let reporter: ((report: BackgroundTaskReport) => void) | null = null;
  return {
    agent: {
      name: 'fake-agent',
      reply: async () => ({ text: '好', speech: '好' }),
      setAnnouncer: (cb: AgentAnnouncer | null) => { announcer = cb; },
      setTaskReporter: (cb: ((report: BackgroundTaskReport) => void) | null) => {
        reporter = cb;
      },
    },
    announce: (speech: string, emotion?: string) => {
      assert.notEqual(announcer, null, 'agent announcer 尚未挂载');
      announcer?.(speech, emotion);
    },
    report: (report: BackgroundTaskReport) => {
      assert.notEqual(reporter, null, 'agent taskReporter 尚未挂载');
      reporter?.(report);
    },
  };
}

function makeVoiceOptions(
  agent: AgentProvider,
  outbox: AnnouncementOutbox | null,
  spoken: AnnounceItem[],
  drops: AnnounceItem[],
  clock: VirtualClock,
): VoiceSessionOptions {
  return {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt: cannedStt(),
    tts: silentTts(24_000),
    gate: { thresholdDbfs: -40, holdMs: 200, prerollMs: 100 },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 1_000,
    imageQuestion: '',
    // 关宠物模式：证明佩戴门控/补播不依赖宠物开关
    proactive: null,
    ...(outbox === null ? {} : { outbox }),
    clock,
    speakAnnounce: async (item: AnnounceItem) => {
      spoken.push(item);
      // 生产里 Pure Live 的 `speakBackgroundReport` 自己把播出结局写回 Outbox；
      // 这里用同一份契约，验证重连补播后真的会结算而不是永远 pending。
      if (outbox !== null && item.announceId !== undefined) {
        outbox.recordAttempt(item.announceId, { kind: 'spoken' });
      }
      return 'spoken' as const;
    },
    onAnnounceDropped: (item: AnnounceItem) => { drops.push(item); },
  };
}

function v2Link(): DeviceLink {
  return mustLink({
    proto: 2,
    deviceId: 'wear-gate-device',
    capabilities: caps({ presence: true, listenStart: true }),
  });
}

function presenceFrame(wearing: boolean | null): Buffer {
  return Buffer.from(JSON.stringify({ kind: 'presence', wearing }), 'utf8');
}

function countListenStarts(calls: ReadonlyArray<Record<string, unknown>>): number {
  return calls.filter((call) => call['op'] === 'listen.start').length;
}

// ---------------------------------------------------------------- S3 / S4

test(
  'S3 未佩戴：enqueue / flush 都不开麦不出声，30 s 不空转',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: true,
      wearing: false,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '任务完成', taskId: 'bg-1' });
      // flushAnnounce 是公开入口；不 await 它，避免实现把等待塞进返回的 promise。
      void harness.runtime.flushAnnounce();
      await advance(clock, 0);

      assert.equal(
        harness.listenStarts(),
        0,
        'caps.presence=true 且未佩戴时，enqueue / flush 不得发 listen.start',
      );
      assert.equal(harness.spoken.length, 0, '未佩戴时不得调用 speakAnnounce / speakCanned');

      await advance(clock, 30_000);

      assert.equal(harness.listenStarts(), 0, '30 s 后仍不得开麦');
      assert.equal(harness.spoken.length, 0, '30 s 后仍不得出声');
      assert.deepEqual(
        harness.drops,
        [],
        '未佩戴暂缓不是用户清空，不得把条目按 dropped 消费',
      );
      assert.equal(
        clock.pending,
        0,
        '暂缓期间不得留下空转的播报重试定时器（例如每 800 ms 重排一次）',
      );
    } finally {
      harness.runtime.dispose();
    }
  },
);

test(
  'S4 单元：戴回 onPresenceChanged(true) 立刻开麦并补播',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: true,
      wearing: false,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '任务完成', taskId: 'bg-1' });
      await advance(clock, 0);
      assert.equal(harness.listenStarts(), 0);
      assert.equal(harness.spoken.length, 0);

      harness.setWearing(true);
      harness.runtime.onPresenceChanged(true);
      await advance(clock, 0);

      assert.equal(harness.listenStarts(), 1, '戴回后必须立刻发 listen.start');
      assert.deepEqual(
        harness.spoken.map((item) => item.taskId),
        ['bg-1'],
        '队列条目应立刻补播，不依赖宠物开关',
      );
    } finally {
      harness.runtime.dispose();
    }
  },
);

test(
  'S4 生产接线：proactive:null + v2 presence false→true 驱动补播',
  { timeout: 20_000 },
  async () => {
    const clock = new VirtualClock();
    const spoken: AnnounceItem[] = [];
    const drops: AnnounceItem[] = [];
    const fake = fakeConnection('wear-s4:1');
    const agent = fakeAgent();
    const service = fakeService();
    const conn = new VoiceConnection(
      fake.conn,
      makeVoiceOptions(agent.agent, null, spoken, drops, clock),
      v2Link(),
      service,
    );
    service.activeSlot.current = conn;
    try {
      conn.start();
      fake.frame(UpstreamFrameType.Event, presenceFrame(false));
      agent.announce('任务完成');

      await advance(clock, 10_000);
      assert.equal(
        countListenStarts(fake.calls),
        0,
        'v2 presence:false 后 10 s 不得发 listen.start',
      );
      assert.equal(spoken.length, 0, 'v2 presence:false 后 10 s 不得播报');

      fake.frame(UpstreamFrameType.Event, presenceFrame(true));
      await advance(clock, 0);
      assert.equal(
        countListenStarts(fake.calls),
        1,
        'v2 presence:true 后必须立刻发 listen.start',
      );

      // 首帧上行音频是生产里的「麦真的开了」信号，用它结束 opening_mic 窗口。
      fake.frame(UpstreamFrameType.Audio, Buffer.alloc(320, 1));
      await advance(clock, 0);

      assert.deepEqual(
        spoken.map((item) => item.speech),
        ['任务完成'],
        '关宠物模式下 presence:true 也要完成补播',
      );
    } finally {
      fake.close();
    }
  },
);

// ---------------------------------------------------------------- S5 / S6 / S7

test(
  'S5 首帧静候窗内 presence:false：取消静候并持续暂缓',
  { timeout: 15_000 },
  async () => {
    const clock = new VirtualClock();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: true,
      wearing: null,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '离线积压', taskId: 'bg-offline' });
      await advance(clock, 0);

      assert.equal(harness.listenStarts(), 0, 't = 0 不得抢跑开麦');
      assert.equal(harness.spoken.length, 0, 't = 0 不得抢跑播报');

      await advance(clock, 200);
      harness.setWearing(false);
      harness.runtime.onPresenceChanged(false);

      await clock.runUntil(PRESENCE_GRACE_MS);
      assert.equal(clock.now(), PRESENCE_GRACE_MS);
      assert.equal(
        harness.listenStarts(),
        0,
        `满 ${PRESENCE_GRACE_MS} ms 仍明确摘下，不得开麦`,
      );
      assert.equal(harness.spoken.length, 0, '明确摘下后静候窗到期也不得播报');

      await clock.runUntil(10_000);
      assert.equal(harness.listenStarts(), 0, '10 s 后仍明确摘下，不得开麦');
      assert.equal(harness.spoken.length, 0, '10 s 后仍明确摘下，不得播报');

      harness.setWearing(true);
      harness.runtime.onPresenceChanged(true);
      await advance(clock, 0);

      assert.equal(harness.listenStarts(), 1, 'presence:true 后立刻开麦补播');
      assert.deepEqual(
        harness.spoken.map((item) => item.speech),
        ['离线积压'],
        'presence:true 后立刻补播积压条目',
      );
    } finally {
      harness.runtime.dispose();
    }
  },
);

test(
  'S6 首帧静候窗内 presence:true：80 ms 立刻播，不等满 500 ms',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: true,
      wearing: null,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '早到佩戴', taskId: 'bg-early' });
      await advance(clock, 0);
      assert.equal(harness.spoken.length, 0, 't = 0 不得抢跑');

      await advance(clock, 80);
      harness.setWearing(true);
      harness.runtime.onPresenceChanged(true);
      await advance(clock, 0);

      assert.equal(clock.now(), 80);
      assert.ok(clock.now() < PRESENCE_GRACE_MS, '此时仍在静候窗内');
      assert.equal(harness.listenStarts(), 1, 'presence:true 到了就立刻开麦');
      assert.deepEqual(
        harness.spoken.map((item) => item.speech),
        ['早到佩戴'],
        'presence:true 到了就立刻补播，不必等满静候窗',
      );
    } finally {
      harness.runtime.dispose();
    }
  },
);

test(
  'S7 首帧静候窗到期未报 presence：500 ms 按未知放行',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: true,
      wearing: null,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '固件未报', taskId: 'bg-silent' });
      await advance(clock, PRESENCE_GRACE_MS - 1);

      assert.equal(clock.now(), PRESENCE_GRACE_MS - 1);
      assert.equal(harness.listenStarts(), 0, '499 ms 时不得抢跑');
      assert.equal(harness.spoken.length, 0, '499 ms 时不得播报');

      await advance(clock, 1);
      assert.equal(clock.now(), PRESENCE_GRACE_MS);
      assert.equal(harness.listenStarts(), 1, '静候窗到期应按未知放行开麦');
      assert.deepEqual(
        harness.spoken.map((item) => item.speech),
        ['固件未报'],
        '静候窗到期应按未知放行补播，不永久卡死',
      );
    } finally {
      harness.runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- S8

test(
  'S8 opening_mic 中摘下：不出声、保留队列、不空转；戴回后续播',
  { timeout: 15_000 },
  async () => {
    const clock = new VirtualClock();
    const micGate = deferred<boolean>();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: true,
      wearing: true,
      awaitMicOpen: () => micGate.promise,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '开麦中被摘下', taskId: 'bg-mid' });
      await advance(clock, 0);
      assert.equal(harness.listenStarts(), 1, '应先进入 opening_mic');
      assert.equal(harness.spoken.length, 0, 'awaitMicOpen 未 resolve 前不得出声');
      const startsBeforeDrop = harness.listenStarts();

      harness.setWearing(false);
      harness.runtime.onPresenceChanged(false);
      micGate.resolve(true);
      await advance(clock, 10_000);

      assert.equal(harness.spoken.length, 0, '开麦窗口里摘下后不得出声');
      assert.equal(
        harness.listenStarts(),
        startsBeforeDrop,
        '摘下后的暂缓窗口不得再重试开麦',
      );
      assert.equal(clock.pending, 0, '不得留下空转的 800 ms 重试定时器');

      harness.setWearing(true);
      harness.runtime.onPresenceChanged(true);
      await advance(clock, 0);

      assert.deepEqual(
        harness.spoken.map((item) => item.speech),
        ['开麦中被摘下'],
        '戴回后条目必须还在队列并正常播报',
      );
    } finally {
      micGate.resolve(false);
      harness.runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- S9

test(
  'S9 单元：drainUnsentAnnounces 取出开麦中 + 排队条，跳过 shouldSkip，不 dropped',
  { timeout: 15_000 },
  async () => {
    const clock = new VirtualClock();
    const micGate = deferred<boolean>();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: true,
      wearing: true,
      awaitMicOpen: () => micGate.promise,
      shouldSkipAnnounce: (item) => item.taskId === 'skip-1',
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '开麦中', taskId: 'bg-active' });
      await advance(clock, 0);
      assert.equal(harness.listenStarts(), 1);
      assert.equal(harness.spoken.length, 0, '开麦中的条目尚未出声');

      harness.runtime.enqueueAnnounce({ speech: '排队中', taskId: 'bg-queued' });
      harness.runtime.enqueueAnnounce({ speech: '应跳过', taskId: 'skip-1' });
      await advance(clock, 0);

      const drained = harness.runtime.drainUnsentAnnounces();
      assert.deepEqual(
        drained.map((item) => item.taskId),
        ['bg-active', 'bg-queued'],
        '按顺序取出尚未出声的条目，且不包含 shouldSkip 命中项',
      );
      assert.deepEqual(
        harness.drops,
        [],
        'drainUnsentAnnounces 不是用户清空，不得触发 onAnnounceDropped',
      );
      assert.deepEqual(
        harness.runtime.drainUnsentAnnounces(),
        [],
        '取出后内部队列应清空',
      );

      micGate.resolve(false);
      harness.runtime.dispose();
      await advance(clock, 5_000);
      assert.equal(harness.spoken.length, 0, '被取出的活动条不得复活出声');
      assert.equal(harness.drops.length, 0, '断连 dispose 也不得补 dropped');
    } finally {
      micGate.resolve(false);
      harness.runtime.dispose();
    }
  },
);

test(
  'S9 生产接线：onClose 不回灌，条目留在 outbox，新连接从 listPending 补播并保留 emotion/taskId',
  { timeout: 30_000 },
  async () => {
    const outbox = new InMemoryAnnouncementOutbox();
    const clock = new VirtualClock();
    const service = fakeService();

    // 第一条连接：未佩戴时断连只终止本连接协程，未出声条目留在 Outbox 为 pending。
    {
      const spoken: AnnounceItem[] = [];
      const drops: AnnounceItem[] = [];
      const fake = fakeConnection('wear-first:1');
      const agent = fakeAgent();
      const conn = new VoiceConnection(
        fake.conn,
        makeVoiceOptions(agent.agent, outbox, spoken, drops, clock),
        v2Link(),
        service,
      );
      service.activeSlot.current = conn;
      try {
        conn.start();
        fake.frame(UpstreamFrameType.Event, presenceFrame(false));
        // 生产顺序：账本先原子入队 Outbox，再把同一 announceId 交给连接。
        const announcement = outbox.enqueue({
          sourceRefs: [{ taskId: 'bg-9', attemptId: 'a9' }],
          payload: { speech: '后台完成', emotion: 'happy', query: '后台任务' },
        });
        agent.report({
          taskId: 'bg-9',
          attemptId: 'a9',
          announceId: announcement.announceId,
          sourceRefs: announcement.sourceRefs,
          source: 'dsh_background',
          query: '后台任务',
          summary: '后台完成',
          emotion: 'happy',
        });

        await advance(clock, 10_000);
        assert.equal(drops.length, 0, '尚未断连时不得 dropped');

        fake.close();
        await advance(clock, 0);

        assert.equal(drops.length, 0, 'onClose 不是用户清空，不得触发 onAnnounceDropped');

        const pending = outbox.listPending();
        assert.equal(pending.length, 1, '未出声条目断连后必须仍留在 Outbox 为 pending');
        assert.equal(pending[0]?.payload.speech, '后台完成');
        assert.equal(pending[0]?.payload.emotion, 'happy', 'emotion 不能丢');
        assert.equal(pending[0]?.sourceRefs[0]?.taskId, 'bg-9', 'taskId 不能丢');
        assert.equal(outbox.listAll().length, 1, '断连不得把条目复制/回灌成第二条');
        assert.equal(
          outbox.get(announcement.announceId)?.attempts.length,
          0,
          '断连不是用户清空，也不得补一次结算尝试',
        );
        assert.equal(spoken.length, 0, '未佩戴时断连不应出声');
      } finally {
        fake.close();
      }
    }

    // 第二条连接：同一 Outbox、新连接，start() 从 listPending 投影待播项。
    {
      const spoken: AnnounceItem[] = [];
      const drops: AnnounceItem[] = [];
      const fake = fakeConnection('wear-second:1');
      const agent = fakeAgent();
      const conn = new VoiceConnection(
        fake.conn,
        makeVoiceOptions(agent.agent, outbox, spoken, drops, clock),
        v2Link(),
        service,
      );
      service.activeSlot.current = conn;
      try {
        assert.equal(outbox.listPending().length, 1, '第二条连接建连前，Outbox 里应仍有那条积压');
        conn.start();
        await advance(clock, 0);
        assert.equal(
          countListenStarts(fake.calls),
          0,
          '首帧 presence 前不得抢跑开麦',
        );
        assert.equal(spoken.length, 0, '首帧 presence 前不得抢跑');

        fake.frame(UpstreamFrameType.Event, presenceFrame(true));
        await advance(clock, 0);
        assert.equal(
          countListenStarts(fake.calls),
          1,
          'presence:true 后必须立刻开麦补播',
        );

        fake.frame(UpstreamFrameType.Audio, Buffer.alloc(320, 1));
        await advance(clock, 0);

        assert.equal(spoken.length, 1, '新连接戴着后应补播同一条');
        assert.equal(spoken[0]?.speech, '后台完成');
        assert.equal(spoken[0]?.emotion, 'happy', '补播必须保留 emotion');
        assert.equal(spoken[0]?.taskId, 'bg-9', '补播必须保留 taskId');
        assert.deepEqual(
          spoken[0]?.sourceRefs,
          [{ taskId: 'bg-9', attemptId: 'a9' }],
          '补播必须保留 Outbox 的 sourceRefs',
        );
        const announceId = spoken[0]?.announceId;
        if (announceId === undefined) {
          assert.fail('补播必须保留 announceId');
        }
        assert.equal(outbox.get(announceId)?.status, 'delivered', '真正出声后才结算为 delivered');
        assert.equal(outbox.get(announceId)?.attempts.at(-1)?.outcome.kind, 'spoken');
        assert.equal(outbox.listPending().length, 0, '结算后不再待播');
        assert.equal(outbox.listAll().length, 1, '全程只有一条投递，不因重连复制');
        assert.equal(drops.length, 0);
      } finally {
        fake.close();
      }
    }
  },
);

// ---------------------------------------------------------------- S10 正向守护

test(
  'S10 守护：caps.presence=false 时 isWearing=false 也立即可播',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const harness = makeRuntime(clock, {
      presence: false,
      listenStart: false,
      wearing: false,
      mic: false,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '无需佩戴门控', taskId: 'bg-guard-1' });
      await advance(clock, 0);

      assert.deepEqual(
        harness.spoken.map((item) => item.speech),
        ['无需佩戴门控'],
        '设备不声明 presence 时，isWearing=false 也不得挡住播报',
      );
      assert.equal(harness.listenStarts(), 0);
    } finally {
      harness.runtime.dispose();
    }
  },
);

test(
  'S10 守护：caps.presence=true 且戴着时 t=0 立即播报',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const harness = makeRuntime(clock, {
      presence: true,
      listenStart: false,
      wearing: true,
      mic: false,
    });
    try {
      harness.runtime.enqueueAnnounce({ speech: '戴着立即播', taskId: 'bg-guard-2' });
      await advance(clock, 0);

      assert.deepEqual(
        harness.spoken.map((item) => item.speech),
        ['戴着立即播'],
        '明确戴着时不受静候窗阻挡',
      );
      assert.equal(harness.listenStarts(), 0);
    } finally {
      harness.runtime.dispose();
    }
  },
);

test(
  'S10 守护：clearAnnounce 对带 taskId 排队条恰好 dropped 一次；dispose 不 dropped',
  { timeout: 10_000 },
  async () => {
    // 1. clearAnnounce 仍是显式的用户清空，排队条恰好结算一次。
    {
      const clock = new VirtualClock();
      const harness = makeRuntime(clock, {
        presence: false,
        listenStart: false,
        wearing: false,
        mic: false,
        speakAnnounce: async () => 'defer' as const,
      });
      try {
        harness.runtime.enqueueAnnounce({ speech: '排队条', taskId: 'bg-drop' });
        await advance(clock, 0);
        assert.equal(harness.drops.length, 0, '清空前不得 dropped');

        harness.runtime.clearAnnounce();
        assert.deepEqual(
          harness.drops.map((item) => item.taskId),
          ['bg-drop'],
          'clearAnnounce 对带 taskId 的排队条必须恰好 dropped 一次',
        );

        await advance(clock, 5_000);
        assert.deepEqual(
          harness.drops.map((item) => item.taskId),
          ['bg-drop'],
          'clearAnnounce 之后的检查不得重复结算',
        );
      } finally {
        harness.runtime.dispose();
      }
    }

    // 2. 仅 dispose（断连）不是用户放弃，不得 dropped。
    {
      const clock = new VirtualClock();
      const harness = makeRuntime(clock, {
        presence: false,
        listenStart: false,
        wearing: false,
        mic: false,
        speakAnnounce: async () => 'defer' as const,
      });
      try {
        harness.runtime.enqueueAnnounce({ speech: '断连条', taskId: 'bg-dispose' });
        await advance(clock, 0);
        assert.equal(harness.drops.length, 0);

        harness.runtime.dispose();
        await advance(clock, 5_000);
        assert.equal(harness.drops.length, 0, '仅 dispose() 不得触发 onAnnounceDropped');
      } finally {
        harness.runtime.dispose();
      }
    }
  },
);
