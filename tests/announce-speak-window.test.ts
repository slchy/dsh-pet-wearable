/**
 * 「任务完成时用户恰好在说话」的两个窗口。
 *
 * 三条契约：
 * - 开麦窗口（`awaitMicOpen`）里用户说了一整句：这条让路，静默窗满后仍要播，
 *   而且只播一次；
 * - 开麦窗口里只有一个 `partial`：不算「说了一句」，麦一开就播；
 * - 首块合成期间被掐、一个字节都没下发：不算残句，残句缓冲必须为空。
 *
 * 时间走 `VirtualClock`，两个异步窗口用 promise 门控卡住，测试不做真实等待。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ANNOUNCE_QUIET_MS } from '../src/app/announce-scheduler.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentProvider, TtsProvider } from '../src/providers.ts';
import type { DownlinkSink } from '../src/transport.ts';

const REPORT = '后台汇报：订票成功了，三张。';

function caps(listenStart: boolean): DeviceCapabilities {
  return {
    audioIn: 'pcm16',
    capture: {},
    presence: false,
    power: false,
    summon: false,
    listenStart,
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

interface AnnounceSignal {
  readonly pending: boolean;
  readonly spoken: boolean;
}

interface Rig {
  readonly clock: VirtualClock;
  readonly runtime: DialogRuntime;
  readonly sent: number[];
  readonly announces: AnnounceSignal[];
  readonly heard: () => number;
  dispose: () => void;
}

interface RigOptions {
  readonly listenStart?: boolean;
  /** 开麦门控；不传视为立即开麦。 */
  readonly awaitMicOpen?: () => Promise<boolean>;
  /** 合成口；不传直接返回一块测试音频。 */
  readonly tts?: TtsProvider;
}

function rig(options: RigOptions = {}): Rig {
  const clock = new VirtualClock();
  const sent: number[] = [];
  const announces: AnnounceSignal[] = [];
  const downlink: DownlinkSink = {
    sendAudio: (chunk) => { sent.push(chunk.length); },
    sendControl: () => {},
  };
  const agent: AgentProvider = {
    name: 'fake',
    reply: async () => ({ text: '好', speech: '好' }),
  };
  const tts: TtsProvider = options.tts ?? {
    name: 'fake',
    sampleRate: 24_000,
    async* synthesize() { yield Buffer.alloc(48_000, 1); },
  };
  const runtime = new DialogRuntime({
    clock,
    caps: caps(options.listenStart === true),
    agent,
    tts,
    downlink,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    env: {
      call: () => true,
      assemble: () => {},
      end: () => {},
      onAnnounce: (pending, spoken) => { announces.push({ pending, spoken }); },
      ...(options.listenStart === true
        ? {
          announceMic: {
            listenStart: true,
            micOpenTimeoutMs: 1_500,
            listenMs: 3_000,
            call: () => {},
            awaitMicOpen: options.awaitMicOpen ?? (async () => true),
          },
        }
        : {}),
    },
    log: () => {},
  });
  return {
    clock,
    runtime,
    sent,
    announces,
    heard: () => sent.length,
    dispose: () => { runtime.dispose(); },
  };
}

async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

test('开麦期间用户说了一整句：不抢播，静默窗满后整条播报一次', async () => {
  const mic = deferred<boolean>();
  const r = rig({ listenStart: true, awaitMicOpen: () => mic.promise });
  try {
    r.runtime.enqueueAnnounce(REPORT);
    await r.clock.drain();
    assert.equal(r.heard(), 0, '麦还没开，不得出声');

    await advance(r.clock, 60);
    // 开麦窗口里他真的说了一句完整的话
    r.runtime.dispatch({ type: 'sentence', text: '我想问个别的事' });
    mic.resolve(true);
    await r.clock.drain();

    assert.equal(r.heard(), 0, '用户已经说完整一句，播报不得压过去');

    await advance(r.clock, ANNOUNCE_QUIET_MS - 1);
    assert.equal(r.heard(), 0, `静默窗未满 ${ANNOUNCE_QUIET_MS} ms 不得重试`);

    await advance(r.clock, 1);
    assert.equal(r.heard(), 1, '静默窗满后同一条必须播出来');

    await advance(r.clock, 2_000);
    assert.equal(
      r.announces.filter((signal) => signal.spoken).length,
      1,
      '整条播报只结算一次',
    );
    assert.deepEqual(r.announces.at(-1), { pending: false, spoken: true });

    await advance(r.clock, 5_000);
    assert.equal(r.heard(), 1, '播报不得重复');
    assert.equal(
      r.announces.filter((signal) => signal.spoken).length,
      1,
      '不得重复结算',
    );
  } finally {
    r.dispose();
  }
});

test('开麦期间只有 partial：不算说了一句，麦开即播', async () => {
  const mic = deferred<boolean>();
  const r = rig({ listenStart: true, awaitMicOpen: () => mic.promise });
  try {
    r.runtime.enqueueAnnounce(REPORT);
    await r.clock.drain();
    await advance(r.clock, 60);
    // 一个语气词级别的中间结果 —— 把他当成「在说话」会把汇报一直推后
    r.runtime.dispatch({ type: 'partial', text: '嗯' });
    mic.resolve(true);
    await r.clock.drain();

    assert.equal(r.heard(), 1, '只有 partial 时不该让路');
    await advance(r.clock, 2_000);
    assert.equal(r.heard(), 1, '只播一次');
    assert.deepEqual(r.announces.at(-1), { pending: false, spoken: true });
  } finally {
    r.dispose();
  }
});

test('合成首块期间被掐、零字节下发：不记残句', async () => {
  // 首块合成被门控卡住时掐断：一个字节都还没下发。这时「剩 N 字没念完」
  // 是假的 —— 用户什么都没听到。
  const firstChunk = deferred<boolean>();
  const r = rig({
    tts: {
      name: 'gated',
      sampleRate: 24_000,
      async* synthesize() {
        await firstChunk.promise;
        yield Buffer.alloc(48_000, 1);
      },
    },
  });
  try {
    r.runtime.enqueueAnnounce(REPORT);
    await r.clock.drain();
    assert.equal(r.sent.length, 0, '首块合成未完成前不得下发');

    await advance(r.clock, 50);
    r.runtime.dispatch({ type: 'partial', text: '等一下' });
    await r.clock.drain();

    assert.equal(r.runtime.runner.takeCannedResidue(), null, '零字节下发不得记残句');

    firstChunk.resolve(true);
    await r.clock.drain();

    assert.equal(r.sent.length, 0, '掐断生效：一个字节都不该下发');
    assert.equal(r.runtime.runner.takeCannedResidue(), null, '残句缓冲必须为空');
  } finally {
    r.dispose();
  }
});
