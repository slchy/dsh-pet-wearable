/**
 * 活动播报条在 `clearAnnounce()` 时的**结局判定**。
 *
 * 场景：第一条已经 `shift()` 出队，正挂在开麦窗口（`opening_mic`）或
 * `speakAnnounce` 的 promise 里；用户双击清空。此时活动条不在 `announceQueue`，
 * 不能再用「排队条目」那套结算，但也不能让它永远悬空。
 *
 * 契约：
 * - 从未出声（开麦还没结束，或 `speakAnnounce` 最终返回 `'defer'`）：
 *   必须恰好 `dropped` 一次；
 * - 已经部分/全部出声（`speakAnnounce` 已在活动条上完成 `interrupted` / `spoken`
 *   结算）：保持 `interrupted` / `spoken`，绝不能再补一个 `dropped`；
 * - 清空之后不允许这条旧尝试复活、排回队首或在下一个空窗重试；
 * - 每个带 `taskId` 的条目只有一个结算出口，`onAnnounceDropped` 与
 *   `onAnnounceSettled(item, 'dropped')` 不能各记一次。
 *
 * 时间全走 {@link VirtualClock}，`DialogRuntime` 是生产那一份；
 * `speakAnnounce` 用挂起 promise 精确控制「清空发生时它还没有结局」。
 *
 * 当前实现应稳定 RED：`clearAnnounce()` 只给 `announceQueue` 里的条目结算，
 * 活动条（已 shift）在 `attemptGeneration !== announceGeneration` 时直接 break，
 * 既没有 dropped，也没有其它结算 —— Live 账本停在 `pending`。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnnounceItem, DialogOptions } from '../src/app/dialog.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import type { DeviceCall, DeviceCapabilities } from '../src/devices/primitives.ts';
import {
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionEvent,
  type LiveSessionState,
  type LiveTaskDelivery,
} from '../src/pipelines/live-session-store.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type {
  AgentProvider,
  BackgroundTaskReport,
  TtsProvider,
} from '../src/providers.ts';
import type { DownlinkSink } from '../src/transport.ts';

const CAPS = (listenStart: boolean): DeviceCapabilities => ({
  audioIn: 'pcm16',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart,
  played: false,
  ignorePhrases: [],
});

const DOWNLINK: DownlinkSink = {
  sendAudio: () => {},
  sendControl: () => {},
};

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

/**
 * 真实 `reduceLiveSession` 的投递账。
 *
 * `announce.settled` 的类型联合目前只列了 spoken / interrupted；dropped 是
 * `LiveTaskDelivery` 已有的投递态，`applyAnnounceSettled` 也按它比较。这里按候选
 * 契约发 dropped，只走现有 reducer 分支，不另写投影。
 */
class LiveLedger {
  private current: LiveSessionState = initialLiveSessionState();
  readonly settlements: Array<{ readonly taskId: string; readonly outcome: string }> = [];

  get state(): LiveSessionState {
    return this.current;
  }

  complete(taskId: string, summary: string): void {
    const report: BackgroundTaskReport = {
      taskId,
      source: 'tool_call',
      query: `查询 ${taskId}`,
      summary,
    };
    this.current = reduceLiveSession(this.current, {
      type: 'task.completed',
      report,
      silent: false,
    }).state;
  }

  settle(item: AnnounceItem, outcome: 'spoken' | 'interrupted' | 'dropped'): void {
    if (item.taskId === undefined) return;
    this.settlements.push({ taskId: item.taskId, outcome });
    const event = {
      type: 'announce.settled',
      taskId: item.taskId,
      outcome,
      ...(item.query === undefined ? {} : { query: item.query }),
      summary: item.speech,
    } as unknown as LiveSessionEvent;
    this.current = reduceLiveSession(this.current, event).state;
  }

  delivered(taskId: string): LiveTaskDelivery | undefined {
    return this.current.tasks[taskId]?.delivered;
  }
}

