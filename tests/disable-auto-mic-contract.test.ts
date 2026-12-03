/**
 * 切片 `disable-auto-mic-and-wear-gate` 的连接就绪 / 开麦相位契约。
 *
 * 三组断言：
 *
 * 1. **S1 零自动开麦**：`VoiceConnection.start()` 不再在就绪后等 1.5 s 去拉设备，
 *    空等 10 s 也不许发 `listen.start`；同时死导出（`INITIAL_LISTEN_MS` /
 *    `CAPTURE_GRACE_MS` / `shouldWakeOnReady`）必须从模块面上消失。
 * 2. **S2 相位收敛**：`MicController` 只接受显式 `listen.start` 进入 `opening`；
 *    `idle` 下的上行音频不能把相位顶成 `open`；`listen.stop` 必须把 `open` 收回
 *    `idle`，回到 `idle` 后的尾包也不许再触发 `onOpened`。
 * 3. **守护对照**：显式开麦后的首帧唤醒、`beginClose()` 后的拒绝、`absorb()`
 *    立刻以 `false` 叫醒等麦者 —— 这些既有语义现在就必须是绿的。
 *
 * 时间只走 `VirtualClock`：不开真 socket、不 mock `VoiceConnection.start()`、
 * 不睡墙钟。`VoiceConnection` 目前没有时钟注入参数，测试沿用仓库里探私有字段
 * 的既有做法（见 `tests/voice-session-reconnect.test.ts` 的 `dialog` / `app`
 * 探针），只把时钟对象换掉，启动仍走真实 `start()`。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type DeviceCapabilities } from '../src/devices/index.ts';
import { mustLink } from './capabilities.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  cannedStt,
  silentTts,
  type AgentProvider,
  type AgentReplyView,
} from '../src/providers.ts';
import { startToolControl } from '../src/tool-control.ts';
import type { Connection, ConnectionHandlers } from '../src/transport.ts';
import * as micMod from '../src/voice/mic-phase.ts';
import { MicController, type MicPorts } from '../src/voice/mic-phase.ts';
import {
  VoiceConnection,
  type VoiceService,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';
import * as sessionMod from '../src/voice-session.ts';

/** 眼镜基线：支持 `listen.start`，并上报佩戴状态（S1 与后续佩戴门控都按这条能力走）。 */
const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: true,
  power: false,
  summon: false,
  listenStart: true,
  played: false,
  ignorePhrases: [],
};

function fakeAgent(): AgentProvider {
  return {
    name: 'contract',
    reply: async (): Promise<AgentReplyView> => ({ text: '嗯。', speech: '嗯。' }),
    setAnnouncer: () => {},
    setTaskReporter: () => {},
    setDelegateHook: () => {},
    attachAudioLane: () => {},
  };
}

interface FakeConnection {
  readonly conn: Connection;
  /** 模拟对端断开 —— 触发 `VoiceConnection.onClose` */
  readonly close: () => void;
  /** v2 `Call` 帧（JSON） */
  readonly calls: Array<Record<string, unknown>>;
}

/** 业务层只碰 `Connection` 的这几个成员，所以假连接只要把它们演对 */
function fakeConnection(remote: string): FakeConnection {
  let handlers: ConnectionHandlers | null = null;
  const calls: Array<Record<string, unknown>> = [];
  const conn = {
    remote,
    isClosed: false,
    bind: (next: ConnectionHandlers) => { handlers = next; },
    sendAudio: () => {},
    sendControl: () => {},
    sendCall: (json: string) => { calls.push(JSON.parse(json) as Record<string, unknown>); },
    sendWelcome: () => {},
    end: () => {},
  } as unknown as Connection;
  return {
    conn,
    close: () => { handlers?.onClose('test close'); },
    calls,
  };
}

function makeOptions(agent: AgentProvider, clock: VirtualClock): VoiceSessionOptions {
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
    imageQuestion: '这张图里有什么？',
    clock,
  };
}

function countOp(calls: Array<Record<string, unknown>>, op: string): number {
  return calls.reduce((sum, call) => sum + (call['op'] === op ? 1 : 0), 0);
}

// ---------------------------------------------------------------- S1 死导出

test('S1 死导出：模块面上不再有连接就绪自动开麦的常量与判据', () => {
  assert.equal(
    'INITIAL_LISTEN_MS' in micMod,
    false,
    'INITIAL_LISTEN_MS 必须删除（连接就绪不再主动开麦）',
  );
  assert.equal(
    'CAPTURE_GRACE_MS' in micMod,
    false,
    'CAPTURE_GRACE_MS 必须删除（不再有 1.5 s 宽限观察窗）',
  );
  assert.equal(
    'shouldWakeOnReady' in micMod,
    false,
    'shouldWakeOnReady 必须删除（就绪自动开麦的判据整体退场）',
  );
  assert.equal(
    'shouldWakeOnReady' in sessionMod,
    false,
    'src/voice-session.ts 不许再重导出 shouldWakeOnReady',
  );
});

