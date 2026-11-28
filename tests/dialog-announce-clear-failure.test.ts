/**
 * `clearAnnounce()` 与**活动播报失败**的交界。
 *
 * 场景：第一条已经交给 `speakAnnounce` 并挂在那里，第二条还在队列里。用户双击
 * 明确「别念了」→ `clearAnnounce()` 清掉第二条。随后第一条的 promise reject。
 *
 * 契约：
 * - 活动条不能因为失败被 `unshift` 回队列 —— 用户刚刚清空，它不能稍后复活重播；
 * - 尚未开始的第二条恰好 `dropped` 一次；
 * - 失败仍要可观测（`onAnnounceFailed` / 日志），但「取消后的失败」不是一次
 *   可退避重试的普通失败，不能反复报错、反复尝试；
 * - 推进虚拟时钟也不能再出现新播报。
 *
 * 对照：没有 `clearAnnounce()` 的普通失败必须**保留**退避重试语义，不能借这个
 * 测试把所有错误都吞掉。
 *
 * 时间全走 {@link VirtualClock}；`DialogRuntime` 是生产那一份；`speakAnnounce`
 * 由测试用挂起 promise 精确控制。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnnounceItem, DialogOptions } from '../src/app/dialog.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentProvider, TtsProvider } from '../src/providers.ts';
import type { DownlinkSink } from '../src/transport.ts';

/** 与 `src/app/dialog.ts` 的 `ANNOUNCE_QUIET_MS` 相同。 */
const ANNOUNCE_QUIET_MS = 800;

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

const AGENT: AgentProvider = {
  name: 'fake',
  reply: async () => ({ text: '好', speech: '好' }),
};

const TTS: TtsProvider = {
  name: 'fake',
  sampleRate: 24_000,
  async *synthesize() {
    yield Buffer.alloc(2, 1);
  },
};

interface RuntimeHooks {
  readonly speakAnnounce: NonNullable<DialogOptions['speakAnnounce']>;
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  readonly onAnnounce?: (pending: boolean, spoken: boolean) => void;
  readonly log?: (line: string) => void;
}

/** 真实 `DialogRuntime`，只替换本测试关心的播报口。 */
function makeRuntime(clock: VirtualClock, hooks: RuntimeHooks): DialogRuntime {
  return new DialogRuntime({
    clock,
    caps: CAPS,
    agent: AGENT,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    speakAnnounce: hooks.speakAnnounce,
    ...(hooks.onAnnounceDropped === undefined
      ? {}
      : { onAnnounceDropped: hooks.onAnnounceDropped }),
    ...(hooks.onAnnounceFailed === undefined
      ? {}
      : { onAnnounceFailed: hooks.onAnnounceFailed }),
    env: {
      call: () => true,
      assemble: () => {},
      end: () => {},
      ...(hooks.onAnnounce === undefined ? {} : { onAnnounce: hooks.onAnnounce }),
    },
    log: hooks.log ?? (() => {}),
  });
}