interface RuntimeHooks {
  readonly speakAnnounce: NonNullable<DialogOptions['speakAnnounce']>;
  readonly mic?: boolean;
  readonly awaitMicOpen?: () => Promise<boolean>;
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  readonly onAnnounceSettled?: (
    item: AnnounceItem,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ) => void;
  readonly onAnnounce?: (pending: boolean, spoken: boolean) => void;
  readonly onDeviceCall?: (call: DeviceCall) => void;
  readonly log?: (line: string) => void;
}

/** 真实 `DialogRuntime`，只替换本测试关心的播报口。 */
function makeRuntime(clock: VirtualClock, hooks: RuntimeHooks): DialogRuntime {
  return new DialogRuntime({
    clock,
    caps: CAPS(hooks.mic === true),
    agent: AGENT,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    allowTtsFallback: false,
    speakAnnounce: hooks.speakAnnounce,
    ...(hooks.onAnnounceDropped === undefined
      ? {}
      : { onAnnounceDropped: hooks.onAnnounceDropped }),
    ...(hooks.onAnnounceSettled === undefined
      ? {}
      : { onAnnounceSettled: hooks.onAnnounceSettled }),
    env: {
      call: (call: DeviceCall) => {
        hooks.onDeviceCall?.(call);
        return true;
      },
      assemble: () => {},
      end: () => {},
      ...(hooks.onAnnounce === undefined ? {} : { onAnnounce: hooks.onAnnounce }),
      ...(hooks.mic === true
        ? {
          announceMic: {
            listenStart: true,
            micOpenTimeoutMs: 1_500,
            listenMs: 3_000,
            call: (call: DeviceCall) => { hooks.onDeviceCall?.(call); },
            awaitMicOpen: hooks.awaitMicOpen ?? (async () => true),
          },
        }
        : {}),
    },
    log: hooks.log ?? (() => {}),
  });
}

/** 让虚拟时间真的走过，期间排空微任务并触发到点的定时器。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

interface DropRecorder {
  readonly ids: string[];
  readonly record: (item: AnnounceItem) => void;
}

/**
 * dropped 只记一次：专用口与通用口指向同一份记录。
 * 如果实现两个出口都调，`ids` 会出现两次，用例会抓住。
 */
function dropRecorder(ledger: LiveLedger): DropRecorder {
  const ids: string[] = [];
  const record = (item: AnnounceItem): void => {
    ids.push(item.taskId ?? item.speech);
    ledger.settle(item, 'dropped');
  };
  return { ids, record };
}

/** 让一个 deferred 的值在测试里可控。 */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => { throw new Error('deferred 尚未挂上'); };
  const promise = new Promise<T>((res) => { resolve = res; });
  return {
    promise,
    resolve: (value) => { resolve(value); },
  };
}

// ---------------------------------------------------------------- opening_mic