// ---------------------------------------------------------------- S1 行为

test(
  'S1 行为：真实 VoiceConnection.start() 后空等 1.5 s / 10 s 都不发 listen.start',
  { timeout: 10_000 },
  async () => {
    const control = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
    const service: VoiceService = { control, activeSlot: { current: null } };
    const link = mustLink({
      proto: 2,
      deviceId: 'no-auto-mic',
      capabilities: CAPS,
    });
    try {
      // `resumed=false`（用户主动开通道）与 `true`（自动重连）都必须零自动开麦。
      for (const resumed of [false, true]) {
        const clock = new VirtualClock();
        const fake = fakeConnection(`no-auto-mic:${resumed ? 'resumed' : 'fresh'}`);
        const conn = new VoiceConnection(fake.conn, makeOptions(fakeAgent(), clock), link, service);
        service.activeSlot.current = conn;

        conn.start(resumed);

        await clock.runUntil(1_500);
        assert.equal(
          countOp(fake.calls, 'listen.start'),
          0,
          `resumed=${resumed}: 连接就绪 1.5 s 后不许自动开麦`,
        );

        await clock.runUntil(10_000);
        assert.equal(
          countOp(fake.calls, 'listen.start'),
          0,
          `resumed=${resumed}: 无上行音频空等 10 s 也不许自动开麦`,
        );

        fake.close();
        assert.equal(service.activeSlot.current, null);
      }
    } finally {
      control.close();
    }
  },
);

// ---------------------------------------------------------------- S2 相位收敛

test('S2 相位收敛：idle 不许被上行音频顶成 open，listen.stop 必须把 open 收回 idle', () => {
  const clock = new VirtualClock();
  let opened = 0;
  // 冻结后的 `MicPorts` 只有三格：不传 `wearing` / `sendCall` 也必须能构造。
  const ports: MicPorts = {
    clock,
    connClosed: () => false,
    onOpened: () => { opened += 1; },
  };
  const mic = new MicController(ports);

  assert.equal(mic.phase, 'idle');

  // 没有显式 listen.start 时，上行音频不是「开麦成功」的证据。
  mic.noteUplinkAudio();
  assert.equal(mic.phase, 'idle', 'idle 下收到上行音频必须保持 idle（禁止 idle → open）');
  assert.equal(opened, 0, 'idle 下不许触发 onOpened');

  // 只有显式发出的 listen.start 才能进入 opening。
  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(mic.phase, 'opening');

  mic.noteUplinkAudio();
  assert.equal(mic.phase, 'open');
  assert.equal(opened, 1, '首帧上行进入 open 时触发一次 onOpened');

  // open → idle：这是本切片要求的收敛点（当前实现会停在 open）。
  mic.noteListenSent({ op: 'listen.stop' });
  assert.equal(mic.phase, 'idle', 'listen.stop 必须把 open 收回 idle');

  // 回到 idle 后迟到的尾包不许再把相位翻回 open，也不许再报一次开麦。
  mic.noteUplinkAudio();
  assert.equal(mic.phase, 'idle', '回到 idle 后的尾包必须保持 idle');
  assert.equal(opened, 1, '回到 idle 后的尾包不许再触发 onOpened');
});

// ---------------------------------------------------------------- 守护对照（当前必须 GREEN）

test('守护对照：显式 listen.start 后首帧上行以 true 唤醒 awaitMicOpen 并触发 onOpened', async () => {
  const clock = new VirtualClock();
  let opened = 0;
  const mic = new MicController({
    clock,
    connClosed: () => false,
    onOpened: () => { opened += 1; },
  });

  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(mic.phase, 'opening');

  const waiting = mic.awaitMicOpen(1_500);
  assert.equal(clock.pending, 1, '等麦应当挂上超时');

  mic.noteUplinkAudio();

  assert.equal(mic.phase, 'open');
  assert.equal(await waiting, true, '首帧上行必须以 true resolve awaitMicOpen');
  assert.equal(opened, 1, '首帧上行必须触发 onOpened');
  assert.equal(clock.pending, 0, '首帧到达必须取消等麦超时');
});

test('守护对照：beginClose 后 listen.start 不再推进相位，absorb 立刻以 false 叫醒等麦者', async () => {
  const clock = new VirtualClock();
  const mic = new MicController({
    clock,
    connClosed: () => false,
    onOpened: () => {},
  });

  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  const waiting = mic.awaitMicOpen(60_000);
  assert.equal(clock.pending, 1);

  mic.beginClose();
  // closing 期间重复的 listen.start 不许把 opening 推到 open。
  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(mic.phase, 'opening', 'closing 中的 listen.start 不许推进相位');
  assert.equal(clock.pending, 1, '重复 listen.start 不许另外挂定时器或叫醒等待者');

  mic.absorb();
  assert.equal(mic.phase, 'closed');
  assert.equal(await waiting, false, 'absorb 必须立刻以 false 结算等待者');
  assert.equal(clock.pending, 0, 'absorb 必须取消等麦超时');
});
