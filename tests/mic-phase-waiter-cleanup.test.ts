/**
 * `MicController` 等麦 waiter 的清理契约。
 *
 * 现行 `awaitMicOpen` 超时只 `finish(false)`，已结算的 waiter 仍留在
 * `micWaiters` 里，要等下一次 `listen.stop` / `absorb` / 新相位才被顺带摘掉。
 * 本文件把要求钉在行为上（第一组用例因此在当前实现上是 RED）：
 *
 * - 超时当刻就从 `micWaiters` 移除自己的 waiter，而不是只把 Promise resolve；
 * - `finish(false)` 只发生一次；
 * - 后续 `finish` / 其它相位的结算不能再次叫醒它，也不能把它翻成 true；
 * - 正常首帧唤醒、`listen.stop` 放开等待者的既有语义不变。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DeviceCall } from '../src/devices/primitives.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  INITIAL_LISTEN_MS,
  MicController,
  type MicPorts,
} from '../src/voice/mic-phase.ts';

interface MicHarness {
  readonly clock: VirtualClock;
  readonly mic: MicController;
  readonly calls: DeviceCall[];
  readonly opened: () => number;
}

/** 与生产一致的端口；`sendCall` 真的交出去之后才 `noteListenSent`。 */
function harness(): MicHarness {
  const clock = new VirtualClock();
  const calls: DeviceCall[] = [];
  let opened = 0;
  let mic!: MicController;
  const ports: MicPorts = {
    clock,
    wearing: () => null,
    connClosed: () => false,
    sendCall: (call) => {
      calls.push(call);
      mic.noteListenSent(call);
      return true;
    },
    onOpened: () => { opened += 1; },
  };
  mic = new MicController(ports);
  return { clock, mic, calls, opened: () => opened };
}

type Waiter = (opened: boolean) => void;
type WaiterStore = Waiter[] | Set<Waiter>;

function waiterStore(mic: MicController): WaiterStore {
  return (mic as unknown as { readonly micWaiters: WaiterStore }).micWaiters;
}

function waiterCount(mic: MicController): number {
  const store = waiterStore(mic);
  return store instanceof Set ? store.size : store.length;
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function startListening(mic: MicController): void {
  mic.noteListenSent({ op: 'listen.start', maxMs: INITIAL_LISTEN_MS });
  assert.equal(mic.phase, 'opening');
}

test('等麦超时立即摘掉自己的 waiter：false 只结算一次，不误伤同相位等待者', async () => {
  const { clock, mic } = harness();
  startListening(mic);

  const timedOut = mic.awaitMicOpen(100);
  const survivor = mic.awaitMicOpen(1_000);
  let timedOutSettlements = 0;
  void timedOut.then(() => {
    timedOutSettlements += 1;
  });

  assert.equal(waiterCount(mic), 2);
  assert.equal(clock.pending, 2);

  await clock.runUntil(100);
  await flush();

  assert.equal(await timedOut, false);
  assert.equal(timedOutSettlements, 1, '超时只能 finish(false) 一次');
  assert.equal(
    waiterCount(mic),
    1,
    '超时的 waiter 必须立即从 micWaiters 移除，不能留给下一次相位结算',
  );
  assert.equal(clock.pending, 1, '只取消超时这一个 waiter 的定时器');
  assert.notEqual(mic.phase, 'closed');

  // 后续正常唤醒仍然有效，并且只叫醒还留在 micWaiters 里的那一个。
  mic.noteUplinkAudio();
  await flush();

  assert.equal(mic.phase, 'open');
  assert.equal(await survivor, true);
  assert.equal(await timedOut, false, '旧 waiter 不能被后面的 true 翻案');
  assert.equal(waiterCount(mic), 0);
  assert.equal(clock.pending, 0);

  // 已经摘掉的 waiter 不应被之后的 finish / 新相位再次结算。
  mic.noteListenSent({ op: 'listen.stop' });
  mic.absorb();
  await clock.runUntil(1_000);
  await flush();
  assert.equal(timedOutSettlements, 1);
  assert.equal(await timedOut, false);
  assert.equal(waiterCount(mic), 0);
});

test('正常首帧唤醒仍有效：返回 true 并取消超时', async () => {
  const { clock, mic } = harness();
  startListening(mic);

  const opened = mic.awaitMicOpen(60_000);
  assert.equal(waiterCount(mic), 1);
  assert.equal(clock.pending, 1);

  mic.noteUplinkAudio();
  await flush();

  assert.equal(mic.phase, 'open');
  assert.equal(await opened, true);
  assert.equal(clock.pending, 0, '成功唤醒必须取消该 waiter 的超时');
  assert.equal(waiterCount(mic), 0);

  // 即使把虚拟时间推过原超时，已经成功的等待也不应被改成 false。
  mic.absorb();
  await clock.runUntil(60_000);
  assert.equal(await opened, true);
  assert.equal(waiterCount(mic), 0);
});

test('listen.stop 结束 opening 时仍按既有语义以 true 放开等待者', async () => {
  const { clock, mic } = harness();
  startListening(mic);

  const opened = mic.awaitMicOpen(500);
  assert.equal(clock.pending, 1);

  mic.noteListenSent({ op: 'listen.stop' });
  await flush();

  assert.equal(mic.phase, 'idle');
  assert.equal(await opened, true);
  assert.equal(clock.pending, 0);
  assert.equal(waiterCount(mic), 0);

  await clock.runUntil(500);
  assert.equal(await opened, true);
});