test(
  'opening_mic 挂起时 clearAnnounce：从未出声的活动条恰好 dropped 一次，之后不复活',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const ledger = new LiveLedger();
    ledger.complete('active-mic', '开麦窗口里的结论');

    const micGate = deferred<boolean>();
    const attempts: string[] = [];
    const drops = dropRecorder(ledger);
    const calls: DeviceCall[] = [];
    const runtime = makeRuntime(clock, {
      mic: true,
      awaitMicOpen: () => micGate.promise,
      speakAnnounce: async (item) => {
        attempts.push(item.taskId ?? item.speech);
        return 'spoken';
      },
      onAnnounceDropped: drops.record,
      onAnnounceSettled: (item, outcome) => {
        if (outcome === 'dropped') drops.record(item);
      },
      onDeviceCall: (call) => { calls.push(call); },
      log: () => {},
    });

    // `announceMic.call` 不经过 hook；这里只从运行时行为反推开麦窗口已进入：
    // 没有 speakAnnounce 调用，且清空前账本仍是 pending。
    const item: AnnounceItem = {
      speech: '开麦窗口里的结论',
      taskId: 'active-mic',
      query: '开麦测试',
    };

    try {
      runtime.enqueueAnnounce(item);
      await clock.drain();

      assert.deepEqual(
        attempts,
        [],
        '开麦窗口没走完之前不能进 speakAnnounce（此时确实从未出声）',
      );
      assert.ok(
        calls.some((call) => call.op === 'listen.start'),
        '清空前应已经进入 opening_mic（设备收到 listen.start）',
      );
      assert.equal(
        ledger.delivered('active-mic'),
        'pending',
        '清空前任务仍是 pending',
      );

      runtime.clearAnnounce();

      // 开麦窗口在 clear 之后才恢复：绝不能因此开念。
      micGate.resolve(true);
      await clock.drain();
      await advance(clock, 5_000);

      assert.deepEqual(
        drops.ids,
        ['active-mic'],
        `从未出声的活动条必须恰好 dropped 一次，实际 ${JSON.stringify(drops.ids)}`,
      );
      assert.equal(
        ledger.delivered('active-mic'),
        'dropped',
        `LiveSessionState 应结算 dropped，实际 ${String(ledger.delivered('active-mic'))}`,
      );
      assert.deepEqual(
        attempts,
        [],
        'clearAnnounce 之后开麦窗口恢复也不得再调用 speakAnnounce',
      );
      assert.equal(
        ledger.settlements.filter((entry) => entry.taskId === 'active-mic').length,
        1,
        '活动条只能有一个结算出口',
      );
      assert.equal(runtime.idle, true, '清空并结束旧尝试后队列应收干净');
    } finally {
      micGate.resolve(false);
      runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- speakAnnounce = defer

test(
  'speakAnnounce 挂起后返回 defer 且期间 clearAnnounce：恰好 dropped 一次，不排回队首',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const ledger = new LiveLedger();
    ledger.complete('active-defer', '前台正忙时被推迟的结论');

    const deferGate = deferred<'defer'>();
    const attempts: string[] = [];
    const drops = dropRecorder(ledger);
    const runtime = makeRuntime(clock, {
      speakAnnounce: async (item) => {
        attempts.push(item.taskId ?? item.speech);
        return deferGate.promise;
      },
      onAnnounceDropped: drops.record,
      onAnnounceSettled: (item, outcome) => {
        if (outcome === 'dropped') drops.record(item);
      },
    });

    const item: AnnounceItem = {
      speech: '前台正忙时被推迟的结论',
      taskId: 'active-defer',
      query: 'defer 测试',
    };

    try {
      runtime.enqueueAnnounce(item);
      await clock.drain();
      assert.deepEqual(attempts, ['active-defer'], '活动条应已进入 speakAnnounce');
      assert.equal(ledger.delivered('active-defer'), 'pending');

      runtime.clearAnnounce();

      // clear 之后原尝试才返回 defer：它不是一次可重试的推迟，而是被用户作废。
      deferGate.resolve('defer');
      await clock.drain();
      await advance(clock, 5_000);

      assert.deepEqual(
        drops.ids,
        ['active-defer'],
        `从未出声且最终 defer 的活动条必须恰好 dropped 一次，实际 ${JSON.stringify(drops.ids)}`,
      );
      assert.equal(
        ledger.delivered('active-defer'),
        'dropped',
        `LiveSessionState 应结算 dropped，实际 ${String(ledger.delivered('active-defer'))}`,
      );
      assert.deepEqual(
        attempts,
        ['active-defer'],
        '清空之后旧尝试不得排回队首或重试，最多只保留清空前那一次',
      );
      assert.equal(
        ledger.settlements.filter((entry) => entry.taskId === 'active-defer').length,
        1,
        '活动条只能有一个结算出口',
      );
      assert.equal(runtime.idle, true, '队列不应残留被推迟的旧条目');
    } finally {
      deferGate.resolve('defer');
      runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- 已出声对照

async function assertAlreadyVoicedStaysSettled(outcome: 'spoken' | 'interrupted'): Promise<void> {
  const clock = new VirtualClock();
  const ledger = new LiveLedger();
  const taskId = `active-${outcome}`;
  const speech = outcome === 'spoken' ? '已经全部念完的结论' : '念到一半被打断的结论';
  ledger.complete(taskId, speech);

  const gate = deferred<void>();
  const attempts: string[] = [];
  const drops = dropRecorder(ledger);
  const runtime = makeRuntime(clock, {
    speakAnnounce: async (item) => {
      attempts.push(item.taskId ?? item.speech);
      // 生产里这一步由 LiveOrchestrator 的 playAudio 结算：已经有字节出去，
      // 结局是 spoken / interrupted，而不是 dropped。
      ledger.settle(item, outcome);
      await gate.promise;
      return 'spoken';
    },
    onAnnounceDropped: drops.record,
    onAnnounceSettled: (item, settled) => {
      if (settled === 'dropped') drops.record(item);
    },
  });

  const item: AnnounceItem = {
    speech,
    taskId,
    query: '已出声对照',
  };

  try {
    runtime.enqueueAnnounce(item);
    await clock.drain();
    assert.deepEqual(attempts, [taskId], '活动条应已进入 speakAnnounce');
    assert.equal(
      ledger.delivered(taskId),
      outcome,
      `活动条已经有一部分/全部声音出去，应先结算 ${outcome}`,
    );
    const settlementsBefore = ledger.settlements.filter((entry) => entry.taskId === taskId).length;

    runtime.clearAnnounce();
    gate.resolve();
    await clock.drain();
    await advance(clock, 5_000);

    assert.deepEqual(
      drops.ids,
      [],
      `已经 ${outcome} 的活动条不得再补 dropped，实际 ${JSON.stringify(drops.ids)}`,
    );
    assert.equal(
      ledger.delivered(taskId),
      outcome,
      `clearAnnounce 不能把已经 ${outcome} 的条目改写成 dropped`,
    );
    assert.equal(
      ledger.settlements.filter((entry) => entry.taskId === taskId).length,
      settlementsBefore,
      '已出声的活动条不得重复结算',
    );
    assert.deepEqual(attempts, [taskId], '清空后旧尝试不得复活重试');
    assert.equal(runtime.idle, true);
  } finally {
    gate.resolve();
    runtime.dispose();
  }
}

test(
  '对照：活动条已经 spoken / interrupted 后 clearAnnounce 不得 dropped，也不重复结算',
  { timeout: 20_000 },
  async () => {
    await assertAlreadyVoicedStaysSettled('spoken');
    await assertAlreadyVoicedStaysSettled('interrupted');
  },
);

// ---------------------------------------------------------------- 队列对照

test(
  '对照：尚未开始就排队的条目仍在 clearAnnounce 时 dropped 一次，不越过活动条',
  { timeout: 10_000 },
  async () => {
    const clock = new VirtualClock();
    const ledger = new LiveLedger();
    ledger.complete('active', '活动条');
    ledger.complete('queued', '排队条');

    const activeGate = deferred<'spoken'>();
    const attempts: string[] = [];
    const drops = dropRecorder(ledger);
    const runtime = makeRuntime(clock, {
      speakAnnounce: async (item) => {
        attempts.push(item.taskId ?? item.speech);
        if (item.taskId === 'active') {
          // 活动条已经出声，但 promise 还挂着。
          ledger.settle(item, 'interrupted');
          return activeGate.promise;
        }
        return 'spoken';
      },
      onAnnounceDropped: drops.record,
      onAnnounceSettled: (item, outcome) => {
        if (outcome === 'dropped') drops.record(item);
      },
    });

    try {
      runtime.enqueueAnnounce({ speech: '活动条', taskId: 'active' });
      await clock.drain();
      runtime.enqueueAnnounce({ speech: '排队条', taskId: 'queued' });
      await clock.drain();
      assert.deepEqual(attempts, ['active'], '活动条在排队条之前取出');
      assert.equal(ledger.delivered('queued'), 'pending');

      runtime.clearAnnounce();

      assert.deepEqual(
        drops.ids,
        ['queued'],
        '只有尚未开始的排队条按 dropped 结算；已出声的活动条不在其中',
      );
      assert.equal(ledger.delivered('queued'), 'dropped');
      assert.equal(ledger.delivered('active'), 'interrupted');

      activeGate.resolve('spoken');
      await clock.drain();
      await advance(clock, 5_000);

      assert.deepEqual(drops.ids, ['queued'], '排队条也只能 dropped 一次');
      assert.equal(ledger.delivered('active'), 'interrupted');
      assert.deepEqual(attempts, ['active'], '排队条被清掉后不得再念');
    } finally {
      activeGate.resolve('spoken');
      runtime.dispose();
    }
  },
);

// ---------------------------------------------------------------- dispose 断连对照

test(
  'dispose 断连挂起在 opening_mic / defer 时不得误报 dropped；先 clear 再 dispose 仍 dropped 一次',
  { timeout: 10_000 },
  async () => {
    // 1. opening_mic 期间直接 dispose（网络断连）：不是用户清空，不能记 dropped。
    {
      const clock = new VirtualClock();
      const ledger = new LiveLedger();
      ledger.complete('disconnect-mic', '开麦时断连');
      const micGate = deferred<boolean>();
      const drops = dropRecorder(ledger);
      const runtime = makeRuntime(clock, {
        mic: true,
        awaitMicOpen: () => micGate.promise,
        speakAnnounce: async () => 'spoken',
        onAnnounceDropped: drops.record,
      });
      try {
        runtime.enqueueAnnounce({ speech: '开麦时断连', taskId: 'disconnect-mic' });
        await clock.drain();
        runtime.dispose();
        micGate.resolve(false);
        await clock.drain();
        assert.deepEqual(drops.ids, [], '断连 dispose 不得把开麦中的活动条记成 dropped');
        assert.equal(ledger.delivered('disconnect-mic'), 'pending');
      } finally {
        micGate.resolve(false);
        runtime.dispose();
      }
    }

    // 2. speakAnnounce 返回 defer 期间直接 dispose：同样不得记 dropped。
    {
      const clock = new VirtualClock();
      const ledger = new LiveLedger();
      ledger.complete('disconnect-defer', '推迟时断连');
      const speakGate = deferred<'defer'>();
      const drops = dropRecorder(ledger);
      const runtime = makeRuntime(clock, {
        speakAnnounce: () => speakGate.promise,
        onAnnounceDropped: drops.record,
      });
      try {
        runtime.enqueueAnnounce({ speech: '推迟时断连', taskId: 'disconnect-defer' });
        await clock.drain();
        runtime.dispose();
        speakGate.resolve('defer');
        await clock.drain();
        assert.deepEqual(drops.ids, [], '断连 dispose 不得把 defer 的活动条记成 dropped');
        assert.equal(ledger.delivered('disconnect-defer'), 'pending');
      } finally {
        speakGate.resolve('defer');
        runtime.dispose();
      }
    }

    // 3. 用户先 clearAnnounce、随后断连 dispose：显式清空仍然生效，恰好 dropped 一次。
    {
      const clock = new VirtualClock();
      const ledger = new LiveLedger();
      ledger.complete('clear-then-dispose', '先清后断');
      const micGate = deferred<boolean>();
      const drops = dropRecorder(ledger);
      const runtime = makeRuntime(clock, {
        mic: true,
        awaitMicOpen: () => micGate.promise,
        speakAnnounce: async () => 'spoken',
        onAnnounceDropped: drops.record,
      });
      try {
        runtime.enqueueAnnounce({ speech: '先清后断', taskId: 'clear-then-dispose' });
        await clock.drain();
        runtime.clearAnnounce();
        runtime.dispose();
        micGate.resolve(false);
        await clock.drain();
        assert.deepEqual(drops.ids, ['clear-then-dispose'], '先 clear 后 dispose 仍应 dropped 一次');
        assert.equal(ledger.delivered('clear-then-dispose'), 'dropped');
      } finally {
        micGate.resolve(false);
        runtime.dispose();
      }
    }
  },
);