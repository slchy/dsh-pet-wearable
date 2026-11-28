/**
 * `MicController` 的显式开麦与等麦。时间走 `VirtualClock`，不依赖连接就绪宽限。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { VirtualClock } from '../src/pet/sim/clock.ts';
import { MicController, type MicPorts } from '../src/voice/mic-phase.ts';

interface MicHarness {
  readonly clock: VirtualClock;
  readonly mic: MicController;
  readonly opened: () => number;
}

/** 生产端口只有三格；开麦必须由调用方显式 `noteListenSent`。 */
function harness(): MicHarness {
  const clock = new VirtualClock();
  let opened = 0;
  const ports: MicPorts = {
    clock,
    connClosed: () => false,
    onOpened: () => { opened += 1; },
  };
  const mic = new MicController(ports);
  return { clock, mic, opened: () => opened };
}

test('显式 noteListenSent 进入 opening；首帧上行进入 open 并触发 onOpened', async () => {
  const { clock, mic, opened } = harness();

  // 没有显式 listen.start 时，连接就绪的推流不是「开麦成功」的证据。
  mic.noteUplinkAudio();
  assert.equal(mic.phase, 'idle', '禁止 idle → open');
  assert.equal(opened(), 0);

  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(mic.phase, 'opening');

  const waiting = mic.awaitMicOpen(60_000);
  assert.equal(clock.pending, 1);
  mic.noteUplinkAudio();

  assert.equal(mic.phase, 'open');
  assert.equal(await waiting, true);
  assert.equal(opened(), 1, '首帧上行进入 open 时触发一次 onOpened');
  assert.equal(clock.pending, 0, '首帧到达必须取消等麦超时');
});

test('open → idle：listen.stop 后尾包不再翻回 open', () => {
  const { mic, opened } = harness();
  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  mic.noteUplinkAudio();
  assert.equal(mic.phase, 'open');
  assert.equal(opened(), 1);

  mic.noteListenSent({ op: 'listen.stop' });
  assert.equal(mic.phase, 'idle');

  mic.noteUplinkAudio();
  assert.equal(mic.phase, 'idle', '回到 idle 后的尾包必须保持 idle');
  assert.equal(opened(), 1, '回到 idle 后的尾包不许再触发 onOpened');
});

test('beginClose() 拒绝后续 listen.start', () => {
  const { mic } = harness();
  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(mic.phase, 'opening');

  mic.beginClose();
  assert.equal(mic.listenStartBlocked(), true);
  // closing 期间重复的 listen.start 不许把相位推进到 open，也不许重开一次。
  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(mic.phase, 'opening');

  // 还没开麦的连接在 closing 之后收到 listen.start，连 opening 都不许进。
  const fresh = harness();
  fresh.mic.beginClose();
  fresh.mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(fresh.mic.phase, 'idle');
});

test('absorb() 立刻以 false 叫醒等麦的人', { timeout: 1_000 }, async () => {
  const { clock, mic } = harness();
  mic.noteListenSent({ op: 'listen.start', maxMs: 8_000 });
  assert.equal(mic.phase, 'opening');
  const pending = mic.awaitMicOpen(60_000);
  assert.equal(clock.pending, 1);
  mic.absorb();
  assert.equal(mic.phase, 'closed');
  assert.equal(await pending, false);
  assert.equal(clock.pending, 0, '吸收态必须取消等麦超时');
});