/** 让虚拟时间真的走过，期间排空微任务并触发到点的定时器。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

test(
  'clearAnnounce 后活动条 reject：不排回队首、不重试，未开始第二条恰好 dropped',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const attempts: string[] = [];
    const failures: Array<{ readonly speech: string; readonly message: string }> = [];
    const dropped: string[] = [];
    const announces: Array<{ readonly pending: boolean; readonly spoken: boolean }> = [];

    let rejectActive: (error: Error) => void = () => {
      throw new Error('活动条闸门尚未挂上');
    };
    const activeGate = new Promise<'spoken'>((_resolve, reject) => {
      rejectActive = reject;
    });

    const runtime = makeRuntime(clock, {
      speakAnnounce: async (item) => {
        attempts.push(item.speech);
        if (item.taskId === 'active') {
          return activeGate;
        }
        return 'spoken';
      },
      onAnnounceDropped: (item) => {
        dropped.push(item.taskId ?? item.speech);
      },
      onAnnounceFailed: (item, error) => {
        failures.push({ speech: item.speech, message: error.message });
      },
      onAnnounce: (pending, spoken) => {
        announces.push({ pending, spoken });
      },
    });

    try {
      runtime.enqueueAnnounce({ speech: '第一条活动', taskId: 'active' });
      runtime.enqueueAnnounce({ speech: '第二条排队', taskId: 'queued' });
      await clock.drain();

      assert.deepEqual(
        attempts,
        ['第一条活动'],
        '第一条应已进入 speakAnnounce，第二条必须还在队列里等着',
      );
      assert.equal(
        attempts.includes('第二条排队'),
        false,
        '活动条未结束前，第二条不能开始',
      );

      runtime.clearAnnounce();

      assert.deepEqual(
        dropped,
        ['queued'],
        'clearAnnounce 应立即结算尚未开始的第二条，且恰好一次',
      );
      assert.deepEqual(failures, [], 'clear 本身不是播报失败，不能先报一次错');

      // 活动条此刻才 reject：它已经被用户清空，不能再排回队首。
      rejectActive(new Error('活动条在清空后失败'));
      await clock.drain();
      await Promise.resolve();

      assert.deepEqual(
        failures,
        [{ speech: '第一条活动', message: '活动条在清空后失败' }],
        '失败仍要可观测，且只报一次',
      );
      assert.deepEqual(
        attempts,
        ['第一条活动'],
        '失败恢复的同一个微任务里不能立刻重试',
      );

      await advance(clock, ANNOUNCE_QUIET_MS - 600);
      assert.deepEqual(
        attempts,
        ['第一条活动'],
        '安静窗未走完时不能复活',
      );
      assert.equal(failures.length, 1, '不应重复报告同一次失败');

      await advance(clock, 5_000);
      assert.deepEqual(
        attempts,
        ['第一条活动'],
        '用户明确清空后，活动条不得重入队列或在退避窗后重播；第二条也不得复活',
      );
      assert.equal(
        failures.length,
        1,
        '取消不能被当成「需要重试的普通失败」，否则时钟推进后会反复失败',
      );
      assert.equal(
        dropped.filter((id) => id === 'queued').length,
        1,
        '第二条必须恰好 dropped 一次，不能漏结算或重复结算',
      );
      assert.equal(
        announces.at(-1)?.pending,
        false,
        '队列真的清空后，不能还向宠物报「还有播报等着」',
      );
    } finally {
      rejectActive(new Error('测试收尾：已结束的活动条'));
      runtime.dispose();
    }
  },
);

test(
  '对照：未 clear 的普通失败仍退避重试，重试成功后才继续下一条',
  { timeout: 5_000 },
  async () => {
    const clock = new VirtualClock();
    const attempts: string[] = [];
    const failures: string[] = [];
    let activeAttempts = 0;

    const runtime = makeRuntime(clock, {
      speakAnnounce: async (item) => {
        attempts.push(item.speech);
        if (item.taskId === 'active') {
          activeAttempts += 1;
          if (activeAttempts === 1) {
            throw new Error('临时合成失败');
          }
        }
        return 'spoken';
      },
      onAnnounceFailed: (item, error) => {
        failures.push(`${item.taskId ?? item.speech}:${error.message}`);
      },
    });

    try {
      runtime.enqueueAnnounce({ speech: '第一条普通失败', taskId: 'active' });
      runtime.enqueueAnnounce({ speech: '第二条正常', taskId: 'queued' });
      await clock.drain();

      assert.deepEqual(
        attempts,
        ['第一条普通失败'],
        '普通失败应停住循环，不能越过失败条目先念第二条',
      );
      assert.deepEqual(
        failures,
        ['active:临时合成失败'],
        '普通失败必须可观测',
      );

      await advance(clock, 50);
      assert.deepEqual(
        attempts,
        ['第一条普通失败'],
        '失败后不能在同一空窗里原地紧密重试',
      );

      await advance(clock, 5_000);
      assert.deepEqual(
        attempts,
        ['第一条普通失败', '第一条普通失败', '第二条正常'],
        '退避后应先重试失败条目，成功后才轮到下一条',
      );
      assert.equal(failures.length, 1, '重试成功之后不应再报失败');
      assert.equal(runtime.idle, true, '全部播完后队列应收干净');
    } finally {
      runtime.dispose();
    }
  },
);